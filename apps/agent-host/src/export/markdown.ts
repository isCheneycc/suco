import { resourceName, resourceVersion } from "@suco/protocol";
import type { ResourceStore } from "../resources/store.ts";
// "Export all conversations as Markdown": one file per conversation, with its messages, tool calls in
// brief, and its delegations (what was handed to whom, and what came back). Pure rendering, plus the writer.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Item, Project, ProviderId, RuntimeRequestRecord, Task, Thread, Turn } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";

const PAGE = 500;

function providerName(provider: ProviderId, names?: ReadonlyMap<ProviderId, string>): string {
  const known = names?.get(provider)?.trim();
  if (known) return known;
  return provider ? `${provider[0]!.toUpperCase()}${provider.slice(1)}` : provider;
}

export interface ConversationRecord {
  thread: Thread;
  project: Project | undefined;
  parent: Thread | undefined;
  turns: readonly Turn[];
  items: readonly Item[];
  requests?: readonly RuntimeRequestRecord[];
  tasks: readonly Task[];
  providerNames?: ReadonlyMap<ProviderId, string>;
}

const time = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16);

/** A conversation as Markdown. */
export function renderConversation(r: ConversationRecord): string {
  const turns = new Map(r.turns.map((t) => [t.id, t]));
  const lines = [`# ${r.thread.title || "新对话"}`, ""];
  lines.push(`- 项目：${r.project?.name ?? "无项目"}`, `- 创建：${time(r.thread.createdAt)}`);
  if (r.parent) lines.push(`- 父会话：${r.parent.title || "新对话"}`);
  const entries: { ordinal: number; text: string }[] = [];
  for (const item of r.items) {
    const turn = turns.get(item.turnId);
    const model = turn ? `${providerName(turn.model.provider, r.providerNames)} ${turn.model.model}` : "";
    switch (item.kind) {
      case "user_message": {
        // The thread's own agent handing another model the floor (`invite_reply`): named by its model.
        const inviter = item.guest?.invitedBy === "agent" ? item.guest.inviter : null;
        const who = inviter
          ? `${providerName(inviter.provider, r.providerNames)} ${inviter.model}`
          : item.origin === "agent"
            ? "父会话的 Agent"
            : item.origin === "system"
              ? "Suco"
              : "你";
        const files = item.resources.map((a) => `- 附件：${resourceName(a)} @${resourceVersion(a)}`).join("\n");
        entries.push({
          ordinal: item.ordinal,
          text: `## ${who}（${time(item.createdAt)}）\n\n${item.text}${files ? `\n\n${files}` : ""}`,
        });
        break;
      }
      case "assistant_message":
        if (item.text.trim()) entries.push({ ordinal: item.ordinal, text: `## ${model}\n\n${item.text}` });
        break;
      case "tool_call": {
        const tool = item.tool;
        const what =
          tool.kind === "command"
            ? `\`${tool.command}\``
            : tool.kind === "file_change"
              ? tool.changes.map((c) => `${c.change} \`${c.path}\``).join("，")
              : tool.kind === "mcp"
                ? `${tool.server}.${tool.tool}`
                : tool.kind === "web_search"
                  ? `搜索：${tool.query}`
                  : tool.name;
        entries.push({
          ordinal: item.ordinal,
          text: [
            `- 工具（${item.status}）：${what}`,
            ...(item.resources ?? []).map((a) => `- 附件：${a.title} @${a.revisionId}`),
          ].join("\n"),
        });
        break;
      }
      default:
        break;
    }
  }
  for (const req of r.requests ?? []) {
    if (req.request.kind !== "user_input") continue;
    const rendered = renderUserInputRequest(req);
    if (rendered) entries.push({ ordinal: req.ordinal, text: rendered });
  }
  for (const task of r.tasks) {
    const quote = [
      `> 委派「${task.title}」给 ${providerName(task.target.provider, r.providerNames)} ${task.target.model}：${task.status}`,
      ...(task.summary ? task.summary.split("\n").map((l) => `> ${l}`) : []),
      ...(task.error ? [`> 错误：${task.error}`] : []),
    ];
    entries.push({ ordinal: task.ordinal, text: quote.join("\n") });
  }
  for (const entry of entries.toSorted((a, b) => a.ordinal - b.ordinal)) lines.push("", entry.text);
  return `${lines.join("\n")}\n`;
}

/** Every item and request of the thread, oldest first, read in pages. */
function allItems(
  read: ReadModel,
  threadId: string,
): { items: Item[]; requests: RuntimeRequestRecord[]; turns: Turn[] } {
  const items: Item[] = [];
  const requests: RuntimeRequestRecord[] = [];
  const turns = new Map<string, Turn>();
  let before: number | null = null;
  for (;;) {
    const page = read.history(threadId, before, PAGE);
    items.push(...page.items);
    requests.push(...page.requests);
    for (const t of page.turns) turns.set(t.id, t);
    const first = Math.min(...[...page.items, ...page.requests].map((x) => x.ordinal), Number.MAX_SAFE_INTEGER);
    if (!page.hasMore || first === Number.MAX_SAFE_INTEGER) break;
    before = first;
  }
  return {
    items: items.toSorted((a, b) => a.ordinal - b.ordinal),
    requests: requests.toSorted((a, b) => a.ordinal - b.ordinal),
    turns: [...turns.values()],
  };
}

function renderUserInputRequest(record: RuntimeRequestRecord): string | null {
  if (record.request.kind !== "user_input") return null;
  const heading = `## 交互提问（${time(record.createdAt)}）`;
  const lines: string[] = [heading, ""];
  if (record.request.promptMessage) {
    lines.push(record.request.promptMessage, "");
  }
  const deliveryNote =
    record.status === "answered" && record.deliveryStatus === "failed"
      ? "发送失败"
      : record.status === "answered" && record.deliveryStatus === "uncertain"
        ? "投递未确认"
        : record.status === "answered" && record.deliveryStatus === "pending"
          ? "发送中"
          : null;
  const submitted =
    record.status === "answered" && record.answer?.kind === "user_input" && record.answer.action === "submit";
  if (submitted && record.answer?.kind === "user_input") {
    if (deliveryNote) lines.push(`> 状态：${deliveryNote}`, "");
    const answers = record.answer.answers;
    for (const q of record.request.questions) {
      const title = q.header ? `${q.header}：${q.question}` : q.question;
      const entry = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
      let answerText: string;
      if (q.isSecret) {
        const provided =
          entry !== undefined &&
          (entry.redacted === true || entry.optionIds.length > 0 || (entry.text !== null && entry.text.trim() !== ""));
        answerText = provided ? "已提交（已隐藏）" : "未填写";
      } else {
        const labels = (entry?.optionIds ?? []).map((id) => q.options.find((o) => o.id === id)?.label ?? id);
        const parts = [...labels];
        const freeText = entry?.text?.trim() ?? "";
        if (freeText) parts.push(q.mode === "text" ? freeText : `其他：${freeText}`);
        answerText = parts.length > 0 ? parts.join(" · ") : "未填写";
      }
      lines.push(`- **${title}**：${answerText}`);
    }
    return lines.join("\n");
  }
  const statusLabel =
    record.status === "cancelled"
      ? "已撤回"
      : record.status === "expired"
        ? "已失效"
        : record.status === "answered"
          ? (deliveryNote ?? "已跳过")
          : "待回答";
  for (const q of record.request.questions) {
    const title = q.header ? `${q.header}：${q.question}` : q.question;
    lines.push(`- ${title}`);
  }
  lines.push("", `> 状态：${statusLabel}`);
  return lines.join("\n");
}

const unsafe = (text: string) => text.replace(/[/\\:*?"<>|]/g, "_").replace(/\p{Cc}/gu, "_");

/** A name safe on every file system: the title, short, then the whole id (unique: titles repeat, id prefixes too). */
export function fileName(thread: Thread): string {
  const title = unsafe(thread.title || "新对话")
    .slice(0, 60)
    .trim();
  return `${title || "新对话"}-${unsafe(thread.id)}.md`;
}

/** A new folder named for the minute, numbered when one of that name is there already. */
async function newFolder(directory: string, now: Date, authorize?: () => void): Promise<string> {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
  for (let n = 1; ; n++) {
    const folder = join(directory, n === 1 ? `Suco-export-${stamp}` : `Suco-export-${stamp}-${n}`);
    try {
      authorize?.();
      await mkdir(folder, { recursive: false });
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n >= 100) throw error;
    }
  }
}

/** Writes `name` in `folder`, never over another file: `-2`, `-3`… before the extension when taken (ids that read
 * the same once made safe). */
async function writeNew(folder: string, name: string, text: string, authorize?: () => void): Promise<void> {
  const dot = name.lastIndexOf(".");
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name.slice(0, dot)}-${n}${name.slice(dot)}`;
    try {
      authorize?.();
      await writeFile(join(folder, candidate), text, { flag: "wx" });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n >= 1000) throw error;
    }
  }
}

/** Writes every conversation (archived ones too) into a new folder under `directory`; the folder and the count. */
export async function exportConversations(
  read: ReadModel,
  directory: string,
  now = new Date(),
  providerNames?: ReadonlyMap<ProviderId, string>,
  authorize?: () => void,
  resources?: ResourceStore,
): Promise<{ folder: string; files: number }> {
  const folder = await newFolder(directory, now, authorize);
  const threads = read.threads();
  const byId = new Map(threads.map((t) => [t.id, t]));
  for (const thread of threads) {
    const { items, requests, turns } = allItems(read, thread.id);
    const refs = items.flatMap((item) =>
      item.kind === "user_message" || item.kind === "tool_call" ? (item.resources ?? []) : [],
    );
    if (refs.length && !resources) throw new Error("resource store unavailable for export");
    const release = resources?.lease(refs);
    try {
      resources?.validate(items);
      const text = renderConversation({
        thread,
        project: thread.projectId ? read.project(thread.projectId) : undefined,
        parent: thread.parentThreadId ? byId.get(thread.parentThreadId) : undefined,
        turns,
        items,
        requests,
        tasks: read.tasksRequestedBy(thread.id),
        providerNames,
      });
      await writeNew(folder, fileName(thread), text, authorize);
    } finally {
      release?.();
    }
  }
  return { folder, files: threads.length };
}

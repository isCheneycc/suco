import {
  type ContentBlockEnvelope,
  type ContextCompactionStatus,
  cutText,
  HOST_TURN_ERROR_CODES,
  parseHostTurnError,
  formatAssetUri,
  resourceName,
  resourceVersion,
  type ExportLocale,
  type Item,
  type Project,
  type ProviderId,
  type RuntimeRequestRecord,
  type Task,
  type TaskStatus,
  type Thread,
  type ToolItemStatus,
  type Turn,
  type UserInputQuestion,
} from "@suco/protocol";
import {
  formatLegacyUiRawSource,
  OPENUI_FENCE_LANGUAGE,
  type MarkdownNativeUiScanResult,
  planStructuredContentBlocks,
  type PlannedStructuredContentBlock,
  projectLegacyUiSearchText,
  scanMarkdownWithNativeUiCandidates,
  UI_BLOCK_MAX_RAW_BYTES,
} from "@suco/shared";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ResourceStore } from "../resources/store.ts";
import { assistantAssetBindings, rewriteBoundAssetTargets } from "../sessions/recordAssets.ts";
import { projectOpenUiInitialVisibleText } from "../ui/openuiProjector.ts";
// "Export all conversations as Markdown": one file per conversation, with its messages, tool calls in
// brief, and its delegations (what was handed to whom, and what came back). Pure rendering, plus the writer.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReadModel } from "../orchestration/readModel.ts";

const PAGE = 500;

interface ExportStrings {
  untitledSession: string;
  noProject: string;
  projectLine: (name: string) => string;
  createdLine: (stamp: string) => string;
  parentSessionLine: (title: string) => string;
  parentAgent: string;
  sessionAgent: (name: string) => string;
  userSelf: string;
  headingWithTime: (who: string, stamp: string) => string;
  attachmentLine: (name: string, version: string | undefined) => string;
  artifactDeliveryLine: (title: string, uri: string) => string;
  fileChangeJoiner: string;
  webSearch: (query: string) => string;
  toolLine: (status: string, what: string) => string;
  compactionLine: (status: string) => string;
  delegationHeader: (title: string, provider: string, model: string, status: string) => string;
  errorQuote: (error: string) => string;
  userInputHeading: (stamp: string) => string;
  deliveryFailed: string;
  deliveryUncertain: string;
  deliveryPending: string;
  statusQuote: (status: string) => string;
  questionWithHeader: (header: string, question: string) => string;
  secretSubmitted: string;
  notFilled: string;
  otherAnswer: (text: string) => string;
  answerLine: (title: string, answer: string) => string;
  statusCancelled: string;
  statusExpired: string;
  statusSkipped: string;
  statusPending: string;
  questionNumberFallback: (number: number) => string;
  replyPromptFallback: string;
  toolStatus: Readonly<Record<ToolItemStatus, string>>;
  compactionStatus: Readonly<Record<ContextCompactionStatus, string>>;
  taskStatus: Readonly<Record<TaskStatus, string>>;
  antigravityAuthExpired: string;
  antigravityAuthExpiredWithDetail: (detail: string) => string;
  openUiSourceSummary: string;
  legacyUiSourceSummary: string;
}

const EXPORT_STRINGS: Readonly<Record<ExportLocale, ExportStrings>> = {
  "zh-CN": {
    untitledSession: "新对话",
    noProject: "无项目",
    projectLine: (name) => `- 项目：${name}`,
    createdLine: (stamp) => `- 创建：${stamp}`,
    parentSessionLine: (title) => `- 父会话：${title}`,
    parentAgent: "父会话的 Agent",
    sessionAgent: (name) => `会话「${name}」的 Agent`,
    userSelf: "你",
    headingWithTime: (who, stamp) => `## ${who}（${stamp}）`,
    attachmentLine: (name, version) => `- 附件：${name} @${version}`,
    artifactDeliveryLine: (title, uri) => `- 交付产物：[${title}](${uri})`,
    fileChangeJoiner: "，",
    webSearch: (query) => `搜索：${query}`,
    toolLine: (status, what) => `- 工具（${status}）：${what}`,
    compactionLine: (status) => `- 上下文压缩（${status}）`,
    delegationHeader: (title, provider, model, status) => `> 委派「${title}」给 ${provider} ${model}：${status}`,
    errorQuote: (error) => `> 错误：${error}`,
    userInputHeading: (stamp) => `## 交互提问（${stamp}）`,
    deliveryFailed: "发送失败",
    deliveryUncertain: "投递未确认",
    deliveryPending: "发送中",
    statusQuote: (status) => `> 状态：${status}`,
    questionWithHeader: (header, question) => `${header}：${question}`,
    secretSubmitted: "已提交（已隐藏）",
    notFilled: "未填写",
    otherAnswer: (text) => `其他：${text}`,
    answerLine: (title, answer) => `- **${title}**：${answer}`,
    statusCancelled: "已撤回",
    statusExpired: "已失效",
    statusSkipped: "已跳过",
    statusPending: "待回答",
    questionNumberFallback: (number) => `问题 ${number}`,
    replyPromptFallback: "请输入回复",
    toolStatus: {
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      declined: "已拒绝",
      interrupted: "已中断",
    },
    compactionStatus: {
      running: "进行中",
      completed: "已完成",
      failed: "失败",
      interrupted: "已中断",
    },
    taskStatus: {
      pending_approval: "待审批",
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      interrupted: "已中断",
      cancelled: "已取消",
      denied: "已拒绝",
    },
    antigravityAuthExpired: "Antigravity 登录状态已失效，请在终端运行 agy login 重新登录",
    antigravityAuthExpiredWithDetail: (detail) =>
      `Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（${detail}）`,
    openUiSourceSummary: "OpenUI 源文",
    legacyUiSourceSummary: "旧版交互源文",
  },
  en: {
    untitledSession: "New Session",
    noProject: "No project",
    projectLine: (name) => `- Project: ${name}`,
    createdLine: (stamp) => `- Created: ${stamp}`,
    parentSessionLine: (title) => `- Parent session: ${title}`,
    parentAgent: "Parent Session Agent",
    sessionAgent: (name) => `Agent from Session “${name}”`,
    userSelf: "You",
    headingWithTime: (who, stamp) => `## ${who} (${stamp})`,
    attachmentLine: (name, version) => `- Attachment: ${name} @${version}`,
    artifactDeliveryLine: (title, uri) => `- Delivered artifact: [${title}](${uri})`,
    fileChangeJoiner: ", ",
    webSearch: (query) => `Search: ${query}`,
    toolLine: (status, what) => `- Tool (${status}): ${what}`,
    compactionLine: (status) => `- Context compaction (${status})`,
    delegationHeader: (title, provider, model, status) => `> Delegated "${title}" to ${provider} ${model}: ${status}`,
    errorQuote: (error) => `> Error: ${error}`,
    userInputHeading: (stamp) => `## Interactive Prompt (${stamp})`,
    deliveryFailed: "Delivery failed",
    deliveryUncertain: "Delivery unconfirmed",
    deliveryPending: "Sending",
    statusQuote: (status) => `> Status: ${status}`,
    questionWithHeader: (header, question) => `${header}: ${question}`,
    secretSubmitted: "Submitted (hidden)",
    notFilled: "Not answered",
    otherAnswer: (text) => `Other: ${text}`,
    answerLine: (title, answer) => `- **${title}**: ${answer}`,
    statusCancelled: "Cancelled",
    statusExpired: "Expired",
    statusSkipped: "Skipped",
    statusPending: "Pending",
    questionNumberFallback: (number) => `Question ${number}`,
    replyPromptFallback: "Please enter your reply",
    toolStatus: {
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      declined: "Declined",
      interrupted: "Interrupted",
    },
    compactionStatus: {
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      interrupted: "Interrupted",
    },
    taskStatus: {
      pending_approval: "Pending approval",
      running: "Running",
      completed: "Completed",
      failed: "Failed",
      interrupted: "Interrupted",
      cancelled: "Cancelled",
      denied: "Denied",
    },
    antigravityAuthExpired: "Antigravity sign-in expired. Run agy login in your terminal to sign in again.",
    antigravityAuthExpiredWithDetail: (detail) =>
      `Antigravity sign-in expired. Run agy login in your terminal to sign in again (${detail}).`,
    openUiSourceSummary: "OpenUI Source",
    legacyUiSourceSummary: "Legacy UI Source",
  },
};

function exportStrings(locale?: ExportLocale): ExportStrings {
  return locale === "en" ? EXPORT_STRINGS.en : EXPORT_STRINGS["zh-CN"];
}

function questionText(q: Pick<UserInputQuestion, "question" | "questionFallback">, s: ExportStrings): string {
  if (q.questionFallback?.kind === "question_number") return s.questionNumberFallback(q.questionFallback.number);
  if (q.questionFallback?.kind === "reply_prompt") return s.replyPromptFallback;
  return q.question;
}

function formatExportTaskError(error: string, provider: ProviderId, s: ExportStrings): string {
  if (provider !== "antigravity") return error;
  const parsed = parseHostTurnError(error);
  if (parsed?.code === HOST_TURN_ERROR_CODES.antigravityAuthExpired) {
    return parsed.detail ? s.antigravityAuthExpiredWithDetail(parsed.detail) : s.antigravityAuthExpired;
  }
  return error;
}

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
  /** Actual execution provider for a failed task (when follow-up switched the child's model away from `task.target`). */
  taskErrorProviders?: ReadonlyMap<string, ProviderId>;
  providerNames?: ReadonlyMap<ProviderId, string>;
  locale?: ExportLocale;
}

const time = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16);

function wrapMarkdownCodeFence(body: string, language: string): string {
  let maxRun = 2;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence}${language}\n${body}\n${fence}`;
}

/** Projected text is plain text. A leading fence here must not open a code block around later messages. */
function escapeProjectedFences(text: string): string {
  return text.replace(/^( {0,3})(?=`{3}|~{3})/gm, "$1\\");
}

function blockExportText(planned: PlannedStructuredContentBlock<ContentBlockEnvelope>, s: ExportStrings): string {
  const explicit = planned.block.fallbackText.trim();
  if (explicit !== "") return escapeProjectedFences(explicit);
  if (planned.kind === "legacy_ui_v1" || planned.kind === "legacy_ui_v1_over_budget") {
    const projected = projectLegacyUiSearchText(planned.block, {
      allowStaticFlowchart: planned.kind === "legacy_ui_v1",
    }).trim();
    if (projected !== "") return escapeProjectedFences(projected);
    const raw = formatLegacyUiRawSource(planned.block).trim();
    if (raw !== "") {
      return `[${planned.block.type} v${planned.block.version}]\n\n<details>\n<summary>${s.legacyUiSourceSummary}</summary>\n\n${wrapMarkdownCodeFence(raw, "json")}\n\n</details>`;
    }
    return `[${planned.block.type} v${planned.block.version}]`;
  }
  return "";
}

function formatAssistantExportText(text: string, s: ExportStrings, scan: MarkdownNativeUiScanResult | null): string {
  if (!scan) return text;
  // Chat messages end independently. In a combined Markdown document an unfinished fence
  // would also capture the source disclosure, appended blocks and subsequent replies.
  const tail = scan.segments.at(-1);
  let suffix = "";
  if (tail?.kind === "fence" && !tail.closed) {
    // The client scanner and CommonMark disagree on some HTML blocks. Only close a top-level
    // fence if it actually captures a following paragraph in the exported Markdown.
    const indent = tail.rawLines[0]?.match(/^[ ]*(?=[~`])/)?.[0];
    if (indent !== undefined && fromMarkdown(text + "\n\n.").children.at(-1)?.type === "code") {
      suffix = "\n" + indent + tail.fenceChar.repeat(tail.fenceLen);
    }
  }
  if (!scan.candidates.some((candidate) => candidate.kind === OPENUI_FENCE_LANGUAGE)) return text + suffix;
  const out: string[] = [];
  for (const seg of scan.segments) {
    if (seg.kind === "text") {
      out.push(seg.raw);
      continue;
    }
    const rawFence = seg.rawLines.join("\n") + (seg === tail ? suffix : "");
    const candidate = scan.candidateBySegment.get(seg);
    if (
      (seg.closed || (seg === tail && suffix !== "")) &&
      candidate?.kind === OPENUI_FENCE_LANGUAGE &&
      candidate.withinBudget &&
      candidate.openUiVersion?.kind === "supported"
    ) {
      const code = seg.body.join("\n");
      if (Buffer.byteLength(code, "utf8") <= UI_BLOCK_MAX_RAW_BYTES) {
        const readable = projectOpenUiInitialVisibleText(code).trim();
        if (readable !== "") {
          out.push(
            `${escapeProjectedFences(readable)}\n\n<details>\n<summary>${s.openUiSourceSummary}</summary>\n\n${rawFence}\n\n</details>`,
          );
          continue;
        }
      }
    }
    out.push(rawFence);
  }
  return out.join("\n");
}

/** A conversation as Markdown. */
export function renderConversation(r: ConversationRecord): string {
  const s = exportStrings(r.locale);
  const turns = new Map(r.turns.map((t) => [t.id, t]));
  const lines = [`# ${r.thread.title || s.untitledSession}`, ""];
  lines.push(s.projectLine(r.project?.name ?? s.noProject), s.createdLine(time(r.thread.createdAt)));
  if (r.parent) lines.push(s.parentSessionLine(r.parent.title || s.untitledSession));
  const entries: { ordinal: number; text: string }[] = [];
  for (const item of r.items) {
    const turn = turns.get(item.turnId);
    const model = turn ? `${providerName(turn.model.provider, r.providerNames)} ${turn.model.model}` : "";
    switch (item.kind) {
      case "user_message": {
        // The thread's own agent handing another model the floor (`invite_reply`): named by its model.
        const inviter = item.guest?.invitedBy === "agent" ? item.guest.inviter : null;
        const who =
          item.session?.kind === "incoming"
            ? s.sessionAgent(item.session.fromTitle || s.untitledSession)
            : inviter
              ? `${providerName(inviter.provider, r.providerNames)} ${inviter.model}`
              : item.origin === "agent"
                ? s.parentAgent
                : item.origin === "system"
                  ? "Suco"
                  : s.userSelf;
        const bodyText = item.inlineAssets?.length
          ? rewriteBoundAssetTargets(item.text, item.inlineAssets, formatAssetUri)
          : item.text;
        const files = item.resources.map((a) => s.attachmentLine(resourceName(a), resourceVersion(a))).join("\n");
        entries.push({
          ordinal: item.ordinal,
          text: `${s.headingWithTime(who, time(item.createdAt))}\n\n${bodyText}${files ? `\n\n${files}` : ""}`,
        });
        break;
      }
      case "assistant_message": {
        const bindings = assistantAssetBindings(item);
        const exportSource = bindings.length
          ? rewriteBoundAssetTargets(item.text, bindings, formatAssetUri)
          : item.text;
        const scan =
          exportSource.includes("```") || exportSource.includes("~~~")
            ? scanMarkdownWithNativeUiCandidates(exportSource)
            : null;
        const plannedBlocks = planStructuredContentBlocks(item.blocks, scan?.candidates.length ?? 0);
        const blockFallbacks = plannedBlocks.map((entry) => blockExportText(entry, s)).filter((t) => t !== "");
        const resourceLines = (item.resources ?? []).map(formatAssetUri);
        const hasBlocks = (item.blocks?.length ?? 0) > 0;
        if (exportSource.trim() || blockFallbacks.length > 0 || resourceLines.length > 0 || hasBlocks) {
          const parts: string[] = [];
          if (exportSource.trim()) parts.push(formatAssistantExportText(exportSource, s, scan));
          parts.push(...blockFallbacks, ...resourceLines);
          if (parts.length === 0 && hasBlocks) {
            parts.push((item.blocks ?? []).map((b) => `[${b.type} v${b.version}]`).join("\n\n"));
          }
          entries.push({
            ordinal: item.ordinal,
            text: `## ${model}\n\n${parts.join("\n\n")}`,
          });
        }
        break;
      }
      case "artifact_delivery": {
        const ref = item.resources[0];
        entries.push({
          ordinal: item.ordinal,
          text: s.artifactDeliveryLine(ref.title, formatAssetUri(ref)),
        });
        break;
      }
      case "tool_call": {
        const tool = item.tool;
        const what =
          tool.kind === "command"
            ? `\`${tool.command}\``
            : tool.kind === "file_change"
              ? tool.changes.map((c) => `${c.change} \`${c.path}\``).join(s.fileChangeJoiner)
              : tool.kind === "mcp"
                ? `${tool.server}.${tool.tool}`
                : tool.kind === "web_search"
                  ? s.webSearch(tool.query)
                  : tool.name;
        entries.push({
          ordinal: item.ordinal,
          text: [
            s.toolLine(s.toolStatus[item.status] ?? item.status, what),
            ...(item.resources ?? []).map((a) => s.attachmentLine(a.title, a.revisionId)),
          ].join("\n"),
        });
        break;
      }
      case "context_compaction": {
        entries.push({
          ordinal: item.ordinal,
          text: s.compactionLine(s.compactionStatus[item.status] ?? item.status),
        });
        break;
      }
      default:
        break;
    }
  }
  for (const req of r.requests ?? []) {
    if (req.request.kind !== "user_input") continue;
    const rendered = renderUserInputRequest(req, s);
    if (rendered) entries.push({ ordinal: req.ordinal, text: rendered });
  }
  for (const task of r.tasks) {
    const errorProvider = r.taskErrorProviders?.get(task.id) ?? task.target.provider;
    const quote = [
      s.delegationHeader(
        task.title,
        providerName(task.target.provider, r.providerNames),
        task.target.model,
        s.taskStatus[task.status] ?? task.status,
      ),
      ...(task.resources ?? []).map((ref) => "> " + formatAssetUri(ref)),
      ...(task.summary ? task.summary.split("\n").map((l) => `> ${l}`) : []),
      ...(task.error
        ? formatExportTaskError(task.error, errorProvider, s)
            .split(/\r?\n/)
            .map((line, index) => (index === 0 ? s.errorQuote(line) : `> ${line}`))
        : []),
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

function renderUserInputRequest(record: RuntimeRequestRecord, s: ExportStrings): string | null {
  if (record.request.kind !== "user_input") return null;
  const heading = s.userInputHeading(time(record.createdAt));
  const lines: string[] = [heading, ""];
  if (record.request.promptMessage) {
    lines.push(record.request.promptMessage, "");
  }
  const deliveryNote =
    record.status === "answered" && record.deliveryStatus === "failed"
      ? s.deliveryFailed
      : record.status === "answered" && record.deliveryStatus === "uncertain"
        ? s.deliveryUncertain
        : record.status === "answered" && record.deliveryStatus === "pending"
          ? s.deliveryPending
          : null;
  const submitted =
    record.status === "answered" && record.answer?.kind === "user_input" && record.answer.action === "submit";
  if (submitted && record.answer?.kind === "user_input") {
    if (deliveryNote) lines.push(s.statusQuote(deliveryNote), "");
    const answers = record.answer.answers;
    for (const q of record.request.questions) {
      const qText = questionText(q, s);
      const title = q.header ? s.questionWithHeader(q.header, qText) : qText;
      const entry = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
      let answerText: string;
      if (q.isSecret) {
        const provided =
          entry !== undefined &&
          (entry.redacted === true || entry.optionIds.length > 0 || (entry.text !== null && entry.text.trim() !== ""));
        answerText = provided ? s.secretSubmitted : s.notFilled;
      } else {
        const labels = (entry?.optionIds ?? []).map((id) => q.options.find((o) => o.id === id)?.label ?? id);
        const parts = [...labels];
        const freeText = entry?.text?.trim() ?? "";
        if (freeText) parts.push(q.mode === "text" ? freeText : s.otherAnswer(freeText));
        answerText = parts.length > 0 ? parts.join(" · ") : s.notFilled;
      }
      lines.push(s.answerLine(title, answerText));
    }
    return lines.join("\n");
  }
  const statusLabel =
    record.status === "cancelled"
      ? s.statusCancelled
      : record.status === "expired"
        ? s.statusExpired
        : record.status === "answered"
          ? (deliveryNote ?? s.statusSkipped)
          : s.statusPending;
  for (const q of record.request.questions) {
    const qText = questionText(q, s);
    const title = q.header ? s.questionWithHeader(q.header, qText) : qText;
    lines.push(`- ${title}`);
  }
  lines.push("", s.statusQuote(statusLabel));
  return lines.join("\n");
}

const unsafe = (text: string) => text.replace(/[/\\:*?"<>|]/g, "_").replace(/\p{Cc}/gu, "_");

/** A name safe on every file system: the title, short, then the whole id (unique: titles repeat, id prefixes too). */
export function fileName(thread: Thread, locale?: ExportLocale): string {
  const fallback = exportStrings(locale).untitledSession;
  const title = cutText(unsafe(thread.title || fallback), 60).trim();
  return `${title || fallback}-${unsafe(thread.id)}.md`;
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
  locale?: ExportLocale,
): Promise<{ folder: string; files: number }> {
  const folder = await newFolder(directory, now, authorize);
  const threads = read.threads();
  const byId = new Map(threads.map((t) => [t.id, t]));
  for (const thread of threads) {
    const { items, requests, turns } = allItems(read, thread.id);
    const refs = items.flatMap((item) => [
      ...("resources" in item ? (item.resources ?? []) : []),
      ...(item.kind === "user_message" && item.inlineAssets ? item.inlineAssets.map((b) => b.ref) : []),
    ]);
    const tasks = read.tasksRequestedBy(thread.id);
    refs.push(...tasks.flatMap((task) => task.resources ?? []));
    if (refs.length && !resources) throw new Error("resource store unavailable for export");
    const release = resources?.lease(refs);
    try {
      resources?.validate(items);
      for (const task of tasks) for (const ref of task.resources ?? []) resources?.read(ref);
      const taskErrorProviders = new Map<string, ProviderId>();
      for (const task of tasks) {
        if (!task.error) continue;
        const resolved =
          (task.resultTurnId ? read.turn(task.resultTurnId)?.model.provider : undefined) ??
          byId.get(task.childThreadId)?.model.provider;
        if (resolved) taskErrorProviders.set(task.id, resolved);
      }
      const text = renderConversation({
        thread,
        project: thread.projectId ? read.project(thread.projectId) : undefined,
        parent: thread.parentThreadId ? byId.get(thread.parentThreadId) : undefined,
        turns,
        items,
        requests,
        tasks,
        taskErrorProviders,
        providerNames,
        locale,
      });
      await writeNew(folder, fileName(thread, locale), text, authorize);
    } finally {
      release?.();
    }
  }
  return { folder, files: threads.length };
}

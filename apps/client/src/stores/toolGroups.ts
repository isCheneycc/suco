// The agent's work between what it says, folded: finished tool calls in a row of one turn, with the
// reasoning between them, show as one line that says what they did ("运行了 3 条命令，读取了 2 个文件"), opened to the
// calls themselves. Suco writes that line from the calls' kinds, in the app's language; the model only chooses the
// calls. A call still running, one that showed an image, a request waiting on the user, the reasoning before the first
// call and after the last one, and anything the agent says stay out of it, where they are. Pure (no NSH imports) so
// node:test can cover it.
import type { Item, ToolCall, ToolStatus } from "@suco/protocol/client";
import { type ConversationRow, type ToolOutcome, toolRunning } from "./conversation.ts";
import { isNativeAgentTool, type ToolActivity, toolActivity } from "./toolDisplay.ts";
import { tr, trPlural } from "./i18n.ts";

type ItemRow = Extract<ConversationRow, { kind: "item" }>;
type ToolRow = ItemRow & { item: Extract<Item, { kind: "tool_call" }> };

const isCall = (row: ItemRow): row is ToolRow => row.item.kind === "tool_call";

/** A row that can go into a fold: a finished non-agent tool call with no image to show, or reasoning. */
function foldable(row: ConversationRow): row is ItemRow {
  if (row.kind !== "item" || row.standalone) return false;
  const item = row.item;
  if (item.kind === "reasoning") return true;
  return (
    item.kind === "tool_call" &&
    !toolRunning(item, row.approval) &&
    !item.resources?.length &&
    !isNativeAgentTool(item.tool)
  );
}

/**
 * How a finished call ended: its own status, or, turned down (or let lapse, withdrawn) before the tool said so, how
 * its approval did.
 */
export function callStatus(row: ToolRow): ToolStatus | "running" {
  const { item, approval } = row;
  if (item.status !== "running") return item.status;
  if (!approval || approval.status === "pending") return "running";
  if (approval.status !== "answered") return "interrupted";
  return approval.answer?.kind === "approve" ? "running" : "declined";
}

/**
 * Whether a call counts in the line: it ran (done, failed or stopped part way). One asked about and never allowed
 * (turned down, let lapse or withdrawn, a Host restart while it waited) did not, whatever it ended as; a file change
 * counts only once it is done (one that failed changed nothing).
 */
export function toolCallCounts(row: ToolRow): boolean {
  const { approval } = row;
  if (approval && !(approval.status === "answered" && approval.answer?.kind === "approve")) return false;
  const status = callStatus(row);
  if (row.item.tool.kind === "file_change") return status === "completed";
  return status !== "declined" && status !== "running";
}

/**
 * `rows` with each run of foldable rows of one turn holding two or more counted calls as one `tools` row, from its
 * first call to its last (leading and trailing reasoning stay out), keyed as its first call so the list keeps the row
 * in place as the run grows while work is in progress. Settled episodes flatten all steps into one single-level list.
 */
export function groupTools(rows: readonly ConversationRow[]): ConversationRow[] {
  const out: ConversationRow[] = [];
  let run: ItemRow[] = [];
  const flush = () => {
    const first = run.findIndex(isCall);
    const last = run.findLastIndex(isCall);
    const folded = first < 0 ? [] : run.slice(first, last + 1);
    const calls = folded.filter(isCall);
    const counted = calls.filter(toolCallCounts);
    if (counted.length >= 2) {
      out.push(...run.slice(0, first));
      out.push({
        kind: "tools",
        key: folded[0]!.key,
        rows: folded,
        summary: toolsSummary(counted.map((row) => row.item.tool)),
        outcomes: toolsOutcome(calls),
      });
      out.push(...run.slice(last + 1));
    } else out.push(...run);
    run = [];
  };
  for (const row of rows) {
    if (foldable(row) && (run.length === 0 || run[0]!.item.turnId === row.item.turnId)) {
      run.push(row);
      continue;
    }
    flush();
    if (foldable(row)) run.push(row);
    else out.push(row);
  }
  flush();
  return out;
}

/**
 * Crisp provider-agnostic short title for a set of counted tool calls (all <= 10 chars, zero raw tool/MCP names):
 * - delegations only: `K 个委派`
 * - local tools + delegations: `M 步操作，K 个委派`
 * - single local activity kind: `搜索网页` / `访问网页` / `读取文件` / `查找代码` / `修改文件` / `运行命令` /
 *   `查看图片` / `生成图片` / `加载技能` / `调用工具`
 * - mixed local activity kinds: `N 步操作`
 */
export function toolsSummary(tools: readonly ToolCall[], additionalSteps = 0): string {
  if (tools.length === 0) return "";
  let delegates = 0;
  const locals: ToolActivity[] = [];
  for (const tool of tools) {
    const activity = toolActivity(tool);
    if (activity.kind === "delegate") delegates += 1;
    else locals.push(activity);
  }
  const localCount = locals.length + additionalSteps;
  if (localCount === 0) {
    return trPlural("tools.summary.delegationsOnly.one", "tools.summary.delegationsOnly.other", delegates);
  }
  if (delegates > 0) {
    return tr("tools.summary.stepsAndDelegations", {
      steps: trPlural("tools.summary.stepsOnly.one", "tools.summary.stepsOnly.other", localCount),
      delegates: trPlural("tools.summary.delegationsOnly.one", "tools.summary.delegationsOnly.other", delegates),
    });
  }

  const kinds = new Set(locals.map((a) => a.kind));
  if (additionalSteps > 0 || kinds.size > 1)
    return trPlural("tools.summary.stepsOnly.one", "tools.summary.stepsOnly.other", localCount);

  const onlyKind = locals[0]!.kind;
  if (onlyKind === "web") {
    const fetchLabel = tr("tools.activity.webFetch");
    return locals.every((a) => a.settledLabel === fetchLabel) ? fetchLabel : tr("tools.activity.web");
  }
  if (onlyKind === "image") {
    const genLabel = tr("tools.activity.imageGen");
    return locals.every((a) => a.settledLabel === genLabel) ? genLabel : tr("tools.activity.imageView");
  }
  if (onlyKind === "subagent") {
    const first = locals[0]!.settledLabel;
    return locals.every((a) => a.settledLabel === first) ? first : tr("tools.activity.subagentCollab");
  }
  return locals[0]!.settledLabel;
}

/** How many calls were turned down or cut off: what the fold's line says beside its summary (tool failures stay inside expanded rows). */
export function toolsOutcome(calls: readonly ToolRow[]): ToolOutcome[] {
  const order: ToolOutcome["status"][] = ["declined", "interrupted"];
  const statuses = calls.map(callStatus);
  return order.map((status) => ({ status, n: statuses.filter((s) => s === status).length })).filter((o) => o.n > 0);
}

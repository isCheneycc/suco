import { type CommandAction, cutText, ITEM_TEXT_MAX_LENGTH, type ToolCall } from "@suco/protocol";
import {
  clipCodePoints,
  COMMAND_TITLE_LIMIT,
  type ReadOnlyCommandAction,
  TOOL_INPUT_LIMIT,
} from "../harnesses/contract.ts";

/** Preserves unwrapped commands up to 64 KiB so pending tool approvals match completed tool items. */
const COMMAND_TEXT_LIMIT = 64 * 1024;
/** Request reason/message/url and `web_search.query` text cap. */
export const REQUEST_TEXT_LIMIT = 64 * 1024;
export const NAME_LIMIT = 1024;
const PATH_LIMIT = 4096;
/** Unicode code point cap for `other.title` display metadata. */
const OTHER_TITLE_LIMIT = 512;
const COMMAND_ACTIONS_KEPT = 32;
/** Serialized JSON byte cap for a command's entire `actions` array. */
const COMMAND_ACTIONS_BYTES = 16 * 1024;
/** Unicode code point cap for `action.search.query`. */
const COMMAND_ACTION_SEARCH_QUERY_LIMIT = 512;
const FILE_CHANGES_KEPT = 500;
/** Encoded size of a stored file list's entries (the array syntax and any "… N more" sentinel come on top). */
const FILE_LIST_BYTES = 512 * 1024;
const OMITTED_FILE_CHANGES_RE = /^… \d+ more$/;

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "null");

function isTextWithinLimit(text: string, limit: number): boolean {
  return text.length <= limit && jsonBytes(text) <= 2 * limit;
}

/**
 * At most `limit` characters and about 2 × `limit` bytes once JSON-encoded (plus the cut marker): escaping can
 * make a character take 6 bytes on the wire, and every stored field must keep its event within one frame.
 */
export function capText(text: string, limit = ITEM_TEXT_MAX_LENGTH): string {
  const maxBytes = 2 * limit;
  if (isTextWithinLimit(text, limit)) return text;
  let cut = Math.min(text.length, limit);
  while (cut > 0 && jsonBytes(text.slice(0, cut)) > maxBytes) cut = Math.floor(cut * 0.75);
  return `${cutText(text, cut)}\n…[truncated]`;
}

/** Keeps stored tool inputs bounded: values whose JSON exceeds `TOOL_INPUT_LIMIT` degrade to a surrogate-safe preview. */
function capInput(input: unknown): unknown {
  const json = JSON.stringify(input) ?? "null";
  return json.length > TOOL_INPUT_LIMIT ? { truncated: true, preview: cutText(json, TOOL_INPUT_LIMIT) } : input;
}

export function isOmittedFileChangeMarker(path: string): boolean {
  return OMITTED_FILE_CHANGES_RE.test(path);
}

export function hasOmittedFileChanges(changes: readonly { path: string }[]): boolean {
  return changes.some((c) => isOmittedFileChangeMarker(c.path));
}

/**
 * Validates and bounds derived `command.actions` metadata at the Host write boundary.
 * Enforces pure read-only actions (degrading any `unknown` or mixed array wholly), rejects oversize paths/names
 * rather than fabricating truncated identities, clips `search.query`, and caps count and serialized JSON bytes.
 */
function prepareCommandActions(rawActions: readonly CommandAction[] | undefined): ReadOnlyCommandAction[] | undefined {
  if (!rawActions || rawActions.length === 0 || rawActions.length > COMMAND_ACTIONS_KEPT) return undefined;
  const out: ReadOnlyCommandAction[] = [];
  for (const action of rawActions) {
    switch (action.type) {
      case "read":
        if (!isTextWithinLimit(action.name, NAME_LIMIT) || !isTextWithinLimit(action.path, PATH_LIMIT)) {
          return undefined;
        }
        out.push({ type: "read", name: action.name, path: action.path });
        break;
      case "list":
        if (action.path !== null && !isTextWithinLimit(action.path, PATH_LIMIT)) return undefined;
        out.push({ type: "list", path: action.path });
        break;
      case "search":
        if (action.path !== null && !isTextWithinLimit(action.path, PATH_LIMIT)) return undefined;
        out.push({
          type: "search",
          query: action.query === null ? null : clipCodePoints(action.query, COMMAND_ACTION_SEARCH_QUERY_LIMIT),
          path: action.path,
        });
        break;
      case "unknown":
        return undefined;
      default: {
        const unhandled: never = action;
        void unhandled;
        return undefined;
      }
    }
  }
  if (jsonBytes(out) > COMMAND_ACTIONS_BYTES) return undefined;
  return out;
}

/**
 * Bounds a `file_change` list without ever fabricating truncated path strings.
 * Paths that exceed `PATH_LIMIT` (or push the list over `FILE_CHANGES_KEPT` / `FILE_LIST_BYTES`) stop collection
 * and append the explicit `… N more` incomplete sentinel instead.
 */
function prepareFileChanges(
  rawChanges: Extract<ToolCall, { kind: "file_change" }>["changes"],
): Extract<ToolCall, { kind: "file_change" }>["changes"] {
  const changes: Extract<ToolCall, { kind: "file_change" }>["changes"] = [];
  let bytes = 0;
  for (const change of rawChanges) {
    if (changes.length >= FILE_CHANGES_KEPT) break;
    if (!isTextWithinLimit(change.path, PATH_LIMIT)) break;
    const nextBytes = bytes + jsonBytes(change);
    if (nextBytes > FILE_LIST_BYTES) break;
    bytes = nextBytes;
    changes.push(change);
  }
  const more = rawChanges.length - changes.length;
  if (more > 0) changes.push({ path: `… ${more} more`, change: "modify" });
  return changes;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled ToolCall kind: ${String((value as { kind?: unknown })?.kind ?? value)}`);
}

export function prepareTool(tool: ToolCall): ToolCall {
  switch (tool.kind) {
    case "command": {
      const { actions: rawActions, title: rawTitle, ...rest } = tool;
      const actions = prepareCommandActions(rawActions);
      return {
        ...rest,
        command: capText(tool.command, COMMAND_TEXT_LIMIT),
        cwd: tool.cwd ? capText(tool.cwd, PATH_LIMIT) : tool.cwd,
        ...(rawTitle !== undefined ? { title: clipCodePoints(rawTitle, COMMAND_TITLE_LIMIT) } : {}),
        ...(actions ? { actions } : {}),
      };
    }
    case "file_change":
      return { ...tool, changes: prepareFileChanges(tool.changes) };
    case "mcp":
      return {
        ...tool,
        server: capText(tool.server, NAME_LIMIT),
        tool: capText(tool.tool, NAME_LIMIT),
        input: capInput(tool.input),
      };
    case "web_search":
      return { ...tool, query: capText(tool.query, REQUEST_TEXT_LIMIT) };
    case "other": {
      const { title: rawTitle, ...rest } = tool;
      return {
        ...rest,
        name: capText(tool.name, NAME_LIMIT),
        input: capInput(tool.input),
        ...(rawTitle !== undefined ? { title: clipCodePoints(rawTitle, OTHER_TITLE_LIMIT) } : {}),
      };
    }
    default:
      return assertNever(tool);
  }
}

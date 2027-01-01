import { fromMarkdown } from "mdast-util-from-markdown";
import {
  ASSET_BINDINGS_MAX,
  FailedAssetReason,
  formatAssetUri,
  parseAssetLocator,
  type FailedAssetBinding,
  type InlineAssetBinding,
  type ResourceRef,
} from "@suco/protocol";
import type { AssetResolutionPipeline } from "../resources/assets.ts";

const CANDIDATE_LIMIT = 64;
const FAILED_ASSET_REASONS: ReadonlySet<string> = new Set(FailedAssetReason.options);

type Destination = { url: string; start: number; end: number };
export type MarkdownTargetMeta = { embedded: boolean; interactive: boolean };

function isFailedAssetReason(reason: string): reason is FailedAssetReason {
  return FAILED_ASSET_REASONS.has(reason);
}

/** Pairs parallel `assetTargets` and `resources` arrays from an assistant message into `InlineAssetBinding`s. */
export function assistantAssetBindings(item: {
  resources?: readonly ResourceRef[];
  assetTargets?: readonly string[];
}): InlineAssetBinding[] {
  const { resources, assetTargets } = item;
  if (!resources?.length || !assetTargets?.length) return [];
  const bindings: InlineAssetBinding[] = [];
  const len = Math.min(assetTargets.length, resources.length);
  for (let i = 0; i < len; i++) {
    const target = assetTargets[i];
    const ref = resources[i];
    if (target && ref) bindings.push({ target, ref });
  }
  return bindings;
}

export interface FailedAssetCollector {
  readonly items: FailedAssetBinding[];
  readonly truncated: boolean;
  add(target: string, reason: FailedAssetReason): void;
}

/** Deduplicated collector for failed inline asset bindings capped at `ASSET_BINDINGS_MAX`. */
export function createFailedAssetCollector(initial?: readonly FailedAssetBinding[]): FailedAssetCollector {
  const items: FailedAssetBinding[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const add = (target: string, reason: FailedAssetReason) => {
    if (seen.has(target)) return;
    if (items.length < ASSET_BINDINGS_MAX) {
      seen.add(target);
      items.push({ target, reason });
    } else {
      truncated = true;
    }
  };
  for (const entry of initial ?? []) {
    add(entry.target, entry.reason);
  }
  return {
    items,
    get truncated() {
      return truncated;
    },
    add,
  };
}

/**
 * Rewrites Markdown destinations in `text` for bound targets (preserving original prose outside
 * target destinations, never mutating code blocks/spans or unbound links).
 */
export function rewriteBoundAssetTargets(
  text: string,
  bindings: readonly InlineAssetBinding[],
  format: (ref: ResourceRef) => string = formatAssetUri,
  shouldRewrite?: (target: string, ref: ResourceRef, formatted: string) => boolean,
): string {
  if (!bindings.length) return text;
  const replacements = new Map<string, string>();
  for (const { target, ref } of bindings) {
    const formatted = format(ref);
    if (formatted === target) continue;
    if (shouldRewrite && !shouldRewrite(target, ref, formatted)) continue;
    replacements.set(target, formatted);
  }
  if (!replacements.size) return text;
  const edits: Destination[] = [];
  markdownTargets(text, ({ url, start, end }) => {
    const next = replacements.get(url);
    if (!next) return;
    const offset = text.indexOf(url, start);
    if (offset >= start && offset + url.length <= end) {
      edits.push({ url: next, start: offset, end: offset + url.length });
    }
  });
  if (!edits.length) return text;
  let result = text;
  let lastStart = Number.POSITIVE_INFINITY;
  for (const { url, start, end } of edits.toSorted((a, b) => b.start - a.start || b.end - a.end)) {
    if (end > lastStart) continue;
    result = result.slice(0, start) + url + result.slice(end);
    lastStart = start;
  }
  return result;
}

/**
 * Rewrites bound host-path, short-handle, or non-canonical artifact destinations in a derived summary
 * while leaving the stored `item.text` immutable.
 */
export function summaryWithAssetUris(
  message: { text: string; resources?: ResourceRef[]; assetTargets?: string[] },
  format: (ref: ResourceRef) => string = formatAssetUri,
) {
  return rewriteBoundAssetTargets(message.text, assistantAssetBindings(message), format, (target, _ref, formatted) => {
    const kind = parseAssetLocator(target).kind;
    if (kind === "host_path_candidate") return true;
    if (kind === "suco_ref" || kind === "suco_artifact") return formatted !== target;
    return false;
  });
}

export function markdownTargets(
  text: string,
  onDestination?: (target: Destination) => void,
): Map<string, MarkdownTargetMeta> {
  const urls = new Map<string, MarkdownTargetMeta>();
  const add = (url: string, embedded: boolean, interactive: boolean) => {
    const prev = urls.get(url);
    urls.set(url, {
      embedded: embedded || prev?.embedded === true,
      interactive: interactive || prev?.interactive === true,
    });
  };
  if (!text.includes("[") && !text.includes("suco://")) return urls;
  const root = fromMarkdown(text);
  const defs = new Map<string, string>();
  type MdNode = {
    type: string;
    children?: readonly MdNode[];
    identifier?: string;
    url?: string;
    value?: string;
    position?: { start: { offset?: number }; end: { offset?: number } };
  };
  function hasImageChild(node: MdNode): boolean {
    for (const child of node.children ?? []) {
      if (child.type === "image" || child.type === "imageReference" || hasImageChild(child)) return true;
    }
    return false;
  }
  function visit(node: MdNode, collect: boolean, standalone = false, inInteractive = false) {
    const isInteractiveNode =
      node.type === "link" || node.type === "linkReference" || node.type === "image" || node.type === "imageReference";
    if (!collect && node.type === "definition" && node.identifier && node.url && !defs.has(node.identifier))
      defs.set(node.identifier, node.url);
    if (collect) {
      if (onDestination && node.url && node.position) {
        const start = node.children?.at(-1)?.position?.end.offset ?? node.position.start.offset;
        const end = node.position.end.offset;
        if (start !== undefined && end !== undefined) {
          const marker = node.type === "definition" ? "]:" : "](";
          const index = text.indexOf(marker, start);
          if (index >= start && index < end) {
            onDestination({ url: node.url, start: index + 2, end });
          } else if (
            node.type === "link" &&
            node.position.start.offset !== undefined &&
            text[node.position.start.offset] === "<" &&
            text[end - 1] === ">"
          ) {
            // Markdown autolink (`<suco://...>`) has no `](` marker; destination spans inside `<...>`.
            onDestination({ url: node.url, start: node.position.start.offset + 1, end: end - 1 });
          }
        }
      }
      if ((node.type === "image" || node.type === "link") && node.url) {
        // In assistant replies, links wrapping an image (`[![alt](img)](target)`) stay native links whose `pressLink`
        // ignores `suco:` URIs; keep them bound for GC without counting them as interactive delivery entries (R2-M3).
        const wrapsImage = node.type === "link" && hasImageChild(node);
        add(node.url, !wrapsImage && (node.type === "image" || standalone), !wrapsImage);
      }
      if ((node.type === "imageReference" || node.type === "linkReference") && node.identifier) {
        const url = defs.get(node.identifier);
        const wrapsImage = node.type === "linkReference" && hasImageChild(node);
        if (url) add(url, !wrapsImage && (node.type === "imageReference" || standalone), !wrapsImage);
      }
      if (node.type === "text" && node.value && !inInteractive) {
        const base = node.position?.start.offset;
        for (const match of node.value.matchAll(/suco:\/\/[^\s<>()[\]`]+/g)) {
          add(match[0], false, false);
          if (onDestination && base !== undefined && match.index !== undefined) {
            onDestination({ url: match[0], start: base + match.index, end: base + match.index + match[0].length });
          }
        }
      }
    }
    const nextInInteractive = inInteractive || isInteractiveNode;
    for (const child of node.children ?? [])
      visit(child, collect, node.type === "paragraph" && node.children?.length === 1, nextInInteractive);
  }
  visit(root, false);
  visit(root, true);
  return urls;
}

export function recordAssets(
  port: AssetResolutionPipeline,
  threadId: string,
  turnId: string,
  text: string,
  onError?: (error: unknown) => void,
): {
  resources?: ResourceRef[];
  assetTargets?: string[];
  embeddedAssets?: number[];
  presentedAssets?: number[];
  failedAssets?: FailedAssetBinding[];
  assetBindingTruncated?: true;
} {
  const resources: ResourceRef[] = [];
  const assetTargets: string[] = [];
  const embeddedAssets: number[] = [];
  const presentedAssets: number[] = [];
  const failures = createFailedAssetCollector();
  let count = 0;
  let truncated = false;
  for (const [raw, meta] of markdownTargets(text)) {
    if (raw.length > 8192 || /^https?:/i.test(raw)) continue;
    if (count >= CANDIDATE_LIMIT || resources.length >= ASSET_BINDINGS_MAX) {
      truncated = true;
      break;
    }
    count++;
    const result = port.resolve(raw, {
      threadId,
      turnId,
      record: true,
      purpose: "render",
      ...(onError ? { onError } : {}),
    });
    if (result.kind === "error") {
      if (raw.startsWith("suco://") && isFailedAssetReason(result.reason)) {
        failures.add(raw, result.reason);
      }
      continue;
    }
    if (result.kind !== "resolved" || result.revision) continue;
    const index = resources.length;
    if (meta.embedded && result.mime.startsWith("image/")) embeddedAssets.push(index);
    if (meta.interactive) presentedAssets.push(index);
    resources.push(result.ref);
    assetTargets.push(raw);
  }
  const assetBindingTruncated = truncated || failures.truncated;
  return {
    ...(resources.length ? { resources, assetTargets, embeddedAssets, presentedAssets } : {}),
    ...(failures.items.length ? { failedAssets: failures.items } : {}),
    ...(assetBindingTruncated ? { assetBindingTruncated: true as const } : {}),
  };
}

export interface InlineAssetResolution {
  inlineAssets?: InlineAssetBinding[];
  failedAssets?: FailedAssetBinding[];
  assetBindingTruncated?: true;
}

/**
 * Freezes authorized `suco://ref/...` and `suco://...` inline references inside a user or incoming
 * message before persistence/queueing, keeping them strictly separate from `resources` attachments.
 */
export function recordInlineAssets(
  port: AssetResolutionPipeline,
  threadId: string,
  turnId: string | undefined,
  text: string,
  onError?: (error: unknown) => void,
  filter?: (ref: ResourceRef) => boolean,
): InlineAssetResolution {
  const inlineAssets: InlineAssetBinding[] = [];
  const failures = createFailedAssetCollector();
  let count = 0;
  let truncated = false;
  for (const [raw, meta] of markdownTargets(text)) {
    if (!raw.startsWith("suco://") || raw.length > 8192) continue;
    if (count >= CANDIDATE_LIMIT || inlineAssets.length >= ASSET_BINDINGS_MAX) {
      truncated = true;
      break;
    }
    count++;
    const result = port.resolve(raw, {
      threadId,
      ...(turnId ? { turnId } : {}),
      record: true,
      purpose: "render",
      ...(onError ? { onError } : {}),
    });
    if (result.kind === "error") {
      if (isFailedAssetReason(result.reason)) {
        failures.add(raw, result.reason);
      }
      continue;
    }
    if (result.kind !== "resolved" || result.revision) continue;
    if (filter && !filter(result.ref)) {
      failures.add(raw, "outside_scope");
      continue;
    }
    inlineAssets.push({ target: raw, ref: result.ref, interactive: meta.interactive });
  }
  const assetBindingTruncated = truncated || failures.truncated;
  return {
    ...(inlineAssets.length ? { inlineAssets } : {}),
    ...(failures.items.length ? { failedAssets: failures.items } : {}),
    ...(assetBindingTruncated ? { assetBindingTruncated: true as const } : {}),
  };
}

export interface EditedInlineAssetResolution {
  inlineAssets: InlineAssetBinding[];
  failedAssets: FailedAssetBinding[];
  assetBindingTruncated: boolean;
}

/**
 * Incrementally updates closed inline asset bindings when editing a queued user message:
 * - Previously bound targets still present in `nextText` are retained with updated `interactive` flags.
 * - Previously failed or already-present unbound targets stay failed/unbound and are never re-resolved
 *   (preventing time-travel resurrection when editing unrelated words).
 * - Only genuinely new `suco://...` targets added by the edit are resolved under current thread authorization.
 */
export function updateInlineAssetsForEdit(
  port: AssetResolutionPipeline,
  threadId: string,
  entry: {
    text: string;
    inlineAssets?: readonly InlineAssetBinding[];
    failedAssets?: readonly FailedAssetBinding[];
    assetBindingTruncated?: true;
  },
  nextText: string,
  onError?: (error: unknown) => void,
): EditedInlineAssetResolution {
  const prevTargets = markdownTargets(entry.text);
  const prevBound = new Map<string, ResourceRef>();
  for (const binding of entry.inlineAssets ?? []) {
    if (!prevBound.has(binding.target)) prevBound.set(binding.target, binding.ref);
  }
  const prevFailed = new Map<string, FailedAssetReason>();
  for (const failure of entry.failedAssets ?? []) {
    if (!prevFailed.has(failure.target)) prevFailed.set(failure.target, failure.reason);
  }

  const inlineAssets: InlineAssetBinding[] = [];
  const failures = createFailedAssetCollector();
  let count = 0;
  let truncated = false;

  for (const [raw, meta] of markdownTargets(nextText)) {
    if (!raw.startsWith("suco://") || raw.length > 8192) continue;
    if (count >= CANDIDATE_LIMIT || inlineAssets.length >= ASSET_BINDINGS_MAX) {
      truncated = true;
      break;
    }
    count++;

    const retainedRef = prevBound.get(raw);
    if (retainedRef) {
      inlineAssets.push({ target: raw, ref: retainedRef, interactive: meta.interactive });
      continue;
    }

    const retainedFailure = prevFailed.get(raw);
    if (retainedFailure) {
      failures.add(raw, retainedFailure);
      continue;
    }

    if (prevTargets.has(raw)) {
      if (entry.assetBindingTruncated) truncated = true;
      continue;
    }

    const result = port.resolve(raw, {
      threadId,
      record: true,
      purpose: "render",
      ...(onError ? { onError } : {}),
    });
    if (result.kind === "error") {
      if (isFailedAssetReason(result.reason)) {
        failures.add(raw, result.reason);
      }
      continue;
    }
    if (result.kind !== "resolved" || result.revision) continue;
    inlineAssets.push({ target: raw, ref: result.ref, interactive: meta.interactive });
  }

  return {
    inlineAssets,
    failedAssets: failures.items,
    assetBindingTruncated: truncated || failures.truncated,
  };
}

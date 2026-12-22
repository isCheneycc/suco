import { fromMarkdown } from "mdast-util-from-markdown";
import { formatAssetUri, parseAssetLocator, type ResourceRef } from "@suco/protocol";
import type { AssetResolutionPipeline } from "../resources/assets.ts";

type Destination = { url: string; start: number; end: number };
// The summary can outlive the child. Keep the original reply unchanged, and
// replace only recorded host-path link destinations in the derived summary.
export function summaryWithAssetUris(message: { text: string; resources?: ResourceRef[]; assetTargets?: string[] }) {
  const { text, resources, assetTargets } = message;
  const replacements = new Map<string, string>();
  for (const [i, raw] of (assetTargets ?? []).entries()) {
    const ref = resources?.[i];
    if (!ref) continue;
    const kind = parseAssetLocator(raw).kind;
    if (kind === "host_path_candidate") {
      replacements.set(raw, formatAssetUri(ref));
    } else if (kind === "suco_artifact") {
      const canonical = formatAssetUri(ref);
      if (canonical !== raw) replacements.set(raw, canonical);
    }
  }
  if (!replacements.size) return text;
  const edits: Destination[] = [];
  markdownTargets(text, ({ url, start, end }) => {
    const uri = replacements.get(url);
    if (!uri) return;
    const offset = text.indexOf(url, start);
    if (offset >= start && offset + url.length <= end)
      edits.push({ url: uri, start: offset, end: offset + url.length });
  });
  let result = text;
  for (const { url, start, end } of edits.toSorted((a, b) => b.start - a.start))
    result = result.slice(0, start) + url + result.slice(end);
  return result;
}

export function markdownTargets(text: string, onDestination?: (target: Destination) => void) {
  const urls = new Map<string, boolean>();
  const add = (url: string, embedded: boolean) => urls.set(url, embedded || urls.get(url) === true);
  if (!text.includes("[") && !text.includes("suco://")) return urls;
  const root = fromMarkdown(text);
  const defs = new Map<string, string>();
  function visit(
    node: {
      type: string;
      children?: readonly (typeof node)[];
      identifier?: string;
      url?: string;
      value?: string;
      position?: { start: { offset?: number }; end: { offset?: number } };
    },
    collect: boolean,
    standalone = false,
  ) {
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
      if ((node.type === "image" || node.type === "link") && node.url)
        add(node.url, node.type === "image" || standalone);
      if ((node.type === "imageReference" || node.type === "linkReference") && node.identifier) {
        const url = defs.get(node.identifier);
        if (url) add(url, node.type === "imageReference" || standalone);
      }
      if (node.type === "text" && node.value) {
        const base = node.position?.start.offset;
        for (const match of node.value.matchAll(/suco:\/\/[^\s<>()[\]`]+/g)) {
          add(match[0], false);
          if (onDestination && base !== undefined && match.index !== undefined) {
            onDestination({ url: match[0], start: base + match.index, end: base + match.index + match[0].length });
          }
        }
      }
    }
    for (const child of node.children ?? [])
      visit(child, collect, node.type === "paragraph" && node.children?.length === 1);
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
) {
  const resources: ResourceRef[] = [];
  const assetTargets: string[] = [];
  const embeddedAssets: number[] = [];
  let count = 0;
  for (const [raw, embedded] of markdownTargets(text)) {
    if (raw.length > 8192 || /^https?:/i.test(raw)) continue;
    if (++count > 64 || resources.length >= 32) break;
    const result = port.resolve(raw, { threadId, turnId, record: true, ...(onError ? { onError } : {}) });
    if (result.kind !== "resolved" || result.revision) continue;
    if (embedded && result.mime.startsWith("image/")) embeddedAssets.push(resources.length);
    resources.push(result.ref);
    assetTargets.push(raw);
  }
  return resources.length ? { resources, assetTargets, embeddedAssets } : {};
}

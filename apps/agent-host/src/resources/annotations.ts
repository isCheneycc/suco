import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  MAX_FRAME_BYTES,
  AnnotationAnchor,
  type Annotation,
  type LocatedAnnotation,
  type RpcParams,
} from "@suco/protocol";
import type { Orchestrator, CommandIdentity } from "../orchestration/orchestrator.ts";
import { digestOf } from "./files.ts";
import { invalid } from "./model.ts";
import type { ResourceStore } from "./store.ts";

// One-based, fixed line anchors. Never guess a nearby position or rewrite the original record.
function lineDigest(bytes: Buffer, line: number) {
  if (bytes.includes(0) || !isUtf8(bytes)) return;
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i !== bytes.length && bytes[i] !== 10 && bytes[i] !== 13) continue;
    if (--line === 0) return digestOf(bytes.subarray(start, i));
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
    start = i + 1;
  }
  return;
}
export function createAnnotation(
  host: Orchestrator,
  params: RpcParams<"annotations.create">,
  identity: CommandIdentity,
  authorize?: () => void,
  validate?: (annotation: Annotation) => void,
) {
  const { commandId, ...input } = params;
  const { bytes } = host.resources.revisionFile(input.artifactId, input.revisionId, input.filePath);
  if (lineDigest(bytes, input.anchor.line) === undefined) invalid("unknown annotation line");
  const now = Date.now();
  const annotation: Annotation = {
    ...input,
    id: randomUUID(),
    environmentId: host.environmentId,
    authorId: digestOf(identity.actorId),
    status: "open",
    createdAt: now,
    updatedAt: now,
  };
  validate?.(annotation);
  authorize?.();
  host.dispatch({ commandId, identity, command: { type: "annotation.record", annotation }, rpcResult: annotation });
  return annotation;
}
export function listAnnotations(store: ResourceStore, params: RpcParams<"annotations.list">) {
  const { artifactId, targetRevisionId, limit = 256 } = params;
  const target = targetRevisionId ? store.revisionManifest(artifactId, targetRevisionId) : null;
  // Leave room for the RPC envelope, cursor and JSON delimiters. One extra row tells us whether to resume.
  const items: LocatedAnnotation[] = [];
  let budget = MAX_FRAME_BYTES / 2;
  const cache = new Map<string, string | undefined>();
  const at = (revision: string, path: string, line: number) => {
    const key = JSON.stringify([revision, path, line]);
    if (!cache.has(key)) cache.set(key, lineDigest(store.revisionFile(artifactId, revision, path).bytes, line));
    return cache.get(key);
  };
  const locate = (annotation: Annotation): LocatedAnnotation => {
    const exact = { annotation, relocation: "exact" as const };
    if (!target || annotation.revisionId === targetRevisionId) return exact;
    const mismatch = { annotation, relocation: "mismatched" as const };
    const { filePath } = annotation;
    if (!target.entries.some((e) => e.path === filePath)) return { ...mismatch, reason: "file_missing" };
    const anchor = AnnotationAnchor.safeParse(annotation.anchor);
    if (!anchor.success) return { ...mismatch, reason: "unsupported_anchor" };
    const line = anchor.data.line;
    const original = at(annotation.revisionId, filePath, line);
    const next = at(targetRevisionId!, filePath, line);
    if (original === undefined || next === undefined) return { ...mismatch, reason: "line_missing" };
    return original === next ? exact : { ...mismatch, reason: "line_changed" };
  };
  for (const annotation of store.annotationPage(params)) {
    const entry = locate(annotation);
    budget -= Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (items.length === limit || budget < 0) {
      const last = items.at(-1)?.annotation;
      if (!last) invalid("annotation exceeds frame budget");
      return { items, nextCursor: { createdAt: last.createdAt, id: last.id } };
    }
    items.push(entry);
  }
  return { items, nextCursor: null };
}

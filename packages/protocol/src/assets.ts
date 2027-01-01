import { z } from "zod";
import { Id, Timestamp } from "./ids.ts";
import { FailedAssetReason, ResourcePath, ResourceRef, resourceKey, resourceName } from "./resources.ts";

export type AssetLocator =
  | { kind: "suco_ref"; serial: number; check: number; path?: string }
  | { kind: "suco_artifact"; artifactId: string; revisionId: string; path?: string }
  | { kind: "suco_input"; inputId: string }
  | { kind: "suco_workspace"; workspaceId: string; path: string; digest?: string }
  | { kind: "workspace_rel" | "host_path_candidate"; path: string }
  | { kind: "external_url"; url: string }
  | { kind: "anchor" | "incomplete_stream" | "invalid" };

/** Standard 10x10 weakly totally anti-symmetric Damm quasigroup table (detects 100% of single-digit substitutions and adjacent transpositions). */
const DAMM_TABLE: readonly (readonly number[])[] = [
  [0, 3, 1, 7, 5, 9, 8, 6, 4, 2],
  [7, 0, 9, 2, 1, 5, 4, 8, 6, 3],
  [4, 2, 0, 6, 8, 7, 1, 3, 5, 9],
  [1, 7, 5, 0, 9, 8, 3, 4, 2, 6],
  [6, 1, 2, 3, 0, 4, 5, 9, 7, 8],
  [3, 6, 7, 4, 2, 0, 9, 5, 8, 1],
  [5, 8, 6, 9, 7, 2, 0, 1, 3, 4],
  [8, 9, 4, 5, 3, 6, 2, 0, 1, 7],
  [9, 4, 3, 8, 6, 1, 7, 2, 0, 5],
  [2, 5, 8, 1, 4, 3, 6, 7, 9, 0],
];

const ASCII_DIGITS_PATTERN = /^[0-9]+$/;
const SHORT_REF_ID_PATTERN = /^([1-9][0-9]*)-([0-9])$/;

/** Computes the decimal Damm check digit (`0..9`) for a non-empty ASCII digit string. */
export function dammCheckDigit(digits: string): number {
  if (!ASCII_DIGITS_PATTERN.test(digits)) {
    throw new RangeError("dammCheckDigit requires a non-empty ASCII digit string");
  }
  let interim = 0;
  for (let i = 0; i < digits.length; i++) {
    interim = DAMM_TABLE[interim]![digits.charCodeAt(i) - 48]!;
  }
  return interim;
}

/** Formats a positive resource serial as `suco://ref/<serial>-<check>[/<encodedMemberPath>]`. */
export function formatShortRefHandle(serial: number, memberPath?: string): string {
  if (!Number.isSafeInteger(serial) || serial < 1) {
    throw new RangeError("serial must be a positive safe integer");
  }
  if (memberPath !== undefined && !ResourcePath.safeParse(memberPath).success) {
    throw new RangeError("memberPath must be a valid ResourcePath");
  }
  const digits = String(serial);
  const check = dammCheckDigit(digits);
  return `suco://ref/${digits}-${check}${memberPath !== undefined ? "/" + encodePath(memberPath) : ""}`;
}

/** Strictly parses `<serial>-<check>`, rejecting leading zeros, unsafe integers, and Damm check failures. */
export function parseShortRefId(token: string): { serial: number; check: number } | null {
  const match = SHORT_REF_ID_PATTERN.exec(token);
  if (!match) return null;
  const digits = match[1]!;
  const check = Number(match[2]!);
  const serial = Number(digits);
  if (!Number.isSafeInteger(serial) || String(serial) !== digits) return null;
  if (dammCheckDigit(digits) !== check) return null;
  return { serial, check };
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export const workspaceAssetUri = (workspaceId: string, path: string) =>
  "suco://workspace/" + encodeURIComponent(workspaceId) + "/" + encodePath(path);
export function formatAssetUri(ref: ResourceRef) {
  switch (ref.kind) {
    case "artifact_revision":
      return (
        "suco://artifact/" +
        ref.artifactId +
        "/" +
        ref.revisionId +
        (ref.memberPath ? "/" + encodePath(ref.memberPath) : "")
      );
    case "user_input":
      return "suco://input/" + ref.inputId;
    case "workspace_file":
      return workspaceAssetUri(ref.workspaceId, ref.repoPath) + (ref.digest ? "?digest=" + ref.digest : "");
  }
}
export const assetIdentityOf = (ref: ResourceRef) =>
  ref.kind === "artifact_revision" && ref.memberPath
    ? JSON.stringify([resourceKey(ref), ref.memberPath])
    : resourceKey(ref);
// A tool image and a workspace snapshot can have different owners yet display the
// same bytes. Only compare content for presentation; actions keep the precise ref.
export function imageIdentityOf(ref: ResourceRef) {
  const digest = ref.kind === "workspace_file" ? ref.digest : ref.blobDigest;
  return digest ? JSON.stringify([ref.environmentId, "image", digest]) : assetIdentityOf(ref);
}
export interface DeliverableDescriptor {
  uri: string;
  ref?: string;
  name: string;
  mime: string;
  size: number;
}
export function deliverableOf(ref: ResourceRef, shortRef?: string | null): DeliverableDescriptor {
  const handle = shortRef || formatAssetUri(ref);
  return {
    ...(shortRef ? { ref: shortRef } : {}),
    uri: handle,
    name: resourceName(ref),
    mime: ref.mime,
    size: ref.size,
  };
}

/** True for asset locators that identify an immutable resource subject to closed binding after persistence. */
export function isImmutableAssetLocator(loc: AssetLocator): boolean {
  return (
    loc.kind === "suco_ref" ||
    loc.kind === "suco_artifact" ||
    loc.kind === "suco_input" ||
    (loc.kind === "suco_workspace" && loc.digest !== undefined)
  );
}

export function parseAssetLocator(raw: string, { streaming = false }: { streaming?: boolean } = {}): AssetLocator {
  const invalid: AssetLocator = streaming ? { kind: "incomplete_stream" } : { kind: "invalid" };
  if (!raw || raw.length > 8192 || /\p{Cc}/u.test(raw)) return invalid;
  if (raw.startsWith("#")) return { kind: "anchor" };
  if (/^https?:\/\/[^/\s]+/i.test(raw)) return { kind: "external_url", url: raw };
  try {
    if (raw.startsWith("suco://")) {
      const [base, query, ...rest] = raw.slice(7).split("?");
      if (rest.length || raw.includes("#") || /%2f/i.test(base!)) return invalid;
      const rawSegments = base!.split("/");
      if (rawSegments[0] === "ref") {
        const rawId = rawSegments[1];
        if (query !== undefined || !rawId) return invalid;
        const parsed = parseShortRefId(rawId);
        if (!parsed) return invalid;
        const parts = rawSegments.slice(2).map(decodeURIComponent);
        const path = parts.join("/");
        if (parts.length && !ResourcePath.safeParse(path).success) return invalid;
        return { kind: "suco_ref", serial: parsed.serial, check: parsed.check, ...(path ? { path } : {}) };
      }
      const [kind, id, ...parts] = rawSegments.map(decodeURIComponent);
      if (!id) return invalid;
      if (kind === "workspace" && Id.safeParse(id).success) {
        const path = parts.join("/");
        if (!ResourcePath.safeParse(path).success || (query !== undefined && !/^digest=[0-9a-f]{64}$/.test(query)))
          return invalid;
        return { kind: "suco_workspace", workspaceId: id, path, ...(query ? { digest: query.slice(7) } : {}) };
      }
      if (query !== undefined || !z.uuid().safeParse(id).success) return invalid;
      if (kind === "input" && !parts.length) return { kind: "suco_input", inputId: id };
      const revisionId = parts.shift();
      if (kind !== "artifact" || !revisionId || !z.uuid().safeParse(revisionId).success) return invalid;
      const path = parts.join("/");
      if (parts.length && !ResourcePath.safeParse(path).success) return invalid;
      return { kind: "suco_artifact", artifactId: id, revisionId, ...(path ? { path } : {}) };
    }
    if (/^[a-z][\w+.-]*:/i.test(raw) && !raw.startsWith("file:///")) return invalid;
    const path = decodeURIComponent(raw.replace(/^file:\/\//, "").replace(/^\.\//, ""));
    if (path.startsWith("/") || path.startsWith("~/")) return { kind: "host_path_candidate", path };
    if (ResourcePath.safeParse(path).success) return { kind: "workspace_rel", path };
  } catch {
    return invalid;
  }
  return invalid;
}

export const ResolvedAssetItem = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("resolved"),
    ref: ResourceRef,
    revision: z.string().optional(),
    filePath: ResourcePath.optional(),
    mime: z.string(),
    grant: z.strictObject({ ticket: z.string(), expiresAt: Timestamp }).optional(),
  }),
  z.strictObject({ kind: z.literal("external_url"), url: z.string() }),
  z.strictObject({
    kind: z.literal("error"),
    reason: z.enum([...FailedAssetReason.options, "binding_truncated"]),
  }),
]);
export type ResolvedAssetItem = z.infer<typeof ResolvedAssetItem>;

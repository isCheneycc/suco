import { z } from "zod";
import { Id, Timestamp } from "./ids.ts";
import { ResourcePath, ResourceRef, resourceKey, resourceName } from "./resources.ts";

export type AssetLocator =
  | { kind: "suco_artifact"; artifactId: string; revisionId: string; path?: string }
  | { kind: "suco_input"; inputId: string }
  | { kind: "suco_workspace"; workspaceId: string; path: string; digest?: string }
  | { kind: "workspace_rel" | "host_path_candidate"; path: string }
  | { kind: "external_url"; url: string }
  | { kind: "anchor" | "incomplete_stream" | "invalid" };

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
export const deliverableOf = (ref: ResourceRef) => ({
  uri: formatAssetUri(ref),
  name: resourceName(ref),
  mime: ref.mime,
  size: ref.size,
});

export function parseAssetLocator(raw: string, { streaming = false }: { streaming?: boolean } = {}): AssetLocator {
  const invalid: AssetLocator = streaming ? { kind: "incomplete_stream" } : { kind: "invalid" };
  if (!raw || raw.length > 8192 || /\p{Cc}/u.test(raw)) return invalid;
  if (raw.startsWith("#")) return { kind: "anchor" };
  if (/^https?:\/\/[^/\s]+/i.test(raw)) return { kind: "external_url", url: raw };
  try {
    if (raw.startsWith("suco://")) {
      const [base, query, ...rest] = raw.slice(7).split("?");
      if (rest.length || raw.includes("#") || /%2f/i.test(base!)) return invalid;
      const [kind, id, ...parts] = base!.split("/").map(decodeURIComponent);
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
    reason: z.enum(["outside_scope", "resource_missing", "resource_io_error"]),
  }),
]);
export type ResolvedAssetItem = z.infer<typeof ResolvedAssetItem>;

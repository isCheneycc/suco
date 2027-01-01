import { z } from "zod";
import { RelativeFilePath } from "./changes.ts";
import { EnvironmentId } from "./host.ts";
import { ClientCommandId, Id, Timestamp } from "./ids.ts";
import { text } from "./text.ts";

export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const MESSAGE_MAX_ATTACHMENTS = 10;
export const TASK_DELIVERABLES_MAX = 16;
export const TURN_DELIVERIES_MAX = 64;
export const ASSET_BINDINGS_MAX = 32;
export const PublicationIntent = z.enum(["deliver", "store_only"]);
export type PublicationIntent = z.infer<typeof PublicationIntent>;
export const ResourcePath = RelativeFilePath.refine(
  (path) =>
    !path.includes("\\") &&
    !/^[A-Za-z]:/.test(path) &&
    !/\p{Cc}/u.test(path) &&
    path.normalize("NFC") === path &&
    path.split("/").every((part) => part.length <= 255),
);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Size = z.int().nonnegative().max(ATTACHMENT_MAX_BYTES);
const Mime = z
  .string()
  .min(1)
  .max(200)
  .refine((m) => !/\p{Cc}/u.test(m));
const Name = text().min(1).max(255);
const ArtifactKind = z.enum(["html", "image", "file", "bundle"]);
export const ArtifactRole = z.enum(["deliverable", "capture"]);
export type ArtifactRole = z.infer<typeof ArtifactRole>;
export const BlobRef = z.object({ environmentId: EnvironmentId, digest: Digest, size: Size });
export type BlobRef = z.infer<typeof BlobRef>;
export const BlobMeta = BlobRef.extend({ createdAt: Timestamp });
export type BlobMeta = z.infer<typeof BlobMeta>;
export const ManifestEntry = z.strictObject({ path: ResourcePath, blobDigest: Digest, size: Size, mime: Mime });
export type ManifestEntry = z.infer<typeof ManifestEntry>;

// A directory may not also be a file. Reject ambiguous spellings even on a case-sensitive host.
function validTree({ entryPath, entries }: { entryPath: string; entries: { path: string }[] }) {
  const names = new Map<string, string>();
  const files = new Set<string>();
  for (const { path } of entries) {
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.toUpperCase().toLowerCase().normalize("NFC");
      if (files.has(key) || (names.has(key) && (names.get(key) !== prefix || path === prefix))) return false;
      names.set(key, prefix);
      if (path === prefix) files.add(key);
    }
  }
  return entries.some((e) => e.path === entryPath);
}
export const Manifest = z
  .object({
    id: z.uuid(),
    environmentId: EnvironmentId,
    entryPath: ResourcePath,
    digest: Digest,
    totalSize: Size,
    createdAt: Timestamp,
    entries: z.array(ManifestEntry).min(1).max(256),
  })
  .refine(validTree);
export type Manifest = z.infer<typeof Manifest>;
export const Artifact = z.object({
  id: z.uuid(),
  environmentId: EnvironmentId,
  threadId: Id,
  turnId: Id.nullable(),
  title: Name,
  kind: ArtifactKind,
  role: ArtifactRole.default("deliverable"),
  headRevisionId: z.uuid(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Artifact = z.infer<typeof Artifact>;
export const ArtifactRevision = z.object({
  id: z.uuid(),
  artifactId: z.uuid(),
  environmentId: EnvironmentId,
  manifestId: z.uuid(),
  parentRevisionId: z.uuid().nullable(),
  authorKind: z.enum(["user", "agent", "system"]),
  authorId: text().min(1).max(512),
  sourceTurnId: Id.nullable(),
  createdAt: Timestamp,
});
export type ArtifactRevision = z.infer<typeof ArtifactRevision>;
export const AnnotationAnchor = z.strictObject({ line: z.int().positive() });
export const Annotation = z.object({
  id: z.uuid(),
  environmentId: EnvironmentId,
  artifactId: z.uuid(),
  revisionId: z.uuid(),
  filePath: ResourcePath,
  anchor: z.record(z.string(), z.json()),
  body: text().min(1).max(20000),
  authorId: text().min(1).max(512),
  status: z.enum(["open", "resolved"]),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Annotation = z.infer<typeof Annotation>;
export const PreviewAction = z.enum(["read_manifest", "annotate", "revise_draft"]);
export const PreviewActions = z
  .array(PreviewAction)
  .max(3)
  .refine((actions) => new Set(actions).size === actions.length);
export const PreviewSessionMeta = z.object({
  id: z.uuid(),
  environmentId: EnvironmentId,
  hostInstanceId: z.uuid(),
  sessionId: z.uuid(),
  actorId: text().min(1).max(512),
  artifactId: z.uuid(),
  revisionId: z.uuid(),
  origin: z.string().min(1),
  nonceHash: Digest,
  allowedActions: PreviewActions,
  expiresAt: Timestamp,
  revokedAt: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type PreviewSessionMeta = z.infer<typeof PreviewSessionMeta>;
const common = { environmentId: EnvironmentId, mime: Mime, size: Size, purpose: Id.optional() };
export const UserInputRef = z.strictObject({
  ...common,
  kind: z.literal("user_input"),
  inputId: z.uuid(),
  blobDigest: Digest,
  mediaKind: z.enum(["image", "file"]),
  name: Name,
});
export type UserInputRef = z.infer<typeof UserInputRef>;
/** A transfer carries selected immutable files, never an entire artifact manifest or a live workspace path. */
export const DelegationInputs = z.array(UserInputRef).max(MESSAGE_MAX_ATTACHMENTS);
export type DelegationInputs = z.infer<typeof DelegationInputs>;
export const ArtifactRef = z.strictObject({
  ...common,
  kind: z.literal("artifact_revision"),
  artifactId: z.uuid(),
  revisionId: z.uuid(),
  manifestId: z.uuid(),
  entryPath: ResourcePath,
  // The revision (and its GC pin) covers the whole manifest. An optional member
  // selects a different file for reads, actions, and presentation metadata.
  memberPath: ResourcePath.optional(),
  blobDigest: Digest.optional(),
  title: Name,
  artifactKind: ArtifactKind,
});
export type ArtifactRef = z.infer<typeof ArtifactRef>;
export const WorkspaceFileRef = z.strictObject({
  ...common,
  kind: z.literal("workspace_file"),
  workspaceId: Id,
  repoPath: ResourcePath,
  name: Name,
  digest: Digest.optional(),
  mode: z.int().nonnegative().optional(),
});
export type WorkspaceFileRef = z.infer<typeof WorkspaceFileRef>;
export const ResourceRef = z.discriminatedUnion("kind", [WorkspaceFileRef, UserInputRef, ArtifactRef]);
export type ResourceRef = z.infer<typeof ResourceRef>;
export const TurnDelivery = z.strictObject({
  artifactId: z.uuid(),
  revisionId: z.uuid(),
  ref: ArtifactRef,
  deliveryOrdinal: z.number().int().positive(),
  deliveredAt: Timestamp,
  revisionCount: z.number().int().positive(),
});
export type TurnDelivery = z.infer<typeof TurnDelivery>;
export const TurnDeliveries = z.strictObject({
  items: z.array(TurnDelivery).max(TURN_DELIVERIES_MAX),
  total: z.number().int().nonnegative(),
});
export type TurnDeliveries = z.infer<typeof TurnDeliveries>;
export const FailedAssetReason = z.enum([
  "outside_scope",
  "invalid_reference",
  "resource_missing",
  "resource_io_error",
]);
export type FailedAssetReason = z.infer<typeof FailedAssetReason>;
export const FailedAssetBinding = z.strictObject({
  target: text().max(8192),
  reason: FailedAssetReason,
});
export type FailedAssetBinding = z.infer<typeof FailedAssetBinding>;
export const InlineAssetBinding = z.strictObject({
  target: text().max(8192),
  ref: ResourceRef,
  interactive: z.boolean().optional(),
});
export type InlineAssetBinding = z.infer<typeof InlineAssetBinding>;
// Presentation identifiers are shared by adapters. Only an intent and a reference cross the local RPC boundary.
export type ResourceActionId =
  | "reveal_in_finder"
  | "open_local"
  | "open_editor"
  | "copy_path"
  | "copy_relative_path"
  | "download"
  | "preview";
export type ResourceActionIcon = "folder" | "external" | "editor" | "copy" | "download" | "preview";
export const ResourceActionIntent = z.enum(["reveal", "open", "open_editor"]);
export type ResourceActionIntent = z.infer<typeof ResourceActionIntent>;
export const LocalResourceFailure = z.enum([
  "remote_environment",
  "resource_missing",
  "resource_tampered",
  "resource_revoked",
  "resource_io_error",
  "workspace_unavailable",
]);
export type LocalResourceFailure = z.infer<typeof LocalResourceFailure>;
const LocalPath = text()
  .startsWith("/")
  .refine((path) => !path.includes("\0"));
// Use decimal strings for inode/device IDs. JS numbers can lose precision on APFS.
export const LocalResourceFile = z.strictObject({
  path: LocalPath,
  dev: z.string().regex(/^\d+$/),
  ino: z.string().regex(/^\d+$/),
  readOnly: z.boolean(),
  digest: Digest.optional(),
});
export type LocalResourceFile = z.infer<typeof LocalResourceFile>;
export const LocalResourceResolution = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    path: LocalPath,
    files: z.array(LocalResourceFile).min(1).max(256),
  }),
  z.strictObject({ ok: z.literal(false), reason: LocalResourceFailure }),
]);
export type LocalResourceResolution = z.infer<typeof LocalResourceResolution>;

export const resourceName = (ref: ResourceRef) => (ref.kind === "artifact_revision" ? ref.title : ref.name);
type ResourceIdentity =
  | Pick<UserInputRef, "environmentId" | "kind" | "inputId">
  | Pick<WorkspaceFileRef, "environmentId" | "kind" | "workspaceId" | "repoPath" | "digest">
  | Pick<ArtifactRef, "environmentId" | "kind" | "revisionId">;
export const resourceKey = (ref: ResourceIdentity) =>
  JSON.stringify([
    ref.environmentId,
    ref.kind,
    ref.kind === "artifact_revision"
      ? ref.revisionId
      : ref.kind === "user_input"
        ? ref.inputId
        : [ref.workspaceId, ref.repoPath, ref.digest],
  ]);
export const resourceVersion = (ref: ResourceRef) =>
  ref.kind === "artifact_revision" ? ref.revisionId : ref.kind === "user_input" ? ref.blobDigest : ref.digest;
/** HTTP POST /resources?target=artifact. The actor-bound handle is reusable until its expiry. */
export const ArtifactUpload = BlobRef.extend({ uploadId: z.uuid(), expiresAt: Timestamp });
export type ArtifactUpload = z.infer<typeof ArtifactUpload>;
export const ArtifactDraft = z
  .strictObject({
    entryPath: ResourcePath,
    entries: z
      .array(z.strictObject({ path: ResourcePath, mime: Mime, upload: ArtifactUpload.strict() }))
      .min(1)
      .max(256),
  })
  .refine(validTree);
export type ArtifactDraft = z.infer<typeof ArtifactDraft>;
export const ArtifactPublication = z.object({ artifact: Artifact, revision: ArtifactRevision, manifest: Manifest });
export type ArtifactPublication = z.infer<typeof ArtifactPublication>;

export const ContentTarget = z
  .strictObject({
    ref: ResourceRef,
    purpose: z.enum(["image", "download"]),
    filePath: ResourcePath.optional(),
    live: z
      .union([
        z.strictObject({ threadId: Id, revision: Digest }),
        z.strictObject({ workspaceId: Id, revision: Digest }),
      ])
      .optional(),
  })
  .refine(({ ref, filePath }) => filePath === undefined || ref.kind === "artifact_revision")
  .refine(
    ({ ref, purpose, live }) =>
      !live ||
      (ref.kind === "workspace_file" &&
        !ref.digest &&
        ("workspaceId" in live ? live.workspaceId === ref.workspaceId : purpose === "download")),
  );
export type ContentTarget = z.infer<typeof ContentTarget>;
export const AnnotationInput = Annotation.pick({ filePath: true, body: true })
  .extend({ anchor: AnnotationAnchor })
  .strict();
export const LocatedAnnotation = z.discriminatedUnion("relocation", [
  z.strictObject({ annotation: Annotation, relocation: z.literal("exact") }),
  z.strictObject({
    annotation: Annotation,
    relocation: z.literal("mismatched"),
    reason: z.enum(["file_missing", "line_missing", "line_changed", "unsupported_anchor"]),
  }),
]);
export type LocatedAnnotation = z.infer<typeof LocatedAnnotation>;
export const PREVIEW_MESSAGE_MAX_BYTES = 64 * 1024;
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const bridgeFields = { previewSessionId: z.uuid(), nonce: proof, requestId: ClientCommandId };
export const PreviewBridgeRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...bridgeFields, action: z.literal("read_manifest") }),
  z.strictObject({ ...bridgeFields, action: z.literal("annotate"), ...AnnotationInput.shape }),
  z.strictObject({
    ...bridgeFields,
    action: z.literal("revise_draft"),
    expectedHeadRevisionId: z.uuid(),
    draft: ArtifactDraft,
  }),
]);
export type PreviewBridgeRequest = z.infer<typeof PreviewBridgeRequest>;
export const PreviewBridgeResponse = z.discriminatedUnion("action", [
  z.strictObject({ requestId: ClientCommandId, action: z.literal("read_manifest"), manifest: Manifest }),
  z.strictObject({ requestId: ClientCommandId, action: z.literal("annotate"), annotation: Annotation }),
  z.strictObject({ requestId: ClientCommandId, action: z.literal("revise_draft"), ref: ArtifactRef }),
]);
export type PreviewBridgeResponse = z.infer<typeof PreviewBridgeResponse>;
export const PreviewGrant = z.strictObject({
  session: PreviewSessionMeta.omit({ nonceHash: true }),
  entryUrl: z.string(),
  nonce: proof,
  // Held by the trusted embedder only. Never include this in the document or sandbox messages.
  channelId: proof,
});
export type PreviewGrant = z.infer<typeof PreviewGrant>;
export const BridgeEnvelope = z.strictObject({
  origin: z.string().max(2048),
  channelId: proof,
  request: PreviewBridgeRequest,
});
/** Desktop/Web adapters supply the actual event source, never a source from event.data. */
export function previewEnvelope(
  grant: PreviewGrant,
  expectedWindow: object,
  event: { source: object | null; origin: string; data: unknown },
) {
  if (
    grant.session.allowedActions.length === 0 ||
    !expectedWindow ||
    event.source !== expectedWindow ||
    event.origin !== grant.session.origin
  )
    return null;
  const parsed = PreviewBridgeRequest.safeParse(event.data);
  if (!parsed.success || parsed.data.previewSessionId !== grant.session.id) return null;
  return { origin: event.origin, channelId: grant.channelId, request: parsed.data };
}

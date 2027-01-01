import {
  MESSAGE_MAX_ATTACHMENTS,
  parseAssetLocator,
  type Artifact,
  type ArtifactRef,
  type ArtifactRevision,
} from "@suco/protocol";
import { fromMarkdown } from "mdast-util-from-markdown";
import { invalid, reference, type ResourceCatalog } from "./model.ts";

// Recording a response may discover bare URLs and local paths. Sharing requires a
// Markdown link or image deliberately placed outside quotations and examples.
export function explicitArtifactLinks(text: string) {
  // A linked image is rendered as one chip targeting the outer link. Only a
  // separate visible occurrence (or the same outer URI) can expose the image.
  const links = new Map<string, "visible" | "nested">();
  if ((!text.includes("suco://artifact/") && !text.includes("suco://ref/")) || !text.includes("[")) return links;
  const root = fromMarkdown(text);
  const definitions = new Map<string, string | null>();
  const destinations: Array<{ target: { url: string } | { identifier: string }; nested: boolean }> = [];
  function visit(node: typeof root | (typeof root.children)[number], quoted = false, nested = false) {
    if (node.type === "definition") {
      // The first definition wins even inside a quote. Never substitute a later one.
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, quoted ? null : node.url);
    } else if (!quoted) {
      if (
        node.type === "image" ||
        node.type === "imageReference" ||
        node.type === "linkReference" ||
        (node.type === "link" && text[node.position?.start.offset ?? -1] === "[")
      )
        destinations.push({ target: node, nested });
    }
    if ("children" in node) {
      const inLink = nested || node.type === "link" || node.type === "linkReference";
      for (const child of node.children) visit(child, quoted || node.type === "blockquote", inLink);
    }
  }
  visit(root);
  for (const { target, nested } of destinations) {
    const url = "url" in target ? target.url : definitions.get(target.identifier);
    if (!url || (!url.startsWith("suco://artifact/") && !url.startsWith("suco://ref/"))) continue;
    if (!nested || !links.has(url)) links.set(url, nested ? "nested" : "visible");
  }
  return links;
}

// A malformed revision must still reject the whole send when its owner can
// be identified. Decode the same path segment as parseAssetLocator.
function artifactIdFromInvalidLink(url: string) {
  if (!url.startsWith("suco://artifact/")) return undefined;
  const id = url.slice("suco://artifact/".length).split(/[/?#]/, 1)[0];
  try {
    return id && decodeURIComponent(id);
  } catch {
    return undefined;
  }
}

function addDeliveryRef(refs: Map<string, ArtifactRef>, ref: ArtifactRef): void {
  refs.set(ref.revisionId, ref);
  if (refs.size > MESSAGE_MAX_ATTACHMENTS) {
    invalid(`Share at most ${MESSAGE_MAX_ATTACHMENTS} distinct artifact revisions per message`);
  }
}

function resolveSenderArtifact(
  catalog: ResourceCatalog,
  senderId: string,
  artifact: Artifact | null,
  revisionId: string,
  memberPath: string | undefined,
  options: {
    strict: boolean;
    visibility?: "visible" | "nested";
    missingRevisionMessage?: string;
    resolvedRevision?: ArtifactRevision | null;
  },
): ArtifactRef | null {
  if (!artifact || artifact.threadId !== senderId) {
    if (options.strict) invalid("Only artifact revisions owned by this conversation can be attached");
    return null;
  }
  if (options.visibility === "nested") {
    invalid("Share the image and its link target as separate Markdown links");
  }
  const revision =
    options.resolvedRevision !== undefined ? options.resolvedRevision : catalog.findRevision(artifact.id, revisionId);
  if (!revision) {
    if (options.missingRevisionMessage) invalid(options.missingRevisionMessage);
    if (options.strict) invalid("Only artifact revisions owned by this conversation can be attached");
    return null;
  }
  const manifest = catalog.deliveryManifest(revision.manifestId);
  if (memberPath && manifest.entries.length > 1) {
    invalid("Publish that file separately or share the entire artifact without a member path");
  }
  if (memberPath && memberPath !== manifest.entryPath) {
    invalid("Unknown artifact member path");
  }
  return reference(artifact, revision, manifest);
}

function resolveSenderArtifactLocator(
  catalog: ResourceCatalog,
  senderId: string,
  url: string,
  options: { strict: boolean; visibility?: "visible" | "nested" },
): ArtifactRef | null {
  const locator = parseAssetLocator(url);
  if (locator.kind === "suco_ref") {
    const target = catalog.lookupHandleTarget(locator.serial);
    if (!target) {
      if (options.strict)
        invalid("Unknown artifact reference; use the exact suco://ref/... handle from the deliverable");
      return null;
    }
    if (target.kind !== "artifact_revision") {
      if (options.strict) invalid("Only artifact revisions owned by this conversation can be attached");
      return null;
    }
    const revision = catalog.findRevisionById(target.revisionId);
    const artifact = revision ? catalog.findArtifact(revision.artifactId) : null;
    return resolveSenderArtifact(catalog, senderId, artifact, target.revisionId, locator.path, {
      strict: options.strict,
      visibility: options.visibility,
      resolvedRevision: revision,
    });
  }
  if (locator.kind === "suco_artifact") {
    return resolveSenderArtifact(
      catalog,
      senderId,
      catalog.findArtifact(locator.artifactId),
      locator.revisionId,
      locator.path,
      {
        strict: options.strict,
        visibility: options.visibility,
        missingRevisionMessage: "Unknown artifact revision. Use the exact URI from the deliverable",
      },
    );
  }
  if (options.strict) {
    invalid("Use exact suco://ref/... or suco://artifact/... handles owned by this conversation");
  }
  const id = artifactIdFromInvalidLink(url);
  if (id && catalog.findArtifact(id)?.threadId === senderId) {
    invalid("Use the exact artifact URI including its revision from the deliverable");
  }
  return null;
}

function collectProseDeliveryArtifacts(
  catalog: ResourceCatalog,
  senderId: string,
  text: string,
  refs: Map<string, ArtifactRef>,
): ArtifactRef[] {
  for (const [url, visibility] of explicitArtifactLinks(text)) {
    const resolved = resolveSenderArtifactLocator(catalog, senderId, url, { strict: false, visibility });
    if (!resolved) continue;
    addDeliveryRef(refs, resolved);
  }
  return [...refs.values()];
}

/** Strictly resolves explicit `thread_send` `attachments` (`suco://ref/...` or `suco://artifact/...`). */
export function resolveDeliveryAttachments(
  catalog: ResourceCatalog,
  senderId: string,
  attachments: readonly string[],
): ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  for (const raw of attachments) {
    const ref = resolveSenderArtifactLocator(catalog, senderId, raw, { strict: true });
    if (!ref) invalid("Attachment is unavailable or not owned by this conversation");
    addDeliveryRef(refs, ref);
  }
  return [...refs.values()];
}

/**
 * Merges already-verified `attachments` (resolved via `resolveDeliveryAttachments` in the same tick)
 * with deliberate Markdown links in `text` without re-validating those attachments in SQLite.
 */
export function mergeVerifiedDeliveryArtifacts(
  catalog: ResourceCatalog,
  senderId: string,
  text: string,
  verifiedAttachments?: readonly ArtifactRef[],
): ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  for (const ref of verifiedAttachments ?? []) {
    addDeliveryRef(refs, ref);
  }
  return collectProseDeliveryArtifacts(catalog, senderId, text, refs);
}

/**
 * Resolves only sender-owned immutable revisions from explicit `attachments` and deliberate Markdown
 * links in `text`, deduplicating by `revisionId` and enforcing `MESSAGE_MAX_ATTACHMENTS`.
 * A link to someone else's output never conveys access.
 */
export function deliveryArtifacts(
  catalog: ResourceCatalog,
  senderId: string,
  text: string,
  explicitAttachments?: readonly ArtifactRef[],
): ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  for (const ref of explicitAttachments ?? []) {
    if (ref.environmentId !== catalog.environmentId) invalid("Wrong artifact environment");
    const resolved = resolveSenderArtifact(
      catalog,
      senderId,
      catalog.findArtifact(ref.artifactId),
      ref.revisionId,
      ref.memberPath,
      {
        strict: true,
        missingRevisionMessage: "Unknown artifact revision. Use the exact ref or URI from the deliverable",
      },
    );
    if (!resolved) invalid("Only artifact revisions owned by this conversation can be attached");
    addDeliveryRef(refs, resolved);
  }
  return collectProseDeliveryArtifacts(catalog, senderId, text, refs);
}

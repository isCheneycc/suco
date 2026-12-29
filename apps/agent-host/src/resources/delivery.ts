import { MESSAGE_MAX_ATTACHMENTS, parseAssetLocator, type ArtifactRef } from "@suco/protocol";
import { fromMarkdown } from "mdast-util-from-markdown";
import { invalid, reference, type ResourceCatalog } from "./model.ts";

// Recording a response may discover bare URLs and local paths. Sharing requires a
// Markdown link or image deliberately placed outside quotations and examples.
export function explicitArtifactLinks(text: string) {
  // A linked image is rendered as one chip targeting the outer link. Only a
  // separate visible occurrence (or the same outer URI) can expose the image.
  const links = new Map<string, "visible" | "nested">();
  if (!text.includes("suco://artifact/") || !text.includes("[")) return links;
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
    if (!url?.startsWith("suco://artifact/")) continue;
    if (!nested || !links.has(url)) links.set(url, nested ? "nested" : "visible");
  }
  return links;
}

// A malformed revision must still reject the whole send when its owner can
// be identified. Decode the same path segment as parseAssetLocator.
function artifactIdFromInvalidLink(url: string) {
  const id = url.slice("suco://artifact/".length).split(/[/?#]/, 1)[0];
  try {
    return id && decodeURIComponent(id);
  } catch {
    return undefined;
  }
}

/** Resolve only sender-owned immutable revisions. A link to someone else's output never conveys access. */
export function deliveryArtifacts(catalog: ResourceCatalog, senderId: string, text: string): ArtifactRef[] {
  const refs = new Map<string, ArtifactRef>();
  for (const [url, visibility] of explicitArtifactLinks(text)) {
    const locator = parseAssetLocator(url);
    if (locator.kind !== "suco_artifact") {
      const id = artifactIdFromInvalidLink(url);
      if (id && catalog.findArtifact(id)?.threadId === senderId)
        invalid("Use the exact artifact URI including its revision from the deliverable");
      continue;
    }
    const artifact = catalog.findArtifact(locator.artifactId);
    if (artifact?.threadId !== senderId) continue;
    if (visibility === "nested") invalid("Share the image and its link target as separate Markdown links");
    const revision = catalog.findRevision(artifact.id, locator.revisionId);
    if (!revision) invalid("Unknown artifact revision. Use the exact URI from the deliverable");
    if (!locator.path && refs.has(revision.id)) continue;
    const manifest = catalog.deliveryManifest(revision.manifestId);
    if (locator.path && manifest.entries.length > 1)
      invalid("Publish that file separately or share the entire artifact without a member path");
    if (locator.path && locator.path !== manifest.entryPath) invalid("Unknown artifact member path");
    refs.set(revision.id, reference(artifact, revision, manifest));
    if (refs.size > MESSAGE_MAX_ATTACHMENTS)
      invalid(`Share at most ${MESSAGE_MAX_ATTACHMENTS} distinct artifact revisions per message`);
  }
  return [...refs.values()];
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatShortRefHandle, type ArtifactRef, type ResourceRef } from "@suco/protocol";
import { ASSET_CARD_NODE, ASSET_CHIP_NODE, FILE_REF_NODE, WEB_ICON_NODE, type MarkdownDocument } from "./fileLinks.ts";
import {
  buildOpenedMessageGallery,
  canOpenImageWithSystem,
  collectMessageGallery,
  encodeWorkspaceAssetTarget,
  isLocalFileRefImageCandidate,
  isLocalImageFilePath,
  isNonImageMediaTarget,
  isSafeRelativeImageTarget,
  resolveBoundMessageImageLink,
} from "./messageImages.ts";

const boundPng: ResourceRef = {
  kind: "workspace_file",
  environmentId: "env",
  workspaceId: "w1",
  repoPath: "docs/diagram.png",
  name: "diagram.png",
  mime: "image/png",
  size: 1200,
  digest: "a".repeat(64),
};

const htmlArtifact: ArtifactRef = {
  kind: "artifact_revision",
  environmentId: "env",
  artifactId: "11111111-1111-4111-8111-111111111111",
  revisionId: "22222222-2222-4222-8222-222222222222",
  manifestId: "33333333-3333-4333-8333-333333333333",
  entryPath: "preview.html",
  title: "Preview",
  artifactKind: "html",
  mime: "text/html",
  size: 512,
};

const bundleImageMember: ArtifactRef = {
  ...htmlArtifact,
  memberPath: "assets/chart.webp",
  mime: "image/webp",
  size: 4096,
};

test("image extension, launch authorization, media candidate, and relative target rules", () => {
  for (const ok of [
    "a.png",
    "DIR/PHOTO.JPEG",
    "/Users/me/shot.webp",
    "~/Desktop/img.HEIC",
    "frame.avif",
    "icon.ico",
    "design.psd",
    "scan.tiff",
  ]) {
    assert.equal(isLocalImageFilePath(ok), true, ok);
  }

  for (const rejected of [
    "logo.svg",
    "LOGO.SVG",
    "evil.command",
    "Evil.app",
    "run.sh",
    "index.html",
    "report.pdf",
    "notes.md",
    "folder.png/",
    ".png",
    "no-ext",
    "",
  ]) {
    assert.equal(isLocalImageFilePath(rejected), false, rejected);
  }

  assert.equal(isLocalImageFilePath("shot.png", 12), false);

  // Final launch authorization requires both entry and canonical physical target to be allowed raster extensions;
  // unknown/null physical targets fail closed even when the entry path looks like a PNG.
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, "/tmp/07.png"), true);
  assert.equal(canOpenImageWithSystem("shot.png", 12, "shot.png"), false);
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, null), false);
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, undefined), false);
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, "/tmp/evil.command"), false);
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, "/tmp/logo.svg"), false);
  assert.equal(canOpenImageWithSystem("/tmp/latest.png", undefined, "/tmp/no-ext"), false);
  assert.equal(canOpenImageWithSystem("/tmp/no-ext", undefined, "/tmp/07.png"), false);

  // Media-syntax candidates allow extensionless sniffing while explicitly blocking non-image extensions.
  assert.equal(isLocalFileRefImageCandidate("tmp-capture", undefined, true), true);
  assert.equal(isLocalFileRefImageCandidate("shot.png", undefined, false), true);
  assert.equal(isLocalFileRefImageCandidate("report.pdf", undefined, true), false);
  assert.equal(isLocalFileRefImageCandidate("evil.command", undefined, true), false);
  assert.equal(isLocalFileRefImageCandidate("logo.svg", undefined, true), false);
  assert.equal(isLocalFileRefImageCandidate("shot.png", 10, true), false);

  assert.equal(isNonImageMediaTarget("/outside/evil.command", undefined, true), true);
  assert.equal(isNonImageMediaTarget("report.pdf", undefined, true), true);
  assert.equal(isNonImageMediaTarget("/outside/evil.command", undefined, false), false);
  assert.equal(isNonImageMediaTarget("logo.svg", undefined, true), false);
  assert.equal(isNonImageMediaTarget("tmp-capture", undefined, true), false);
  assert.equal(isNonImageMediaTarget("shot.png", undefined, true), false);

  // Safe relative image target accepts clean relative raster image paths and rejects traversal, host paths, lines, and non-images.
  assert.equal(isSafeRelativeImageTarget("assets/huge.png"), true);
  assert.equal(isSafeRelativeImageTarget("./docs/big%20photo.JPG"), true);
  for (const bad of [
    "../secret.png",
    "docs/../secret.png",
    "/abs/path.png",
    "~/Desktop/a.png",
    "assets/icon.svg",
    "assets/doc.pdf",
    "assets/huge.png:10",
    "assets/huge.png#L5",
    "assets/dir.png/",
    "assets/bad\\slash.png",
    "assets/ctrl\x00.png",
    "suco://ref/1-0",
    "https://example.com/a.png",
  ]) {
    assert.equal(isSafeRelativeImageTarget(bad), false, bad);
  }
  assert.equal(encodeWorkspaceAssetTarget("docs/100% #1: shot.png"), "docs/100%25%20%231%3A%20shot.png");
});

test("collectMessageGallery traverses nested blocks and footnotes in reading order, deduplicates, and filters non-image suco/external URLs", () => {
  const htmlHandle = formatShortRefHandle(10);
  const memberHandle = formatShortRefHandle(10, "assets/chart.webp");
  const unboundHandle = formatShortRefHandle(99);

  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "heading",
        level: 2,
        content: [
          {
            type: "custom",
            name: ASSET_CHIP_NODE,
            text: "01-prewarmed.png",
            attributes: { rawUrl: "/outside/01.png" },
          },
          { type: "custom", name: ASSET_CHIP_NODE, text: "preview.html", attributes: { rawUrl: htmlHandle } },
          { type: "custom", name: ASSET_CHIP_NODE, text: "unauthorized", attributes: { rawUrl: unboundHandle } },
          { type: "custom", name: ASSET_CHIP_NODE, text: "report.pdf", attributes: { rawUrl: "/outside/report.pdf" } },
        ],
      },
      {
        type: "blockquote",
        children: [
          {
            type: "paragraph",
            content: [
              { type: "image", src: "docs/diagram.png", alt: "Diagram" },
              { type: "image", src: "https://example.com/remote.png", alt: "Remote" },
              { type: "image", src: "http://127.0.0.1:4123/local.png", alt: "Loopback" },
              { type: "image", src: "assets/logo.svg", alt: "Logo SVG" },
            ],
          },
        ],
      },
      {
        type: "list",
        items: [
          {
            children: [
              {
                type: "paragraph",
                content: [
                  // Duplicate of /outside/01.png via file:// URL must be deduplicated while preserving first position.
                  {
                    type: "custom",
                    name: ASSET_CHIP_NODE,
                    text: "dup",
                    attributes: { rawUrl: "file:///outside/01.png" },
                  },
                  {
                    type: "custom",
                    name: FILE_REF_NODE,
                    text: "photo.heic",
                    attributes: { path: "/outside/photo.heic", rawUrl: "/outside/photo.heic" },
                  },
                  // Line-anchored image file-ref and .svg file-ref must be excluded.
                  {
                    type: "custom",
                    name: FILE_REF_NODE,
                    text: "shot.png:4",
                    attributes: { path: "shot.png", line: "4", rawUrl: "shot.png:4" },
                  },
                  {
                    type: "custom",
                    name: FILE_REF_NODE,
                    text: "icon.svg",
                    attributes: { path: "icon.svg", media: "1", rawUrl: "icon.svg" },
                  },
                  // Explicit non-image extensions with media="1" must never enter the gallery.
                  {
                    type: "custom",
                    name: FILE_REF_NODE,
                    text: "说明",
                    attributes: { path: "report.pdf", media: "1", rawUrl: "report.pdf" },
                  },
                  {
                    type: "custom",
                    name: FILE_REF_NODE,
                    text: "evil",
                    attributes: { path: "evil.command", media: "1", rawUrl: "evil.command" },
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "table",
        head: [
          {
            content: [
              { type: "custom", name: ASSET_CHIP_NODE, text: "Bundle Chart", attributes: { rawUrl: memberHandle } },
            ],
          },
        ],
        rows: [
          [
            {
              content: [
                { type: "custom", name: ASSET_CHIP_NODE, text: "Live WS", attributes: { rawUrl: "src/live.png" } },
              ],
            },
          ],
        ],
      },
      {
        type: "details",
        summary: [
          {
            type: "custom",
            name: FILE_REF_NODE,
            text: "Extensionless Media",
            attributes: { path: "tmp-capture", media: "1", rawUrl: "tmp-capture" },
          },
        ],
        children: [
          {
            type: "custom",
            name: ASSET_CARD_NODE,
            text: "02-switched.png",
            attributes: { rawUrl: "/outside/02.png" },
          },
        ],
      },
    ],
    footnotes: [
      {
        label: "1",
        index: 1,
        children: [
          {
            type: "paragraph",
            content: [
              {
                type: "custom",
                name: ASSET_CHIP_NODE,
                text: "Footnote Shot",
                attributes: { rawUrl: "/outside/03.png" },
              },
            ],
          },
        ],
      },
    ],
  };

  const slots = collectMessageGallery(doc, {
    threadId: "t1",
    previewThreadId: "t1",
    resolveThreadId: "t1",
    resources: [boundPng],
    assetTargets: ["docs/diagram.png"],
    inlineAssets: [
      { target: htmlHandle, ref: htmlArtifact },
      { target: memberHandle, ref: bundleImageMember },
    ],
  });

  assert.deepEqual(
    slots.map((slot) =>
      slot.kind === "bound"
        ? { kind: "bound", attachment: slot.attachment, rawUrl: slot.rawUrl }
        : slot.kind === "local_path"
          ? { kind: "local_path", rawPath: slot.rawPath, name: slot.name }
          : slot.kind === "asset_locator"
            ? { kind: "asset_locator", rawUrl: slot.rawUrl, name: slot.name }
            : { kind: "url", src: slot.src },
    ),
    [
      { kind: "local_path", rawPath: "/outside/01.png", name: "01-prewarmed.png" },
      { kind: "bound", attachment: boundPng, rawUrl: "docs/diagram.png" },
      { kind: "url", src: "http://127.0.0.1:4123/local.png" },
      { kind: "local_path", rawPath: "/outside/photo.heic", name: "photo.heic" },
      { kind: "bound", attachment: bundleImageMember, rawUrl: memberHandle },
      { kind: "local_path", rawPath: "src/live.png", name: "Live WS" },
      { kind: "local_path", rawPath: "tmp-capture", name: "Extensionless Media" },
      { kind: "local_path", rawPath: "/outside/02.png", name: "02-switched.png" },
      { kind: "local_path", rawPath: "/outside/03.png", name: "Footnote Shot" },
    ],
  );
});

test("collectMessageGallery keeps bound snapshots on recordedOnly/sourceless while gating bound/asset resolution on pendingDelivery", () => {
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "image", src: "docs/diagram.png", alt: "Bound" },
          { type: "custom", name: ASSET_CHIP_NODE, text: "Outside", attributes: { rawUrl: "/outside/01.png" } },
        ],
      },
    ],
  };

  for (const overrides of [{ recordedOnly: true }, { resolveThreadId: undefined }] as const) {
    const result = collectMessageGallery(doc, {
      threadId: "t1",
      resources: [boundPng],
      assetTargets: ["docs/diagram.png"],
      ...overrides,
    });
    assert.deepEqual(
      result.map((s) => s.kind),
      ["bound"],
    );
  }

  // pendingDelivery refuses unreleased bound snapshots and ASSET_CHIP_NODE across both direct click and gallery.
  const pendingResult = collectMessageGallery(doc, {
    threadId: "t1",
    resolveThreadId: "t1",
    pendingDelivery: true,
    resources: [boundPng],
    assetTargets: ["docs/diagram.png"],
  });
  assert.deepEqual(
    pendingResult.map((s) => s.kind),
    ["local_path"],
  );
});

test("buildOpenedMessageGallery replaces clicked slots in-place via preloaded local, normalized path fallback, bound identity, and appends unlisted items", () => {
  const baseSlots = collectMessageGallery(
    {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "custom", name: ASSET_CHIP_NODE, text: "01.png", attributes: { rawUrl: "/outside/01.png" } },
            { type: "image", src: "docs/diagram.png", alt: "Diagram" },
            { type: "custom", name: ASSET_CHIP_NODE, text: "live.png", attributes: { rawUrl: "./src/live.png" } },
          ],
        },
      ],
    },
    {
      threadId: "t1",
      resolveThreadId: "t1",
      resources: [boundPng],
      assetTargets: ["docs/diagram.png"],
    },
  );

  // 1. Preloaded external image replaces slot 0 in-place.
  const preloadedOpen = buildOpenedMessageGallery(baseSlots, {
    rawUrl: "/outside/01.png",
    rawPath: "/outside/01.png",
    slot: {
      kind: "local_path",
      rawUrl: "/outside/01.png",
      rawPath: "/outside/01.png",
      name: "01.png",
      threadId: "t1",
      preloaded: {
        absolutePath: "/outside/01.png",
        blobUrl: "blob:suco/1",
        mime: "image/png",
        size: 4096,
      },
    },
  });
  assert.equal(preloadedOpen.index, 0);
  assert.equal(preloadedOpen.slots.length, 3);
  assert.equal(
    preloadedOpen.slots[0]!.kind === "local_path" ? preloadedOpen.slots[0]!.preloaded?.blobUrl : null,
    "blob:suco/1",
  );

  // 2. Live workspace upgrade with distinct rawUrl (`src/live.png` vs `./src/live.png`) hits normalized path fallback at slot 2.
  const liveRef: ResourceRef = {
    kind: "workspace_file",
    environmentId: "env",
    workspaceId: "w1",
    repoPath: "src/live.png",
    name: "live.png",
    mime: "image/png",
    size: 2048,
  };
  const liveOpen = buildOpenedMessageGallery(baseSlots, {
    rawUrl: "src/live.png",
    slot: {
      kind: "bound",
      rawUrl: "src/live.png",
      attachment: liveRef,
      mime: "image/png",
      live: { workspaceId: "w1", revision: "rev1" },
      threadId: "t1",
      tool: true,
    },
  });
  assert.equal(liveOpen.index, 2);
  assert.equal(liveOpen.slots.length, 3);
  assert.equal(liveOpen.slots[2]!.kind === "bound" ? liveOpen.slots[2]!.live?.revision : null, "rev1");

  // 3. Bound image clicked from OutputImageGrid (no rawUrl) matches slot 1 by canonical identity and preserves rawUrl.
  const gridOpen = buildOpenedMessageGallery(baseSlots, {
    slot: {
      kind: "bound",
      attachment: boundPng,
      mime: "image/png",
      threadId: "t1",
      tool: true,
    },
  });
  assert.equal(gridOpen.index, 1);
  assert.equal(gridOpen.slots.length, 3);
  assert.equal(gridOpen.slots[1]!.rawUrl, "docs/diagram.png");

  // 4. Unlisted streaming suco:// image appends cleanly at the end.
  const streamingOpen = buildOpenedMessageGallery(baseSlots, {
    rawUrl: "suco://ref/77-0",
    slot: {
      kind: "bound",
      rawUrl: "suco://ref/77-0",
      attachment: bundleImageMember,
      mime: "image/webp",
      threadId: "t1",
      tool: true,
    },
  });
  assert.equal(streamingOpen.index, 3);
  assert.equal(streamingOpen.slots.length, 4);
});

test("dynamic suco://workspace image keeps reading order, upgrades in-place, and is blocked on recordedOnly", () => {
  const wsUri = "suco://workspace/w1/a.png";
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "custom", name: ASSET_CHIP_NODE, text: "A", attributes: { rawUrl: wsUri } },
          {
            type: "custom",
            name: ASSET_CHIP_NODE,
            text: "Ignore SVG",
            attributes: { rawUrl: "suco://workspace/w1/logo.svg" },
          },
          {
            type: "custom",
            name: ASSET_CHIP_NODE,
            text: "Ignore PDF",
            attributes: { rawUrl: "suco://workspace/w1/doc.pdf" },
          },
          { type: "custom", name: ASSET_CHIP_NODE, text: "B", attributes: { rawUrl: "/outside/b.png" } },
          { type: "image", src: "docs/diagram.png", alt: "C" },
        ],
      },
    ],
  };

  const slots = collectMessageGallery(doc, {
    threadId: "t1",
    previewThreadId: "t1",
    resolveThreadId: "t1",
    resources: [boundPng],
    assetTargets: ["docs/diagram.png"],
  });
  assert.deepEqual(
    slots.map((s) => ({ kind: s.kind, rawUrl: s.rawUrl })),
    [
      { kind: "asset_locator", rawUrl: wsUri },
      { kind: "local_path", rawUrl: "/outside/b.png" },
      { kind: "bound", rawUrl: "docs/diagram.png" },
    ],
  );

  // Opening from A (hydrated live workspace image) replaces index 0 in-place -> [A, B, C] at 0.
  const liveARef: ResourceRef = {
    kind: "workspace_file",
    environmentId: "env",
    workspaceId: "w1",
    repoPath: "a.png",
    name: "a.png",
    mime: "image/png",
    size: 500,
  };
  const fromA = buildOpenedMessageGallery(slots, {
    rawUrl: wsUri,
    slot: {
      kind: "bound",
      rawUrl: wsUri,
      attachment: liveARef,
      mime: "image/png",
      live: { workspaceId: "w1", revision: "rev-a" },
      threadId: "t1",
      tool: true,
    },
  });
  assert.equal(fromA.index, 0);
  assert.deepEqual(
    fromA.slots.map((s) => s.rawUrl),
    [wsUri, "/outside/b.png", "docs/diagram.png"],
  );

  // recordedOnly strictly refuses live suco://workspace fallback.
  const recordedSlots = collectMessageGallery(doc, {
    threadId: "t1",
    recordedOnly: true,
    resources: [boundPng],
    assetTargets: ["docs/diagram.png"],
  });
  assert.deepEqual(
    recordedSlots.map((s) => s.kind),
    ["bound"],
  );
});

test("M1: streaming peek keeps resolved suco://ref in reading order while finalized unbound immutable locators stay closed", () => {
  const streamingHandle = formatShortRefHandle(55);
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "custom", name: ASSET_CHIP_NODE, text: "Streamed", attributes: { rawUrl: streamingHandle } },
          { type: "custom", name: ASSET_CHIP_NODE, text: "Outside", attributes: { rawUrl: "/outside/next.png" } },
        ],
      },
    ],
  };

  let peekCalls = 0;
  const peek = (raw: string) => {
    peekCalls++;
    return raw === streamingHandle ? ({ kind: "resolved", ref: bundleImageMember, mime: "image/webp" } as const) : null;
  };

  // While streaming, peeked suco://ref stays at index 0 (not appended to the end).
  const streamingSlots = collectMessageGallery(doc, {
    threadId: "t1",
    resolveThreadId: "t1",
    streaming: true,
    peekResolvedAsset: peek,
  });
  assert.equal(peekCalls, 1);
  assert.deepEqual(
    streamingSlots.map((s) => ({ kind: s.kind, rawUrl: s.rawUrl })),
    [
      { kind: "bound", rawUrl: streamingHandle },
      { kind: "local_path", rawUrl: "/outside/next.png" },
    ],
  );

  // Once finalized (!streaming), unbound immutable suco://ref MUST NOT consult peekResolvedAsset.
  peekCalls = 0;
  const finalizedSlots = collectMessageGallery(doc, {
    threadId: "t1",
    resolveThreadId: "t1",
    streaming: false,
    peekResolvedAsset: peek,
  });
  assert.equal(peekCalls, 0);
  assert.deepEqual(
    finalizedSlots.map((s) => ({ kind: s.kind, rawUrl: s.rawUrl })),
    [{ kind: "local_path", rawUrl: "/outside/next.png" }],
  );
});

test("M2: linked images prefer the outer previewable image destination without double-collecting nested thumbnails, and collect user-bubble loopback links", () => {
  const replyDoc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          // [![缩略图](small.png)](large.png)
          {
            type: "link",
            url: "large.png",
            content: [{ type: "image", src: "small.png", alt: "缩略图" }],
          },
          { type: "text", text: " " },
          { type: "custom", name: ASSET_CHIP_NODE, text: "下一张", attributes: { rawUrl: "next.png" } },
          { type: "text", text: " " },
          // Outer link is a webpage -> keep recursing to collect the inner local image.
          {
            type: "link",
            url: "https://example.com/details",
            content: [{ type: "image", src: "docs/diagram.png", alt: "Web Wrapped" }],
          },
        ],
      },
    ],
  };

  const replySlots = collectMessageGallery(replyDoc, {
    threadId: "t1",
    resolveThreadId: "t1",
    resources: [boundPng],
    assetTargets: ["docs/diagram.png"],
  });
  assert.deepEqual(
    replySlots.map((s) =>
      s.kind === "local_path" ? { kind: s.kind, rawPath: s.rawPath, name: s.name } : { kind: s.kind, rawUrl: s.rawUrl },
    ),
    [
      { kind: "local_path", rawPath: "large.png", name: "缩略图" },
      { kind: "local_path", rawPath: "next.png", name: "下一张" },
      { kind: "bound", rawUrl: "docs/diagram.png" },
    ],
  );

  // User bubble transformed loopback image link (with WEB_ICON_NODE prefix) + local image ref.
  const userBubbleDoc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            url: "http://127.0.0.1:4123/shot.png",
            content: [
              { type: "custom", name: WEB_ICON_NODE, text: "" },
              { type: "text", text: "Loopback Shot" },
            ],
          },
          { type: "text", text: " " },
          {
            type: "custom",
            name: FILE_REF_NODE,
            text: "local.png",
            attributes: { path: "/outside/local.png", rawUrl: "/outside/local.png" },
          },
        ],
      },
    ],
  };
  const bubbleSlots = collectMessageGallery(userBubbleDoc, {
    threadId: "t1",
    resolveThreadId: "t1",
  });
  assert.deepEqual(
    bubbleSlots.map((s) =>
      s.kind === "url"
        ? { kind: s.kind, src: s.src, name: s.name }
        : s.kind === "local_path"
          ? { kind: s.kind, rawPath: s.rawPath, name: s.name }
          : { kind: s.kind },
    ),
    [
      { kind: "url", src: "http://127.0.0.1:4123/shot.png", name: "Loopback Shot" },
      { kind: "local_path", rawPath: "/outside/local.png", name: "local.png" },
    ],
  );
});

test("R2-M3: native wrapping links reuse bound snapshots for local outer targets and keep suco:// outer wrappers non-interactive", () => {
  const outerHandle = formatShortRefHandle(77);
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          // Bound local outer target (`[![thumb](small.png)](docs/diagram.png)`): both gallery and direct click use bound snapshot.
          {
            type: "link",
            url: "docs/diagram.png",
            content: [{ type: "image", src: "small.png", alt: "Bound Outer" }],
          },
          { type: "text", text: " " },
          // Wrapping suco:// link (`[![thumb](inner.png)](suco://ref/77)`): outer is non-interactive in pressLink, keep recursing to inner image.
          {
            type: "link",
            url: outerHandle,
            content: [{ type: "image", src: "/outside/inner.png", alt: "Inner Visible" }],
          },
        ],
      },
    ],
  };

  const ctx = {
    threadId: "t1",
    resolveThreadId: "t1",
    resources: [boundPng, bundleImageMember],
    assetTargets: ["docs/diagram.png", outerHandle],
  };
  const slots = collectMessageGallery(doc, ctx);
  assert.deepEqual(
    slots.map((s) =>
      s.kind === "local_path" ? { kind: s.kind, rawPath: s.rawPath, name: s.name } : { kind: s.kind, rawUrl: s.rawUrl },
    ),
    [
      { kind: "bound", rawUrl: "docs/diagram.png" },
      { kind: "local_path", rawPath: "/outside/inner.png", name: "Inner Visible" },
    ],
  );

  const clickedBound = resolveBoundMessageImageLink(ctx, "docs/diagram.png");
  assert.equal(clickedBound?.ref, boundPng);
  assert.equal(clickedBound?.mime, "image/png");
  assert.equal(resolveBoundMessageImageLink(ctx, outerHandle), null);

  // Bound extensionless raster image (`docs/capture`) matches both direct click and gallery (including recordedOnly),
  // while `:line`, `.svg`, non-image bindings, and pendingDelivery are excluded.
  const boundCapture: ResourceRef = {
    kind: "workspace_file",
    environmentId: "env",
    workspaceId: "w1",
    repoPath: "docs/capture",
    name: "capture",
    mime: "image/png",
    size: 1200,
    digest: "sha256:capture",
  };
  const boundPdf: ResourceRef = {
    kind: "workspace_file",
    environmentId: "env",
    workspaceId: "w1",
    repoPath: "docs/report.pdf",
    name: "report.pdf",
    mime: "application/pdf",
    size: 1200,
    digest: "sha256:pdf",
  };
  const extlessCtx = {
    threadId: "t1",
    recordedOnly: true,
    resources: [boundCapture, boundPdf],
    assetTargets: ["docs/capture", "docs/report.pdf"],
  };
  const extlessDoc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "link", url: "docs/capture", content: [{ type: "image", src: "small.png", alt: "NoExt" }] },
          {
            type: "custom",
            name: FILE_REF_NODE,
            text: "NoExtChip",
            attributes: { path: "docs/capture", rawUrl: "docs/capture" },
          },
          { type: "link", url: "docs/report.pdf", content: [{ type: "image", src: "small.png", alt: "Pdf" }] },
        ],
      },
    ],
  };
  assert.equal(resolveBoundMessageImageLink(extlessCtx, "docs/capture")?.ref, boundCapture);
  assert.equal(resolveBoundMessageImageLink(extlessCtx, "docs/capture:10"), null);
  assert.equal(resolveBoundMessageImageLink(extlessCtx, "docs/report.pdf"), null);
  assert.equal(resolveBoundMessageImageLink({ ...extlessCtx, pendingDelivery: true }, "docs/capture"), null);
  assert.deepEqual(
    collectMessageGallery(extlessDoc, extlessCtx).map((s) => ({ kind: s.kind, rawUrl: s.rawUrl })),
    [{ kind: "bound", rawUrl: "docs/capture" }],
  );
  // pendingDelivery aligns gallery with direct click: neither native link nor FILE_REF reuses unreleased bound snapshots.
  assert.deepEqual(
    collectMessageGallery(extlessDoc, {
      ...extlessCtx,
      recordedOnly: false,
      resolveThreadId: "t1",
      pendingDelivery: true,
    }).map((s) => ({ kind: s.kind, rawUrl: s.rawUrl })),
    [{ kind: "local_path", rawUrl: "small.png" }],
  );
  assert.deepEqual(collectMessageGallery(extlessDoc, { ...extlessCtx, pendingDelivery: true }), []);
});

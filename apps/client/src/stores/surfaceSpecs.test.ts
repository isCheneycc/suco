import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, UserInputRef, WorkspaceFileRef } from "@suco/protocol/client";
import {
  classifyPreviewContent,
  classifyTabPreviewContent,
  defaultFileModeForKind,
  fileModeSegments,
  isHtmlArtifactResource,
  isLiveWorkspaceFileTab,
  isSharedWorkbenchSlot,
  SHARED_CHANGES_SLOT,
  SHARED_DELEGATIONS_SLOT,
  SHARED_FILE_SLOT,
  SURFACE_SPECS,
  surfaceAllowsPreviewTab,
  surfaceCanReuseInstance,
  surfaceConversationId,
  surfaceIsSharedSlot,
  surfaceKeepsFileTree,
  surfaceMatchesRequest,
  surfacePruneTargetThreadId,
  surfaceResetsOnPrune,
  surfaceRetentionClass,
  surfaceSlotKey,
  surfaceSupportsFileMode,
  tableDelimiterFor,
  type Tab,
} from "./surfaceSpecs.ts";

function wsResource(repoPath: string, mime = "application/octet-stream", digest?: string): WorkspaceFileRef {
  return {
    kind: "workspace_file",
    environmentId: "env-1",
    workspaceId: "ws-1",
    repoPath,
    name: repoPath.split("/").at(-1) ?? repoPath,
    mime,
    size: 256,
    ...(digest ? { digest } : {}),
  };
}

function artifactResource(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    kind: "artifact_revision",
    environmentId: "env-1",
    artifactId: "11111111-1111-4111-8111-111111111111",
    revisionId: "22222222-2222-4222-8222-222222222222",
    manifestId: "33333333-3333-4333-8333-333333333333",
    entryPath: "preview.html",
    title: "Interactive Demo",
    artifactKind: "html",
    mime: "text/html",
    size: 1024,
    ...overrides,
  };
}

function inputResource(name: string, mime: string): UserInputRef {
  return {
    kind: "user_input",
    environmentId: "env-1",
    inputId: "44444444-4444-4444-8444-444444444444",
    blobDigest: "a".repeat(64),
    mediaKind: "file",
    name,
    mime,
    size: 512,
  };
}

function fileTab(
  id: number,
  resource: WorkspaceFileRef | ArtifactRef | UserInputRef,
  extra: Partial<Extract<Tab, { kind: "file" }>> = {},
): Extract<Tab, { kind: "file" }> {
  return {
    id,
    kind: "file",
    sourceThreadId: "owner-1",
    key: {
      environmentId: "env-1",
      workspaceId: "ws-1",
      checkoutId: null,
      resource,
    },
    ...extra,
  };
}

describe("surfaceSpecs preview content classifier (SSOT)", () => {
  test("classifies markdown (.md/.markdown/.mdx and MIME), table, image, pdf, binary, and code uniformly", () => {
    assert.equal(classifyPreviewContent({ name: "README.md" }), "markdown");
    assert.equal(classifyPreviewContent({ name: "docs/guide.markdown" }), "markdown");
    assert.equal(classifyPreviewContent({ name: "docs/page.MDX" }), "markdown");
    assert.equal(classifyPreviewContent({ name: "CHANGELOG", mime: "text/markdown; charset=utf-8" }), "markdown");

    assert.equal(classifyPreviewContent({ name: "data.csv" }), "table");
    assert.equal(classifyPreviewContent({ name: "metrics.TSV" }), "table");
    assert.equal(classifyPreviewContent({ name: "export", mime: "text/csv" }), "table");
    assert.equal(classifyPreviewContent({ name: "export", mime: "text/tab-separated-values" }), "table");

    assert.equal(classifyPreviewContent({ name: "shot.png" }), "image");
    assert.equal(classifyPreviewContent({ name: "photo.HEIC" }), "image");
    assert.equal(classifyPreviewContent({ name: "blob", mime: "image/webp" }), "image");
    assert.equal(classifyPreviewContent({ name: "blob", tabKind: "image" }), "image");
    // SVG is XML text rendered by SourceViewer, never raster ImageViewer.
    assert.equal(classifyPreviewContent({ name: "icon.svg", mime: "image/svg+xml" }), "code");

    assert.equal(classifyPreviewContent({ name: "report.pdf" }), "pdf");
    assert.equal(classifyPreviewContent({ name: "blob", mime: "application/pdf" }), "pdf");
    assert.equal(classifyPreviewContent({ name: "blob", tabKind: "pdf" }), "pdf");
    assert.equal(classifyPreviewContent({ name: "report.pdf", mime: "application/pdf", binary: true }), "pdf");

    assert.equal(classifyPreviewContent({ name: "archive.bin", binary: true }), "binary");
    assert.equal(classifyPreviewContent({ name: "src/app.ts", binary: false }), "code");
  });

  test("enforces strict security boundary: only Host CSP-managed entry HTML artifacts classify as html_artifact", () => {
    const htmlArt = artifactResource({ mime: "text/html; charset=utf-8" });
    assert.equal(isHtmlArtifactResource(htmlArt), true);
    assert.equal(classifyPreviewContent({ name: htmlArt.entryPath, resource: htmlArt }), "html_artifact");

    const entryMemberArt = artifactResource({ memberPath: "preview.html" });
    assert.equal(isHtmlArtifactResource(entryMemberArt), true);
    assert.equal(classifyPreviewContent({ name: "preview.html", resource: entryMemberArt }), "html_artifact");

    // Non-entry member files inside an HTML bundle must open as source/media, not re-launch the root entry.
    const nestedMember = artifactResource({ memberPath: "nested.html", mime: "text/html" });
    assert.equal(isHtmlArtifactResource(nestedMember), false);
    assert.equal(classifyPreviewContent({ name: "nested.html", resource: nestedMember }), "code");

    const cssMember = artifactResource({ memberPath: "styles.css", mime: "text/css" });
    assert.equal(isHtmlArtifactResource(cssMember), false);
    assert.equal(classifyPreviewContent({ name: "styles.css", resource: cssMember }), "code");

    // Ordinary workspace .html/.htm files and user_input/external HTML NEVER execute as html_artifact.
    const wsHtml = wsResource("index.html", "text/html");
    assert.equal(isHtmlArtifactResource(wsHtml), false);
    assert.equal(classifyPreviewContent({ name: "index.html", mime: "text/html", resource: wsHtml }), "code");
    assert.equal(
      classifyPreviewContent({ name: "page.htm", mime: "text/html", resource: wsResource("page.htm") }),
      "code",
    );

    const inputHtml = inputResource("uploaded.html", "text/html");
    assert.equal(isHtmlArtifactResource(inputHtml), false);
    assert.equal(classifyPreviewContent({ name: "uploaded.html", mime: "text/html", resource: inputHtml }), "code");

    assert.equal(
      classifyTabPreviewContent({
        id: 1,
        kind: "external",
        sourceThreadId: "t1",
        previewSessionId: "ps-1",
        name: "local.html",
      }),
      "code",
    );
  });

  test("computes consistent mode defaults and toolbar segments for all preview kinds", () => {
    assert.equal(defaultFileModeForKind("markdown"), "preview");
    assert.equal(defaultFileModeForKind("markdown", 42), "source");
    assert.equal(defaultFileModeForKind("table"), "preview");
    assert.equal(defaultFileModeForKind("html_artifact"), "preview");
    assert.equal(defaultFileModeForKind("code"), "source");

    assert.deepEqual(fileModeSegments("markdown", { hasDiff: true }), [
      { id: "preview", labelKey: "workbench.preview" },
      { id: "source", labelKey: "workbench.source" },
      { id: "diff", labelKey: "workbench.diff" },
    ]);
    assert.deepEqual(fileModeSegments("table"), [
      { id: "preview", labelKey: "workbench.table" },
      { id: "source", labelKey: "workbench.source" },
    ]);
    assert.deepEqual(fileModeSegments("html_artifact"), [
      { id: "preview", labelKey: "workbench.preview" },
      { id: "source", labelKey: "workbench.source" },
    ]);
    assert.deepEqual(fileModeSegments("image", { hasDiff: true, isMedia: true }), [
      { id: "source", labelKey: "workbench.preview" },
      { id: "diff", labelKey: "workbench.diff" },
    ]);
    assert.deepEqual(fileModeSegments("code"), [{ id: "source", labelKey: "workbench.source" }]);
  });

  test("S1: resolves table delimiter from MIME and filename extension", () => {
    assert.equal(tableDelimiterFor("export", "text/tab-separated-values"), "\t");
    assert.equal(tableDelimiterFor("export", "text/tab-separated-values; charset=utf-8"), "\t");
    assert.equal(tableDelimiterFor("data.txt", "text/tab-separated-values"), "\t");
    assert.equal(tableDelimiterFor("metrics.tsv", "application/octet-stream"), "\t");
    assert.equal(tableDelimiterFor("metrics.TSV"), "\t");
    assert.equal(tableDelimiterFor("data.csv", "text/csv"), ",");
    assert.equal(tableDelimiterFor("data.tsv", "text/csv"), ",");
    assert.equal(tableDelimiterFor("export", "text/plain"), ",");
  });
});

describe("SURFACE_SPECS exhaustive tab policies", () => {
  test("covers every Tab kind with retention, slot keys, matching, reuse, and pruning rules", () => {
    const kinds = Object.keys(SURFACE_SPECS).toSorted();
    assert.deepEqual(kinds, ["changes", "child", "delegations", "external", "file", "folder", "image", "pdf", "side"]);

    const htmlArtTab = fileTab(1, artifactResource());
    const htmlArtSourceTab = fileTab(2, artifactResource(), { manualMode: "source" });
    const wsHtmlTab = fileTab(3, wsResource("index.html", "text/html"));
    const mdxTab = fileTab(4, wsResource("guide.mdx"));
    const mdxSourceTab = fileTab(5, wsResource("guide.mdx"), { manualMode: "source" });
    const changesTab: Tab = { id: 6, kind: "changes", sourceThreadId: "owner-1" };
    const sideTab: Tab = { id: 7, kind: "side", sourceThreadId: "owner-1", targetThreadId: "side-1" };
    const childTab: Tab = { id: 8, kind: "child", sourceThreadId: "owner-1", targetThreadId: "child-1" };
    const delListTab: Tab = { id: 9, kind: "delegations", sourceThreadId: "owner-1", inspectedChildId: null };
    const delInspectTab: Tab = { id: 10, kind: "delegations", sourceThreadId: "owner-1", inspectedChildId: "child-1" };
    const folderTab: Tab = { id: 11, kind: "folder", sourceThreadId: "owner-1", workspaceId: "ws-1", name: "app" };

    // HTML artifacts always unmount immediately on hide (zero resident WebKit process) and never use shared file slot.
    assert.equal(surfaceRetentionClass(htmlArtTab), "unmount");
    assert.equal(surfaceRetentionClass(htmlArtSourceTab), "unmount");
    assert.equal(surfaceIsSharedSlot(htmlArtTab), false);
    assert.notEqual(surfaceSlotKey("owner-1", htmlArtTab), SHARED_FILE_SLOT);

    // Workspace HTML stays source code with grace-heavy retention in the shared file slot.
    assert.equal(surfaceRetentionClass(wsHtmlTab), "grace-heavy");
    assert.equal(isLiveWorkspaceFileTab(wsHtmlTab), true);
    assert.equal(surfaceSlotKey("owner-1", wsHtmlTab), SHARED_FILE_SLOT);
    assert.equal(isSharedWorkbenchSlot(surfaceSlotKey("owner-1", wsHtmlTab)), true);

    // .mdx behaves identically to .md for retention.
    assert.equal(surfaceRetentionClass(mdxTab), "unmount");
    assert.equal(surfaceRetentionClass(mdxSourceTab), "grace-heavy");

    // Shared slot assignments.
    assert.equal(surfaceSlotKey("owner-1", changesTab), SHARED_CHANGES_SLOT);
    assert.equal(surfaceSlotKey("owner-1", delListTab), SHARED_DELEGATIONS_SLOT);
    assert.notEqual(surfaceSlotKey("owner-1", delInspectTab), SHARED_DELEGATIONS_SLOT);

    // Conversation & tree & mode flags.
    assert.equal(surfaceConversationId(sideTab), "side-1");
    assert.equal(surfaceConversationId(childTab), "child-1");
    assert.equal(surfaceConversationId(delInspectTab), "child-1");
    assert.equal(surfaceConversationId(delListTab), null);
    assert.equal(surfaceConversationId(changesTab), null);
    assert.equal(surfaceSupportsFileMode(wsHtmlTab), true);
    assert.equal(surfaceSupportsFileMode(changesTab), false);
    assert.equal(surfaceKeepsFileTree(wsHtmlTab), true);
    assert.equal(surfaceKeepsFileTree(folderTab), true);
    assert.equal(surfaceKeepsFileTree(changesTab), false);
    assert.equal(surfaceAllowsPreviewTab(wsHtmlTab), true);
    assert.equal(surfaceAllowsPreviewTab(folderTab), false);

    // Matching, rebinding reuse, and pruning.
    assert.equal(surfaceMatchesRequest(changesTab, { kind: "changes", sourceThreadId: "child-1" }), true);
    assert.equal(surfaceCanReuseInstance(changesTab, { kind: "changes", sourceThreadId: "child-1" }), false);
    assert.equal(surfaceCanReuseInstance(changesTab, { kind: "changes", sourceThreadId: "owner-1" }), true);
    assert.equal(
      surfaceCanReuseInstance(sideTab, { kind: "side", sourceThreadId: "owner-1", targetThreadId: "side-2" }),
      false,
    );
    assert.equal(
      surfaceCanReuseInstance(sideTab, { kind: "side", sourceThreadId: "owner-1", targetThreadId: "side-1" }),
      true,
    );

    assert.equal(surfacePruneTargetThreadId(delInspectTab), "child-1");
    assert.equal(surfaceResetsOnPrune(delInspectTab), true);
    assert.equal(surfacePruneTargetThreadId(changesTab), "owner-1");
    assert.equal(surfaceResetsOnPrune(changesTab), false);
  });
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ArtifactRef, UserInputRef, WorkspaceFileRef } from "@suco/protocol/client";
import {
  classifyPreviewContent,
  classifyTabPreviewContent,
  isHtmlArtifactResource,
  tableDelimiterFor,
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

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  fileCategory,
  fileFormatLabel,
  isPathLikeLabel,
  resourceMetaPath,
  shouldMiddleTruncateFileLabel,
  splitLineSuffix,
  fileIcon,
} from "./filePresentation.ts";

describe("fileCategory, line suffix splitting, and label heuristics", () => {
  test("classifies all 10 file categories including pdf, MIME fallbacks, special basenames, and trailing-slash folders", () => {
    assert.equal(fileCategory("reports/summary.pdf"), "pdf");
    assert.equal(fileCategory("REPORT.PDF"), "pdf");
    assert.equal(fileCategory("blob-without-ext", "application/pdf"), "pdf");
    assert.equal(fileCategory("blob-without-ext", "image/png"), "media");
    assert.equal(fileCategory("blob-without-ext", "text/csv; charset=utf-8"), "data");
    assert.equal(fileCategory("apps/client/App.tsx:42"), "code");
    assert.equal(fileCategory("main.rs"), "code");
    assert.equal(fileCategory("docs/PRD.md#L10"), "text");
    assert.equal(fileCategory("README"), "text");
    assert.equal(fileCategory("hello-suco.txt"), "text");
    assert.equal(fileCategory("apps/client/nsh.json"), "config");
    assert.equal(fileCategory("Dockerfile"), "config");
    assert.equal(fileCategory("Makefile:12"), "config");
    assert.equal(fileCategory(".env.local"), "config");
    assert.equal(fileCategory("migrations/001.sql"), "data");
    assert.equal(fileCategory("data/users.csv"), "data");
    assert.equal(fileCategory("assets/logo.png"), "media");
    assert.equal(fileCategory("demo.mp4"), "media");
    assert.equal(fileCategory("scripts/release.sh"), "shell");
    assert.equal(fileCategory("dist/Suco.dmg"), "archive");
    assert.equal(fileCategory("bundle.tar.gz"), "archive");
    assert.equal(fileCategory("apps/client/src/"), "folder");
    assert.equal(fileCategory("unknown.xyz"), "file");
    assert.equal(fileCategory("bin/mytool"), "file");
  });

  test("fileFormatLabel derives uppercase format labels from extension or MIME", () => {
    assert.equal(fileFormatLabel("reports/summary.pdf"), "PDF");
    assert.equal(fileFormatLabel("data/users.csv"), "CSV");
    assert.equal(fileFormatLabel("docs/index.html#L10"), "HTML");
    assert.equal(fileFormatLabel("archive.7z"), "7Z");
    assert.equal(fileFormatLabel("noext", "application/pdf"), "PDF");
    assert.equal(fileFormatLabel("报告 v2.0", "application/pdf"), "PDF");
    assert.equal(fileFormatLabel("报告 v2.0"), "");
    assert.equal(fileFormatLabel("noext", "image/webp"), "WEBP");
    assert.equal(fileFormatLabel("noext", "application/octet-stream"), "");
    assert.equal(fileFormatLabel("Makefile"), "");
    // R1-5: `#` and `?` inside directory segments must not truncate the path before extracting basename.
    assert.equal(fileFormatLabel("reports.md#1/final.pdf", "application/pdf"), "PDF");
    assert.equal(fileFormatLabel("reports.md?v=1/final.pdf", "application/pdf"), "PDF");
    assert.equal(fileCategory("reports.md#1/final.pdf", "application/pdf"), "pdf");
  });

  test("R1-1: resourceMetaPath uses actual artifact entry/member/filePath instead of customizable display title", () => {
    const pdfVersionedTitle = {
      kind: "artifact_revision" as const,
      entryPath: "reports/final.pdf",
      title: "报告 v2.0",
    };
    const path1 = resourceMetaPath(pdfVersionedTitle);
    assert.equal(path1, "reports/final.pdf");
    assert.equal(fileCategory(path1, "application/pdf"), "pdf");
    assert.equal(fileFormatLabel(path1, "application/pdf"), "PDF");

    const pdfMdTitle = {
      kind: "artifact_revision" as const,
      entryPath: "reports/final.pdf",
      title: "报告.md",
    };
    const path2 = resourceMetaPath(pdfMdTitle);
    assert.equal(path2, "reports/final.pdf");
    assert.equal(fileCategory(path2, "application/pdf"), "pdf");
    assert.equal(fileFormatLabel(path2, "application/pdf"), "PDF");

    const bundleMember = {
      kind: "artifact_revision" as const,
      entryPath: "index.html",
      memberPath: "charts/data.csv",
      title: "Dashboard v1.0",
    };
    assert.equal(resourceMetaPath(bundleMember), "charts/data.csv");
    assert.equal(resourceMetaPath(bundleMember, "assets/cover.png"), "assets/cover.png");
    assert.equal(
      resourceMetaPath({ kind: "workspace_file", repoPath: "docs/spec.pdf", name: "spec.pdf" }),
      "docs/spec.pdf",
    );
    assert.equal(resourceMetaPath({ kind: "user_input", name: "报告 v2.0" }), "报告 v2.0");
  });

  test("splitLineSuffix preserves the display label", () => {
    assert.deepEqual(splitLineSuffix("Message.tsx:167"), { base: "Message.tsx", lineSuffix: ":167" });
    assert.deepEqual(splitLineSuffix("src/app.ts:12:5"), { base: "src/app.ts", lineSuffix: ":12:5" });
    assert.deepEqual(splitLineSuffix("docs/PRD.md#L42-L50"), { base: "docs/PRD.md", lineSuffix: "#L42-L50" });
    assert.deepEqual(splitLineSuffix("README.md"), { base: "README.md", lineSuffix: "" });
    assert.deepEqual(splitLineSuffix(":12"), { base: ":12", lineSuffix: "" });
  });

  test("isPathLikeLabel distinguishes file paths from natural-language anchor prose", () => {
    assert.equal(isPathLikeLabel("Message.tsx:167"), true);
    assert.equal(isPathLikeLabel("hello-suco.txt"), true);
    assert.equal(isPathLikeLabel("Makefile"), true);
    assert.equal(isPathLikeLabel("src/docs/"), true);
    assert.equal(isPathLikeLabel("发布脚本说明"), false);
    assert.equal(isPathLikeLabel("see the release script"), false);
  });
});

test("shouldMiddleTruncateFileLabel detects ASCII paths, CJK/spaced extensions, and line suffixes", () => {
  assert.equal(shouldMiddleTruncateFileLabel("~/.loom/task-memory/projects/hash/arrival-reissue.md", true), true);
  assert.equal(shouldMiddleTruncateFileLabel("采购到货红冲后批量重新开单方案说明.md"), true);
  assert.equal(shouldMiddleTruncateFileLabel("2026 Q4 Procurement Reissue Specification Report.pdf"), true);
  assert.equal(shouldMiddleTruncateFileLabel("archive-bundle.7z"), true);
  assert.equal(shouldMiddleTruncateFileLabel("docs/中文目录/设计说明"), true);
  assert.equal(shouldMiddleTruncateFileLabel("发布脚本说明:18"), true);
  assert.equal(shouldMiddleTruncateFileLabel("Makefile"), true);
  assert.equal(shouldMiddleTruncateFileLabel("采购到货红冲后批量重新开单详细说明文档"), false);
  assert.equal(shouldMiddleTruncateFileLabel("版本 1.2 说明"), false);
  assert.equal(shouldMiddleTruncateFileLabel("省略号..."), false);
});

test("JSON files share the config tone but have a dedicated icon across paths and line references", () => {
  for (const path of ["package.json", "src/settings.JSONC:42", "project.json5#L18"]) {
    assert.equal(fileCategory(path), "config");
    assert.equal(fileIcon(path), "fileJson");
  }
  assert.equal(fileIcon("config.yaml"), "fileConfig");
  assert.equal(fileIcon("data.jsonl"), "fileData");
  assert.equal(fileIcon("data.ndjson"), "fileData");
  assert.equal(fileIcon("upload", fileCategory("upload", "application/json")), "fileConfig");
  assert.equal(fileIcon("unknown", "media"), "fileMedia");
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  asFileTarget,
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  type DocBlock,
  type DocInline,
  EXT_ICON_NODE,
  FILE_CATEGORY_META,
  FILE_LINK_SCHEME,
  FILE_REF_NODE,
  fileCategory,
  fileFormatLabel,
  formatFileTargetPath,
  isExternalWebUrl,
  isPathLikeLabel,
  linkFilePaths,
  linkTarget,
  type MarkdownDocument,
  markdownSummary,
  resourceMetaPath,
  splitLineSuffix,
  transformDocument,
} from "./fileLinks.ts";

test("what reads as a file: folders, known extensions, lines", () => {
  assert.deepEqual(asFileTarget("src/app.ts"), { path: "src/app.ts" });
  assert.deepEqual(asFileTarget("src/app.ts:12"), { path: "src/app.ts", line: 12 });
  assert.deepEqual(asFileTarget("/abs/x.tsx:3:7"), { path: "/abs/x.tsx", line: 3 });
  assert.deepEqual(asFileTarget("docs/PRD.md#L438"), { path: "docs/PRD.md", line: 438 });
  assert.deepEqual(asFileTarget("README.md"), { path: "README.md" });
  assert.deepEqual(asFileTarget("~/notes/a.txt"), { path: "~/notes/a.txt" });
  for (const text of ["process.env", "e.g.", "v1.2", "foo()", "a b.ts", "pnpm check", "1.5"]) {
    assert.equal(asFileTarget(text), null, text);
  }
});

test("code spans that are paths become links; fences, other code and links stay", () => {
  const md = [
    "See `src/app.ts:12` and `pnpm check`.",
    "Already [`a.ts`](a.ts) linked, and [see `src/app.ts` docs](https://example.org/docs) too.",
    "```ts",
    "const x = `src/inside.ts`;",
    "```",
    "Then `README.md`.",
  ].join("\n");
  const out = linkFilePaths(md).split("\n");
  assert.equal(out[0], `See [\`src/app.ts:12\`](${FILE_LINK_SCHEME}src%2Fapp.ts%3A12) and \`pnpm check\`.`);
  assert.equal(out[1], "Already [`a.ts`](a.ts) linked, and [see `src/app.ts` docs](https://example.org/docs) too.");
  assert.equal(out[3], "const x = `src/inside.ts`;");
  assert.equal(out[5], `Then [\`README.md\`](${FILE_LINK_SCHEME}README.md).`);
});

test("R5-1: fenced code blocks inside blockquotes and list items are untouched while surrounding prose is linked", () => {
  const md = [
    "> Check `src/prose.ts` before editing:",
    "> ```js",
    "> const p = `src/app.ts`;",
    "> ```",
    "- ```js",
    "  const q = `src/list.ts`;",
    "  ```",
    "After `docs/PRD.md`.",
  ].join("\n");
  const out = linkFilePaths(md).split("\n");
  assert.equal(out[0], `> Check [\`src/prose.ts\`](${FILE_LINK_SCHEME}src%2Fprose.ts) before editing:`);
  assert.equal(out[2], "> const p = `src/app.ts`;");
  assert.equal(out[5], "  const q = `src/list.ts`;");
  assert.equal(out[7], `After [\`docs/PRD.md\`](${FILE_LINK_SCHEME}docs%2FPRD.md).`);
});

test("R6-1: large >65,535-line fenced code blocks do not overflow argument limits in linkFilePaths", () => {
  const md = `\`\`\`txt\n${"a\n".repeat(70_000)}\`\`\``;
  assert.equal(linkFilePaths(md), md);
});

test("pressed links: files open in the editor, the rest as URLs", () => {
  assert.deepEqual(linkTarget(`${FILE_LINK_SCHEME}src%2Fapp.ts%3A12`), { path: "src/app.ts", line: 12 });
  assert.deepEqual(linkTarget("file:///Users/me/a.ts"), { path: "/Users/me/a.ts" });
  assert.deepEqual(linkTarget("/Users/me/app/x.ts:4"), { path: "/Users/me/app/x.ts", line: 4 });
  assert.deepEqual(linkTarget("src/a.ts#L9"), { path: "src/a.ts", line: 9 });
  assert.deepEqual(linkTarget("My%20Docs/a.ts#L4"), { path: "My Docs/a.ts", line: 4 });
  assert.deepEqual(linkTarget("文档/说明.md"), { path: "文档/说明.md" });
  assert.deepEqual(linkTarget("/abs/Makefile:3"), { path: "/abs/Makefile", line: 3 });
  assert.deepEqual(linkTarget("file:///Users/me/My%20Docs/b.ts"), { path: "/Users/me/My Docs/b.ts" });
  assert.deepEqual(linkTarget("src/report%23final.md"), { path: "src/report#final.md" });
  assert.deepEqual(linkTarget("README.md:12"), { path: "README.md", line: 12 });
  assert.deepEqual(linkTarget("Makefile:12"), { path: "Makefile", line: 12 });
  assert.deepEqual(linkTarget("guide.ipynb:4"), { path: "guide.ipynb", line: 4 });
  assert.deepEqual(linkTarget("file://localhost/Users/me/app.ts"), { path: "/Users/me/app.ts" });
  assert.deepEqual(linkTarget("FILE:///Users/me/app.ts:9"), { path: "/Users/me/app.ts", line: 9 });
  assert.deepEqual(linkTarget("FILE://LOCALHOST/Users/me/app.ts"), { path: "/Users/me/app.ts" });
  assert.equal(linkTarget("file://other-host/Users/me/app.ts"), null);
  assert.equal(linkTarget("file:relative.ts"), null);
  assert.equal(linkTarget(`${FILE_LINK_SCHEME}%ZZ`), null);
  assert.equal(linkTarget("localhost:3000"), null);
  assert.equal(linkTarget("https://example.com/a.ts"), null);
  assert.equal(linkTarget("mailto:a@b.c"), null);
  assert.equal(linkTarget("#heading"), null);
});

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

    // Every category has an icon, tint class, and soft badge fill.
    assert.equal(Object.keys(FILE_CATEGORY_META).length, 10);
    assert.deepEqual(FILE_CATEGORY_META.pdf, {
      icon: "fileText",
      color: "text-destructive",
      badgeBg: "bg-destructive/15",
    });
    for (const meta of Object.values(FILE_CATEGORY_META)) {
      assert.ok(meta.icon && meta.color && meta.badgeBg);
    }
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

  test("splitLineSuffix and formatFileTargetPath", () => {
    assert.deepEqual(splitLineSuffix("Message.tsx:167"), { base: "Message.tsx", lineSuffix: ":167" });
    assert.deepEqual(splitLineSuffix("src/app.ts:12:5"), { base: "src/app.ts", lineSuffix: ":12:5" });
    assert.deepEqual(splitLineSuffix("docs/PRD.md#L42-L50"), { base: "docs/PRD.md", lineSuffix: "#L42-L50" });
    assert.deepEqual(splitLineSuffix("README.md"), { base: "README.md", lineSuffix: "" });
    assert.deepEqual(splitLineSuffix(":12"), { base: ":12", lineSuffix: "" });
    assert.equal(formatFileTargetPath({ path: "/abs/a.ts", line: 12 }), "/abs/a.ts:12");
    assert.equal(formatFileTargetPath({ path: "/abs/a.ts" }), "/abs/a.ts");
  });

  test("isPathLikeLabel distinguishes file paths from natural-language anchor prose", () => {
    assert.equal(isPathLikeLabel("Message.tsx:167", false), true);
    assert.equal(isPathLikeLabel("hello-suco.txt", false), true);
    assert.equal(isPathLikeLabel("Makefile", false), true);
    assert.equal(isPathLikeLabel("src/docs/", false), true);
    assert.equal(isPathLikeLabel("发布脚本说明", false), false);
    assert.equal(isPathLikeLabel("see the release script", false), false);
    assert.equal(isPathLikeLabel("anything", true), true);
    assert.equal(isExternalWebUrl("https://example.com"), true);
    assert.equal(isExternalWebUrl("http://example.com"), true);
    assert.equal(isExternalWebUrl("#heading"), false);
    assert.equal(isExternalWebUrl("mailto:a@b.c"), false);
  });
});

const isFileRef = (node: DocInline | undefined) => node?.type === "custom" && node.name === FILE_REF_NODE;

describe("transformDocument AST rewriting", () => {
  test("converts file-path code spans and local file links, preserves ordinary code, adds ext-icon to web links, and exempts pure-image links and #anchors", () => {
    const doc: MarkdownDocument = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "code", code: "src/app.ts:12" },
            { type: "text", text: " and " },
            { type: "code", code: "pnpm check" },
            { type: "text", text: " and " },
            { type: "code", code: "process.env" },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "link",
              url: "file:///Users/me/hello-suco.txt",
              content: [{ type: "text", text: "hello-suco.txt" }],
            },
            {
              type: "link",
              url: "scripts/release.sh#L18",
              content: [{ type: "text", text: "发布脚本说明" }],
            },
            {
              type: "link",
              url: "https://example.com/docs",
              content: [
                { type: "text", text: "Docs " },
                { type: "code", code: "src/app.ts" },
              ],
            },
            {
              type: "link",
              url: "#section-1",
              content: [{ type: "text", text: "Jump" }],
            },
            // Pure-image links must remain completely untouched (no file-ref, no ext-icon).
            {
              type: "link",
              url: "large.png",
              content: [{ type: "image", src: "small.png", alt: "shot" }],
            },
            {
              type: "link",
              url: "https://example.com/img",
              content: [{ type: "image", src: "https://example.com/a.png", alt: "webshot" }],
            },
          ],
        },
      ],
    };

    const out = transformDocument(doc, { files: true });
    const p0 = (out.blocks[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.equal(p0[0]!.type, "custom");
    if (p0[0]!.type === "custom") {
      assert.equal(p0[0]!.name, FILE_REF_NODE);
      assert.equal(p0[0]!.text, "src/app.ts:12");
      assert.equal(p0[0]!.attributes?.path, "src/app.ts");
      assert.equal(p0[0]!.attributes?.line, "12");
      assert.equal(p0[0]!.attributes?.base, "src/app.ts");
      assert.equal(p0[0]!.attributes?.lineSuffix, ":12");
      assert.equal(p0[0]!.attributes?.category, "code");
      assert.equal(p0[0]!.attributes?.mono, "1");
    }
    assert.deepEqual(p0[2], { type: "code", code: "pnpm check" });
    assert.deepEqual(p0[4], { type: "code", code: "process.env" });

    const p1 = (out.blocks[1] as Extract<DocBlock, { type: "paragraph" }>).content;
    // file:/// link -> file-ref with mono=1
    assert.equal(p1[0]!.type, "custom");
    if (p1[0]!.type === "custom") {
      assert.equal(p1[0]!.name, FILE_REF_NODE);
      assert.equal(p1[0]!.attributes?.path, "/Users/me/hello-suco.txt");
      assert.equal(p1[0]!.attributes?.category, "text");
      assert.equal(p1[0]!.attributes?.mono, "1");
    }
    // Natural-language anchor -> file-ref with mono=0 and line=18, no invented lineSuffix
    assert.equal(p1[1]!.type, "custom");
    if (p1[1]!.type === "custom") {
      assert.equal(p1[1]!.name, FILE_REF_NODE);
      assert.equal(p1[1]!.attributes?.path, "scripts/release.sh");
      assert.equal(p1[1]!.attributes?.line, "18");
      assert.equal(p1[1]!.attributes?.category, "shell");
      assert.equal(p1[1]!.attributes?.base, "发布脚本说明");
      assert.equal(p1[1]!.attributes?.lineSuffix, "");
      assert.equal(p1[1]!.attributes?.mono, "0");
    }
    // Web link -> keeps inner code span intact and appends ext-icon with empty text
    assert.equal(p1[2]!.type, "link");
    if (p1[2]!.type === "link") {
      assert.equal(p1[2]!.content.length, 3);
      assert.deepEqual(p1[2]!.content[1], { type: "code", code: "src/app.ts" });
      assert.deepEqual(p1[2]!.content[2], { type: "custom", name: EXT_ICON_NODE, text: "" });
    }
    // Anchor link -> no ext-icon
    assert.equal(p1[3]!.type, "link");
    if (p1[3]!.type === "link") assert.equal(p1[3]!.content.length, 1);
    // Pure-image links -> untouched
    assert.equal(p1[4]!.type, "link");
    if (p1[4]!.type === "link") assert.equal(p1[4]!.content.length, 1);
    assert.equal(p1[5]!.type, "link");
    if (p1[5]!.type === "link") assert.equal(p1[5]!.content.length, 1);
  });

  test("recurses through nested containers (heading, blockquote, list, table, details, strong, footnotes) and skips codeBlock", () => {
    const fileCode: DocInline = { type: "code", code: "nsh.json" };
    const doc: MarkdownDocument = {
      blocks: [
        { type: "heading", level: 2, content: [{ type: "strong", content: [fileCode] }] },
        { type: "blockquote", children: [{ type: "paragraph", content: [fileCode] }] },
        { type: "list", items: [{ children: [{ type: "paragraph", content: [fileCode] }] }] },
        {
          type: "table",
          head: [{ content: [fileCode] }],
          rows: [[{ content: [fileCode] }]],
        },
        { type: "details", summary: [fileCode], children: [{ type: "paragraph", content: [fileCode] }] },
        { type: "codeBlock", language: "ts", code: "const p = 'nsh.json';" },
      ],
      footnotes: [{ label: "1", index: 1, children: [{ type: "paragraph", content: [fileCode] }] }],
    };

    const out = transformDocument(doc, { files: true });

    const h = out.blocks[0] as Extract<DocBlock, { type: "heading" }>;
    const strong = h.content[0];
    assert.ok(strong && strong.type === "strong" && isFileRef(strong.content[0]));
    const bq = out.blocks[1] as Extract<DocBlock, { type: "blockquote" }>;
    assert.ok(isFileRef((bq.children[0] as Extract<DocBlock, { type: "paragraph" }>).content[0]));
    const list = out.blocks[2] as Extract<DocBlock, { type: "list" }>;
    assert.ok(isFileRef((list.items[0]!.children[0] as Extract<DocBlock, { type: "paragraph" }>).content[0]));
    const table = out.blocks[3] as Extract<DocBlock, { type: "table" }>;
    assert.ok(isFileRef(table.head[0]!.content[0]));
    assert.ok(isFileRef(table.rows![0]![0]!.content[0]));
    const details = out.blocks[4] as Extract<DocBlock, { type: "details" }>;
    assert.ok(isFileRef(details.summary[0]));
    assert.ok(isFileRef((details.children[0] as Extract<DocBlock, { type: "paragraph" }>).content[0]));
    assert.deepEqual(out.blocks[5], { type: "codeBlock", language: "ts", code: "const p = 'nsh.json';" });
    assert.ok(isFileRef((out.footnotes![0]!.children[0] as Extract<DocBlock, { type: "paragraph" }>).content[0]));
  });

  test("files: false (UpdateDialog mode) adds ext-icon to external links without converting local files", () => {
    const doc: MarkdownDocument = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "code", code: "src/app.ts:12" },
            { type: "link", url: "README.md", content: [{ type: "text", text: "README.md" }] },
            { type: "link", url: "https://github.com/isCheneycc/suco", content: [{ type: "text", text: "Release" }] },
          ],
        },
      ],
    };
    const out = transformDocument(doc, { files: false });
    const content = (out.blocks[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.deepEqual(content[0], { type: "code", code: "src/app.ts:12" });
    assert.equal(content[1]!.type, "link");
    assert.equal(content[2]!.type, "link");
    if (content[2]!.type === "link") {
      assert.deepEqual(content[2]!.content[1], { type: "custom", name: EXT_ICON_NODE, text: "" });
    }
  });
});

test("collapsed Markdown reads nested headings, emphasis, lists and links without formatting syntax", () => {
  const summary = markdownSummary({
    blocks: [
      { type: "heading", level: 2, content: [{ type: "strong", content: [{ type: "text", text: "发布计划" }] }] },
      {
        type: "list",
        items: [
          {
            children: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "link",
                    url: "https://example.org",
                    content: [{ type: "emphasis", content: [{ type: "text", text: "预览" }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: "blockquote", children: [{ type: "paragraph", content: [{ type: "code", code: "C#" }] }] },
      { type: "codeBlock", code: "a * b" },
      { type: "paragraph", content: [{ type: "text", text: "后续内容" }] },
    ],
  });
  assert.equal(summary, "发布计划\n预览\nC#\na * b");
});

const link = (url: string): DocInline => ({ type: "link", url, content: [{ type: "text", text: "file" }] });
const transform = (...content: DocInline[]) =>
  transformDocument<MarkdownDocument>({ blocks: [{ type: "paragraph", content }] }).blocks[0];
test("standalone deliveries become cards, inline assets stay compact and source paths stay file refs", () => {
  for (const url of ["suco://input/id", "docs/foo.pdf", "index.html"]) {
    assert.equal((transform(link(url)) as { name?: string }).name, ASSET_CARD_NODE);
    const mixed = transform({ type: "text", text: "See " }, link(url));
    assert.ok(
      mixed?.type === "paragraph" && mixed.content[1]?.type === "custom" && mixed.content[1].name === ASSET_CHIP_NODE,
    );
  }
  const source = transform(link("foo.ts"));
  assert.ok(
    source?.type === "paragraph" && source.content[0]?.type === "custom" && source.content[0].name === FILE_REF_NODE,
  );
});

test("inlineFileLinks mode (UserMessage) converts handwritten images and local file links into inline chips without block cards or code-span rewriting", () => {
  const doc: MarkdownDocument = {
    blocks: [
      // Standalone PDF link and standalone suco:// link stay inline chips (never promoted to block asset-card).
      {
        type: "paragraph",
        content: [{ type: "link", url: "report.pdf", content: [{ type: "text", text: "报告" }] }],
      },
      {
        type: "paragraph",
        content: [{ type: "link", url: "suco://input/abc", content: [{ type: "text", text: "输入" }] }],
      },
      {
        type: "paragraph",
        content: [
          { type: "image", src: "app.png", alt: "应用" },
          { type: "text", text: " " },
          { type: "image", src: "docs/shot.png", alt: "" },
          { type: "text", text: " " },
          { type: "image", src: "preview-asset", alt: "图" },
          { type: "text", text: " " },
          { type: "image", src: "https://example.com/logo.png", alt: "外图" },
          { type: "text", text: " " },
          { type: "link", url: "large.png", content: [{ type: "image", src: "small.png", alt: "大图" }] },
          { type: "text", text: " " },
          { type: "link", url: "https://example.com", content: [{ type: "image", src: "small.png", alt: "外链图" }] },
          { type: "text", text: " " },
          { type: "code", code: "src/app.ts:12" },
        ],
      },
    ],
  };

  const out = transformDocument(doc, { files: false, inlineFileLinks: true });

  // Standalone report.pdf stays an inline file-ref with category "pdf" inside paragraph
  const b0 = out.blocks[0];
  assert.equal(b0?.type, "paragraph");
  if (b0?.type === "paragraph") {
    const n = b0.content[0];
    assert.equal(n?.type, "custom");
    if (n?.type === "custom") {
      assert.equal(n.name, FILE_REF_NODE);
      assert.equal(n.text, "报告");
      assert.equal(n.attributes?.category, "pdf");
      assert.equal(n.attributes?.path, "report.pdf");
      assert.equal(n.attributes?.mono, "0");
    }
  }

  // Standalone suco:// stays asset-chip inside paragraph (not asset-card)
  const b1 = out.blocks[1];
  assert.equal(b1?.type, "paragraph");
  if (b1?.type === "paragraph") {
    const n = b1.content[0];
    assert.equal(n?.type, "custom");
    if (n?.type === "custom") {
      assert.equal(n.name, ASSET_CHIP_NODE);
      assert.equal(n.text, "输入");
      assert.equal(n.attributes?.rawUrl, "suco://input/abc");
    }
  }

  // Mixed inline images, linked images, external image, and code span
  const b2 = out.blocks[2];
  assert.equal(b2?.type, "paragraph");
  if (b2?.type === "paragraph") {
    const [imgLocal, , imgNoAlt, , imgNoExt, , imgExt, , linkedLocal, , linkedExt, , codeSpan] = b2.content;
    assert.equal(imgLocal?.type, "custom");
    if (imgLocal?.type === "custom") {
      assert.equal(imgLocal.name, FILE_REF_NODE);
      assert.equal(imgLocal.text, "应用");
      assert.equal(imgLocal.attributes?.category, "media");
      assert.equal(imgLocal.attributes?.path, "app.png");
    }
    assert.equal(imgNoAlt?.type, "custom");
    if (imgNoAlt?.type === "custom") {
      assert.equal(imgNoAlt.name, FILE_REF_NODE);
      assert.equal(imgNoAlt.text, "shot.png");
      assert.equal(imgNoAlt.attributes?.category, "media");
    }
    assert.equal(imgNoExt?.type, "custom");
    if (imgNoExt?.type === "custom") {
      assert.equal(imgNoExt.name, FILE_REF_NODE);
      assert.equal(imgNoExt.attributes?.category, "media");
    }
    assert.equal(imgExt?.type, "link");
    if (imgExt?.type === "link") {
      assert.equal(imgExt.url, "https://example.com/logo.png");
      assert.deepEqual(imgExt.content, [
        { type: "text", text: "外图" },
        { type: "custom", name: EXT_ICON_NODE, text: "" },
      ]);
    }
    assert.equal(linkedLocal?.type, "custom");
    if (linkedLocal?.type === "custom") {
      assert.equal(linkedLocal.name, FILE_REF_NODE);
      assert.equal(linkedLocal.text, "大图");
      assert.equal(linkedLocal.attributes?.path, "large.png");
      assert.equal(linkedLocal.attributes?.category, "media");
    }
    assert.equal(linkedExt?.type, "link");
    if (linkedExt?.type === "link") {
      assert.equal(linkedExt.url, "https://example.com");
      assert.deepEqual(linkedExt.content, [
        { type: "text", text: "外链图" },
        { type: "custom", name: EXT_ICON_NODE, text: "" },
      ]);
    }
    assert.deepEqual(codeSpan, { type: "code", code: "src/app.ts:12" });
  }
});

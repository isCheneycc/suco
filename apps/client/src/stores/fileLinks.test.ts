import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  type DocBlock,
  type DocInline,
  FILE_REF_NODE,
  INLINE_BLOCK_ATTR,
  INLINE_GAP_LEFT_ATTR,
  INLINE_GAP_RIGHT_ATTR,
  WEB_ICON_NODE,
  formatFileTargetPath,
  INLINE_REF_BUBBLE_MAX_WIDTH,
  INLINE_REF_MAX_WIDTH,
  inlineRefMaxWidth,
  isExternalWebUrl,
  isHostFilePath,
  linkTarget,
  localPort,
  type MarkdownDocument,
  markdownSummary,
  stampModelInlineGaps,
  transformDocument,
  truncateInlineFileLabel,
} from "./fileLinks.ts";

test("pressed links: explicit local paths and file URLs open as files, internal/web/anchor URLs do not", () => {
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
  assert.deepEqual(linkTarget("~/notes/a.txt:5"), { path: "~/notes/a.txt", line: 5 });
  assert.deepEqual(linkTarget("file://localhost/Users/me/app.ts"), { path: "/Users/me/app.ts" });
  assert.deepEqual(linkTarget("FILE:///Users/me/app.ts:9"), { path: "/Users/me/app.ts", line: 9 });
  assert.deepEqual(linkTarget("FILE://LOCALHOST/Users/me/app.ts"), { path: "/Users/me/app.ts" });
  assert.equal(linkTarget("file://other-host/Users/me/app.ts"), null);
  assert.equal(linkTarget("file:///bad%ZZ.pdf"), null);
  assert.equal(linkTarget("file:relative.ts"), null);
  assert.equal(linkTarget("suco-file:src%2Fapp.ts%3A12"), null);
  assert.equal(linkTarget("suco://artifact/id/rev"), null);
  assert.equal(linkTarget("localhost:3000"), null);
  assert.equal(linkTarget("https://example.com/a.ts"), null);
  assert.equal(linkTarget("mailto:a@b.c"), null);
  assert.equal(linkTarget("#heading"), null);
});

test("only explicit host file paths qualify for local handoff", () => {
  for (const raw of ["/Users/me/a.pdf", "~/docs/a.pdf", "FILE://LOCALHOST/My%20Docs/a.pdf#L12"]) {
    assert.ok(isHostFilePath(linkTarget(raw)!.path), raw);
  }
  for (const raw of [
    "a.pdf",
    "docs/a.pdf",
    "../a.pdf",
    "~/../a.pdf",
    "file:///a/%2e%2e/b.pdf",
    "/a/",
    "/a%00.pdf",
    "/bad%5Cpath",
  ]) {
    assert.equal(isHostFilePath(linkTarget(raw)!.path), false, raw);
  }
});

test("formatFileTargetPath retains the line number for copying", () => {
  assert.equal(formatFileTargetPath({ path: "/abs/a.ts", line: 12 }), "/abs/a.ts:12");
  assert.equal(formatFileTargetPath({ path: "/abs/a.ts" }), "/abs/a.ts");
});

test("only HTTP(S) links are external web links", () => {
  assert.equal(isExternalWebUrl("https://example.com"), true);
  assert.equal(isExternalWebUrl("http://example.com"), true);
  assert.equal(isExternalWebUrl("#heading"), false);
  assert.equal(isExternalWebUrl("mailto:a@b.c"), false);
});

const isFileRef = (node: DocInline | undefined) => node?.type === "custom" && node.name === FILE_REF_NODE;

describe("transformDocument AST rewriting", () => {
  test("converts explicit local file links and leaves all inline code spans, web links, pure-image links and anchors intact", () => {
    const doc: MarkdownDocument = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { type: "code", code: "src/app.ts:12" },
            { type: "text", text: " and " },
            { type: "code", code: "index.html" },
            { type: "text", text: " and " },
            { type: "code", code: "data.json" },
            { type: "text", text: " and " },
            { type: "code", code: "pnpm check" },
          ],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "link",
              url: "src/app.ts:12",
              content: [{ type: "code", code: "src/app.ts:12" }],
            },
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
            // Pure-image links must remain completely untouched.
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
    // Inline code spans stay code even when they look like file paths or filenames.
    assert.deepEqual(out.blocks[0], doc.blocks[0]);

    const p1 = (out.blocks[1] as Extract<DocBlock, { type: "paragraph" }>).content;
    // Preserve the label separately from the navigation target.
    assert.equal(p1[0]!.type, "custom");
    if (p1[0]!.type === "custom") {
      assert.equal(p1[0]!.name, FILE_REF_NODE);
      assert.equal(p1[0]!.text, "src/app.ts:12");
      assert.equal(p1[0]!.attributes?.path, "src/app.ts");
      assert.equal(p1[0]!.attributes?.line, "12");
    }
    // The decoded path and original file URL serve different actions.
    assert.equal(p1[1]!.type, "custom");
    if (p1[1]!.type === "custom") {
      assert.equal(p1[1]!.name, FILE_REF_NODE);
      assert.equal(p1[1]!.attributes?.path, "/Users/me/hello-suco.txt");
      assert.equal(p1[1]!.attributes?.rawUrl, "file:///Users/me/hello-suco.txt");
    }
    // A natural-language anchor does not acquire a line suffix.
    assert.equal(p1[2]!.type, "custom");
    if (p1[2]!.type === "custom") {
      assert.equal(p1[2]!.name, FILE_REF_NODE);
      assert.equal(p1[2]!.attributes?.path, "scripts/release.sh");
      assert.equal(p1[2]!.attributes?.line, "18");
      assert.equal(p1[2]!.text, "发布脚本说明");
    }
    // A web link keeps its exact label, including code that looks like a local file.
    assert.deepEqual(p1[3], {
      type: "link",
      url: "https://example.com/docs",
      content: [
        { type: "custom", name: WEB_ICON_NODE, text: "" },
        { type: "text", text: "Docs " },
        { type: "code", code: "src/app.ts" },
      ],
    });
    // Anchor link -> untouched
    assert.equal(p1[4]!.type, "link");
    if (p1[4]!.type === "link") assert.equal(p1[4]!.content.length, 1);
    // Pure-image links -> untouched
    assert.equal(p1[5]!.type, "link");
    if (p1[5]!.type === "link") assert.equal(p1[5]!.content.length, 1);
    assert.equal(p1[6]!.type, "link");
    if (p1[6]!.type === "link") assert.equal(p1[6]!.content.length, 1);
  });

  test("recurses explicit file links through nested containers while leaving inline code and codeBlock untouched", () => {
    const fileLink: DocInline = {
      type: "link",
      url: "apps/client/nsh.json",
      content: [{ type: "code", code: "nsh.json" }],
    };
    const bareCode: DocInline = { type: "code", code: "nsh.json" };
    const doc: MarkdownDocument = {
      blocks: [
        { type: "heading", level: 2, content: [{ type: "strong", content: [fileLink, bareCode] }] },
        { type: "blockquote", children: [{ type: "paragraph", content: [fileLink, bareCode] }] },
        { type: "list", items: [{ children: [{ type: "paragraph", content: [fileLink, bareCode] }] }] },
        {
          type: "table",
          head: [{ content: [fileLink, bareCode] }],
          rows: [[{ content: [fileLink, bareCode] }]],
        },
        {
          type: "details",
          summary: [fileLink, bareCode],
          children: [{ type: "paragraph", content: [fileLink, bareCode] }],
        },
        { type: "codeBlock", language: "ts", code: "const p = 'nsh.json';" },
      ],
      footnotes: [{ label: "1", index: 1, children: [{ type: "paragraph", content: [fileLink, bareCode] }] }],
    };

    const out = transformDocument(doc, { files: true });

    const h = out.blocks[0] as Extract<DocBlock, { type: "heading" }>;
    const strong = h.content[0];
    assert.ok(strong && strong.type === "strong" && isFileRef(strong.content[0]));
    assert.deepEqual(strong && strong.type === "strong" ? strong.content[1] : undefined, bareCode);
    const bq = out.blocks[1] as Extract<DocBlock, { type: "blockquote" }>;
    const bqContent = (bq.children[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.ok(isFileRef(bqContent[0]));
    assert.deepEqual(bqContent[1], bareCode);
    const list = out.blocks[2] as Extract<DocBlock, { type: "list" }>;
    const listContent = (list.items[0]!.children[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.ok(isFileRef(listContent[0]));
    assert.deepEqual(listContent[1], bareCode);
    const table = out.blocks[3] as Extract<DocBlock, { type: "table" }>;
    assert.ok(isFileRef(table.head[0]!.content[0]));
    assert.deepEqual(table.head[0]!.content[1], bareCode);
    assert.ok(isFileRef(table.rows![0]![0]!.content[0]));
    assert.deepEqual(table.rows![0]![0]!.content[1], bareCode);
    const details = out.blocks[4] as Extract<DocBlock, { type: "details" }>;
    assert.ok(isFileRef(details.summary[0]));
    assert.deepEqual(details.summary[1], bareCode);
    const detailsContent = (details.children[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.ok(isFileRef(detailsContent[0]));
    assert.deepEqual(detailsContent[1], bareCode);
    assert.deepEqual(out.blocks[5], { type: "codeBlock", language: "ts", code: "const p = 'nsh.json';" });
    const footnoteContent = (out.footnotes![0]!.children[0] as Extract<DocBlock, { type: "paragraph" }>).content;
    assert.ok(isFileRef(footnoteContent[0]));
    assert.deepEqual(footnoteContent[1], bareCode);
  });

  test("files: false preserves code and local and external links in release notes", () => {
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
    assert.deepEqual(transformDocument(doc, { files: false }), doc);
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

  // Standalone report.pdf stays an inline file-ref inside paragraph
  const b0 = out.blocks[0];
  assert.equal(b0?.type, "paragraph");
  if (b0?.type === "paragraph") {
    const n = b0.content[0];
    assert.equal(n?.type, "custom");
    if (n?.type === "custom") {
      assert.equal(n.name, FILE_REF_NODE);
      assert.equal(n.text, "报告");
      assert.equal(n.attributes?.path, "report.pdf");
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
      assert.equal(imgLocal.attributes?.media, "1");
      assert.equal(imgLocal.attributes?.path, "app.png");
    }
    assert.equal(imgNoAlt?.type, "custom");
    if (imgNoAlt?.type === "custom") {
      assert.equal(imgNoAlt.name, FILE_REF_NODE);
      assert.equal(imgNoAlt.text, "shot.png");
      assert.equal(imgNoAlt.attributes?.media, "1");
    }
    assert.equal(imgNoExt?.type, "custom");
    if (imgNoExt?.type === "custom") {
      assert.equal(imgNoExt.name, FILE_REF_NODE);
      assert.equal(imgNoExt.attributes?.media, "1");
    }
    assert.equal(imgExt?.type, "link");
    if (imgExt?.type === "link") {
      assert.equal(imgExt.url, "https://example.com/logo.png");
      assert.deepEqual(imgExt.content, [
        { type: "custom", name: WEB_ICON_NODE, text: "" },
        { type: "text", text: "外图" },
      ]);
    }
    assert.equal(linkedLocal?.type, "custom");
    if (linkedLocal?.type === "custom") {
      assert.equal(linkedLocal.name, FILE_REF_NODE);
      assert.equal(linkedLocal.text, "大图");
      assert.equal(linkedLocal.attributes?.path, "large.png");
      assert.equal(linkedLocal.attributes?.media, "1");
    }
    assert.equal(linkedExt?.type, "link");
    if (linkedExt?.type === "link") {
      assert.equal(linkedExt.url, "https://example.com");
      assert.deepEqual(linkedExt.content, [
        { type: "custom", name: WEB_ICON_NODE, text: "" },
        { type: "text", text: "外链图" },
      ]);
    }
    assert.deepEqual(codeSpan, { type: "code", code: "src/app.ts:12" });
  }
});

test("inlineRefMaxWidth caps replies and bubbles and shrinks inside narrow containers", () => {
  assert.equal(inlineRefMaxWidth(), INLINE_REF_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(0), INLINE_REF_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(712), INLINE_REF_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(432), INLINE_REF_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(252.8), 220);
  assert.equal(inlineRefMaxWidth(140), 120);
  assert.equal(inlineRefMaxWidth(96), 96);
  assert.equal(inlineRefMaxWidth(undefined, true), INLINE_REF_BUBBLE_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(520, true), INLINE_REF_BUBBLE_MAX_WIDTH);
  assert.equal(inlineRefMaxWidth(240, true), 216);
});

test("truncateInlineFileLabel preserves basename, extension, and line suffix without over-truncating short names", () => {
  // Short path fits untouched.
  assert.equal(
    truncateInlineFileLabel("src/app.ts", { maxWidth: 420, mono: true, fontSize: 14, lineSuffix: ":12" }),
    "src/app.ts",
  );

  // 64-char hash path keeps head prefix + full `/arrival-reissue-20261223.md` basename.
  const longHash =
    "~/.loom/task-memory/projects/1d716267aef3c959877a1291e776d6130674e2bd3ff80d801791b69f32840fd6/arrival-reissue-20261223.md";
  const compactHash = truncateInlineFileLabel(longHash, { maxWidth: 420, mono: true, fontSize: 14 });
  assert.ok(compactHash.includes("…"));
  assert.ok(compactHash.startsWith("~/.loom/"));
  assert.ok(compactHash.endsWith("/arrival-reissue-20261223.md"));
  assert.ok(compactHash.length < longHash.length);

  // Source path with `:128` reserves line suffix and preserves basename.
  const longCode =
    "apps/agent-host/src/orchestration/long-directory-segment-for-verification/deep-nested-module/effectWorker.ts";
  const compactCode = truncateInlineFileLabel(longCode, {
    maxWidth: 420,
    mono: true,
    fontSize: 14,
    lineSuffix: ":128",
  });
  assert.ok(compactCode.includes("…"));
  assert.ok(compactCode.startsWith("apps/"));
  assert.ok(compactCode.endsWith("/effectWorker.ts"));

  // CJK filename with `.md` keeps head + tail + `.md`.
  const cjkDoc = "采购到货红冲后批量重新开单全栈实现与多场景回归测试验收方案说明.md";
  const compactCjk = truncateInlineFileLabel(cjkDoc, { maxWidth: 320, mono: false, fontSize: 15 });
  assert.ok(compactCjk.includes("…"));
  assert.ok(compactCjk.startsWith("采购"));
  assert.ok(compactCjk.endsWith(".md"));

  // Spaced English PDF keeps head + tail + `.pdf`.
  const pdfDoc = "2026 Q4 Procurement Reissue Full Reconciliation Specification Report.pdf";
  const compactPdf = truncateInlineFileLabel(pdfDoc, { maxWidth: 320, mono: false, fontSize: 15 });
  assert.ok(compactPdf.includes("…"));
  assert.ok(compactPdf.startsWith("2026"));
  assert.ok(compactPdf.endsWith(".pdf"));

  // Natural-language prose anchor without extension truncates at the end.
  const prose = "采购到货红冲后批量重新开单全栈实现与多场景回归测试验收详细说明文档";
  const compactProse = truncateInlineFileLabel(prose, { maxWidth: 280, mono: false, fontSize: 15 });
  assert.ok(compactProse.endsWith("…"));
  assert.ok(compactProse.startsWith("采购到货"));
});

test("inline source and test filenames stay distinguishable with a line suffix", () => {
  const options = { maxWidth: 180, mono: false, fontSize: 15, lineSuffix: ":214" };
  const name = "ConversationReadingPositionController";
  assert.match(truncateInlineFileLabel(name + ".test.ts", options), /^Con.*….*\.test\.ts$/);
  assert.match(truncateInlineFileLabel(name + ".ts", options), /^Con.*….*ler\.ts$/);
});

test("local web links preserve their label and destination, and require an explicit loopback port", () => {
  for (const url of ["https://[::1]:5173/docs?q=x#start", "http://localhost:5173", "http://127.0.0.1:5173/"]) {
    const doc: MarkdownDocument = {
      blocks: [{ type: "paragraph", content: [{ type: "link", url, content: [{ type: "text", text: "Preview" }] }] }],
    };
    assert.deepEqual(transformDocument(doc).blocks, [
      {
        type: "paragraph",
        content: [{ type: "custom", name: "local-port", text: "Preview", attributes: { rawUrl: url, port: "5173" } }],
      },
    ]);
  }
  for (const url of [
    "http://localhost:5173@remote.example",
    "https://localhost.example:3000",
    "http://localhost",
    "http://127.0.0.1:0/",
    "http://[::1]:65536",
    "file://localhost:3000",
  ]) {
    assert.equal(localPort(url), null, url);
  }
});

const streamBlocks = (streamingSource: string, ...blocks: DocBlock[]) =>
  transformDocument<MarkdownDocument>({ blocks }, { streamingSource }).blocks[0];
const streamParagraph = (streamingSource: string, ...content: DocInline[]) =>
  transformDocument<MarkdownDocument>({ blocks: [{ type: "paragraph", content }] }, { streamingSource }).blocks[0];

test("streaming file links become blocks once the paragraph settles, inline links keep their label", () => {
  const asset = { ...link("report.html"), title: "Preview" };
  const raw = '[file](report.html "Preview")';
  const paragraph: DocBlock = { type: "paragraph", content: [asset] };
  const chip = { type: "custom", name: ASSET_CHIP_NODE, text: "file", attributes: { rawUrl: "report.html" } };
  assert.deepEqual(streamBlocks(raw, paragraph), { type: "paragraph", content: [chip] });
  const rest: DocInline = { type: "text", text: " now" };
  assert.deepEqual(streamBlocks(raw + " now", { type: "paragraph", content: [asset, rest] }), {
    type: "paragraph",
    content: [chip, rest],
  });
  const card = transform(asset);
  assert.deepEqual(streamBlocks(raw + "\r\n\r\n", paragraph), card);
  assert.deepEqual(streamBlocks(raw + "\n\nNext", paragraph, { type: "paragraph", content: [rest] }), card);
});

test("partial ports stay inert at the stream edge while inline code spans always stay code", () => {
  const path: DocInline = { type: "code", code: "src/app.ts" };
  assert.deepEqual(streamParagraph("`src/app.ts", path), { type: "paragraph", content: [path] });
  assert.deepEqual(streamParagraph("`src/app.ts`", path), { type: "paragraph", content: [path] });
  const url = "http://localhost:51";
  const text: DocInline = { type: "text", text: url };
  const port: DocInline = { type: "link", url, content: [text] };
  assert.deepEqual(streamParagraph(url, port), { type: "paragraph", content: [text] });
  assert.deepEqual(streamParagraph(url + " ", port), transform(port));
  assert.deepEqual(streamParagraph("[file](" + url + ")", link(url)), transform(link(url)));
  assert.deepEqual(streamParagraph("`src/app.ts` " + url, path, port), {
    type: "paragraph",
    content: [path, text],
  });
  const target = "docs/report.html";
  const completed: DocInline = { type: "link", url: target, content: [path] };
  assert.deepEqual(streamParagraph("[`src/app.ts`](" + target + ")", completed), {
    type: "paragraph",
    content: [{ type: "custom", name: ASSET_CHIP_NODE, text: path.code, attributes: { rawUrl: target } }],
  });
});

test("transformDocument stamps __sucoBlock on inline custom nodes inside headings and tables, not paragraphs", () => {
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "link", url: "src/app.ts", content: [{ type: "text", text: "app.ts" }] },
          { type: "custom", name: "skill", text: "$review", attributes: { name: "review" } },
        ],
      },
      {
        type: "heading",
        level: 4,
        content: [
          { type: "link", url: "http://localhost:5173", content: [{ type: "text", text: "Dev" }] },
          { type: "link", url: "https://example.com", content: [{ type: "text", text: "Site" }] },
        ],
      },
      {
        type: "table",
        head: [{ content: [{ type: "link", url: "src/a.ts", content: [{ type: "text", text: "a.ts" }] }] }],
        rows: [
          [
            {
              content: [
                { type: "link", url: "src/b.ts", content: [{ type: "text", text: "b.ts" }] },
                { type: "custom", name: "session-link", text: "[t]", attributes: { id: "t1", label: "Title" } },
              ],
            },
          ],
        ],
      },
    ],
  };
  const out = transformDocument(doc);
  const para = out.blocks[0] as Extract<DocBlock, { type: "paragraph" }>;
  assert.equal((para.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], undefined);
  assert.equal((para.content[1] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], undefined);

  const heading = out.blocks[1] as Extract<DocBlock, { type: "heading" }>;
  assert.equal((heading.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], "h4");
  const webLink = heading.content[1] as Extract<DocInline, { type: "link" }>;
  assert.equal((webLink.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], "h4");

  const table = out.blocks[2] as Extract<DocBlock, { type: "table" }>;
  assert.equal(
    (table.head[0]!.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR],
    "th",
  );
  assert.equal(
    (table.rows![0]![0]!.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR],
    "table",
  );
  assert.equal(
    (table.rows![0]![0]!.content[1] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR],
    "table",
  );
});

test("truncateInlineFileLabel reserves consistent tabular-nums suffix budgets including repeated 1s", () => {
  const base = { maxWidth: 260, mono: false, fontSize: 15, chromeWidth: 26 };
  const s101 = truncateInlineFileLabel("CHANGELOG-Command.md", { ...base, lineSuffix: ":101:11" });
  const s111 = truncateInlineFileLabel("CHANGELOG-Command.md", { ...base, lineSuffix: ":111:11" });
  const s1011 = truncateInlineFileLabel("CHANGELOG-Command.md", { ...base, lineSuffix: ":1011:11" });
  assert.equal(s111, s101);
  assert.ok(s101.includes("…"));
  assert.ok(s101.endsWith(".md"));
  assert.ok(s1011.includes("…"));
  assert.ok(s1011.length < s101.length);
});

test("transformDocument stamps __sucoBlock on external image web-icons inside user-bubble headings and tables", () => {
  const doc: MarkdownDocument = {
    blocks: [
      {
        type: "heading",
        level: 4,
        content: [{ type: "image", src: "https://example.org/1.png", alt: "shot" }],
      },
      {
        type: "table",
        head: [
          {
            content: [
              {
                type: "link",
                url: "https://example.org",
                content: [{ type: "image", src: "small.png", alt: "shot" }],
              },
            ],
          },
        ],
        rows: [[{ content: [{ type: "image", src: "https://example.org/2.png", alt: "row" }] }]],
      },
    ],
  };
  const out = transformDocument(doc, { files: false, inlineFileLinks: true });
  const h4Link = (out.blocks[0] as Extract<DocBlock, { type: "heading" }>).content[0] as Extract<
    DocInline,
    { type: "link" }
  >;
  assert.equal((h4Link.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], "h4");

  const table = out.blocks[1] as Extract<DocBlock, { type: "table" }>;
  const thLink = table.head[0]!.content[0] as Extract<DocInline, { type: "link" }>;
  assert.equal((thLink.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], "th");
  const tdLink = table.rows![0]![0]!.content[0] as Extract<DocInline, { type: "link" }>;
  assert.equal((tdLink.content[0] as Extract<DocInline, { type: "custom" }>).attributes?.[INLINE_BLOCK_ATTR], "table");
});

const modelNode = (label = "Gemini Neon", id = "gemini-neon"): Extract<DocInline, { type: "custom" }> => ({
  type: "custom",
  name: "model",
  text: `@${label}{suco-model:antigravity/${id}}`,
  attributes: { "1": label, "2": "antigravity", "3": id },
});

const gapAttrs = (node: DocInline | undefined) => {
  assert.equal(node?.type, "custom");
  return {
    left: node.attributes?.[INLINE_GAP_LEFT_ATTR],
    right: node.attributes?.[INLINE_GAP_RIGHT_ATTR],
  };
};

describe("stampModelInlineGaps & transformDocument model spacing", () => {
  test("fast-paths inline streams without model nodes by returning the same array reference", () => {
    const inlines: DocInline[] = [
      { type: "text", text: "普通段落" },
      { type: "strong", content: [{ type: "text", text: "加粗" }] },
    ];
    assert.equal(stampModelInlineGaps(inlines), inlines);
  });

  test("stamps left/right gaps only where adjacent text lacks natural spacing or punctuation separation", () => {
    // 标题基线对比测试[model] 去讨论 → left only
    const leftOnly = stampModelInlineGaps([
      { type: "text", text: "标题基线对比测试" },
      modelNode(),
      { type: "text", text: " 去讨论" },
    ]);
    assert.deepEqual(gapAttrs(leftOnly[1]), { left: "1", right: undefined });

    // 测试[model]继续 → both sides
    const both = stampModelInlineGaps([{ type: "text", text: "测试" }, modelNode(), { type: "text", text: "继续" }]);
    assert.deepEqual(gapAttrs(both[1]), { left: "1", right: "1" });

    // 你和 [model] 去讨论 → neither side
    const spaced = stampModelInlineGaps([
      { type: "text", text: "你和 " },
      modelNode(),
      { type: "text", text: " 去讨论" },
    ]);
    assert.deepEqual(gapAttrs(spaced[1]), { left: undefined, right: undefined });

    // （[model]）, ([model]), 测试：[model]、继续, [model]。 → no redundant gaps
    for (const [before, after] of [
      ["（", "）"],
      ["(", ")"],
      ["测试：", "、继续"],
      [null, "。"],
    ] as const) {
      const stream: DocInline[] = [
        ...(before !== null ? [{ type: "text" as const, text: before }] : []),
        modelNode(),
        { type: "text", text: after },
      ];
      const out = stampModelInlineGaps(stream);
      const model = out[before !== null ? 1 : 0];
      assert.deepEqual(gapAttrs(model), { left: undefined, right: undefined }, `${before ?? ""}[model]${after}`);
    }
  });

  test("stamps exactly one gap between consecutive model chips without doubling", () => {
    const out = stampModelInlineGaps([modelNode("Neon", "neon"), modelNode("Astra", "astra")]);
    assert.deepEqual(gapAttrs(out[0]), { left: undefined, right: "1" });
    assert.deepEqual(gapAttrs(out[1]), { left: undefined, right: undefined });

    // Shared object references in the same inline stream stay independent per occurrence.
    const shared = modelNode();
    const pair = stampModelInlineGaps([{ type: "text", text: "找" }, shared, shared, { type: "text", text: "聊聊" }]);
    assert.deepEqual(gapAttrs(pair[1]), { left: "1", right: "1" });
    assert.deepEqual(gapAttrs(pair[2]), { left: undefined, right: "1" });
  });

  test("scans adjacent visible tokens across transparent wrappers, empty text, web icons, chips, and hard breaks", () => {
    // **测试**[model]
    const afterStrong = stampModelInlineGaps([
      { type: "strong", content: [{ type: "text", text: "测试" }] },
      { type: "text", text: "" },
      modelNode(),
    ]);
    assert.deepEqual(gapAttrs(afterStrong[2]), { left: "1", right: undefined });

    // *[model]*继续
    const insideEm = stampModelInlineGaps([
      { type: "emphasis", content: [modelNode()] },
      { type: "text", text: "继续" },
    ]);
    const em = insideEm[0];
    assert.equal(em?.type, "emphasis");
    assert.deepEqual(gapAttrs(em.content[0]), { left: undefined, right: "1" });

    // Block start, block end, and around hard breaks (`break`) → no gaps
    const solo = stampModelInlineGaps([modelNode()]);
    assert.deepEqual(gapAttrs(solo[0]), { left: undefined, right: undefined });
    const withBreaks = stampModelInlineGaps([
      { type: "text", text: "第一行" },
      { type: "break" },
      modelNode(),
      { type: "break" },
      { type: "text", text: "第三行" },
    ]);
    assert.deepEqual(gapAttrs(withBreaks[2]), { left: undefined, right: undefined });

    // Adjacent chips and astral Unicode characters get gaps, while WEB_ICON_NODE is ignored.
    const withChips = stampModelInlineGaps([
      { type: "custom", name: FILE_REF_NODE, text: "a.ts", attributes: { path: "a.ts" } },
      modelNode(),
      {
        type: "link",
        url: "https://example.com",
        content: [
          { type: "custom", name: WEB_ICON_NODE, text: "" },
          { type: "text", text: "。说明" },
        ],
      },
    ]);
    assert.deepEqual(gapAttrs(withChips[1]), { left: "1", right: undefined });

    const withEmoji = stampModelInlineGaps([{ type: "text", text: "🚀" }, modelNode(), { type: "text", text: "✨" }]);
    assert.deepEqual(gapAttrs(withEmoji[1]), { left: "1", right: "1" });
  });

  test("treats command nodes with leading whitespace/punctuation as text and checks inline code boundaries", () => {
    for (const [prefix, token] of [
      [" ", "/review"],
      ["，", "/review"],
      ["（", "/review"],
    ] as const) {
      const raw = `${prefix}${token}`;
      const withCommand = stampModelInlineGaps([
        modelNode(),
        { type: "custom", name: "command", text: raw, attributes: { "1": prefix, "2": token } },
      ]);
      const withPlainText = stampModelInlineGaps([modelNode(), { type: "text", text: raw }]);
      assert.deepEqual(gapAttrs(withCommand[0]), { left: undefined, right: undefined }, raw);
      assert.deepEqual(gapAttrs(withCommand[0]), gapAttrs(withPlainText[0]), `matches plain text for ${raw}`);
    }

    // Command immediately preceding a model chip still needs left breathing room.
    const afterCommand = stampModelInlineGaps([
      { type: "custom", name: "command", text: "/review", attributes: { "1": "", "2": "/review" } },
      modelNode(),
    ]);
    assert.deepEqual(gapAttrs(afterCommand[1]), { left: "1", right: undefined });

    // Inline code boundaries follow the same first/last character rules as plain text.
    const tightCode = stampModelInlineGaps([{ type: "code", code: "foo" }, modelNode(), { type: "code", code: "bar" }]);
    assert.deepEqual(gapAttrs(tightCode[1]), { left: "1", right: "1" });

    const spacedCode = stampModelInlineGaps([
      { type: "code", code: "foo " },
      modelNode(),
      { type: "code", code: " bar" },
    ]);
    assert.deepEqual(gapAttrs(spacedCode[1]), { left: undefined, right: undefined });

    const bracketCode = stampModelInlineGaps([{ type: "code", code: "(" }, modelNode(), { type: "code", code: ")" }]);
    assert.deepEqual(gapAttrs(bracketCode[1]), { left: undefined, right: undefined });
  });

  test("transformDocument preserves __sucoBlock alongside model gap attributes across headings, tables, details, and custom blocks", () => {
    const doc: MarkdownDocument = {
      blocks: [
        {
          type: "heading",
          level: 4,
          content: [{ type: "text", text: "标题基线对比测试" }, modelNode(), { type: "text", text: " 去讨论" }],
        },
        {
          type: "table",
          head: [{ content: [{ type: "text", text: "表头" }, modelNode()] }],
          rows: [[{ content: [modelNode(), { type: "text", text: "单元格" }] }]],
        },
        {
          type: "details",
          summary: [{ type: "text", text: "摘要" }, modelNode()],
          children: [],
        },
        {
          type: "custom",
          name: "callout",
          content: [modelNode(), { type: "text", text: "说明" }],
        },
      ],
    };

    const out = transformDocument(doc, { files: false, inlineFileLinks: true });

    const h4Model = (out.blocks[0] as Extract<DocBlock, { type: "heading" }>).content[1] as Extract<
      DocInline,
      { type: "custom" }
    >;
    assert.equal(h4Model.attributes?.[INLINE_BLOCK_ATTR], "h4");
    assert.equal(h4Model.attributes?.[INLINE_GAP_LEFT_ATTR], "1");
    assert.equal(h4Model.attributes?.[INLINE_GAP_RIGHT_ATTR], undefined);
    assert.equal(h4Model.attributes?.["1"], "Gemini Neon");

    const table = out.blocks[1] as Extract<DocBlock, { type: "table" }>;
    const thModel = table.head[0]!.content[1] as Extract<DocInline, { type: "custom" }>;
    assert.equal(thModel.attributes?.[INLINE_BLOCK_ATTR], "th");
    assert.equal(thModel.attributes?.[INLINE_GAP_LEFT_ATTR], "1");
    const tdModel = table.rows![0]![0]!.content[0] as Extract<DocInline, { type: "custom" }>;
    assert.equal(tdModel.attributes?.[INLINE_BLOCK_ATTR], "table");
    assert.equal(tdModel.attributes?.[INLINE_GAP_RIGHT_ATTR], "1");

    const summaryModel = (out.blocks[2] as Extract<DocBlock, { type: "details" }>).summary[1];
    assert.deepEqual(gapAttrs(summaryModel), { left: "1", right: undefined });

    const customModel = (out.blocks[3] as Extract<DocBlock, { type: "custom" }>).content?.[0];
    assert.deepEqual(gapAttrs(customModel), { left: undefined, right: "1" });
  });
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatLegacyUiRawSource,
  LEGACY_UI_MAX_RAW_BYTES,
  projectLegacyUiSearchText,
  readLegacyUiBlock,
  readLegacyUiSummary,
} from "./legacyUiReadOnly.ts";
import { parseLegacyStaticFlowchartSpec } from "./staticFlowchart.ts";
import { projectAssistantSearchText } from "./ui/search.ts";

const STATIC_FLOWCHART_DOC = {
  version: 1,
  title: "外层流程标题",
  fallbackText: "静态图备用摘要",
  root: {
    type: "flowchart",
    title: "审校流程",
    direction: "LR",
    nodes: [
      { id: "a", label: "提交草稿", subtitle: "作者" },
      { id: "b", label: "审校通过", shape: "pill", tone: "success" },
    ],
    edges: [{ from: "a", to: "b", label: "审核" }],
  },
};

function makeLegacyCardFence(n: number): string {
  return [
    "```suco-ui",
    JSON.stringify({
      version: 1,
      fallbackText: `旧摘要-${n}`,
      root: { type: "text", content: `旧动态正文-${n}` },
    }),
    "```",
  ].join("\n");
}

describe("legacyUiReadOnly shared read-only reader", () => {
  test("reads compliant static root flowchart from both suco-ui fence and suco.ui v1 structured block", () => {
    const fenceRaw = JSON.stringify(STATIC_FLOWCHART_DOC);
    const fenceRes = readLegacyUiBlock(fenceRaw);
    assert.equal(fenceRes.kind, "static_flowchart");
    if (fenceRes.kind !== "static_flowchart") return;
    assert.equal(fenceRes.title, "外层流程标题");
    assert.equal(fenceRes.diagram.title, "审校流程");
    assert.equal(fenceRes.diagram.nodes.length, 2);
    assert.equal(fenceRes.diagram.edges.length, 1);
    assert.ok(fenceRes.diagram.layout.width > 0 && fenceRes.diagram.layout.height > 0);
    assert.equal(fenceRes.searchText, "外层流程标题 审校流程 提交草稿 作者 审校通过 审核");
    assert.equal(formatLegacyUiRawSource(fenceRaw), fenceRaw);

    const structuredBlock = {
      type: "suco.ui",
      version: 1,
      payload: STATIC_FLOWCHART_DOC,
      fallbackText: "结构块备用摘要",
    };
    const blockRes = readLegacyUiBlock(structuredBlock);
    assert.equal(blockRes.kind, "static_flowchart");
    if (blockRes.kind !== "static_flowchart") return;
    assert.equal(blockRes.fallbackText, "结构块备用摘要");
    assert.equal(blockRes.searchText, "外层流程标题 审校流程 提交草稿 作者 审校通过 审核");
    const serialized = formatLegacyUiRawSource(structuredBlock);
    assert.ok(serialized.includes('"type": "suco.ui"'));
    assert.ok(serialized.includes('"审校流程"'));

    // Zero-layout spec & search projection match display searchText without computing geometry.
    const spec = parseLegacyStaticFlowchartSpec(fenceRaw);
    assert.equal(spec.ok, true);
    if (spec.ok) {
      assert.equal("layout" in spec.spec, false);
      assert.equal(spec.searchText, fenceRes.searchText);
    }
    assert.equal(projectLegacyUiSearchText(fenceRaw), fenceRes.searchText);
    assert.equal(projectLegacyUiSearchText(structuredBlock), blockRes.searchText);
  });

  test("degrades over-budget static root flowcharts to summary without flowchart rendering or node indexing", () => {
    const fenceRaw = JSON.stringify(STATIC_FLOWCHART_DOC);
    const overBudgetDisplay = readLegacyUiBlock(fenceRaw, { allowStaticFlowchart: false });
    assert.equal(overBudgetDisplay.kind, "summary");
    assert.equal(overBudgetDisplay.summary, "静态图备用摘要");
    assert.equal(overBudgetDisplay.searchText, "静态图备用摘要");

    const overBudgetSearch = projectLegacyUiSearchText(fenceRaw, { allowStaticFlowchart: false });
    assert.equal(overBudgetSearch, "静态图备用摘要");
    assert.equal(overBudgetSearch.includes("提交草稿"), false);
  });

  test("degrades dynamic, nested, conditional, and templated legacy blocks to summary (priority: fallbackText -> static title -> empty)", () => {
    // Dynamic card with fallbackText -> prefers fallbackText, drops dynamic body & JSON keys.
    const dynamicCard = JSON.stringify({
      version: 1,
      title: "动态标题 ({{mode}})",
      fallbackText: "部署概览：3 个服务正常",
      initialState: { mode: "prod", secret: "HIDDEN_STATE" },
      computed: { total: "1 + 2" },
      root: {
        type: "stack",
        children: [{ type: "metric", label: "Latency", value: "12ms" }],
      },
    });
    const dynamicRes = readLegacyUiBlock(dynamicCard);
    assert.equal(dynamicRes.kind, "summary");
    assert.equal(dynamicRes.summary, "部署概览：3 个服务正常");
    assert.equal(projectLegacyUiSearchText(dynamicCard), "部署概览：3 个服务正常");

    // Dynamic flowchart (has initialState / template / visibleWhen) -> NOT static flowchart.
    for (const badFlow of [
      {
        version: 1,
        fallbackText: "动态图摘要",
        initialState: { show: true },
        root: { type: "flowchart", nodes: [{ id: "a", label: "DynamicNode" }] },
      },
      {
        version: 1,
        fallbackText: "模板图摘要",
        root: { type: "flowchart", nodes: [{ id: "a", label: "Step {{n}}" }] },
      },
      {
        version: 1,
        fallbackText: "条件图摘要",
        root: {
          type: "flowchart",
          visibleWhen: { stateKey: "k", equals: true },
          nodes: [{ id: "a", label: "CondNode" }],
        },
      },
      {
        version: 1,
        fallbackText: "嵌套图摘要",
        root: {
          type: "stack",
          children: [{ type: "flowchart", nodes: [{ id: "a", label: "NestedNode" }] }],
        },
      },
    ]) {
      const raw = JSON.stringify(badFlow);
      const res = readLegacyUiBlock(raw);
      assert.equal(res.kind, "summary");
      assert.equal(res.summary, badFlow.fallbackText);
      assert.equal(projectLegacyUiSearchText(raw), badFlow.fallbackText);
    }

    // Missing fallbackText -> falls back to usable static title.
    const titleOnly = JSON.stringify({
      version: 1,
      title: "Q4 内存看板",
      root: { type: "metric", label: "RSS", value: "59 MB" },
    });
    assert.equal(readLegacyUiSummary(titleOnly).summary, "Q4 内存看板");
    assert.equal(projectLegacyUiSearchText(titleOnly), "Q4 内存看板");

    // Missing fallbackText + top title -> falls back to static unconditional root.title.
    const rootTitleOnly = JSON.stringify({
      version: 1,
      root: { type: "card", title: "静态卡片标题", children: [] },
    });
    assert.equal(readLegacyUiSummary(rootTitleOnly).summary, "静态卡片标题");

    // Conditional root.title or templated title must NOT leak as usable title.
    const templatedTitle = JSON.stringify({
      version: 1,
      title: "Deploy ({{env}})",
      root: { type: "card", title: "Card ({{env}})", children: [] },
    });
    assert.equal(readLegacyUiSummary(templatedTitle).summary, "");

    const conditionalRootTitle = JSON.stringify({
      version: 1,
      root: { type: "card", title: "Hidden Root", visibleWhen: { stateKey: "ok", equals: true }, children: [] },
    });
    assert.equal(readLegacyUiSummary(conditionalRootTitle).summary, "");

    // Neither fallbackText nor usable title -> empty summary, never dumps raw JSON.
    const noSummary = JSON.stringify({
      version: 1,
      root: { type: "metric", label: "Latency", value: "12 ms" },
    });
    assert.equal(readLegacyUiSummary(noSummary).summary, "");
    assert.equal(projectLegacyUiSearchText(noSummary), "");
    assert.equal(formatLegacyUiRawSource(noSummary), noSummary);
  });

  test("explicit v1 node summaries survive wrapping even on nodes with no title field", () => {
    for (const type of ["stack", "text", "toggle"]) {
      const payload = { type, fallbackText: "OldSummary", title: "UnexpectedTitle" };
      const block = { type: "suco.ui", version: 1, fallbackText: "", payload };
      assert.equal(readLegacyUiSummary(JSON.stringify(payload)).summary, "OldSummary");
      assert.equal(readLegacyUiBlock(block).summary, "OldSummary");
      assert.equal(readLegacyUiSummary(block).title, undefined);
      assert.equal(projectLegacyUiSearchText(block), "OldSummary");
      assert.equal(readLegacyUiSummary({ ...block, fallbackText: "Outer" }).summary, "Outer");
      assert.equal(readLegacyUiSummary({ ...block, version: 2 }).summary, "");
      assert.equal(readLegacyUiSummary({ ...block, payload: { ...payload, type: "future" } }).summary, "");
    }
  });

  test("never treats unknown types or unsupported versions as legacy flowcharts and never peeks into opaque payloads", () => {
    const unknownTypeWithFlowchartPayload = {
      type: "vendor.future",
      version: 1,
      payload: {
        title: "OPAQUE_PAYLOAD_TITLE",
        root: { type: "flowchart", nodes: [{ id: "a", label: "FAKE_FLOW_NODE" }] },
      },
      fallbackText: "未知块公开摘要",
    };
    assert.equal(readLegacyUiBlock(unknownTypeWithFlowchartPayload).kind, "summary");
    assert.equal(readLegacyUiBlock(unknownTypeWithFlowchartPayload).summary, "未知块公开摘要");
    assert.equal(projectLegacyUiSearchText(unknownTypeWithFlowchartPayload), "未知块公开摘要");

    const unknownTypeNoFallback = {
      type: "vendor.future",
      version: 3,
      payload: {
        title: "OPAQUE_SECRET_TITLE",
        fallbackText: "OPAQUE_INNER_FALLBACK",
      },
      fallbackText: "",
    };
    assert.equal(readLegacyUiSummary(unknownTypeNoFallback).summary, "");
    assert.equal(readLegacyUiSummary(unknownTypeNoFallback).unknownFormat, true);

    const unsupportedVersion = {
      type: "suco.ui",
      version: 2,
      payload: {
        title: "V2_INNER_TITLE",
        root: { type: "flowchart", nodes: [{ id: "a", label: "V2_FLOW_NODE" }] },
      },
      fallbackText: "v2 摘要",
    };
    assert.equal(readLegacyUiBlock(unsupportedVersion).kind, "summary");
    assert.equal(readLegacyUiBlock(unsupportedVersion).summary, "v2 摘要");
    assert.equal(projectLegacyUiSearchText(unsupportedVersion), "v2 摘要");

    // Fence JSON claiming version: 2 must also be rejected as legacy flowchart.
    const v2Fence = JSON.stringify({
      version: 2,
      fallbackText: "围栏 v2 摘要",
      root: { type: "flowchart", nodes: [{ id: "a", label: "V2_FENCE_NODE" }] },
    });
    assert.equal(readLegacyUiBlock(v2Fence).kind, "summary");
    assert.equal(projectLegacyUiSearchText(v2Fence), "围栏 v2 摘要");
  });

  test("enforces bounded safety limits: oversized, malformed JSON, cyclic object, and prototype keys", () => {
    const oversized = " ".repeat(LEGACY_UI_MAX_RAW_BYTES + 1);
    assert.equal(readLegacyUiBlock(oversized).kind, "summary");
    assert.equal(readLegacyUiBlock(oversized).summary, "");

    const malformed = "{not valid json";
    assert.equal(readLegacyUiBlock(malformed).kind, "summary");
    assert.equal(readLegacyUiBlock(malformed).summary, "");
    assert.equal(formatLegacyUiRawSource(malformed), malformed);

    const cyclic: Record<string, unknown> = {
      type: "suco.ui",
      version: 1,
      fallbackText: "循环对象安全摘要",
      payload: {},
    };
    (cyclic.payload as Record<string, unknown>).self = cyclic;
    const cyclicRes = readLegacyUiBlock(cyclic);
    assert.equal(cyclicRes.kind, "summary");
    assert.equal(cyclicRes.summary, "循环对象安全摘要");
    assert.equal(formatLegacyUiRawSource(cyclic), "");

    const protoPolluted =
      '{"__proto__":{"polluted":true},"version":1,"fallbackText":"安全摘要","root":{"type":"flowchart","nodes":[{"id":"a","label":"Bad"}]}}';
    const protoRes = readLegacyUiBlock(protoPolluted);
    assert.equal(protoRes.kind, "summary");
    assert.equal(protoRes.summary, "安全摘要");
    assert.equal(projectLegacyUiSearchText(protoPolluted), "安全摘要");
  });

  test("projectAssistantSearchText preserves shared 4-block budget across mixed suco-ui, openui, mermaid, and structured blocks", () => {
    const staticFlowFence = ["```suco-ui", JSON.stringify(STATIC_FLOWCHART_DOC), "```"].join("\n");
    const openUiFence = '```openui\nroot = Col([Text("新交互卡片")])\n```';
    const mermaidFence = "```mermaid\nflowchart LR\n  A[入口] --> B[出口]\n```";

    // 4 legacy blocks exhaust the shared 4-block budget -> 5th OpenUI block is NOT projected,
    // and structured suco.ui v1 static flowchart beyond budget degrades to its fallbackText.
    const overBudgetMsg = [
      "开头说明",
      makeLegacyCardFence(1),
      mermaidFence,
      staticFlowFence,
      makeLegacyCardFence(2),
      makeLegacyCardFence(3),
      openUiFence,
      "结尾说明",
    ].join("\n\n");

    const openUiCalls: number[] = [];
    const projected = projectAssistantSearchText(
      overBudgetMsg,
      [
        {
          type: "suco.ui",
          version: 1,
          payload: STATIC_FLOWCHART_DOC,
          fallbackText: "超额结构图仅留摘要",
        },
        {
          type: "future.widget",
          version: 4,
          payload: { secret: "DO_NOT_INDEX" },
          fallbackText: "未来结构块摘要",
        },
      ],
      {
        projectOpenUi: (_code, idx) => {
          openUiCalls.push(idx);
          return "新交互卡片";
        },
      },
    );

    assert.deepEqual(openUiCalls, []);
    assert.ok(projected.includes("开头说明"));
    assert.ok(projected.includes("旧摘要-1"));
    assert.equal(projected.includes("旧动态正文-1"), false);
    assert.ok(projected.includes("A[入口] --> B[出口]"));
    assert.ok(projected.includes("审校流程"));
    assert.ok(projected.includes("提交草稿"));
    assert.equal(projected.includes("新交互卡片"), false);
    assert.ok(projected.includes("结尾说明"));
    assert.ok(projected.includes("超额结构图仅留摘要"));
    assert.ok(projected.includes("未来结构块摘要"));
    assert.equal(projected.includes("DO_NOT_INDEX"), false);
    assert.equal(projected.includes("initialState"), false);
  });

  test("M1: unifies envelope, wrapped document, and bare root title rules without promoting conditional titles or dropping unconditional bare roots", () => {
    const conditionalBareFlow = {
      type: "flowchart",
      title: "已获批准",
      visibleWhen: { expr: "false" },
      nodes: [{ id: "A", label: "已付款" }],
    };
    const conditionalBareEnvelope = {
      type: "suco.ui",
      version: 1,
      payload: conditionalBareFlow,
      fallbackText: "",
    };
    const conditionalWrappedDoc = {
      version: 1,
      root: conditionalBareFlow,
    };

    // Conditional bare root (fence, suco.ui v1 payload, and wrapped doc) must NOT promote title or node labels.
    for (const sample of [
      JSON.stringify(conditionalBareFlow),
      conditionalBareFlow,
      conditionalBareEnvelope,
      JSON.stringify(conditionalWrappedDoc),
    ]) {
      const display = readLegacyUiBlock(sample);
      assert.equal(display.kind, "summary");
      assert.equal(display.summary, "");
      assert.equal(display.searchText, "");
      assert.equal(readLegacyUiSummary(sample).summary, "");
      assert.equal(projectLegacyUiSearchText(sample), "");
    }

    // Any `visibleWhen` value (including truthy `{ expr: "true" }`, `true`, `false`, `null`, `{ stateKey }`) blocks title reading without evaluation.
    for (const condition of [
      { expr: "true" },
      { expr: "false" },
      true,
      false,
      null,
      { stateKey: "ok", equals: true },
    ]) {
      const bareCard = { type: "card", title: "条件卡片标题", visibleWhen: condition, children: [] };
      assert.equal(readLegacyUiSummary(bareCard).summary, "");
      assert.equal(
        readLegacyUiSummary({ type: "suco.ui", version: 1, payload: bareCard, fallbackText: "" }).summary,
        "",
      );
      assert.equal(readLegacyUiSummary({ version: 1, root: bareCard }).summary, "");
    }

    // Unconditional bare root card / callout / over-budget flowchart preserve legitimate static title (both direct and inside suco.ui v1 payload).
    const bareCard = { type: "card", title: "无条件裸根卡片", children: [] };
    assert.equal(readLegacyUiSummary(bareCard).summary, "无条件裸根卡片");
    assert.equal(readLegacyUiSummary(JSON.stringify(bareCard)).summary, "无条件裸根卡片");
    assert.equal(
      readLegacyUiSummary({ type: "suco.ui", version: 1, payload: bareCard, fallbackText: "" }).summary,
      "无条件裸根卡片",
    );
    assert.equal(projectLegacyUiSearchText(bareCard), "无条件裸根卡片");
    assert.equal(readLegacyUiSummary({ type: "callout", title: "静态提示框", text: "说明" }).summary, "静态提示框");

    // Static document's own title and explicit fallbackText stay intact even when child root is conditional.
    const docWithStaticTitleAndCondRoot = {
      version: 1,
      title: "静态文档自身标题",
      root: conditionalBareFlow,
    };
    assert.equal(readLegacyUiSummary(docWithStaticTitleAndCondRoot).summary, "静态文档自身标题");
    assert.equal(projectLegacyUiSearchText(docWithStaticTitleAndCondRoot), "静态文档自身标题");

    const envelopeWithExplicitFallback = {
      type: "suco.ui",
      version: 1,
      title: "信封非法标题不应生效",
      payload: conditionalBareFlow,
      fallbackText: "显式公开摘要",
    };
    assert.equal(readLegacyUiSummary(envelopeWithExplicitFallback).summary, "显式公开摘要");
    assert.equal(readLegacyUiSummary(envelopeWithExplicitFallback).title, undefined);

    // Envelope itself never contributes a `title` when `fallbackText` is empty.
    const envelopeOnlyTitle = {
      type: "suco.ui",
      version: 1,
      title: "信封顶层标题",
      payload: conditionalBareFlow,
      fallbackText: "",
    };
    assert.equal(readLegacyUiSummary(envelopeOnlyTitle).summary, "");

    // Unknown bare types, unknown envelopes, nested envelopes, unsupported versions, and invalid bare roots with initialState/computed do not leak titles.
    for (const unknown of [
      { type: "vendor.future", title: "未知命名空间标题", fallbackText: "" },
      { type: "unknownWidget", title: "未知裸根标题", fallbackText: "" },
      { type: "card", version: 2, title: "V2裸根卡片", children: [] },
      { type: "card", title: "非法状态裸根", initialState: { a: 1 }, children: [] },
      { type: "card", title: "非法计算裸根", computed: { a: "1" }, children: [] },
      { type: "suco.ui", version: 1, payload: { type: "suco.ui", version: 1, payload: bareCard }, fallbackText: "" },
      { type: "vendor.doc", version: 1, title: "未知带根文档", root: bareCard },
      { version: 1, title: "缺根孤立对象" },
    ]) {
      assert.equal(readLegacyUiSummary(unknown).summary, "", `must not leak title for ${JSON.stringify(unknown)}`);
      assert.equal(projectLegacyUiSearchText(unknown), "");
    }

    // End-to-end search projection parity across fence + structured blocks.
    const msg = `说明\n\`\`\`suco-ui\n${JSON.stringify(conditionalBareFlow)}\n\`\`\`\n\`\`\`suco-ui\n${JSON.stringify(bareCard)}\n\`\`\``;
    const projected = projectAssistantSearchText(msg, [
      conditionalBareEnvelope,
      { type: "suco.ui", version: 1, payload: bareCard, fallbackText: "" },
    ]);
    assert.equal(projected.includes("已获批准"), false);
    assert.equal(projected.includes("已付款"), false);
    assert.ok(projected.includes("无条件裸根卡片"));
  });
});

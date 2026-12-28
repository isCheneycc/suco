import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  extractStaticFlowchartSearchText,
  parseLegacyStaticFlowchart,
  STATIC_FLOWCHART_MAX_RAW_BYTES,
} from "./staticFlowchart.ts";
import { UI_FLOWCHART_MAX_EDGES, UI_FLOWCHART_MAX_NODES } from "./uiFlowchartLayout.ts";

describe("parseLegacyStaticFlowchart (bounded read-only legacy root flowchart parser)", () => {
  test("parses valid static root flowchart from fence JSON, structured suco.ui v1 envelope, and bare root node", () => {
    const rawDoc = {
      version: 1,
      title: "Request Processing Pipeline",
      fallbackText: "Client -> Gateway -> Cache -> Worker -> Store",
      root: {
        type: "flowchart",
        title: "API Request Flow",
        direction: "LR",
        nodes: [
          { id: "client", label: "Desktop Client", subtitle: "WebSocket RPC", shape: "pill", tone: "info" },
          { id: "gw", label: "API Gateway", subtitle: "Auth & limits", shape: "rounded", tone: "neutral" },
          { id: "cache", label: "Cache Hit?", shape: "diamond", tone: "accent", color: "primary" },
          { id: "worker", label: "Worker Pool", subtitle: "Async compute", shape: "rounded", tone: "warning" },
          { id: "db", label: "SQLite Store", subtitle: "WAL commit", shape: "rect", tone: "success", color: "#059669" },
        ],
        edges: [
          { from: "client", to: "gw", label: "request" },
          { source: "gw", target: "cache" },
          { from: "cache", to: "client", label: "hit", dashed: true },
          { from: "cache", to: "worker", label: "miss" },
          { from: "worker", to: "db", label: "commit" },
        ],
      },
    };

    const fromJson = parseLegacyStaticFlowchart(JSON.stringify(rawDoc));
    assert.equal(fromJson.ok, true);
    if (!fromJson.ok) return;
    assert.equal(fromJson.title, "Request Processing Pipeline");
    assert.equal(fromJson.diagram.title, "API Request Flow");
    assert.equal(fromJson.diagram.direction, "LR");
    assert.equal(fromJson.diagram.nodes.length, 5);
    assert.equal(fromJson.diagram.edges.length, 5);
    assert.equal(fromJson.diagram.layout.nodes.length, 5);
    assert.equal(fromJson.diagram.layout.edges.length, 5);
    assert.equal(fromJson.diagram.nodes[2]?.color, "primary");
    assert.equal(fromJson.diagram.nodes[4]?.color, "#059669");
    assert.ok(fromJson.diagram.layout.edges.some((e) => e.isBackEdge));
    assert.equal(fromJson.fallbackText, "Client -> Gateway -> Cache -> Worker -> Store");
    assert.match(fromJson.searchText, /Request Processing Pipeline/);
    assert.match(fromJson.searchText, /API Request Flow/);
    assert.match(fromJson.searchText, /Desktop Client/);
    assert.match(fromJson.searchText, /WebSocket RPC/);
    assert.match(fromJson.searchText, /commit/);
    assert.equal(fromJson.searchText, extractStaticFlowchartSearchText(fromJson.diagram, fromJson.title));

    const fromEnvelope = parseLegacyStaticFlowchart({
      type: "suco.ui",
      version: 1,
      payload: rawDoc,
      fallbackText: "Envelope summary",
    });
    assert.equal(fromEnvelope.ok, true);
    if (fromEnvelope.ok) {
      assert.equal(fromEnvelope.diagram.nodes.length, 5);
      assert.equal(fromEnvelope.fallbackText, "Envelope summary");
    }

    const fromBareRoot = parseLegacyStaticFlowchart({
      type: "flowchart",
      nodes: [
        { id: "a", label: "Start" },
        { id: "b", label: "Finish" },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    assert.equal(fromBareRoot.ok, true);
    if (fromBareRoot.ok) {
      assert.equal(fromBareRoot.diagram.direction, "TB");
      assert.equal(fromBareRoot.diagram.nodes[0]?.shape, "rounded");
      assert.equal(fromBareRoot.diagram.nodes[0]?.tone, "neutral");
    }

    // Empty initialState/computed objects carry no dynamic state or expressions and stay valid static flowcharts.
    const emptyDynamicSections = parseLegacyStaticFlowchart({
      version: 1,
      fallbackText: "Static with empty sections",
      initialState: {},
      computed: {},
      root: {
        type: "flowchart",
        nodes: [{ id: "only", label: "Single" }],
      },
    });
    assert.equal(emptyDynamicSections.ok, true);
  });

  test("rejects nested flowcharts, state, computed, visibleWhen, and template placeholders while keeping fallbackText", () => {
    const cases: Array<{ name: string; input: unknown; reason: string; expectedFallback: string }> = [
      {
        name: "nested inside stack",
        input: {
          version: 1,
          fallbackText: "Nested summary",
          root: {
            type: "stack",
            children: [{ type: "flowchart", nodes: [{ id: "a", label: "A" }] }],
          },
        },
        reason: "non_flowchart_root",
        expectedFallback: "Nested summary",
      },
      {
        name: "non-empty initialState",
        input: {
          version: 1,
          fallbackText: "Stateful flow",
          initialState: { mode: "fast" },
          root: { type: "flowchart", nodes: [{ id: "a", label: "A" }] },
        },
        reason: "dynamic_state_not_supported",
        expectedFallback: "Stateful flow",
      },
      {
        name: "non-empty computed",
        input: {
          version: 1,
          fallbackText: "Computed flow",
          computed: { label: "'A'" },
          root: { type: "flowchart", nodes: [{ id: "a", label: "A" }] },
        },
        reason: "dynamic_computed_not_supported",
        expectedFallback: "Computed flow",
      },
      {
        name: "root visibleWhen",
        input: {
          version: 1,
          fallbackText: "Conditional flow",
          root: {
            type: "flowchart",
            visibleWhen: { stateKey: "show", equals: true },
            nodes: [{ id: "a", label: "A" }],
          },
        },
        reason: "dynamic_condition_not_supported",
        expectedFallback: "Conditional flow",
      },
      {
        name: "template in node label",
        input: {
          version: 1,
          fallbackText: "Template node flow",
          root: { type: "flowchart", nodes: [{ id: "a", label: "Step {{n}}" }] },
        },
        reason: "dynamic_template_not_supported",
        expectedFallback: "Template node flow",
      },
      {
        name: "template in node subtitle",
        input: {
          version: 1,
          fallbackText: "Template subtitle flow",
          root: { type: "flowchart", nodes: [{ id: "a", label: "Step", subtitle: "{{detail}}" }] },
        },
        reason: "dynamic_template_not_supported",
        expectedFallback: "Template subtitle flow",
      },
      {
        name: "template in edge label",
        input: {
          version: 1,
          fallbackText: "Template edge flow",
          root: {
            type: "flowchart",
            nodes: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
            edges: [{ from: "a", to: "b", label: "{{cond}}" }],
          },
        },
        reason: "dynamic_template_not_supported",
        expectedFallback: "Template edge flow",
      },
      {
        name: "template in document title",
        input: {
          version: 1,
          title: "Flow {{v}}",
          fallbackText: "Template doc title flow",
          root: { type: "flowchart", nodes: [{ id: "a", label: "A" }] },
        },
        reason: "dynamic_template_not_supported",
        expectedFallback: "Template doc title flow",
      },
      {
        name: "dynamic color expression object",
        input: {
          version: 1,
          fallbackText: "Dynamic color flow",
          root: { type: "flowchart", nodes: [{ id: "a", label: "A", color: { expr: "'primary'" } }] },
        },
        reason: "invalid_flowchart_color",
        expectedFallback: "Dynamic color flow",
      },
    ];

    for (const c of cases) {
      const res = parseLegacyStaticFlowchart(JSON.stringify(c.input));
      assert.equal(res.ok, false, `${c.name} should be rejected`);
      if (!res.ok) {
        assert.equal(res.reason, c.reason, `${c.name} reason mismatch`);
        assert.equal(res.fallbackText, c.expectedFallback, `${c.name} fallbackText mismatch`);
      }
    }
  });

  test("enforces bounds, color whitelist, prototype safety, and malformed input rejection without leaking raw JSON", () => {
    const invalidJson = parseLegacyStaticFlowchart("{not-json");
    assert.deepEqual(invalidJson, { ok: false, reason: "invalid_json", fallbackText: "" });

    const oversized = parseLegacyStaticFlowchart(" ".repeat(STATIC_FLOWCHART_MAX_RAW_BYTES + 1));
    assert.deepEqual(oversized, { ok: false, reason: "payload_too_large", fallbackText: "" });

    const cyclic: Record<string, unknown> = { version: 1, fallbackText: "Cyclic summary" };
    cyclic.root = cyclic;
    const cyclicRes = parseLegacyStaticFlowchart(cyclic);
    assert.equal(cyclicRes.ok, false);
    if (!cyclicRes.ok) {
      assert.equal(cyclicRes.reason, "circular_reference");
      assert.equal(cyclicRes.fallbackText, "Cyclic summary");
    }

    const cssNamedColor = parseLegacyStaticFlowchart({
      version: 1,
      fallbackText: "Named color summary",
      root: { type: "flowchart", nodes: [{ id: "a", label: "A", color: "red" }] },
    });
    assert.equal(cssNamedColor.ok, false);
    if (!cssNamedColor.ok) assert.equal(cssNamedColor.reason, "invalid_flowchart_color");

    const tooManyNodes = parseLegacyStaticFlowchart({
      version: 1,
      fallbackText: "Too many nodes",
      root: {
        type: "flowchart",
        nodes: Array.from({ length: UI_FLOWCHART_MAX_NODES + 1 }, (_, i) => ({ id: `n${i}`, label: `N${i}` })),
      },
    });
    assert.equal(tooManyNodes.ok, false);
    if (!tooManyNodes.ok) assert.equal(tooManyNodes.reason, "invalid_flowchart_nodes");

    const tooManyEdges = parseLegacyStaticFlowchart({
      version: 1,
      fallbackText: "Too many edges",
      root: {
        type: "flowchart",
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        edges: Array.from({ length: UI_FLOWCHART_MAX_EDGES + 1 }, () => ({ from: "a", to: "b" })),
      },
    });
    assert.equal(tooManyEdges.ok, false);
    if (!tooManyEdges.ok) assert.equal(tooManyEdges.reason, "invalid_flowchart_edges");

    const protoKey = parseLegacyStaticFlowchart(
      '{"version":1,"fallbackText":"Safe","root":{"type":"flowchart","nodes":[{"id":"a","label":"A","constructor":"bad"}]}}',
    );
    assert.equal(protoKey.ok, false);
    if (!protoKey.ok) assert.equal(protoKey.reason, "invalid_flowchart_node");

    const wrongEnvelopeType = parseLegacyStaticFlowchart({
      type: "future.diagram",
      version: 1,
      payload: { version: 1, root: { type: "flowchart", nodes: [{ id: "a", label: "A" }] } },
      fallbackText: "Future diagram summary",
    });
    assert.deepEqual(wrongEnvelopeType, {
      ok: false,
      reason: "unsupported_block_type",
      fallbackText: "Future diagram summary",
    });

    const unknownDocument = parseLegacyStaticFlowchart({
      type: "future.diagram",
      version: 1,
      root: { type: "flowchart", nodes: [{ id: "a", label: "A" }], edges: [] },
      fallbackText: "Future summary",
    });
    assert.deepEqual(unknownDocument, { ok: false, reason: "unsupported_block_type", fallbackText: "Future summary" });

    const wrongEnvelopeVersion = parseLegacyStaticFlowchart({
      type: "suco.ui",
      version: 2,
      payload: { version: 1, root: { type: "flowchart", nodes: [{ id: "a", label: "A" }] } },
      fallbackText: "Future v2 summary",
    });
    assert.deepEqual(wrongEnvelopeVersion, {
      ok: false,
      reason: "unsupported_version",
      fallbackText: "Future v2 summary",
    });
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMermaidFlowchart } from "./mermaid.ts";

test("Mermaid TD preserves decisions, Chinese edge labels and shared destinations", () => {
  const chart = parseMermaidFlowchart(`flowchart TD
    A[收到文档导入请求] --> B[查找文件]
    B --> C[校验文件和目录]
    C --> D{全部已经导入}
    D -->|是| E[核对文件版本]
    E --> F[NO_CHANGE]
    D -->|否| G{自动同步}
    G -->|是| H[AUTO_SYNC]
    G -->|否| I{是否手动上传}
    I -->|是| J[MANUAL]
    I -->|否| K[ZIP 压缩包]
    H --> L[匹配同步记录]
    J --> M[匹配上传记录]
    K --> N[解压并检查目录结构]
    L --> O[更新文档索引]
    M --> O
    N --> P[分批导入文档]`);
  assert.ok(chart);
  assert.equal(chart.direction, "TB");
  assert.equal(chart.layout.nodes.length, 16);
  assert.equal(chart.layout.edges.length, 16);
  assert.deepEqual(
    chart.nodes.filter((n) => n.shape === "diamond").map((n) => n.id),
    ["D", "G", "I"],
  );
  assert.deepEqual(
    chart.edges.filter((e) => e.from === "D"),
    [
      { from: "D", to: "E", label: "是" },
      { from: "D", to: "G", label: "否" },
    ],
  );
  assert.equal(chart.nodes.find((n) => n.id === "O")?.label, "更新文档索引");
  assert.deepEqual(
    chart.edges.filter((e) => e.to === "O").map((e) => e.from),
    ["L", "M"],
  );
});

test("Mermaid graph accepts semicolons, comments, chains, literal quoted labels and cycles", () => {
  const chart = parseMermaidFlowchart(
    '%% comment\r\ngraph LR;start-id([开始])-->B("parse (x); {{foo}}")-.->C;\n%% branch\nC -- 重试 --> start-id',
  );
  assert.ok(chart);
  assert.equal(chart.direction, "LR");
  assert.deepEqual(
    chart.nodes.map((n) => n.shape),
    ["pill", "rounded", "rect"],
  );
  assert.equal(chart.nodes[1]?.label, "parse (x); {{foo}}");
  assert.equal(chart.edges[1]?.dashed, true);
  assert.equal(chart.edges[2]?.label, "重试");
  assert.equal(chart.edges[2]?.to, "start-id");
  assert.ok(chart.layout.edges.some((e) => e.isBackEdge));
});

test("Mermaid rejects unsupported, malformed and oversized inputs without drawing partial graphs", () => {
  for (const body of [
    "",
    "A[unfinished",
    "A-->B;C -->",
    "A-->B\nclick B call()",
    "A---B",
    "A-->B & C",
    "A-->B\nsubgraph x\nC\nend",
    'A-->B["<b>html</b>"]',
    "A-->B\n%%{init: {}}%%",
    "A-->B C",
    "A-->||B",
    "A-->|x|",
    "A-->B\nB:::red",
    "A-->|a\nb|B",
    "A((circle))",
    "A-->\nB",
    "A-->B\n" + "%%".repeat(9000),
    Array.from({ length: 25 }, (_, i) => "n" + i).join("-->"),
    "A-->B;".repeat(49),
  ]) {
    assert.equal(parseMermaidFlowchart("flowchart TB\n" + body), null, body.slice(0, 50));
  }
  assert.equal(parseMermaidFlowchart("sequenceDiagram\nA->>B: hi"), null);
  assert.equal(parseMermaidFlowchart("graph RL\nA-->B"), null);
});

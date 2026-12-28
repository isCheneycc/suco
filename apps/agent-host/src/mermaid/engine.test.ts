import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MERMAID_MAX_SOURCE_LENGTH, MERMAID_MAX_SVG_BYTES, parseRpcResult } from "@suco/protocol";
import { SaxesParser } from "saxes";
import { renderMermaid } from "./engine.ts";

// Inspect the Host payload by role without depending on attribute order or layout coordinates.
function roleAttributes(svg: string, tag: string, role: string) {
  const matches: Record<string, string>[] = [];
  const parents: string[] = [];
  const parser = new SaxesParser({ xmlns: false });
  parser.on("opentag", ({ name, attributes }) => {
    const ownRole = attributes.class?.split(" ")[0] ?? "";
    if (name === tag && (ownRole === role || parents.at(-1) === role)) matches.push(attributes);
    parents.push(ownRole);
  });
  parser.on("closetag", () => parents.pop());
  parser.write(svg).close();
  return matches;
}

function luminance(color: string | undefined) {
  assert.ok(color && /^#[\da-f]{6}$/i.test(color));
  const channel = (start: number) => {
    const n = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function assertContrast(a: string | undefined, b: string | undefined) {
  const x = luminance(a);
  const y = luminance(b);
  assert.ok((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) >= 4.5, `${a} on ${b}`);
}

const CORE_FIVE_SAMPLES = {
  sequence: {
    source: `sequenceDiagram
    participant U as 用户
    participant H as Agent Host
    participant W as 渲染线程
    U->>H: 请求渲染图表
    H->>W: 派发任务
    W-->>H: 返回静态 SVG
    H-->>U: 展示图表`,
    mustInclude: ["用户", "Agent Host", "渲染线程", "请求渲染图表", "返回静态 SVG"],
  },
  subgraph: {
    source: `flowchart TB
    subgraph S1[输入校验]
      A[接收源码] --> B{超过上限?}
    end
    subgraph S2[安全渲染]
      C[生成静态图]:::accent --> D[校验输出]
    end
    B -->|否| C
    B -->|是| E[返回超限]
    classDef accent fill:#dbeafe,stroke:#2563eb,color:#1e3a8a`,
    mustInclude: ["输入校验", "安全渲染", "生成静态图", "返回超限", "#dbeafe"],
  },
  er: {
    source: `erDiagram
    CONVERSATION ||--o{ TURN : "包含"
    TURN ||--o{ MESSAGE : "产生"
    MESSAGE {
      string id PK
      string content
    }`,
    mustInclude: ["CONVERSATION", "TURN", "MESSAGE", "包含", "产生"],
  },
  state: {
    source: `stateDiagram-v2
    [*] --> 待命
    待命 --> 渲染中: 收到请求
    渲染中 --> 完成: 输出合法
    渲染中 --> 超时: 超过时限
    超时 --> 待命: 重启线程
    完成 --> [*]`,
    mustInclude: ["待命", "渲染中", "收到请求", "重启线程"],
  },
  cycle: {
    source: `flowchart LR
    A([开始]) --> B[校验]
    B --> C{通过?}
    C -->|是| D[执行]
    C -->|否| E[修正]
    E --> B
    D --> F{需要重试?}
    F -->|是| B
    F -->|否| G([结束])`,
    mustInclude: ["开始", "校验", "修正", "需要重试?", "结束"],
  },
} as const;

describe("renderMermaid", () => {
  test("renders five core Chinese/diagram families across light and dark themes as static SVG", async () => {
    for (const [name, sample] of Object.entries(CORE_FIVE_SAMPLES)) {
      const light = await renderMermaid({ source: sample.source, theme: "light" });
      const dark = await renderMermaid({ source: sample.source, theme: "dark" });

      const parsedLight = parseRpcResult("mermaid.render", light);
      const parsedDark = parseRpcResult("mermaid.render", dark);
      assert.equal(parsedLight.ok, true, `${name} light failed`);
      assert.equal(parsedDark.ok, true, `${name} dark failed`);
      assert.notEqual(parsedLight.svg, parsedDark.svg, `${name} light and dark must differ`);

      for (const [themeName, result] of [
        ["light", parsedLight],
        ["dark", parsedDark],
      ] as const) {
        assert.ok(result.width > 0 && Number.isFinite(result.width), `${name} ${themeName} width`);
        assert.ok(result.height > 0 && Number.isFinite(result.height), `${name} ${themeName} height`);
        assert.ok(Buffer.byteLength(result.svg, "utf8") <= MERMAID_MAX_SVG_BYTES, `${name} ${themeName} bytes`);
        assert.equal(result.svg.includes("var(--"), false, `${name} ${themeName} must disable CSS variables`);
        assert.equal(/<(?:script|foreignObject|style|a|image|animate)\b/i.test(result.svg), false);
        for (const text of sample.mustInclude) {
          assert.ok(result.svg.includes(text), `${name} ${themeName} missing "${text}"`);
        }
      }
    }
  });

  test("preserves legacy Chinese TD, quoted-punctuation cycle, and default prompt samples", async () => {
    const chineseTd = await renderMermaid({
      source: `flowchart TD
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
    N --> P[分批导入文档]`,
      theme: "light",
    });
    assert.equal(chineseTd.ok, true);
    assert.ok(chineseTd.svg.includes("收到文档导入请求"));
    assert.ok(chineseTd.svg.includes("更新文档索引"));

    const quotedCycle = await renderMermaid({
      source:
        '%% comment\r\ngraph LR;start-id([开始])-->B("parse (x); {{foo}}")-.->C;\n%% branch\nC -- 重试 --> start-id',
      theme: "light",
    });
    assert.equal(quotedCycle.ok, true);
    assert.ok(quotedCycle.svg.includes("开始"));
    assert.ok(quotedCycle.svg.includes("parse (x); {{foo}}"));
    assert.ok(quotedCycle.svg.includes("重试"));

    const defaultExample = await renderMermaid({
      source: `flowchart LR
  validate[Validate input] --> ok{Valid?}
  ok -->|yes| save([Save record])
  ok -.->|retry| validate`,
      theme: "dark",
    });
    assert.equal(defaultExample.ok, true);
    assert.ok(defaultExample.svg.includes("Validate input"));
    assert.ok(defaultExample.svg.includes("Save record"));
  });

  test("allows plain URL text, SVG namespace, safe internal gradient refs, and escapes HTML labels", async () => {
    const urlText = await renderMermaid({
      source: `flowchart LR
  A["访问 https://example.com/api?a=1&b=2"] --> B["url(https://example.com)"]
  B --> C["xmlns=http://www.w3.org/2000/svg"]`,
      theme: "light",
    });
    assert.equal(urlText.ok, true);
    assert.ok(urlText.svg.includes("https://example.com/api?"));

    const sankey = await renderMermaid({
      source: "sankey-beta\nA,B,10\nB,C,6\nB,D,4",
      theme: "light",
    });
    assert.equal(sankey.ok, true);
    assert.ok(sankey.svg.includes("<defs>"));
    assert.ok(sankey.svg.includes("url(#"));

    const htmlLabel = await renderMermaid({
      source: 'flowchart LR\nA["<script>alert(1)</script>"] --> B["<img src=x onerror=alert(1)>"]',
      theme: "light",
    });
    assert.equal(htmlLabel.ok, true);
    assert.equal(htmlLabel.svg.includes("<script>"), false);
    assert.equal(htmlLabel.svg.includes("<img"), false);
    assert.ok(htmlLabel.svg.includes("&lt;script&gt;"));
  });

  test("retains author-defined vertex and edge attributes across concurrent theme requests", async () => {
    const source = `flowchart LR
    A([开始]) -.->|重试| B{通过?}
    B ==> C[[执行]]
    B --> D[结束]:::done
    classDef done fill:#e3f5ed,stroke:#39765f,color:#14634f
    linkStyle 0 stroke:#478abc,stroke-width:3px,color:#345678`;
    const results = await Promise.all(
      (["dark", "light", "dark"] as const).map((theme) => renderMermaid({ source, theme })),
    );
    for (const result of results) {
      assert.equal(result.ok, true);
      const node = roleAttributes(result.svg, "rect", "node").find((rect) => rect.fill === "#e3f5ed");
      assert.equal(node?.stroke, "#39765f");
      assert.ok(roleAttributes(result.svg, "text", "node").some((label) => label.fill === "#14634f"));
      const [link] = roleAttributes(result.svg, "path", "edge");
      assert.equal(link?.stroke, "#478abc");
      assert.equal(link?.["stroke-width"], "3px");
      assert.equal(roleAttributes(result.svg, "path", "marker")[0]?.fill, "#478abc");
      assert.equal(roleAttributes(result.svg, "text", "edgeLabel")[0]?.fill, "#345678");
    }
    assert.deepEqual(results[0], results[2]);
    assert.notDeepEqual(results[0], results[1]);
  });

  test("retains explicit cluster radii and link paint even when equal to the inherited stroke", async () => {
    const source = `graph TB
    subgraph S[分组]
    A[开始] -->|确认| B(结束)
    end
    style S rx:2,ry:3`;
    for (const theme of ["light", "dark"] as const) {
      const base = await renderMermaid({ source, theme });
      assert.ok(base.ok);
      const stroke = roleAttributes(base.svg, "g", "edgePaths")[0]?.stroke;
      assert.ok(stroke);
      const custom = await renderMermaid({ source: source + "\nlinkStyle 0 stroke:" + stroke, theme });
      assert.ok(custom.ok);
      const [cluster] = roleAttributes(custom.svg, "rect", "cluster");
      assert.equal(cluster?.rx, "2");
      assert.equal(cluster?.ry, "3");
      assert.equal(roleAttributes(custom.svg, "rect", "edgeLabel")[0]?.stroke, stroke);
      const [plain, rounded] = roleAttributes(custom.svg, "rect", "node");
      assert.notEqual(plain?.rx, rounded?.rx);
    }
  });

  test("preserves state aliases, compound states, transition labels and author paint in the static payload", async () => {
    const body = `
    state 任务 {
      [*] --> 待命
      待命 --> 执行: 收到请求
      执行 --> [*]
    }
    note right of 任务: 等待确认
    state F <<fork>>
    任务 --> F
    F --> A
    F --> B
    classDef hot fill:#fff0ed,stroke:#aa3300,color:#992211
    class A hot`;
    for (const theme of ["light", "dark"] as const) {
      const results = await Promise.all(
        ["stateDiagram", "stateDiagram-v2"].map((header) => renderMermaid({ source: header + body, theme })),
      );
      const [state, alias] = results;
      assert.ok(state?.ok && alias?.ok);
      assert.equal(state.svg, alias.svg);
      assert.ok(state.svg.includes("收到请求") && state.svg.includes("等待确认"));
      const node = roleAttributes(state.svg, "rect", "node").find((rect) => rect.fill === "#fff0ed");
      assert.equal(node?.stroke, "#aa3300");
      assert.ok(roleAttributes(state.svg, "text", "node").some((label) => label.fill === "#992211"));
      assert.equal(roleAttributes(state.svg, "rect", "fork-join").length, 1);
      assert.equal(roleAttributes(state.svg, "circle", "state-start").length, 1);
      assert.equal(roleAttributes(state.svg, "circle", "state-end").length, 1);
      assert.equal(roleAttributes(state.svg, "path", "marker").length, 6);
      const flow = await renderMermaid({ source: "flowchart LR\nA -->|收到请求| B", theme });
      assert.ok(flow.ok);
      const [stateLabel] = roleAttributes(state.svg, "rect", "edgeLabel");
      const [flowLabel] = roleAttributes(flow.svg, "rect", "edgeLabel");
      assert.ok(stateLabel?.fill && stateLabel.stroke);
      assert.equal(stateLabel.fill, flowLabel?.fill);
      assert.equal(stateLabel.stroke, flowLabel?.stroke);
    }
  });

  test("retains distinct synchronous, asynchronous and crossed signals without adding numbering", async () => {
    const source = "sequenceDiagram\nA->>B: 请求\nB-->>A: 响应\nA->>A: 自调用\nA-)B: 异步\nB--xA: 取消";
    for (const theme of ["light", "dark"] as const) {
      const result = await renderMermaid({ source, theme });
      assert.ok(result.ok);
      assert.equal(roleAttributes(result.svg, "circle", "sequenceNumberCircle").length, 0);
      const heads = roleAttributes(result.svg, "polygon", "arrowhead");
      assert.deepEqual(
        heads.map((h) => h.points?.split(" ").length),
        [3, 3, 3, 4],
      );
      assert.equal(roleAttributes(result.svg, "polyline", "arrowhead").length, 2);
      assert.notEqual(heads[0]?.fill, heads[1]?.fill);
      assert.equal(heads[1]?.fill, roleAttributes(result.svg, "line", "messageLine1")[0]?.stroke);
    }
  });

  test("preserves explicit end-state colors and does not treat an ordinary Mermaid label as an embed", async () => {
    for (const theme of ["light", "dark"] as const) {
      const source = "stateDiagram-v2\nMermaid --> [*]\nstyle root_end stroke:#ff0000";
      const state = await renderMermaid({ source, theme });
      assert.ok(state.ok);
      const [dot] = roleAttributes(state.svg, "circle", "end-state-inner");
      assert.equal(dot?.fill, "#ff0000");
      assert.equal(dot?.stroke, "#ff0000");
      assert.equal(roleAttributes(state.svg, "path", "marker")[0]?.fill, "none");
    }
  });

  test("keeps sequence numbers legible and pie colors distinct in standalone and embedded diagrams", async () => {
    for (const theme of ["light", "dark"] as const) {
      for (const host of ["", "flowchart LR", "stateDiagram-v2"]) {
        const render = (body: string) =>
          renderMermaid({ source: host ? host + "\nmermaid test {\n" + body + "\n}" : body, theme });
        const numbered = await render("sequenceDiagram\nautonumber\nA->>B: 请求\nB-->>A: 返回");
        assert.ok(numbered.ok);
        assertContrast(
          roleAttributes(numbered.svg, "text", "sequenceNumber")[0]?.fill,
          roleAttributes(numbered.svg, "circle", "sequenceNumberCircle")[0]?.fill,
        );

        const pie = await render('pie\n"A":1\n"B":2\n"C":3\n"D":4\n"E":5\n"F":6');
        assert.ok(pie.ok);
        const colors = roleAttributes(pie.svg, "path", "pieCircle").map((slice) => slice.fill);
        assert.equal(new Set(colors).size, 6);
      }
    }
  });

  test("preserves UML relationships, ER cardinalities and explicit entity paint", async () => {
    for (const theme of ["light", "dark"] as const) {
      for (const header of ["classDiagram", "classDiagram-v2"]) {
        const source =
          header + '\nA "1" *-- "0..*" B : 持有\nB <|-- C\nA o-- D\nstyle B fill:#123456,stroke:#ea9050,color:#ffffff';
        const graph = await renderMermaid({ source, theme });
        assert.ok(graph.ok);
        assert.ok(graph.svg.includes("0..*") && graph.svg.includes("持有"));
        const markers = roleAttributes(graph.svg, "path", "marker");
        const composition = markers.find((m) => m.class === "marker composition");
        assert.ok(composition?.fill && composition.fill !== "none");
        for (const role of ["aggregation", "extension"]) {
          const marker = markers.find((m) => m.class === "marker " + role);
          assert.equal(marker?.fill, "none");
          assert.ok(marker?.stroke && marker.stroke !== "none");
        }
        assert.ok(
          roleAttributes(graph.svg, "rect", "outer-path").some(
            (node) => node.fill === "#123456" && node.stroke === "#ea9050",
          ),
        );
      }

      const source =
        "erDiagram\nA ||--o{ B : 持有\nA {\nint id PK\nstring name\n}\nstyle A fill:#123456,stroke:#ea9050,color:#ffffff";
      const er = await renderMermaid({ source, theme });
      assert.ok(er.ok);
      const ends = roleAttributes(er.svg, "g", "marker").map((end) => end.class);
      assert.ok(ends.includes("marker onlyOne") && ends.includes("marker zeroOrMore"));
      for (const row of ["row-rect-odd", "row-rect-even"]) {
        assert.equal(roleAttributes(er.svg, "rect", row)[0]?.fill, "#123456");
      }
      assert.equal(roleAttributes(er.svg, "text", "attribute-name")[1]?.fill, "#ffffff");
    }
  });

  test("keeps all twelve pie categories distinct and their legend and percentage data consistent", async () => {
    const source = "pie showData\n" + Array.from({ length: 12 }, (_, i) => `"类别${i}": ${i + 10}`).join("\n");
    for (const theme of ["light", "dark"] as const) {
      const result = await renderMermaid({ source, theme });
      assert.ok(result.ok);
      const slices = roleAttributes(result.svg, "path", "pieCircle");
      const labels = roleAttributes(result.svg, "text", "slice");
      const colors = slices.map((slice) => slice.fill);
      assert.equal(new Set(colors).size, 12);
      assert.deepEqual(
        roleAttributes(result.svg, "rect", "legend").map((key) => key.fill),
        colors,
      );
      for (const slice of slices) {
        assertContrast(labels.find((label) => label["data-id"] === slice["data-id"])?.fill, slice.fill);
      }
    }
  });

  test("keeps Gantt status labels legible and distinguishes critical combinations by their border", async () => {
    const source = `gantt
dateFormat YYYY-MM-DD
todayMarker off
section 计划
设计 :done, a, 2026-01-01, 5d
开发 :active, b, after a, 5d
测试 :c, after b, 5d
section 交付
验收 :crit, d, after c, 5d
发布 :crit, active, e, after d, 5d`;
    for (const theme of ["light", "dark"] as const) {
      const result = await renderMermaid({ source, theme });
      assert.ok(result.ok);
      const tasks = roleAttributes(result.svg, "rect", "task");
      const labels = roleAttributes(result.svg, "text", "taskText");
      assert.equal(tasks.length, 5);
      assert.equal(new Set(tasks.map((bar) => bar.fill)).size, 4);
      for (const task of tasks) {
        assertContrast(labels.find((label) => label["data-id"] === task["data-id"])?.fill, task.fill);
      }
      const byId = (id: string) => tasks.find((bar) => bar["data-id"] === id);
      assert.equal(byId("e")?.stroke, byId("d")?.stroke);
      assert.notEqual(byId("e")?.stroke, byId("b")?.stroke);
      assert.equal(byId("e")?.fill, byId("b")?.fill);
    }
  });

  test("retains a 500-task Gantt plan within the static SVG budget", async () => {
    const rows = Array.from({ length: 500 }, (_, i) => `任务${i} :2026-01-01, 1d`);
    const plan = await renderMermaid({ source: ["gantt", "todayMarker off", ...rows].join("\n"), theme: "dark" });
    assert.ok(plan.ok);
    assert.equal(roleAttributes(plan.svg, "rect", "task").length, rows.length);
    assert.ok(plan.svg.includes("任务499"));
  });

  test("keeps Gantt labels legible when link targets are stripped from the static payload", async () => {
    const source = `gantt
todayMarker off
section 发布
研发 :t, 2026-01-01, 5d
评审 :crit, b, after t, 5d
R01 :milestone, done, a, after b, 0d
click t href "https://example.org"
click b href "https://example.org"
click a href "https://example.org"`;
    const plan = await renderMermaid({ source, theme: "dark" });
    assert.ok(plan.ok);
    assert.ok(!plan.svg.includes("example.org"));
    const bars = roleAttributes(plan.svg, "rect", "task");
    const labels = roleAttributes(plan.svg, "text", "clickable");
    assert.equal(labels.length, 3);
    for (const label of labels) {
      const bar = bars.find((item) => item["data-id"] === label["data-id"]);
      assertContrast(label.fill, bar?.fill);
    }
  });

  test("locks YAML config and legacy init directives without leaking configuration across diagrams", async () => {
    const plain = await renderMermaid({ source: "flowchart LR\nA --> B", theme: "light" });
    assert.equal(plain.ok, true);

    const yamlLocked = await renderMermaid({
      source: `---
config:
  theme: dark
  themeVariables:
    mainBkg: "#ff0000"
  flowchart:
    nodeSpacing: 250
    curve: basis
---
flowchart LR
A --> B`,
      theme: "light",
    });
    assert.equal(yamlLocked.ok, true);
    assert.equal(yamlLocked.svg, plain.svg);

    const yamlWithTitle = await renderMermaid({
      source: `---
title: 固定主题标题
config:
  theme: dark
---
flowchart LR
A --> B`,
      theme: "light",
    });
    const plainWithTitle = await renderMermaid({
      source: `---
title: 固定主题标题
---
flowchart LR
A --> B`,
      theme: "light",
    });
    assert.equal(yamlWithTitle.ok, true);
    assert.equal(plainWithTitle.ok, true);
    assert.equal(yamlWithTitle.svg, plainWithTitle.svg);
    assert.ok(yamlWithTitle.svg.includes("固定主题标题"));

    const initLocked = await renderMermaid({
      source:
        '%%{init: {"theme": "dark", "themeVariables": {"mainBkg": "#ff0000"}, "config": {"nodeSpacing": 300}}}%%\nflowchart LR\nA --> B',
      theme: "light",
    });
    assert.equal(initLocked.ok, true);
    assert.equal(initLocked.svg, plain.svg);

    const xychartPlain = await renderMermaid({
      source: "xychart-beta\n  x-axis [a, b]\n  bar [1, 2]",
      theme: "light",
    });
    const xychartHugeYaml = await renderMermaid({
      source:
        "---\nconfig:\n  xyChart:\n    width: 99999\n    height: 99999\n---\nxychart-beta\n  x-axis [a, b]\n  bar [1, 2]",
      theme: "light",
    });
    assert.equal(xychartPlain.ok, true);
    assert.equal(xychartHugeYaml.ok, true);
    assert.equal(xychartHugeYaml.svg, xychartPlain.svg);

    // Render styled dark diagram and verify a subsequent plain light diagram is byte-identical.
    const styledDark = await renderMermaid({
      source: "flowchart LR\nclassDef hot fill:#fee,stroke:#c00,color:#900\nX[热]:::hot --> Y[冷]",
      theme: "dark",
    });
    assert.equal(styledDark.ok, true);

    const after = await renderMermaid({ source: "flowchart LR\nA --> B", theme: "light" });
    assert.equal(after.ok, true);
    assert.equal(after.svg, plain.svg);
  });

  test("blocks external links, callbacks, relative links, images, and animations from producing interactive SVG", async () => {
    const extClick = await renderMermaid({
      source: 'flowchart LR\nA --> B\nclick A "https://evil.example" "tip"',
      theme: "light",
    });
    assert.equal(extClick.ok, true);
    assert.equal(extClick.svg.includes("href="), false);
    assert.equal(extClick.svg.includes("evil.example"), false);

    const callbackClick = await renderMermaid({
      source: "flowchart LR\nA --> B\nclick A call alert(1)",
      theme: "light",
    });
    assert.equal(callbackClick.ok, true);
    assert.equal(callbackClick.svg.includes("alert("), false);
    assert.equal(/\bon[a-z]+\s*=/i.test(callbackClick.svg), false);

    const kanbanTicket = await renderMermaid({
      source:
        '---\nconfig:\n  kanban:\n    ticketBaseUrl: "https://evil.example/#TICKET#"\n---\nkanban\n  todo[Todo]\n    id1[Task]@{ ticket: 123 }',
      theme: "light",
    });
    assert.equal(kanbanTicket.ok, true);
    assert.equal(kanbanTicket.svg.includes("href="), false);
    assert.equal(kanbanTicket.svg.includes("evil.example"), false);

    for (const source of [
      'flowchart LR\nA --> B\nclick A "/local/path" "tip"',
      'flowchart LR\nA["`[go](/local/path)`"] --> B',
      'flowchart LR\nA@{ img: "/local.png", label: "pic" } --> B',
      'flowchart LR\nA@{ img: "data:image/png;base64,iVBORw0KGgo=", label: "pic" } --> B',
      "flowchart LR\nA e1@--> B\ne1@{ animate: true }",
    ]) {
      const res = await renderMermaid({ source, theme: "light" });
      assert.deepEqual(res, { ok: false, reason: "invalid" }, source);
    }
  });

  test("classifies invalid diagrams and enforces source, complexity, and UTF-8 output limits", async () => {
    for (const source of [
      "",
      "   \n\t ",
      "flowchart LR\nA[\ud800] --> B",
      "not a valid mermaid diagram",
      "flowchart LR\nA[unclosed",
      "---\ntitle: unclosed\nflowchart LR\nA --> B",
    ]) {
      assert.deepEqual(await renderMermaid({ source, theme: "light" }), { ok: false, reason: "invalid" });
    }
    assert.deepEqual(await renderMermaid({ source: "flowchart LR\nA --> B", theme: "custom" as "light" }), {
      ok: false,
      reason: "invalid",
    });

    // Exact 16384 UTF-16 Chinese source (~48 KiB UTF-8) stays within the input budget.
    const prefix = "flowchart LR\nA --> B\n%%";
    const exactChinese = prefix + "图".repeat(MERMAID_MAX_SOURCE_LENGTH - prefix.length);
    assert.equal(exactChinese.length, MERMAID_MAX_SOURCE_LENGTH);
    assert.equal((await renderMermaid({ source: exactChinese, theme: "light" })).ok, true);

    // Exceeding MERMAID_MAX_SOURCE_LENGTH fails with limit.
    assert.deepEqual(await renderMermaid({ source: exactChinese + "图", theme: "light" }), {
      ok: false,
      reason: "limit",
    });

    // Edge multiplication DoS exceeds maxEdges.
    const left = Array.from({ length: 35 }, (_, i) => `L${i}`).join(" & ");
    const right = Array.from({ length: 35 }, (_, i) => `R${i}`).join(" & ");
    assert.deepEqual(await renderMermaid({ source: `flowchart LR\n${left} --> ${right}`, theme: "light" }), {
      ok: false,
      reason: "limit",
    });

    // Node count exceeds maxNodes.
    const manyNodes = "flowchart LR\n" + Array.from({ length: 505 }, (_, i) => `N${i}[${i}]`).join("\n");
    assert.deepEqual(await renderMermaid({ source: manyNodes, theme: "light" }), { ok: false, reason: "limit" });

    // Subgraph nesting exceeds maxDepth.
    let deepSubgraphs = "flowchart TB\n";
    for (let i = 0; i < 28; i++) deepSubgraphs += `subgraph S${i}\n`;
    deepSubgraphs += "A --> B\n";
    for (let i = 0; i < 28; i++) deepSubgraphs += "end\n";
    assert.deepEqual(await renderMermaid({ source: deepSubgraphs, theme: "light" }), { ok: false, reason: "limit" });

    // Wide linear chain within node/edge limits still trips rendered SVG dimension limit.
    const wideChain = "flowchart LR\n" + Array.from({ length: 120 }, (_, i) => `N${i}-->N${i + 1}`).join("\n");
    assert.deepEqual(await renderMermaid({ source: wideChain, theme: "light" }), { ok: false, reason: "limit" });
  });

  test("never logs user diagram source on success or failure", async () => {
    const sentinel = "PRIVATE_USER_TOKEN_9f3c7e";
    const captured: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);

    const record = (...args: unknown[]) => {
      captured.push(args.map(String).join(" "));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    process.stdout.write = ((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const ok = await renderMermaid({ source: `flowchart LR\nA[${sentinel}] --> B`, theme: "light" });
      assert.equal(ok.ok, true);
      const bad = await renderMermaid({ source: `invalid ${sentinel} syntax`, theme: "dark" });
      assert.deepEqual(bad, { ok: false, reason: "invalid" });
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      process.stdout.write = origStdoutWrite;
      process.stderr.write = origStderrWrite;
    }

    assert.equal(
      captured.some((entry) => entry.includes(sentinel)),
      false,
    );
  });
});

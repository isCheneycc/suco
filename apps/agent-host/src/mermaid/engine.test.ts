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

  test("retains a 500-task Gantt plan within the static SVG budget", async () => {
    const rows = Array.from({ length: 500 }, (_, i) => `任务${i} :2026-01-01, 1d`);
    const plan = await renderMermaid({ source: ["gantt", "todayMarker off", ...rows].join("\n"), theme: "dark" });
    assert.ok(plan.ok);
    assert.equal(roleAttributes(plan.svg, "rect", "task").length, rows.length);
    assert.ok(plan.svg.includes("任务499"));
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

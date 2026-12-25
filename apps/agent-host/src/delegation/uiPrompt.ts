// Positive Generative UI (`suco-ui`) guidance and on-demand reference documentation shared uniformly
// across all providers connected to Suco's MCP server (zero provider-name special-casing).

export const GENUI_REFERENCE_TOPICS = [
  "overview",
  "layout",
  "controls",
  "expressions",
  "charts",
  "flowchart",
  "canvas",
  "examples",
] as const;
export type GenUiReferenceTopic = (typeof GENUI_REFERENCE_TOPICS)[number];

const GENUI_INSTRUCTIONS = [
  "- Generative UI (`suco-ui`) is a first-class communication medium alongside Markdown. Minimize cognitive effort. Use Markdown for prose, code and simple numbered steps.",
  "- Prefer native `flowchart` for branches, merging paths, architecture, dependencies and data flow. Use ASCII or Unicode text diagrams only on request. Use `canvas` for spatial diagrams.",
  "- Visual UI for comparisons, swatches and trends. Interactive UI for tuning, filtering and decisions. Avoid decoration, repetition and invented data. Prefer local `computed` math. Use `publish_artifact` for custom HTML/CSS/JS.",
  '- Emit ```suco-ui JSON: `{"version":1,"title"?:"...","fallbackText":"...","initialState"?:{...},"computed"?:{...},"root":{...}}` (`fallbackText` required; `{{key}}`/`{{expr}}` interpolates text/labels/style colors/`button.action.message`; `visibleWhen`/`disabledWhen`: `{"stateKey":"k","equals":v}`|`{"expr":"..."}`).',
  '- Nodes: `stack`(`direction?:"vertical"|"horizontal",gap?:"sm"|"md"|"lg",style?,children`), `grid`(`columns?:1|2|3|4,gap?,style?,children`), `box`(`style?,children?`), `card`(`title?,subtitle?,style?,children`), `text`(`content:"..."` [field is `content`],`variant?:"body"|"muted"|"heading"|"code",style?`), `badge`(`label:"..."` [field is `label`],`tone?,color?,style?`), `metric`(`label,value:"...",delta?,tone?,style?`), `callout`(`text:"...",title?,tone?`), `divider`(`label?`), `progress`(`value,max?,label?,valueText?`), `taskList`(`items:[{id,label,status?}]`), `table`(`columns,rows`), `fileRef`(`path,line?`).',
  '- Controls/diagrams: `tabs`(`stateKey,items:[{id,label,children}]`), `toggle`(`stateKey,label`), `slider`(`stateKey,label,min,max,step?,unit?`), `choice`(`stateKey,options:[{id,label}]`), `radioGroup`(`stateKey,options:[{id,label,description?}]`), `button`(`label,variant?,action:{kind:"submit",actionId,message,payloadKeys?}|{kind:"set_state",updates}`), `flowchart`(`direction?:"TB"|"LR",nodes:[{id,label,subtitle?,tone?}],edges:[{from,to,label?}]`), `chart`(`kind:"bar"|"line"|"area"|"pie"|"arc"|"sankey"|"treemap"|"radar"`,...), `canvas`(`width,height,primitives:[rect|circle|ellipse|line|polyline|polygon|path|arc|text]`).',
  '- `style`: `background`(color|`linear-gradient(...)`), `color`/`borderColor`(`#hex/rgb()/hsl()`/theme token; reject CSS named colors like `"red"`), `radius`(`"none"|"sm"|"md"|"lg"|"xl"|"full"`), `padding`(`"none"|"sm"|"md"|"lg"`), `borderWidth`(`0|1|2`), `opacity`(`0..1`), `width`/`height`/`minHeight`(number).',
  "- Canvas vectors: use `sin(rad)` and `cos(rad)` for components with a shared origin. Keep tips clear of dots, other heads and dashed guides.",
  "- For canvas or unfamiliar fields, call read-only `suco_ui_reference` first so JSON validates on the first try.",
].join("\n");

/** Concise positive GenUI instructions (~500-680 tokens) appended uniformly for Suco MCP sessions. */
export function buildGenUiInstructions(): string {
  return GENUI_INSTRUCTIONS;
}

const GENUI_REFERENCES: Readonly<Record<GenUiReferenceTopic, string>> = {
  overview: `# Suco Generative UI (\`suco-ui\`) Reference — Overview

Emit a \`\`\`suco-ui fenced block containing strict JSON:
{
  "version": 1,
  "title": "Optional card header",
  "fallbackText": "Required concise plain-text summary for export/search/fallback",
  "initialState": { "key": "string | finite number | boolean" },
  "computed": { "derivedKey": "safe expression string" },
  "root": { "type": "stack", "children": [] }
}

## Hard Limits & Rules
- Max raw JSON size: 64 KiB; max 4 native UI blocks per assistant message.
- Max 64 nodes per block; max tree nesting depth: 6.
- Max 24 \`initialState\` keys (primitives only: string <= 1024 chars, finite number, boolean).
- Max 24 \`computed\` keys; cannot collide with \`initialState\` keys or reserved identifiers (e.g. \`state\`); dependency graph must be acyclic.
- Max 128 unique \`{{...}}\` templates per block; max 4,096 chars per rendered string; 32,768 total rendered UTF-16 chars per block.
- Safe keys (\`stateKey\`, \`computed\` keys, \`actionId\`, \`xKey\`, \`series[].key\`, \`payloadKeys\`): \`/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/\` (no prototype keys like \`__proto__\`, \`constructor\`, \`prototype\`).
- Conditions (\`visibleWhen\` on any node, \`disabledWhen\` on \`button\`): \`{"stateKey":"k","equals":primitive}\` or \`{"expr":"..."}\`. Failed expressions/deps fail closed (\`visibleWhen\` hides; \`disabledWhen\` disables).
- For rich custom HTML/CSS/JS prototypes or complex interactive animations beyond these 22 native components, use \`publish_artifact\`.

## Available Topics
Call \`suco_ui_reference\` with \`topic\`: \`overview\` | \`layout\` | \`controls\` | \`expressions\` | \`charts\` | \`flowchart\` | \`canvas\` | \`examples\`.`,

  layout: `# Suco Generative UI Reference — Layout, Display & Style

## Containers
- \`stack\`: \`{ type: "stack", direction?: "vertical"|"horizontal" ("vertical"), gap?: "sm"|"md"|"lg" ("md"), style?, visibleWhen?, children: UiNode[] }\`
- \`grid\`: \`{ type: "grid", columns?: 1|2|3|4 (2), gap?: "sm"|"md"|"lg" ("md"), style?, visibleWhen?, children: UiNode[] }\`
- \`box\`: \`{ type: "box", style?, visibleWhen?, children?: UiNode[] ([]) }\` — flexible swatch/container primitive.
- \`card\`: \`{ type: "card", title?, subtitle?, style?, visibleWhen?, children: UiNode[] }\`
- \`divider\`: \`{ type: "divider", label?, visibleWhen? }\`

## Display & Semantic Nodes
- \`text\`: \`{ type: "text", content, variant?: "body"|"muted"|"heading"|"code" ("body"), style?, visibleWhen? }\`
- \`metric\`: \`{ type: "metric", label: string, value: string (prefer a formatted string or "{{expr}}" template; finite numbers are normalized to strings), delta?: string, tone?: "neutral"|"positive"|"negative"|"accent" ("neutral"), style?, visibleWhen? }\`
- \`callout\`: \`{ type: "callout", tone?: "info"|"success"|"warning"|"error" ("info"), title?, text, visibleWhen? }\`
- \`badge\`: \`{ type: "badge", label, tone?: "neutral"|"info"|"success"|"warning"|"error"|"accent" ("neutral"), color?, style?, visibleWhen? }\`
- \`progress\`: \`{ type: "progress", label?, value: number | "{{expr}}" | {"expr":"..."}, max?: number (100, >0), valueText?, tone?: "neutral"|"positive"|"negative"|"accent" ("neutral"), color?, style?, visibleWhen? }\`
- \`taskList\`: \`{ type: "taskList", title?, items: [{ id, label, status?: "pending"|"in_progress"|"done"|"failed"|"skipped" ("pending"), detail?, progress?: 0..100 }] (1..32, unique ids), visibleWhen? }\`
- \`table\`: \`{ type: "table", columns: string[] (1..12), rows: (string|number|boolean|null)[][] (0..100 rows, max 400 total cells per block), visibleWhen? }\`
- \`fileRef\`: \`{ type: "fileRef", path (1..512 chars, no control chars), label?, line?: 1..1000000, endLine?: >=line, detail?, visibleWhen? }\`

## Controlled \`style\` Overrides
Allowed on \`stack\`, \`grid\`, \`box\`, \`card\`, \`metric\`, \`text\`, \`progress\`, \`badge\`:
- \`background\`: color spec OR \`linear-gradient([angle|dir,] stop1, stop2[, ... up to 5 stops])\`, static or \`{{expr}}\` or \`{"expr":"..."}\`.
- \`color\`, \`borderColor\`: single color spec (no gradient), static or \`{{expr}}\` or \`{"expr":"..."}\`.
  Valid colors: \`#rgb\`/\`#rgba\`/\`#rrggbb\`/\`#rrggbbaa\`, \`rgb(...)\`/\`rgba(...)\`, \`hsl(...)\`/\`hsla(...)\`, \`"transparent"\`, or semantic theme tokens (\`background\`, \`foreground\`, \`card\`, \`primary\`, \`secondary\`, \`muted\`, \`accent\`, \`destructive\`, \`caution\`, \`border\`, \`success\`, \`warning\`, \`link\`, \`chart-1\`..\`chart-6\`). CSS named colors like \`"red"\` are rejected.
- \`borderWidth\`: \`0 | 1 | 2\`
- \`radius\`: \`"none" | "sm" | "md" | "lg" | "xl" | "full"\`
- \`padding\`: \`"none" | "sm" | "md" | "lg"\`
- \`opacity\`: \`0..1\` (cumulative effective opacity over any interactive descendant must stay \`>= 0.05\`)
- \`width\`: \`1..1200\`, \`height\`: \`1..600\`, \`minHeight\`: \`1..600\`
- \`align\`: \`"start" | "center" | "end" | "stretch"\`, \`justify\`: \`"start" | "center" | "end" | "between"\``,

  controls: `# Suco Generative UI Reference — Interactive Controls & Actions

Controls bind to \`initialState[stateKey]\`. If \`initialState[stateKey]\` is omitted, the compiler initializes it from the control default; if provided, its primitive type and option id must match. Multiple selectors sharing one \`stateKey\` must declare identical option id sets.

## Stateful Controls
- \`tabs\`: \`{ type: "tabs", stateKey, items: [{ id, label, children: UiNode[] }] (1..12, unique ids), visibleWhen? }\`
- \`toggle\`: \`{ type: "toggle", stateKey, label, description?, visibleWhen? }\` (boolean, default \`false\`)
- \`slider\`: \`{ type: "slider", stateKey, label, min, max (max - min >= 1e-12, |bounds| <= 1e12), step? (>0, <= max-min, steps <= 1e6), unit?, visibleWhen? }\` (number)
- \`choice\`: \`{ type: "choice", stateKey, label?, options: [{ id, label }] (1..24, unique ids), visibleWhen? }\` (string)
- \`radioGroup\`: \`{ type: "radioGroup", stateKey, label?, direction?: "vertical"|"horizontal" ("vertical"), options: [{ id, label, description? }] (1..16, unique ids), visibleWhen? }\` (string)

## \`button\` & Actions
\`{ type: "button", label, variant?: "primary"|"secondary"|"ghost"|"destructive" ("secondary"), action, disabledWhen?, visibleWhen? }\`

1. Local state update (zero agent turn):
   \`"action": { "kind": "set_state", "updates": { "key": primitive | { "expr": "..." } } }\`
   - 1..8 keys; every key must exist in \`initialState\` (never a \`computed\` key) and evaluate to a matching primitive within slider/choice constraints.

2. Submit structured reply to Agent (Mode A — immediate visible user message + single-use lock):
   \`"action": { "kind": "submit", "actionId": "safe_id", "message": "Visible reply with optional {{expr}}", "payloadKeys"?: ["key1", "key2"] }\`
   - \`actionId\`: \`/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/\`, unique per block (cannot be a JS prototype key like \`constructor\` or \`toString\`).
   - \`message\`: visible reply template (interpolates \`state\` + \`computed\`). After interpolation and trimming, it must be non-empty and must not start with \`/\` (put file paths inside a sentence, e.g. \`Use /src/app.ts\`). \`payloadKeys\` cannot substitute for an empty \`message\`.
   - \`payloadKeys\` (max 12): appends \`- key: value\` lines for listed primitive \`computed\`/\`state\` keys.
   - Once clicked, Suco sends the message (or queues it if busy) and persists the submitted lock across restarts.`,

  expressions: `# Suco Generative UI Reference — Safe AST Expressions

Used in \`computed\`, \`visibleWhen\`/\`disabledWhen\` (\`{"expr":"..."}\`), \`{{expr}}\` templates, dynamic \`style\` colors / \`progress.value\` / \`chart(arc).value\` (\`{"expr":"..."}\`), and \`button.action.updates\`.

## Syntax & Scope
- Literals: numbers, single/double-quoted strings, \`true\`, \`false\`, \`null\`, arrays \`[...]\`, plain objects \`{ k: v }\`.
- Scope lookup: unqualified names read \`computed\` + \`initialState\`; \`state.key\` or \`state["key"]\` reads raw \`initialState\` explicitly.
- Operators: unary \`-\`, \`+\`, \`!\`; binary \`+\`, \`-\`, \`*\`, \`/\`, \`%\`, \`===\`, \`!==\`, \`<\`, \`<=\`, \`>\`, \`>=\`; logical \`&&\`, \`||\`, \`??\`; ternary \`a ? b : c\`; member \`.prop\` & index \`[i]\` (\`.length\` on arrays and Unicode strings).
- Arrow callbacks (only inside collection ops, 1–2 params): \`x => ...\` or \`(acc, x) => ...\`.

## Built-in Functions
- Math: \`abs(x)\`, \`min(a,b,...)\` (at most 8 direct args; use \`min(arr)\` for >8 values), \`max(a,b,...)\` (at most 8 direct args; use \`max(arr)\` for >8 values), \`round(x, digits?)\`, \`floor(x)\`, \`ceil(x)\`, \`sqrt(x)\`, \`pow(base, exp)\`, \`clamp(v, lo, hi)\`, \`lerp(a, b, t)\`
- Trigonometry: \`sin(rad)\` and \`cos(rad)\` take radians. Convert degrees with \`angle * 3.141592653589793 / 180\`. Canvas arc angles use degrees.
- Format & String: \`fixed(n, digits=0)\`, \`percent(ratio, digits=0)\` (multiplies by 100 + \`%\`), \`formatNumber(n, digits?)\` (thousands commas), \`str(v)\`, \`num(v, fallback?)\`, \`lower(s)\`, \`upper(s)\`, \`trim(s)\`
- Color: \`hsl(h, s, l, a?)\` (\`h\` deg, \`s\`/\`l\` 0..100, \`a\` 0..1 -> \`hsl(...)\`/\`hsla(...)\`), \`rgb(r, g, b, a?)\` (\`r\`/\`g\`/\`b\` 0..255 -> \`#rrggbb\`/\`rgba(...)\`), \`mixColor(c1, c2, t)\` (\`t\` 0..1, parses hex/rgb/rgba/hsl/hsla -> \`#rrggbb\`/\`rgba(...)\`)
- Collections (\`fn(arr, ...)\` or \`arr.fn(...)\`; \`len(x)\` is function-only):
  \`len(arr|str|obj)\`, \`sum(arr, (x,i)=>n?)\`, \`avg(arr, (x,i)=>n?)\`, \`count(arr, (x,i)=>bool?)\`, \`filter(arr, (x,i)=>bool)\`, \`map(arr, (x,i)=>v)\`, \`sortBy(arr, keyOrArrow, "asc"|"desc"?)\`, \`reduce(arr, (acc,x)=>next, init)\`, \`slice(arr|str, start, end?)\`, \`includes(arr|str, val)\`, \`join(arr, sep=",")\`

## Limits
Max 1,024 chars, 128 AST nodes, depth 16, 2,000 steps per expr (4,000 per block render), array max 200 items, string max 4,096 chars, container nesting depth max 4.`,

  charts: `# Suco Generative UI Reference — Charts (\`type: "chart"\`)

Shared fields: \`{ type: "chart", kind, title?, height?: 60..1000, visibleWhen? }\`.
Numeric values must be \`0\` or \`1e-12 <= |v| <= 1e12\`. Max 300 total chart points across one block.
Supported color values (\`series[].color\`, \`arc.color\`, \`nodes[].color\`, \`items[].color\`): semantic theme tokens (\`chart-1\`..\`chart-6\`, \`primary\`, \`success\`, \`warning\`, \`destructive\`, etc.), \`#hex\`, \`rgb()\`/\`rgba()\`, or \`hsl()\`/\`hsla()\` — CSS named colors like \`"red"\` are rejected.

## Tabular Charts (\`bar\` | \`line\` | \`area\` | \`pie\` | \`radar\`)
\`\`\`suco-ui
{
  "version": 1,
  "title": "Quarterly Throughput by Region",
  "fallbackText": "Quarterly throughput bar chart filterable by region (all, us, eu): Q1 US 42, Q2 US 55, Q1 EU 38, Q2 EU 61.",
  "initialState": { "region": "all" },
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "sm",
    "children": [
      {
        "type": "choice",
        "stateKey": "region",
        "label": "Region",
        "options": [
          { "id": "all", "label": "All" },
          { "id": "us", "label": "US" },
          { "id": "eu", "label": "EU" }
        ]
      },
      {
        "type": "chart",
        "kind": "bar",
        "title": "Throughput",
        "height": 220,
        "xKey": "quarter",
        "series": [{ "key": "requests", "label": "Requests (k)", "color": "chart-1" }],
        "data": [
          { "quarter": "Q1 US", "region": "us", "requests": 42 },
          { "quarter": "Q2 US", "region": "us", "requests": 55 },
          { "quarter": "Q1 EU", "region": "eu", "requests": 38 },
          { "quarter": "Q2 EU", "region": "eu", "requests": 61 }
        ],
        "filterByState": { "stateKey": "region", "field": "region", "allValue": "all" }
      }
    ]
  }
}
\`\`\`
- \`series\`: 1..6 entries (unique safe \`key\`; \`color\` accepts semantic theme tokens, \`#hex\`, \`rgb()\`/\`rgba()\`, or \`hsl()\`/\`hsla()\`, never CSS named colors like \`"red"\`).
- \`data\`: 0..200 rows; every row must include \`xKey\` (and \`filterByState.field\` when \`filterByState\` is set, with a matching \`initialState[stateKey]\` so the initial view is plotable); numeric series values must be safe finite numbers.
- \`pie\`: exactly 1 series; non-negative values; positive total.
- \`line\` / \`area\`: at least 2 rows with numeric points to plot lines.
- \`radar\`: 3..12 rows (axes), 1..4 series, non-negative values, >= 3 points per series, positive max.

## \`arc\` (Gauge / Radial Progress)
\`{ type: "chart", kind: "arc", title?, height?, value: number | "{{expr}}" | {"expr":"..."} (>=0), max?: number (100, >0), valueLabel?, subtitle?, color? }\`

## \`sankey\` (Acyclic Flow Diagram)
\`{ type: "chart", kind: "sankey", title?, height?, nodes: [{ id, label, color? }] (2..32, unique ids), links: [{ source, target, value (>0) }] (1..64, strict DAG — no self-loops or cycles) }\`

## \`treemap\` (Hierarchical Area Breakdown)
\`{ type: "chart", kind: "treemap", title?, height?, items: [{ id, label, parent?, value? (>0), color? }] (1..64, unique ids, cycle-free, positive leaf values) }\``,

  flowchart: `# Suco Generative UI Reference — Flowchart (\`type: "flowchart"\`)

Deterministic layered auto-layout computed at compile time (supports DAGs, back-edges, and self-loops):

{
  "type": "flowchart",
  "title": "Optional title",
  "direction": "TB | LR",
  "nodes": [
    {
      "id": "unique_id",
      "label": "Node title",
      "subtitle": "Optional second line",
      "shape": "rect | rounded | diamond | pill",
      "tone": "neutral | info | success | warning | error | accent",
      "color": "optional semantic theme token, #hex, rgb()/rgba(), or hsl()/hsla() (no CSS named colors like 'red')"
    }
  ],
  "edges": [
    { "from": "source_id", "to": "target_id", "label": "optional label", "dashed": false }
  ]
}

## Defaults & Budgets
- \`direction\`: default \`"TB"\` (top-to-bottom); use \`"LR"\` for horizontal pipelines.
- \`shape\`: default \`"rounded"\`; \`tone\`: default \`"neutral"\`.
- \`color\`: optional semantic theme token, \`#hex\`, \`rgb()\`/\`rgba()\`, or \`hsl()\`/\`hsla()\` — CSS named colors like \`"red"\` are rejected.
- Per flowchart: 1..24 nodes, 0..48 edges; all \`edges[].from\` and \`edges[].to\` must reference declared \`nodes[].id\`.
- Per \`suco-ui\` block: max 2 flowcharts, max 32 total flowchart nodes, max 64 total flowchart edges.`,

  canvas: `# Suco Generative UI Reference — Vector Canvas (\`type: "canvas"\`)

Free-form 2D vector drawing surface rendered natively via \`<Canvas>\` + \`Path2D\`, ideal for geometric diagrams, physics/mechanics illustrations, custom annotations, and state-driven interactive sketches:

{
  "type": "canvas",
  "title": "Optional header",
  "width": 440,
  "height": 220,
  "background": "optional color spec (theme token, #hex, rgb()/rgba(), hsl()/hsla(), transparent, {{expr}}, or { expr })",
  "primitives": [ ... ],
  "visibleWhen": { ... }
}

## Hard Limits
- Dimensions: \`width\` \`60..1120\`, \`height\` \`40..760\`.
- Per canvas: \`1..96\` primitives; per \`suco-ui\` block: max \`4\` canvases, max \`192\` total primitives.
- Numeric coordinates/radii/angles (\`UiNumericSpec\`: finite number, \`"{{expr}}"\`, or \`{"expr":"..."}\`): static numbers bounded by \`|v| <= 10000\` (non-negative for \`width\`/\`height\`/\`radius\`/\`r\`/\`rx\`/\`ry\`).
- Colors (\`fill\`/\`stroke\`/\`color\`/\`background\`): theme tokens (\`card\`, \`foreground\`, \`primary\`, \`border\`, \`chart-1\`..\`chart-6\`, etc.), \`#hex\`, \`rgb()\`/\`rgba()\`, \`hsl()\`/\`hsla()\`, \`"transparent"\`, \`{{expr}}\`, or \`{"expr":"..."}\` — CSS named colors like \`"red"\` are rejected.
- Every primitive accepts optional \`opacity?: 0..1\` and \`visibleWhen?: Condition\`. Shape primitives accept \`strokeWidth?: 0.5..16\` and \`dash?: number[]\` (\`1..8\` numbers in \`0.5..64\`).

## 9 Primitive Kinds (\`kind\`)
1. \`rect\`: \`x, y, width, height, radius?, fill?, stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
2. \`circle\`: \`cx, cy, r, fill?, stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
3. \`ellipse\`: \`cx, cy, rx, ry, rotation? (deg), fill?, stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
4. \`line\`: \`x1, y1, x2, y2, stroke (required), strokeWidth?, dash?, arrowStart?: boolean, arrowEnd?: boolean\`
5. \`polyline\`: \`points: [{ x, y }] (2..64), fill?, stroke?, strokeWidth?, dash?, arrowEnd?: boolean\` (requires \`fill\` or \`stroke\`)
6. \`polygon\`: \`points: [{ x, y }] (3..64), fill?, stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
7. \`path\`: \`d: string (1..4096 chars, <=256 commands, whitelist M/m/L/l/H/h/V/v/C/c/S/s/Q/q/T/t/A/a/Z/z, coords |v|<=10000, no control chars), fill?, fillRule?: "nonzero"|"evenodd", stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
8. \`arc\`: \`cx, cy, r, startAngle (deg), endAngle (deg), counterclockwise?: boolean, fill?, stroke?, strokeWidth?, dash?\` (requires \`fill\` or \`stroke\`)
9. \`text\`: \`x, y, content (supports {{expr}}), size?: 9..48 (default 12), weight?: 400|500|600|700, align?: "left"|"center"|"right", baseline?: "top"|"middle"|"bottom"|"alphabetic", color?, maxWidth?: 12..1120\`

## Vectors and projections
- Keep each vector's tip at its true coordinates. For decomposition draw the vector and both solid components from one origin. Mark that origin once. Reserve head-to-tail placement for showing addition.
- Give each tip a single arrowhead. Draw lighter, arrowless dashed projections first. Leave 4–6 px of clear space around tips and wings by shortening only the guides. At shallow angles allow more room along the guide so it also clears the sloping shaft. Omit guides too short to fit.
- Fit the angle arc and its label inside the projections. If the label would touch a line, keep the angle on the slider alone.
- Use \`sin(rad)\` and \`cos(rad)\` for coordinates, with positive y down. Check the slider endpoints. Hide zero vectors and combine coincident arrows into a single labeled vector.

## Working Interactive Vector Example
\`\`\`suco-ui
{
  "version": 1,
  "title": "Force decomposition",
  "fallbackText": "A force F at angle θ above the horizontal has components Fₓ = F cos θ and Fᵧ = F sin θ.",
  "initialState": { "angle": 35 },
  "computed": {
    "rad": "angle * 3.141592653589793 / 180",
    "tipX": "112 + 180 * cos(rad)",
    "tipY": "204 - 180 * sin(rad)",
    "split": "angle > 0 && angle < 90",
    "run": "split ? tipX - 112 : 180",
    "arcR": "min(36, run / 2)",
    "labelR": "min(62, (run - 16) / cos(rad / 2))",
    "guideX": "split ? tipX - max(18, 6 / sin(rad)) : 112",
    "guideY": "split ? tipY + max(18, 6 / cos(rad)) : 204"
  },
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "sm",
    "children": [
      { "type": "slider", "stateKey": "angle", "label": "Angle above horizontal", "min": 0, "max": 90, "step": 5, "unit": "°" },
      {
        "type": "canvas",
        "width": 360,
        "height": 252,
        "primitives": [
          { "kind": "rect", "x": 72, "y": 188, "width": 40, "height": 32, "radius": 6, "fill": "muted", "stroke": "border" },
          { "kind": "path", "d": "M 20 220 L 340 220", "stroke": "muted-foreground", "strokeWidth": 1 },
          { "kind": "line", "x1": 119, "y1": "{{tipY}}", "x2": "{{guideX}}", "y2": "{{tipY}}", "stroke": "muted-foreground", "strokeWidth": 1, "dash": [3, 4], "opacity": 0.6, "visibleWhen": { "expr": "guideX >= 123" } },
          { "kind": "line", "x1": "{{tipX}}", "y1": 197, "x2": "{{tipX}}", "y2": "{{guideY}}", "stroke": "muted-foreground", "strokeWidth": 1, "dash": [3, 4], "opacity": 0.6, "visibleWhen": { "expr": "guideY <= 193" } },
          { "kind": "line", "x1": 118, "y1": 204, "x2": 292, "y2": 204, "stroke": "muted-foreground", "strokeWidth": 1, "dash": [3, 4], "opacity": 0.6, "visibleWhen": { "expr": "angle === 90" } },
          { "kind": "arc", "cx": 112, "cy": 204, "r": "{{arcR}}", "startAngle": 0, "endAngle": "{{-angle}}", "counterclockwise": true, "stroke": "chart-2", "visibleWhen": { "expr": "angle > 0" } },
          { "kind": "line", "x1": 112, "y1": 204, "x2": "{{tipX}}", "y2": 204, "stroke": "chart-3", "arrowEnd": true, "visibleWhen": { "expr": "split" } },
          { "kind": "line", "x1": 112, "y1": 204, "x2": 112, "y2": "{{tipY}}", "stroke": "chart-4", "arrowEnd": true, "visibleWhen": { "expr": "split" } },
          { "kind": "line", "x1": 112, "y1": 204, "x2": "{{tipX}}", "y2": "{{tipY}}", "stroke": "primary", "strokeWidth": 2.5, "arrowEnd": true },
          { "kind": "circle", "cx": 112, "cy": 204, "r": 3, "fill": "foreground" },
          { "kind": "text", "x": "{{tipX + 10}}", "y": "{{tipY - 8}}", "content": "{{angle === 0 ? 'F = Fₓ' : angle === 90 ? 'F = Fᵧ' : 'F'}}", "size": 14, "weight": 600, "color": "primary", "baseline": "middle" },
          { "kind": "text", "x": "{{(112 + tipX) / 2}}", "y": 236, "content": "Fₓ = F cos θ", "align": "center", "baseline": "middle", "color": "chart-3", "visibleWhen": { "expr": "split" } },
          { "kind": "text", "x": 100, "y": "{{min(172, (204 + tipY) / 2)}}", "content": "Fᵧ = F sin θ", "align": "right", "baseline": "middle", "color": "chart-4", "visibleWhen": { "expr": "split" } },
          { "kind": "text", "x": "{{112 + labelR * cos(rad / 2)}}", "y": "{{204 - labelR * sin(rad / 2)}}", "content": "{{angle}}°", "align": "center", "baseline": "middle", "color": "chart-2", "visibleWhen": { "expr": "angle >= 25 && labelR >= arcR + 14" } }
        ]
      }
    ]
  }
}
\`\`\``,

  examples: `# Suco Generative UI Reference — Complete Working Examples

## 1. Color Swatch & Live Theme Explorer
\`\`\`suco-ui
{
  "version": 1,
  "title": "Brand Accent Palette",
  "fallbackText": "Compare Cobalt (#2563EB), Emerald (#059669), and an interactive HSL accent swatch with live tint and shade previews.",
  "initialState": {
    "hue": 221,
    "sat": 83,
    "light": 53
  },
  "computed": {
    "customColor": "hsl(hue, sat, light)",
    "tintColor": "mixColor(customColor, '#ffffff', 0.35)",
    "shadeColor": "mixColor(customColor, '#0f172a', 0.3)"
  },
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "md",
    "children": [
      {
        "type": "grid",
        "columns": 3,
        "gap": "sm",
        "children": [
          {
            "type": "card",
            "title": "Cobalt",
            "children": [
              { "type": "box", "style": { "background": "#2563EB", "height": 56, "radius": "md" } },
              { "type": "text", "content": "#2563EB", "variant": "code" }
            ]
          },
          {
            "type": "card",
            "title": "Emerald",
            "children": [
              { "type": "box", "style": { "background": "#059669", "height": 56, "radius": "md" } },
              { "type": "text", "content": "#059669", "variant": "code" }
            ]
          },
          {
            "type": "card",
            "title": "Custom Accent",
            "children": [
              { "type": "box", "style": { "background": { "expr": "customColor" }, "height": 56, "radius": "md" } },
              { "type": "text", "content": "{{customColor}}", "variant": "code" }
            ]
          }
        ]
      },
      {
        "type": "grid",
        "columns": 2,
        "gap": "sm",
        "children": [
          {
            "type": "box",
            "style": { "background": { "expr": "tintColor" }, "radius": "sm", "padding": "sm" },
            "children": [{ "type": "text", "content": "Tint: {{tintColor}}", "variant": "code" }]
          },
          {
            "type": "box",
            "style": { "background": { "expr": "shadeColor" }, "radius": "sm", "padding": "sm" },
            "children": [{ "type": "text", "content": "Shade: {{shadeColor}}", "variant": "code" }]
          }
        ]
      },
      { "type": "slider", "stateKey": "hue", "label": "Hue", "min": 0, "max": 360, "step": 1, "unit": "deg" },
      { "type": "slider", "stateKey": "sat", "label": "Saturation", "min": 0, "max": 100, "step": 1, "unit": "%" },
      { "type": "slider", "stateKey": "light", "label": "Lightness", "min": 15, "max": 85, "step": 1, "unit": "%" }
    ]
  }
}
\`\`\`

## 2. Amdahl's Law Performance Simulator
\`\`\`suco-ui
{
  "version": 1,
  "title": "Amdahl's Law Speedup Simulator",
  "fallbackText": "Interactive Amdahl's Law calculator showing speedup, core efficiency, and asymptotic limit as parallel fraction and core count change.",
  "initialState": {
    "parallelPct": 80,
    "cores": 8
  },
  "computed": {
    "p": "parallelPct / 100",
    "speedup": "1 / ((1 - p) + p / cores)",
    "efficiency": "speedup / cores",
    "maxSpeedup": "p >= 0.999 ? cores : 1 / (1 - p)",
    "effColor": "efficiency >= 0.6 ? 'success' : efficiency >= 0.35 ? 'warning' : 'destructive'"
  },
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "md",
    "children": [
      { "type": "slider", "stateKey": "parallelPct", "label": "Parallelizable Portion", "min": 0, "max": 99, "step": 1, "unit": "%" },
      { "type": "slider", "stateKey": "cores", "label": "CPU Cores", "min": 1, "max": 64, "step": 1, "unit": "cores" },
      {
        "type": "grid",
        "columns": 3,
        "gap": "sm",
        "children": [
          { "type": "metric", "label": "Speedup", "value": "{{fixed(speedup, 2)}}x", "tone": "accent" },
          { "type": "metric", "label": "Core Efficiency", "value": "{{percent(efficiency, 1)}}", "tone": "neutral" },
          { "type": "metric", "label": "Asymptotic Limit", "value": "{{fixed(maxSpeedup, 1)}}x", "tone": "positive" }
        ]
      },
      {
        "type": "progress",
        "label": "Parallel Efficiency",
        "value": { "expr": "round(efficiency * 100, 1)" },
        "max": 100,
        "valueText": "{{percent(efficiency, 1)}}",
        "color": { "expr": "effColor" }
      },
      {
        "type": "stack",
        "direction": "horizontal",
        "gap": "sm",
        "children": [
          {
            "type": "button",
            "label": "Preset: 95% / 16 cores",
            "variant": "secondary",
            "action": { "kind": "set_state", "updates": { "parallelPct": 95, "cores": 16 } }
          },
          {
            "type": "button",
            "label": "Reset",
            "variant": "ghost",
            "action": { "kind": "set_state", "updates": { "parallelPct": 80, "cores": 8 } }
          }
        ]
      }
    ]
  }
}
\`\`\`

## 3. Architecture Flowchart
\`\`\`suco-ui
{
  "version": 1,
  "title": "Request Processing Pipeline",
  "fallbackText": "Architecture flow: Desktop Client -> API Gateway -> Cache Hit? -> short-circuit hit to Client or miss to Worker Pool -> SQLite Store.",
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "md",
    "children": [
      {
        "type": "flowchart",
        "title": "API Request Flow",
        "direction": "LR",
        "nodes": [
          { "id": "client", "label": "Desktop Client", "subtitle": "WebSocket RPC", "shape": "pill", "tone": "info" },
          { "id": "gw", "label": "API Gateway", "subtitle": "Auth & limits", "shape": "rounded", "tone": "neutral" },
          { "id": "cache", "label": "Cache Hit?", "shape": "diamond", "tone": "accent" },
          { "id": "worker", "label": "Worker Pool", "subtitle": "Async compute", "shape": "rounded", "tone": "warning" },
          { "id": "db", "label": "SQLite Store", "subtitle": "WAL commit", "shape": "rect", "tone": "success" }
        ],
        "edges": [
          { "from": "client", "to": "gw", "label": "request" },
          { "from": "gw", "to": "cache" },
          { "from": "cache", "to": "client", "label": "hit", "dashed": true },
          { "from": "cache", "to": "worker", "label": "miss" },
          { "from": "worker", "to": "db", "label": "commit" }
        ]
      },
      {
        "type": "callout",
        "tone": "info",
        "title": "Latency Path",
        "text": "Cache hits return immediately; misses flow through the worker pool and commit transactionally to SQLite."
      }
    ]
  }
}
\`\`\`

## 4. Technical Decision Card (Mode-A Direct Submit)
\`\`\`suco-ui
{
  "version": 1,
  "title": "Choose Persistence Strategy",
  "fallbackText": "Choose between SQLite (WAL), JSON Files, or In-Memory storage, optionally toggle schema migrations, and confirm.",
  "initialState": {
    "engine": "sqlite",
    "migrations": true
  },
  "computed": {
    "engineLabel": "engine === 'sqlite' ? 'SQLite (WAL)' : engine === 'json' ? 'JSON Files' : 'In-Memory'",
    "durability": "engine === 'memory' ? 'Volatile (lost on restart)' : 'Crash-safe on disk'"
  },
  "root": {
    "type": "stack",
    "direction": "vertical",
    "gap": "md",
    "children": [
      {
        "type": "radioGroup",
        "stateKey": "engine",
        "label": "Storage Backend",
        "direction": "vertical",
        "options": [
          { "id": "sqlite", "label": "SQLite (WAL)", "description": "Transactional, indexed, survives abrupt SIGKILL" },
          { "id": "json", "label": "JSON Files", "description": "Human-readable files with atomic rename on write" },
          { "id": "memory", "label": "In-Memory", "description": "Fast ephemeral prototyping with no disk persistence" }
        ]
      },
      {
        "type": "toggle",
        "stateKey": "migrations",
        "label": "Include schema migrations",
        "description": "Generate append-only versioned migration entries"
      },
      {
        "type": "table",
        "columns": ["Property", "Selection"],
        "rows": [
          ["Backend", "{{engineLabel}}"],
          ["Durability", "{{durability}}"],
          ["Migrations", "{{migrations ? 'Enabled' : 'Disabled'}}"]
        ]
      },
      {
        "type": "callout",
        "tone": "warning",
        "text": "In-memory storage discards all state when the process exits.",
        "visibleWhen": { "stateKey": "engine", "equals": "memory" }
      },
      {
        "type": "button",
        "label": "Proceed with {{engineLabel}}",
        "variant": "primary",
        "action": {
          "kind": "submit",
          "actionId": "confirm_storage",
          "message": "Let's proceed with {{engineLabel}}.",
          "payloadKeys": ["engine", "migrations", "durability"]
        }
      }
    ]
  }
}
\`\`\``,
};

/** Returns detailed reference documentation for the read-only `suco_ui_reference` MCP tool. */
export function getGenUiReference(topic: GenUiReferenceTopic = "overview"): string {
  return GENUI_REFERENCES[topic];
}

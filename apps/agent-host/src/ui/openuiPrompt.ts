// Suco OpenUI prompt generator & topic reference builder powered by `@openuidev/lang-core`
// and the single-source-of-truth Swift library spec (`SUCO_OPENUI_SPEC`).
// Adapts upstream output cleanly to Suco's fenced `openui` + Markdown rules, removing conflicting
// `@ToAssistant`, `Image`, `Query`/`Mutation`, and "no markdown" directives.
import { generateSystemPrompt } from "@openuidev/lang-core";
import { OPENUI_FENCE_LANGUAGE } from "@suco/protocol";
import { UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE } from "@suco/shared";
import { SUCO_OPENUI_SPEC } from "./openuiSpec.ts";

export const OPENUI_REFERENCE_TOPICS = [
  "overview",
  "layout",
  "controls",
  "expressions",
  "charts",
  "canvas",
  "examples",
] as const;

export type OpenUiReferenceTopic = (typeof OPENUI_REFERENCE_TOPICS)[number];

const SUCO_OPENUI_PREAMBLE = [
  "You are assisting a user inside Suco. Combine ordinary Markdown prose with native `openui` fenced blocks whenever interactive views or structured visuals lower reading effort.",
  "Every ```openui block is self-contained and rendered natively in SwiftUI using Suco's active OpenUI library.",
].join("\n");

const SUCO_ACTION_SECTION = `## Action — Button & SubmitButton Behavior

Suco separates local UI state updates from messages sent back to the assistant:

1. **Local interactions & links (\`Button\` / \`IconButton\` / \`Pressable\`)**:
   Pass one \`@\`-prefixed step bare, or several steps in \`Action([...])\`:
   - \`@Set($variable, value)\` — update a \`$variable\` locally (zero assistant turn)
   - \`@Reset($variable, ...)\` — reset one or more \`$variables\` to their literal defaults
   - \`@OpenUrl("https://...")\` — open an external HTTP(S) link
   - Never omit \`Button\`'s action expecting it to message the assistant, and never use \`@ToAssistant\` (blocked by Suco).

2. **Sending a visible reply to the assistant (\`SubmitButton\`)**:
   \`SubmitButton(label, actionId, message, variant?, disabled?, block?)\`
   - \`actionId\`: unique static string literal in the block (\`/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/\`, never computed dynamically, never inside \`@Each\`, never reused on two buttons).
   - \`message\`: constructs the full visible user message (may interpolate \`$variables\` via string concatenation, e.g. \`"采用" + $weather + "方案"\`). Must evaluate to non-empty text and must NOT start with \`/\`.
   - Inside a \`Form\`, \`SubmitButton\` automatically validates required fields before sending. Once clicked, Suco locks only that \`SubmitButton\` (sibling buttons and local controls stay interactive).

3. **Workspace file links (\`FileRef\`)**:
   \`FileRef(path, label?, line?, endLine?)\` opens the workspace file directly in Suco's Workbench.`;

function replaceMarkdownSection(doc: string, heading: string, replacement: string): string {
  const idx = doc.indexOf(heading);
  if (idx === -1) return `${doc}\n\n${replacement}`;
  const nextHeading = doc.indexOf("\n## ", idx + heading.length);
  const tail = nextHeading === -1 ? "" : doc.slice(nextHeading);
  return `${doc.slice(0, idx)}${replacement}${tail}`;
}

function extractSection(doc: string, heading: string, level: 2 | 3 = 2): string {
  const prefix = level === 2 ? "\n## " : "\n### ";
  const start = doc.startsWith(heading) ? 0 : doc.indexOf(`\n${heading}`);
  if (start === -1) return "";
  const contentStart = doc.startsWith(heading) ? 0 : start + 1;
  const searchFrom = contentStart + heading.length;
  let end = doc.length;
  const nextSame = doc.indexOf(prefix, searchFrom);
  if (nextSame !== -1 && nextSame < end) end = nextSame;
  if (level === 3) {
    const nextH2 = doc.indexOf("\n## ", searchFrom);
    if (nextH2 !== -1 && nextH2 < end) end = nextH2;
  }
  return doc.slice(contentStart, end).trim();
}

function sanitizeOpenUiGeneratedPrompt(raw: string): string {
  let out = raw;
  out = out.replace(
    /See the Action section for available steps \([^)]*\)\./g,
    "See the Action section for local steps (`@Set`, `@Reset`, `@OpenUrl`) and `SubmitButton` for assistant replies.",
  );
  out = replaceMarkdownSection(out, "## Action — Button Behavior", SUCO_ACTION_SECTION);
  // Strip any stray upstream mentions of disallowed external image/tool calls or no-markdown rules.
  out = out
    .replace(/Your ENTIRE response must be valid openui-lang code[^\n]*/gi, "")
    .replace(/```openui-lang\b/g, `\`\`\`${OPENUI_FENCE_LANGUAGE}`)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

let cachedFullPrompt: string | null = null;

/**
 * Full Suco-adapted OpenUI system prompt generated directly from `SUCO_OPENUI_SPEC` via `@openuidev/lang-core`.
 * Cached once per process; safe for reference slicing and comparative sample evaluation.
 */
export function buildFullOpenUiSystemPrompt(): string {
  if (cachedFullPrompt !== null) return cachedFullPrompt;
  const raw = generateSystemPrompt({
    library: SUCO_OPENUI_SPEC,
    promptOptions: {
      ...SUCO_OPENUI_SPEC.promptOptions,
      preamble: SUCO_OPENUI_PREAMBLE,
      inlineMode: false,
      bindings: true,
      toolCalls: false,
      builtinFunctions: true,
    },
  });
  cachedFullPrompt = sanitizeOpenUiGeneratedPrompt(raw);
  return cachedFullPrompt;
}

const OPENUI_COMPACT_INSTRUCTIONS = [
  `- For interactive views/tables/charts/SVG/forms emit \`\`\`${OPENUI_FENCE_LANGUAGE} (one ASCII \`id = Expr\`/line, \`root = Col(...)\` first, positional args only—never \`key: val\`, ASCII keys like \`{region: "华东"}\` & \`r.region\`, literal \`$var = ...\`, \`cond ? a : b\`, \`@Each(list, "x", ...)\`; max ${UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE}/msg, 64 KiB each).`,
  `\`\`\`${OPENUI_FENCE_LANGUAGE}`,
  'root = Col([Row([Title("Plan", "md"), Spacer(), Badge($mode, "info")], 2, "center"), SegmentedControl($mode, ["Fast", "Safe"]), Text($mode == "Fast" ? "Direct." : "Staged.", "sm")])',
  '$mode = "Fast"',
  "```",
  "- Core: `Col`/`Row`/`Box`/`Grid`/`Card`/`Popover`/`Divider`/`Spacer`, `Title`/`Text`/`Caption`/`Badge`/`List`/`Table`/`Chart`/`Svg`, `SegmentedControl`/`Select`/`Slider`/`Checkbox`/`RadioGroup`/`Input`/`TextArea`/`Form`, `Button`(label, `@Set`/`@Reset`/`@OpenUrl`), `SubmitButton`(label, staticActionId, message, variant?), `FileRef`(path, label?, line?).",
  "- Forbid `Image`/`Query`/`Mutation`/`@Run`/`@ToAssistant`. Use `SubmitButton` with unique static `actionId` (never in `@Each`) for replies. Check `suco_ui_reference` for OpenUI signatures/`@functions`/charts/`Svg`/examples when allowed; respect no-tool requests.",
].join("\n");

/** Compact OpenUI-only instructions composed into Suco's default message-level presentation guidance. */
export function buildOpenUiCompactInstructions(): string {
  return OPENUI_COMPACT_INSTRUCTIONS;
}

const OPENUI_CONTROLS_EXAMPLE = `## Working Interactive Controls & SubmitButton Example
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, modeBar, backupToggle, summaryCard, actions])
$mode = "Standard"
$rollbackNotes = false
header = Row([Title("Release Plan", "md"), Spacer(), Badge($mode, "info")], 2, "center")
modeBar = SegmentedControl($mode, ["Standard", "Staged"])
backupToggle = Checkbox($rollbackNotes, "Show rollback notes")
summaryCard = Card([Text($mode == "Standard" ? "Run automated checks and ship to all users." : "Ship to a small cohort first, then expand after verification.", "sm"), $rollbackNotes ? Card([Text("Keep the previous build artifact ready to revert quickly.", "sm")], "soft") : null])
actions = Row([Button("Reset", @Reset($mode, $rollbackNotes), "ghost"), Spacer(), SubmitButton("Confirm " + $mode, "confirm_release_plan", "Proceed with " + $mode + " release plan.", "solid")], 2, "center")
\`\`\``;

const OPENUI_CHARTS_EXAMPLE = `## Working Interactive Chart & Table Example
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, regionBar, chartCard, tableCard])
$region = "All"
header = Row([Title("Quarterly Throughput", "md"), Spacer(), Badge($region, "info")], 2, "center")
regionBar = SegmentedControl($region, ["All", "US", "EU"])
allRows = [
  {quarter: "Q1 US", region: "US", requests: 42},
  {quarter: "Q2 US", region: "US", requests: 55},
  {quarter: "Q1 EU", region: "EU", requests: 38},
  {quarter: "Q2 EU", region: "EU", requests: 61}
]
shown = $region == "All" ? allRows : @Filter(allRows, "region", "==", $region)
chartCard = Card([Chart("bar", shown, "quarter", ["requests"], "number", false, 220)])
tableCard = Card([Table(["Quarter", "Region", "Requests (k)"], @Each(shown, "r", [r.quarter, r.region, r.requests]))])
\`\`\``;

const OPENUI_SVG_EXAMPLE = `## Working Interactive Svg Diagram Example
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, controls, diagramCard, readouts])
$run = 160
$rise = 100
hyp = @Sqrt($run * $run + $rise * $rise)
x2 = 60 + $run
y2 = 160 - $rise
header = Row([Title("Right Triangle & Slope", "md"), Spacer(), Badge("c = " + @Format(hyp, "number", 1), "info")], 2, "center")
controls = Col([Slider($run, 40, 220, 10, "Base (a)"), Slider($rise, 30, 130, 10, "Height (b)")], 2)
diagramCard = Card([Svg([
  Line(20, 160, 320, 160, "muted", 1),
  Line(60, 160, x2, 160, "chart3", 2.5),
  Line(x2, 160, x2, y2, "chart4", 2.5),
  Line(60, 160, x2, y2, "info", 2.5),
  Circle(60, 160, 3.5, "ink"),
  Circle(x2, y2, 3.5, "info"),
  SvgText("a = " + $run, (60 + x2) / 2, 178, 12, "chart3", "middle"),
  SvgText("b = " + $rise, x2 + 10, (160 + y2) / 2, 12, "chart4", "start"),
  SvgText("c = " + @Format(hyp, "number", 1), (60 + x2) / 2 - 12, (160 + y2) / 2 - 8, 12, "info", "end", "semibold")
], "0 0 340 190", "Interactive right triangle diagram")])
readouts = Row([Badge("Slope = " + @Format($rise / $run, "number", 2), "success"), Badge("Hypotenuse = " + @Format(hyp, "number", 1), "purple")], 2)
\`\`\``;

const OPENUI_EXAMPLES_DOC = `# Suco Generative UI Reference — Complete Working Examples

## 1. Interactive Shift Schedule (Multi-state, \`@Each\`, \`Table\`, \`SubmitButton\`)
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, controls, scheduleCard, submitRow])
$weather = "Sunny"
$backup = false
header = Row([Icon("calendar", "md", "info"), Title("Weekend Market Roster (12 Stalls · 9 Staff)", "md"), Spacer(), Badge($weather, "success")], 2, "center")
controls = Row([SegmentedControl($weather, ["Sunny", "Rainy"]), Spacer(), Checkbox($backup, "Enable backup supplies")], 2, "center")
sunnyShifts = [
  {shift: "Morning 09:00-13:00", staff: "Lin, Zhou, Chen", zone: "Outdoor A/B/C"},
  {shift: "Afternoon 13:00-17:00", staff: "Xu, Song, Gu", zone: "Outdoor A/B/C"},
  {shift: "Evening 17:00-21:00", staff: "Tang, He, Shen", zone: "Night Market Lane"}
]
rainyShifts = [
  {shift: "Rain Morning 09:00-13:00", staff: "Lin, Zhou, Chen", zone: "Covered Arcade"},
  {shift: "Rain Afternoon 13:00-17:00", staff: "Xu, Song, Gu", zone: "Covered Arcade"},
  {shift: "Rain Evening 17:00-21:00", staff: "Tang, He, Shen", zone: "Atrium Canopy"}
]
activeShifts = $weather == "Sunny" ? sunnyShifts : rainyShifts
rows = @Each(activeShifts, "s", [s.shift, s.staff, s.zone, $backup ? "Backup kit ready" : "Standard kit"])
scheduleCard = Card([Table(["Shift", "Staff", "Zone", "Supplies"], rows)])
submitRow = Row([SubmitButton("Confirm Roster", "confirm_roster", "Confirm the " + $weather + " roster" + ($backup ? " with backup supplies." : "."), "solid"), SubmitButton("Rebalance Evening", "rebalance_evening", "Please rebalance the evening shift staffing.", "outline")], 2)
\`\`\`

## 2. Amdahl's Law Simulator (\`Slider\`, \`@Format\`, \`@Set\`, \`@Reset\`)
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, controls, metrics, presets])
$parallelPct = 80
$cores = 8
p = $parallelPct / 100
speedup = 1 / ((1 - p) + p / $cores)
efficiency = speedup / $cores
header = Row([Title("Amdahl's Law Speedup Simulator", "md"), Spacer(), Badge(@Round(speedup, 2) + "x", "info")], 2, "center")
controls = Col([Slider($parallelPct, 0, 99, 1, "Parallelizable (%)"), Slider($cores, 1, 64, 1, "CPU Cores")], 2)
metrics = Grid([
  Card([Caption("Speedup"), Title(@Round(speedup, 2) + "x", "xl")], "soft"),
  Card([Caption("Core Efficiency"), Title(@Format(@Percent(efficiency, 1), "percent"), "xl")], "soft")
], 2, 160, 2)
presets = Row([Button("Preset 95% / 16 cores", Action([@Set($parallelPct, 95), @Set($cores, 16)]), "outline"), Button("Reset", @Reset($parallelPct, $cores), "ghost")], 2)
\`\`\`

## 3. Decision Card with \`RadioGroup\`, \`FileRef\`, and \`SubmitButton\`
\`\`\`${OPENUI_FENCE_LANGUAGE}
root = Col([header, picker, details, files, submitRow])
$engine = "SQLite (WAL)"
header = Row([Title("Persistence Strategy", "md"), Spacer(), Badge($engine, "success")], 2, "center")
picker = RadioGroup($engine, ["SQLite (WAL)", "JSON Files", "In-Memory"], "Storage Backend")
details = Card([Text($engine == "In-Memory" ? "Volatile: state is discarded on process exit." : "Crash-safe persistence on local disk.", "sm")], "soft")
files = Row([FileRef("apps/agent-host/src/storage/db.ts", "db.ts", 1), FileRef("apps/agent-host/src/storage/migrations.ts", "migrations.ts", 1)], 2)
submitRow = Row([SubmitButton("Proceed with " + $engine, "confirm_storage", "Let's proceed with " + $engine + ".", "solid")], 2)
\`\`\``;

/** Returns focused OpenUI reference docs for `suco_ui_reference`. */
export function getOpenUiReference(topic: OpenUiReferenceTopic): string {
  const full = buildFullOpenUiSystemPrompt();
  switch (topic) {
    case "overview": {
      const syntax = extractSection(full, "## Syntax Rules", 2);
      const hoisting = extractSection(full, "## Hoisting & Streaming (CRITICAL)", 2);
      return [
        "# Suco Generative UI (`openui`) Reference — Overview",
        "",
        `Mix normal Markdown prose with fenced \`\`\`${OPENUI_FENCE_LANGUAGE} blocks for interactive native SwiftUI views.`,
        "",
        "## Hard Limits & Suco Rules",
        `- Max raw block size: 64 KiB UTF-8; max ${UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE} native UI blocks per assistant message.`,
        "- Every `openui` block must be self-contained (`root = Col(...)` first, no duplicate statement names, closed fence).",
        "- Disallowed calls (blocked by Suco): `Image`, `Query`, `Mutation`, `@Run`, `@ToAssistant`.",
        "- Use `SubmitButton(label, actionId, message, variant?)` with a static unique `actionId` (never inside `@Each`) for user replies, `Button` with `@Set`/`@Reset`/`@OpenUrl` for local actions, and `FileRef(path, label?, line?, endLine?)` for workspace files.",
        "- For custom HTML/CSS/JS prototypes beyond native components, use `publish_artifact`.",
        "",
        syntax,
        "",
        hoisting,
        "",
        "## Available Topics",
        "Call `suco_ui_reference` with `topic`: `overview` | `layout` | `controls` | `expressions` | `charts` | `canvas` | `examples`.",
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "layout": {
      const layout = extractSection(full, "### Layout", 3);
      const text = extractSection(full, "### Text", 3);
      const play = extractSection(full, "### Play", 3);
      const suco = extractSection(full, "### Suco Actions & Files", 3);
      const types = extractSection(full, "### Types", 3);
      return [
        "# Suco Generative UI (`openui`) Reference — Layout, Text & Composition",
        "",
        "Leave `gap` unset on root `Col` and `Card` contents so Suco's three-tier spacing applies automatically; set `gap` (in 4px steps, 1–4) on `Row`, `Grid`, or inner `Col`.",
        "",
        layout,
        "",
        text,
        "",
        play,
        "",
        suco,
        "",
        types,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "controls": {
      const inputs = extractSection(full, "### Inputs", 3);
      const suco = extractSection(full, "### Suco Actions & Files", 3);
      return [
        "# Suco Generative UI (`openui`) Reference — Interactive Controls & SubmitButton",
        "",
        inputs,
        "",
        suco,
        "",
        SUCO_ACTION_SECTION,
        "",
        OPENUI_CONTROLS_EXAMPLE,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "expressions": {
      const builtins = extractSection(full, "## Built-in Functions", 2);
      return [
        "# Suco Generative UI (`openui`) Reference — Expressions, `$variables` & `@functions`",
        "",
        "- Declare `$variable` defaults as literals (strings, numbers, booleans, arrays, objects), never expressions or `@calls`.",
        "- Use ternary `cond ? a : b` for conditional values or components (there is no `@If`).",
        "- Call `@Random`, `@Pick`, and `@Shuffle` inside `@Set(...)` on user action rather than directly in render expressions.",
        '- Order two dates with `@DaysBetween(a, b) > 0`; format ratios with `@Format(@Percent(part, total), "percent")`.',
        "",
        builtins,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "charts": {
      const media = extractSection(full, "### Media and data", 3);
      return [
        "# Suco Generative UI (`openui`) Reference — Charts, Tables & Icons",
        "",
        media,
        "",
        OPENUI_CHARTS_EXAMPLE,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "canvas": {
      const drawing = extractSection(full, "### Drawing", 3);
      return [
        "# Suco Generative UI (`openui`) Reference — Vector Drawing (`Svg`)",
        "",
        "Use OpenUI's `Svg` container and drawing primitives inside ```openui blocks for geometry, mechanisms, spatial layouts, and interactive diagrams driven by `$variables`.",
        "",
        drawing,
        "",
        OPENUI_SVG_EXAMPLE,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "examples":
      return OPENUI_EXAMPLES_DOC;
  }
}

import {
  isWellFormedText,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol";
import { createMermaid, MermaidError, type InitializeConfig, type Mermaid, type MermaidConfig } from "mermaid";
import { validateStaticSvg } from "./staticSvg.ts";
import { diagramStyle, diagramTheme } from "./theme.ts";

/** Maximum UTF-8 bytes corresponding to `MERMAID_MAX_SOURCE_LENGTH` well-formed UTF-16 code units (BMP 3 bytes/unit). */
export const MERMAID_MAX_SOURCE_UTF8_BYTES = MERMAID_MAX_SOURCE_LENGTH * 3;

export const MERMAID_ENGINE_LIMITS = Object.freeze({
  maxSourceLength: MERMAID_MAX_SOURCE_LENGTH,
  maxNodes: 500,
  maxEdges: 1_000,
  maxDepth: 24,
  maxOutputLength: MERMAID_MAX_SVG_BYTES,
  maxLayoutWork: 500_000,
});

// Lock all top-level config and diagram-section keys so neither YAML frontmatter `config`
// nor legacy `%%{init}%%` directives can override Host theme, typography, resource limits,
// security level, links, or oversized per-diagram dimensions.
// Check coverage on SDK upgrades. Any new setting needs an explicit policy.
const LOCKED_CONFIG = {
  theme: true,
  themeVariables: true,
  look: true,
  layout: true,
  lineHops: true,
  curve: true,
  groupTitlePosition: true,
  maxTextSize: true,
  maxEdges: true,
  ascii: true,
  darkMode: true,
  imageLabels: true,
  fontFamily: true,
  altFontFamily: true,
  logLevel: true,
  securityLevel: true,
  startOnLoad: true,
  arrowMarkerAbsolute: true,
  secure: true,
  legacyMathML: true,
  forceLegacyMathML: true,
  deterministicIds: true,
  deterministicIDSeed: true,
  wrap: true,
  fontSize: true,
  markdownAutoWrap: true,
  markdownAlwaysOn: true,
  suppressErrorRendering: true,
  flowchart: true,
  swimlane: true,
  agentflow: true,
  sequence: true,
  gantt: true,
  journey: true,
  timeline: true,
  class: true,
  state: true,
  er: true,
  pie: true,
  quadrantChart: true,
  xyChart: true,
  requirement: true,
  architecture: true,
  mindmap: true,
  ishikawa: true,
  treemap: true,
  kanban: true,
  gitGraph: true,
  c4: true,
  c4beta: true,
  sankey: true,
  packet: true,
  block: true,
  eventmodeling: true,
  treeView: true,
  radar: true,
  usecase: true,
  venn: true,
  "wardley-beta": true,
  cynefin: true,
  railroad: true,
  json: true,
  zenuml: true,
} satisfies Record<keyof MermaidConfig, true>;

const BASE_CONFIG: InitializeConfig = {
  theme: "default",
  securityLevel: "stricter",
  startOnLoad: false,
  suppressErrorRendering: true,
  deterministic: true,
  imageLabels: false,
  linkSchemes: [],
  output: {
    cssVariables: false,
    dataAst: false,
  },
  limits: MERMAID_ENGINE_LIMITS,
  // Also cover legacy aliases outside the current schema.
  secure: [
    ...Object.keys(LOCKED_CONFIG),
    "themeCSS",
    "htmlLabels",
    "dompurifyConfig",
    "config",
    "xychart",
    "wardley",
    "info",
  ],
};

const STATIC_ROOT_ID = "suco-mermaid";
const RE_STACK_OVERFLOW = /call stack|too much recursion/i;

let cachedInstance: Promise<Mermaid> | undefined;

async function createEngine(): Promise<Mermaid> {
  const instance = createMermaid();
  instance.initialize(BASE_CONFIG);
  await instance.registerPlugins([diagramStyle]);
  return instance;
}

function classifyRenderError(error: unknown): "invalid" | "limit" | "failed" {
  if (error instanceof MermaidError) {
    switch (error.code) {
      case "LIMIT":
        return "limit";
      case "SYNTAX":
      case "SEMANTIC":
      case "UNSUPPORTED_DIAGRAM":
      case "UNSUPPORTED_FORMAT":
        return "invalid";
      case "NOT_LOADED":
      case "INTERNAL":
        return "failed";
    }
  }
  if (error instanceof RangeError && RE_STACK_OVERFLOW.test(error.message)) {
    return "limit";
  }
  return "failed";
}

/**
 * Renders Mermaid source to a validated static SVG using the official Mermaid 13 headless API.
 * Intended to run inside the dedicated render worker thread; never logs user source or SVG.
 */
export async function renderMermaid(params: RpcParams<"mermaid.render">): Promise<RpcResult<"mermaid.render">> {
  if (params.theme !== "light" && params.theme !== "dark") {
    return { ok: false, reason: "invalid" };
  }
  const source = params.source;
  if (typeof source !== "string" || source.trim().length === 0 || !isWellFormedText(source)) {
    return { ok: false, reason: "invalid" };
  }
  if (source.length > MERMAID_MAX_SOURCE_LENGTH || Buffer.byteLength(source, "utf8") > MERMAID_MAX_SOURCE_UTF8_BYTES) {
    return { ok: false, reason: "limit" };
  }

  let rendered: { svg: string; width: number; height: number };
  try {
    const engine = await (cachedInstance ??= createEngine());
    // Only ask for a full parse when an embedded block is possible. A label or comment
    // mentioning "mermaid" alone must not change the diagram's theme.
    const prepared = source.toLowerCase().includes("mermaid") ? await engine.prepare(source) : undefined;
    const type = prepared?.diagramType ?? engine.detectType(source);
    const hasEmbeds = prepared?.parse.embeds?.some((block) => !block.folded) ?? false;
    rendered = await engine.render(STATIC_ROOT_ID, source, { config: diagramTheme(type, params.theme, hasEmbeds) });
  } catch (error) {
    return { ok: false, reason: classifyRenderError(error) };
  }

  const validation = validateStaticSvg(rendered.svg, {
    width: rendered.width,
    height: rendered.height,
    maxBytes: MERMAID_MAX_SVG_BYTES,
  });
  if (!validation.ok) {
    return { ok: false, reason: validation.reason };
  }

  return {
    ok: true,
    svg: rendered.svg,
    width: rendered.width,
    height: rendered.height,
  };
}

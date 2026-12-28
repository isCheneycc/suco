import { SaxesParser } from "saxes";
import { isWellFormedText, MERMAID_MAX_SVG_BYTES } from "@suco/protocol";

export const MERMAID_MAX_SVG_DIMENSION = 16_384;
export const MERMAID_MAX_SVG_AREA = 16_000_000;
export const MERMAID_MAX_SVG_DEPTH = 64;
export const MERMAID_MAX_SVG_ELEMENTS = 20_000;

export type StaticSvgFailureReason = "invalid" | "limit" | "failed";

export type StaticSvgValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: StaticSvgFailureReason; readonly detail: string };

export interface StaticSvgValidationOptions {
  readonly maxBytes?: number;
  readonly maxDimension?: number;
  readonly maxArea?: number;
  readonly maxDepth?: number;
  readonly maxElements?: number;
  readonly width?: number;
  readonly height?: number;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const ALLOWED_TAGS = new Set(
  `svg g defs linearGradient radialGradient stop path rect circle ellipse polygon polyline line text
   tspan title desc`.split(/\s+/),
);

const TEXT_HOLDERS = new Set(["text", "tspan", "title", "desc"]);
const GRADIENT_TAGS = new Set(["linearGradient", "radialGradient"]);

const ALLOWED_ATTRS = new Set(
  `xmlns viewBox width height preserveAspectRatio class id role aria-roledescription aria-labelledby
   aria-describedby aria-label aria-hidden data-id data-ast data-mermaid-version data-p
   data-color-id data-venn-sets data-step style transform pointer-events cursor x y x1 y1 x2 y2 cx
   cy r rx ry dx dy d points fill fill-opacity fill-rule clip-rule stroke stroke-width
   stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit
   stroke-opacity opacity filter color font-family font-size font-weight font-style text-anchor
   dominant-baseline text-decoration letter-spacing xml:space offset stop-color stop-opacity
   gradientUnits gradientTransform spreadMethod fx fy fr`.split(/\s+/),
);

const ALLOWED_STYLE_PROPERTIES = new Set(
  `fill stroke stroke-width rx ry stroke-dasharray stroke-dashoffset stroke-opacity stroke-linecap
   stroke-linejoin fill-opacity opacity color font-size font-family font-weight font-style
   text-decoration letter-spacing mix-blend-mode max-width width height`.split(/\s+/),
);

const STYLE_CHECKED_ATTRS = new Set(
  `color stop-color font-family font-size font-weight font-style text-decoration letter-spacing opacity
   fill-opacity stroke-opacity stroke-width stroke-dasharray stroke-dashoffset transform
   gradientTransform`.split(/\s+/),
);

const RE_INTERNAL_URL_REF = /^url\(\s*#([A-Za-z_][A-Za-z0-9_.:-]*)\s*\)$/i;
const RE_CSS_URL = /url\s*\(/i;
const RE_CSS_VAR = /var\s*\(/i;
const RE_UNSAFE_CSS_TOKEN =
  /url\s*\(|var\s*\(|expression\s*\(|@import|image-set|behavior\s*:|-moz-binding|javascript:|vbscript:|data:|http:|https:|file:|\/\/|\/\*|\\/i;
const RE_ID = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const RE_POSITIVE_NUMBER = /^\d+(?:\.\d+)?(?:px)?$/i;

interface SvgScope {
  readonly definedIds: Set<string>;
  readonly referencedIds: Set<string>;
}

function fail(reason: StaticSvgFailureReason, detail: string): StaticSvgValidationResult {
  return { ok: false, reason, detail };
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function stripControlsForCheck(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    out += value[i];
  }
  return out;
}

function checkDimensions(
  width: number,
  height: number,
  maxDimension: number,
  maxArea: number,
): StaticSvgValidationResult | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return fail("failed", "invalid_dimensions");
  }
  if (width > maxDimension || height > maxDimension || width * height > maxArea) {
    return fail("limit", "svg_dimensions_exceeded");
  }
  return undefined;
}

function checkPaintValue(value: string, scope: SvgScope): StaticSvgValidationResult | undefined {
  const cleaned = stripControlsForCheck(value).trim();
  if (cleaned === "") return undefined;
  if (cleaned.includes("\\") || cleaned.includes("/*") || RE_CSS_VAR.test(cleaned)) {
    return fail("invalid", "disallowed_paint_value");
  }
  if (RE_CSS_URL.test(cleaned)) {
    const ref = RE_INTERNAL_URL_REF.exec(cleaned);
    if (!ref) return fail("invalid", "disallowed_url_reference");
    scope.referencedIds.add(ref[1]!);
    return undefined;
  }
  if (RE_UNSAFE_CSS_TOKEN.test(cleaned)) {
    return fail("invalid", "disallowed_paint_value");
  }
  return undefined;
}

function checkFilterValue(value: string): StaticSvgValidationResult | undefined {
  const cleaned = stripControlsForCheck(value).trim();
  if (cleaned === "" || cleaned.toLowerCase() === "none") return undefined;
  if (RE_UNSAFE_CSS_TOKEN.test(cleaned)) {
    return fail("invalid", "disallowed_filter_value");
  }
  // Only allow safe drop-shadow(...) filter chains; reject any other filter functions.
  let pos = 0;
  while (pos < cleaned.length) {
    while (pos < cleaned.length && isAsciiWhitespace(cleaned[pos])) pos++;
    if (pos >= cleaned.length) break;
    if (
      !cleaned
        .slice(pos, pos + 12)
        .toLowerCase()
        .startsWith("drop-shadow(")
    ) {
      return fail("invalid", "disallowed_filter_function");
    }
    let depth = 0;
    let closed = false;
    for (pos += 11; pos < cleaned.length; pos++) {
      const ch = cleaned[pos];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          pos++;
          closed = true;
          break;
        }
        if (depth < 0) return fail("invalid", "malformed_filter");
      }
    }
    if (!closed) return fail("invalid", "malformed_filter");
  }
  return undefined;
}

function checkStyleAttr(value: string, scope: SvgScope): StaticSvgValidationResult | undefined {
  if (value.includes("\\") || value.includes("/*")) {
    return fail("invalid", "disallowed_style_syntax");
  }
  const declarations = value.split(";");
  for (const decl of declarations) {
    const trimmed = decl.trim();
    if (trimmed === "") continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) return fail("invalid", "malformed_style_declaration");
    const prop = trimmed.slice(0, colon).trim().toLowerCase();
    const rawVal = trimmed.slice(colon + 1).trim();
    if (prop.startsWith("--") || !ALLOWED_STYLE_PROPERTIES.has(prop)) {
      return fail("invalid", `disallowed_style_property:${prop}`);
    }
    if (prop === "fill" || prop === "stroke") {
      const problem = checkPaintValue(rawVal, scope);
      if (problem) return problem;
      continue;
    }
    const cleanedVal = stripControlsForCheck(rawVal);
    if (RE_UNSAFE_CSS_TOKEN.test(cleanedVal)) {
      return fail("invalid", `disallowed_style_value:${prop}`);
    }
  }
  return undefined;
}

function checkViewBox(value: string, maxDimension: number, maxArea: number): StaticSvgValidationResult | undefined {
  const parts = value.trim().split(/[\s,]+/);
  if (parts.length !== 4) return fail("failed", "malformed_viewbox");
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return fail("failed", "malformed_viewbox");
  return checkDimensions(nums[2]!, nums[3]!, maxDimension, maxArea);
}

function checkRootLengthAttr(value: string, maxDimension: number): StaticSvgValidationResult | undefined {
  const trimmed = value.trim();
  if (trimmed.endsWith("%")) return undefined;
  if (!RE_POSITIVE_NUMBER.test(trimmed)) return fail("failed", "malformed_root_size");
  const numeric = Number.parseFloat(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return fail("failed", "invalid_dimensions");
  if (numeric > maxDimension) return fail("limit", "svg_dimensions_exceeded");
  return undefined;
}

function checkAttribute(
  tag: string,
  name: string,
  value: string,
  isRootSvg: boolean,
  parentTag: string | undefined,
  scope: SvgScope,
  maxDimension: number,
  maxArea: number,
): StaticSvgValidationResult | undefined {
  const lower = name.toLowerCase();
  if (lower.startsWith("on")) return fail("invalid", `disallowed_event_attr:${name}`);
  if (!ALLOWED_ATTRS.has(name)) return fail("invalid", `disallowed_attr:${name}`);

  if (name === "xmlns") {
    if (tag !== "svg" || value !== SVG_NS) return fail("invalid", "disallowed_xmlns");
    return undefined;
  }

  if (name === "id") {
    if (!RE_ID.test(value)) return fail("invalid", "malformed_id");
    if (GRADIENT_TAGS.has(tag) && parentTag === "defs") {
      if (scope.definedIds.has(value)) return fail("invalid", "duplicate_gradient_id");
      scope.definedIds.add(value);
    }
    return undefined;
  }

  if (name === "fill" || name === "stroke") {
    return checkPaintValue(value, scope);
  }

  if (name === "filter") {
    return checkFilterValue(value);
  }

  if (name === "style") {
    return checkStyleAttr(value, scope);
  }

  if (STYLE_CHECKED_ATTRS.has(name)) {
    const cleaned = stripControlsForCheck(value);
    if (RE_UNSAFE_CSS_TOKEN.test(cleaned)) {
      return fail("invalid", `disallowed_attr_value:${name}`);
    }
    return undefined;
  }

  if (isRootSvg && name === "viewBox") {
    return checkViewBox(value, maxDimension, maxArea);
  }

  if (isRootSvg && (name === "width" || name === "height")) {
    return checkRootLengthAttr(value, maxDimension);
  }

  return undefined;
}

function checkScopeRefs(scope: SvgScope): StaticSvgValidationResult | undefined {
  for (const id of scope.referencedIds) {
    if (!scope.definedIds.has(id)) {
      return fail("invalid", `unknown_internal_ref:${id}`);
    }
  }
  return undefined;
}

/**
 * Validates that an SVG string is well-formed, strictly static (no scripts, foreignObject,
 * stylesheets, CSS variables, links, images, animations, event handlers, or external URLs),
 * and within byte, element, nesting, and dimension budgets.
 *
 * Resource checks are position-aware: plain URLs inside text nodes, the standard SVG namespace,
 * and valid intra-SVG gradient references (`url(#id)`) are preserved.
 */
export function validateStaticSvg(svg: string, options: StaticSvgValidationOptions = {}): StaticSvgValidationResult {
  const maxBytes = options.maxBytes ?? MERMAID_MAX_SVG_BYTES;
  const maxDimension = options.maxDimension ?? MERMAID_MAX_SVG_DIMENSION;
  const maxArea = options.maxArea ?? MERMAID_MAX_SVG_AREA;
  const maxDepth = options.maxDepth ?? MERMAID_MAX_SVG_DEPTH;
  const maxElements = options.maxElements ?? MERMAID_MAX_SVG_ELEMENTS;

  if (typeof svg !== "string" || svg.length === 0 || !isWellFormedText(svg)) {
    return fail("failed", "invalid_svg_text");
  }
  if (Buffer.byteLength(svg, "utf8") > maxBytes) {
    return fail("limit", "svg_bytes_exceeded");
  }
  if (options.width !== undefined || options.height !== undefined) {
    if (options.width === undefined || options.height === undefined) {
      return fail("failed", "invalid_dimensions");
    }
    const dimErr = checkDimensions(options.width, options.height, maxDimension, maxArea);
    if (dimErr) return dimErr;
  }
  if (!svg.startsWith("<svg")) {
    return fail("failed", "missing_root_svg");
  }

  // Only the SDK's static XML output is supported. Reject declarations and
  // processing instructions before parsing, including DTDs and custom entities.
  if (svg.includes("<!") || svg.includes("<?")) return fail("invalid", "disallowed_xml_construct");

  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  const scopes: SvgScope[] = [];
  let elements = 0;
  let failure: StaticSvgValidationResult | undefined;

  // Stop on the first policy violation, without retaining a DOM or rewriting the SVG.
  function check(problem: StaticSvgValidationResult | undefined) {
    if (problem && !problem.ok) {
      failure = problem;
      throw new Error("Static SVG rejected");
    }
  }

  parser.on("text", (text) => {
    if (text.trim() && !TEXT_HOLDERS.has(stack.at(-1) ?? "")) check(fail("failed", "unexpected_text_node"));
  });
  parser.on("opentag", ({ name: tag, attributes }) => {
    const parent = stack.at(-1);
    if (++elements > maxElements || stack.length >= maxDepth) check(fail("limit", "svg_complexity_exceeded"));
    if (!parent && tag !== "svg") check(fail("failed", "missing_root_svg"));
    if (!ALLOWED_TAGS.has(tag)) check(fail("invalid", "disallowed_tag"));
    if (tag === "defs" && parent !== "svg") check(fail("invalid", "misplaced_defs"));
    if (GRADIENT_TAGS.has(tag) && parent !== "defs") check(fail("invalid", "misplaced_gradient"));
    if (tag === "stop" && !GRADIENT_TAGS.has(parent ?? "")) check(fail("invalid", "misplaced_stop"));
    if (tag === "svg") scopes.push({ definedIds: new Set(), referencedIds: new Set() });
    for (const [name, value] of Object.entries(attributes)) {
      check(checkAttribute(tag, name, value, !parent, parent, scopes.at(-1)!, maxDimension, maxArea));
    }
    stack.push(tag);
  });
  parser.on("closetag", () => {
    if (stack.pop() === "svg") check(checkScopeRefs(scopes.pop()!));
  });
  try {
    parser.write(svg).close();
    return { ok: true };
  } catch {
    return failure ?? fail("failed", "malformed_xml");
  }
}

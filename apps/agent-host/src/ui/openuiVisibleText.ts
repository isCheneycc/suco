// Extracts deterministic initially visible text from an evaluated OpenUI `ProjectedElement` tree,
// matching Swift component visibility rules (`Select`, `Chart`, `Table`, `Quote`, `Popover`, `Flashcard`,
// `FileRef`, `SubmitButton`) and enforcing the final 32 KiB output budget.
import { cutText, toWellFormedText } from "@suco/protocol";
import {
  type EvalVal,
  INDETERMINATE,
  isPlainObject,
  isProjectedElement,
  jsOrderedKeys,
  OPENUI_PROJECTOR_MAX_EACH_ITEMS,
  OPENUI_PROJECTOR_MAX_EVAL_DEPTH,
  OPENUI_PROJECTOR_MAX_OUTPUT_CHARS,
  OPENUI_PROJECTOR_MAX_RENDER_NODES,
  toDisplayString,
} from "./openuiEvaluation.ts";
import {
  type OpenUiSlotConstraint,
  SUCO_OPENUI_COMPONENT_PROPS,
  SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS,
} from "./openuiSpec.ts";

/** Per-component prop-name -> renderable slot constraint map derived from `openui-spec.json`. */
const COMPONENT_PROP_SLOT_CONSTRAINTS: ReadonlyMap<string, ReadonlyMap<string, OpenUiSlotConstraint>> = (() => {
  const out = new Map<string, ReadonlyMap<string, OpenUiSlotConstraint>>();
  for (const [compName, byIndex] of SUCO_OPENUI_COMPONENT_SLOT_CONSTRAINTS) {
    const propNames = SUCO_OPENUI_COMPONENT_PROPS.get(compName);
    if (!propNames) continue;
    const byProp = new Map<string, OpenUiSlotConstraint>();
    for (const [idx, constraint] of byIndex) {
      const propName = propNames[idx];
      if (propName) byProp.set(propName, constraint);
    }
    if (byProp.size > 0) out.set(compName, byProp);
  }
  return out;
})();

/** Strips basic inline Markdown emphasis/backticks for clean searchable prose without altering words. */
function cleanInlineText(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts.at(-1) || path;
}

/** Extracts deterministic initially visible text from an evaluated OpenUI element tree. */
export function collectVisibleText(rootVal: EvalVal): string {
  const chunks: string[] = [];
  let charCount = 0;
  let nodesVisited = 0;

  const pushText = (raw: string | null) => {
    if (!raw || charCount >= OPENUI_PROJECTOR_MAX_OUTPUT_CHARS) return;
    const cleaned = cleanInlineText(raw);
    if (cleaned === "") return;
    const remaining = OPENUI_PROJECTOR_MAX_OUTPUT_CHARS - charCount;
    const slice = cutText(cleaned, remaining);
    if (slice === "") {
      charCount = OPENUI_PROJECTOR_MAX_OUTPUT_CHARS;
      return;
    }
    chunks.push(slice);
    charCount += slice.length + 1;
  };

  const walkVal = (val: EvalVal, depth: number, slotConstraint?: OpenUiSlotConstraint): void => {
    if (
      val === null ||
      val === INDETERMINATE ||
      depth > OPENUI_PROJECTOR_MAX_EVAL_DEPTH ||
      charCount >= OPENUI_PROJECTOR_MAX_OUTPUT_CHARS ||
      ++nodesVisited > OPENUI_PROJECTOR_MAX_RENDER_NODES
    ) {
      return;
    }
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      // S3: Drop raw scalar values inside component-only restricted slots (e.g. `Svg.children`, `G.children`),
      // while preserving strings and Swift-coerced numbers/booleans in scalar-allowing restricted slots (`List.items`).
      if (slotConstraint?.kind === "components" && !slotConstraint.allowsScalar) {
        return;
      }
      if (typeof val === "boolean" && !(slotConstraint?.kind === "components" && slotConstraint.allowsScalar)) {
        return;
      }
      pushText(toDisplayString(val));
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walkVal(item, depth + 1, slotConstraint);
      return;
    }
    if (!isProjectedElement(val)) return;
    // SF-4: Enforce schema-declared restricted component slots (e.g. `Svg.children`, `G.children`, `List.items`)
    // so misplaced components (like `SubmitButton` inside `Svg` or `List`) are never projected as visible text.
    if (slotConstraint?.kind === "components" && !slotConstraint.allowed.has(val.name)) {
      return;
    }

    const { name, props } = val;
    const slotFor = (propName: string): OpenUiSlotConstraint | undefined =>
      COMPONENT_PROP_SLOT_CONSTRAINTS.get(name)?.get(propName);
    switch (name) {
      case "Col":
      case "Row":
      case "Box":
      case "Grid":
      case "Card":
      case "Carousel":
      case "Form":
      case "Pressable":
      case "G":
        walkVal(props.children ?? null, depth + 1, slotFor("children"));
        return;
      case "Title":
      case "Caption":
      case "Label":
      case "Markdown":
        walkVal(props.text ?? null, depth + 1);
        return;
      case "Text":
        walkVal(props.content ?? props.text ?? null, depth + 1);
        return;
      case "Badge":
        walkVal(props.label ?? props.text ?? null, depth + 1);
        return;
      case "Link":
        walkVal(props.label ?? props.text ?? null, depth + 1);
        return;
      case "Quote":
        walkVal(props.text ?? null, depth + 1);
        walkVal(props.cite ?? props.author ?? null, depth + 1);
        return;
      case "Code":
        walkVal(props.code ?? null, depth + 1);
        return;
      case "Math":
        walkVal(props.expression ?? null, depth + 1);
        return;
      case "Svg":
        walkVal(props.label ?? null, depth + 1);
        walkVal(props.children ?? null, depth + 1, slotFor("children"));
        return;
      case "SvgText":
        walkVal(props.text ?? null, depth + 1);
        return;
      case "List":
        walkVal(props.items ?? null, depth + 1, slotFor("items"));
        return;
      case "ListItem":
        walkVal(props.title ?? null, depth + 1);
        walkVal(props.description ?? null, depth + 1);
        walkVal(props.children ?? null, depth + 1, slotFor("children"));
        return;
      case "Table": {
        const columns = props.columns;
        if (Array.isArray(columns)) {
          for (const col of columns) {
            if (isPlainObject(col)) pushText(toDisplayString(col.label ?? col.key ?? null));
            else walkVal(col, depth + 1);
          }
        }
        const rows = props.rows;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (Array.isArray(row)) {
              for (const cell of row) walkVal(cell, depth + 1);
            } else if (isPlainObject(row)) {
              for (const cell of Object.values(row)) walkVal(cell, depth + 1);
            }
          }
        }
        return;
      }
      case "Chart": {
        walkVal(props.title ?? null, depth + 1);
        const data = props.data;
        const firstRow = Array.isArray(data) && data.length > 0 && isPlainObject(data[0]!) ? data[0] : null;
        const firstOrderedKeys = firstRow ? jsOrderedKeys(firstRow) : [];

        // Match Swift `ChartRows.category` + `CartesianChartData.init`: infer default `x` category
        // (first string field, else first field) and default numeric `series` keys when omitted.
        let xKey = typeof props.x === "string" && props.x !== "" ? props.x : null;
        if (!xKey && firstRow) {
          xKey = firstOrderedKeys.find((k) => typeof firstRow[k] === "string") ?? firstOrderedKeys[0] ?? null;
        }

        const explicitSeries: string[] = [];
        const series = props.series;
        if (Array.isArray(series)) {
          for (const s of series) {
            if (typeof s === "string" && s !== "") explicitSeries.push(s);
            else if (isPlainObject(s)) {
              const label = toDisplayString(s.label ?? s.name ?? null);
              if (label) explicitSeries.push(label);
            }
          }
        }
        const resolvedSeries =
          explicitSeries.length > 0
            ? explicitSeries
            : firstRow
              ? firstOrderedKeys.filter((k) => k !== xKey && typeof firstRow[k] === "number")
              : [];
        for (const s of resolvedSeries) pushText(s);

        if (xKey && Array.isArray(data)) {
          const limit = Math.min(data.length, OPENUI_PROJECTOR_MAX_EACH_ITEMS);
          for (let i = 0; i < limit; i++) {
            const row = data[i];
            if (isPlainObject(row)) pushText(toDisplayString(row[xKey] ?? null));
          }
        }
        return;
      }
      case "Button":
      case "SubmitButton":
      case "Checkbox":
        pushText(toDisplayString(props.label ?? null));
        return;
      case "FileRef": {
        const label = toDisplayString(props.label ?? null);
        const path = toDisplayString(props.path ?? null);
        if (label) pushText(label);
        else if (path) pushText(basenameOf(path));
        return;
      }
      case "SegmentedControl":
      case "RadioGroup": {
        pushText(toDisplayString(props.label ?? null));
        const options = props.options;
        if (Array.isArray(options)) {
          for (const opt of options) {
            if (typeof opt === "string") pushText(opt);
            else if (isPlainObject(opt)) pushText(toDisplayString(opt.label ?? opt.value ?? null));
          }
        }
        return;
      }
      case "Select": {
        pushText(toDisplayString(props.label ?? null));
        if (props.value === INDETERMINATE) return;
        const selectedVal = toDisplayString(props.value ?? null);
        if (selectedVal !== null && selectedVal !== "") {
          // Match Swift `OIUSelect`: show matching option's label, or empty when unmatched (never raw value).
          if (Array.isArray(props.options)) {
            for (const opt of props.options) {
              if (typeof opt === "string" && opt === selectedVal) {
                pushText(opt);
                break;
              }
              if (isPlainObject(opt) && toDisplayString(opt.value ?? null) === selectedVal) {
                pushText(toDisplayString(opt.label ?? opt.value ?? null));
                break;
              }
            }
          }
        } else {
          // Match Swift `OIUSelect`: empty value displays `placeholder ?? "Choose…"`.
          const placeholder = props.placeholder === INDETERMINATE ? null : toDisplayString(props.placeholder ?? null);
          pushText(placeholder ?? "Choose…");
        }
        return;
      }
      case "Input":
      case "TextArea":
      case "DatePicker":
      case "Slider":
        pushText(toDisplayString(props.label ?? null));
        return;
      case "Popover":
        // Only the initially visible trigger (never the hidden popup content).
        walkVal(props.trigger ?? null, depth + 1);
        return;
      case "Flashcard":
        // Only the initially visible front face (never the unflipped back face).
        walkVal(props.front ?? null, depth + 1);
        return;
      default:
        // Icon, IconButton, Divider, Spacer, Image, Celebration, SVG shapes: no visible prose.
        return;
    }
  };

  walkVal(rootVal, 0);
  return toWellFormedText(chunks.join("\n"));
}

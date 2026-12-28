// Deterministic builtin & library functions for Suco's bounded OpenUI search projector.
// Mirrors locked upstream Swift `OpenUIIntelligentUI` semantics (`FormatAmount`, `OIUSplit`, `OIUReplace`,
// `OIUJoin`, `OIUIncludes`, `OIUUnique`, `OIURange`, `OIUConcat`, `OIUFlatten`, `Filter`, `Sort`) while
// strictly propagating `INDETERMINATE` on volatile functions, nested taint, or semantic budget truncation.
import {
  containsIndeterminate,
  type EvalVal,
  INDETERMINATE,
  isPlainObject,
  OPENUI_PROJECTOR_MAX_EACH_ITEMS,
  OPENUI_PROJECTOR_MAX_STRING_CHARS,
  openUiStructuralKey,
  readFieldPath,
  type StringBudget,
  stringifyOpenUiContainer,
  toDisplayString,
  toFiniteNumber,
} from "./openuiEvaluation.ts";
import { OPENUI_VOLATILE_FUNCTIONS } from "./openuiPolicy.ts";

/** Exact upstream `OIUFn.FormatAmount` currency prefixes (FunctionSupport.swift:499-515). */
const SWIFT_CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  AUD: "A$",
  BRL: "R$",
  CAD: "CA$",
  CNY: "CN¥",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  ILS: "₪",
  INR: "₹",
  JPY: "¥",
  KRW: "₩",
  MXN: "MX$",
  NZD: "NZ$",
  PHP: "₱",
  TWD: "NT$",
  USD: "$",
  VND: "₫",
  XCD: "EC$",
  XAF: "FCFA\u00a0",
  XCG: "Cg.\u00a0",
  XOF: "F\u202fCFA\u00a0",
  XPF: "CFPF\u00a0",
  XXX: "¤",
};

export function swiftCurrencyPrefix(currency: string, abbreviated: boolean): string {
  if ([...currency].length > 3) return "$";
  const code = currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return "$";
  if (code === "SAR") return abbreviated ? "\u20c1" : "\u200e\u20c1\u00a0";
  return SWIFT_CURRENCY_SYMBOLS[code] ?? `${code}\u00a0`;
}

/** Exact decimal-string rounding port of upstream Swift `OIUFn.FormatAmount.roundedDigits` (FunctionSupport.swift:479-495). */
function swiftRoundedDigits(mantissa: string, point: number, places: number): number[] {
  const leadingZeros = Math.max(0, 1 - point);
  const digits: number[] = Array.from({ length: leadingZeros }, () => 0);
  for (let i = 0; i < mantissa.length; i++) {
    const ch = mantissa.charCodeAt(i);
    if (ch >= 48 && ch <= 57) digits.push(ch - 48);
  }
  const keep = Math.max(1, point) + places;
  const result = digits.slice(0, keep);
  while (result.length < keep) result.push(0);
  const next = digits[keep];
  if (next !== undefined && next >= 5) {
    let nines = 0;
    while (result.length > 0 && result[result.length - 1] === 9) {
      result.pop();
      nines += 1;
    }
    const incremented = (result.pop() ?? 0) + 1;
    result.push(incremented);
    for (let z = 0; z < nines; z++) result.push(0);
  }
  return result;
}

/** Exact port of upstream Swift `OIUFn.FormatAmount` (FunctionSupport.swift:441-516). */
export function swiftFormatAmount(
  value: number,
  places: number,
  padded: boolean,
  compact: boolean,
): { readonly sign: string; readonly text: string; readonly abbreviated: boolean } {
  const sign = value < 0 || Object.is(value, -0) ? "-" : "";
  const shortest = String(Math.abs(value)).toLowerCase().split("e");
  const mantissa = shortest[0] ?? "0";
  const exponent = shortest[1] !== undefined ? Number.parseInt(shortest[1], 10) : 0;
  const dotIdx = mantissa.indexOf(".");
  const intCount = dotIdx === -1 ? mantissa.length : dotIdx;
  const point = intCount + exponent;
  let scale = compact ? Math.min(4, Math.max(0, Math.floor((point - 1) / 3))) : 0;
  const digits = swiftRoundedDigits(mantissa, point - 3 * scale, places);
  let integer = places === 0 ? digits : digits.slice(0, digits.length - places);
  let fraction = places === 0 ? [] : digits.slice(digits.length - places);
  if (compact && scale < 4 && integer.length > 3) {
    // Rounding carried 999… into the next magnitude (e.g. 999999 -> 1M).
    scale += 1;
    integer = [1];
    fraction = [];
  }
  if (!padded) {
    while (fraction.length > 0 && fraction[fraction.length - 1] === 0) fraction.pop();
  }
  let formatted = "";
  const group = integer.length >= (compact ? 5 : 4);
  for (let offset = 0; offset < integer.length; offset++) {
    if (group && offset > 0 && (integer.length - offset) % 3 === 0) formatted += ",";
    formatted += String(integer[offset]);
  }
  if (fraction.length > 0) formatted += `.${fraction.join("")}`;
  const suffix = ["", "K", "M", "B", "T"][scale] ?? "";
  return { sign, text: `${formatted}${suffix}`, abbreviated: scale > 0 };
}

function formatDeterministicNumber(n: number, digits: number, padded: boolean): string {
  const clamped = Math.max(0, Math.min(10, Math.floor(digits)));
  const amount = swiftFormatAmount(n, clamped, padded, false);
  return `${amount.sign}${amount.text}`;
}

/** Matches upstream Swift `OIUFormat(value, kind?, decimals?, currency?)` exactly. */
export function formatOpenUiAmount(val: number, kindRaw: EvalVal, decimalsRaw: EvalVal, currencyRaw: EvalVal): EvalVal {
  if (!Number.isFinite(val)) return INDETERMINATE;
  const kind = typeof kindRaw === "string" ? kindRaw.toLowerCase() : "number";
  if (kind !== "number" && kind !== "currency" && kind !== "percent" && kind !== "compact") {
    return INDETERMINATE;
  }
  const currency = typeof currencyRaw === "string" && currencyRaw.length > 0 ? currencyRaw : undefined;
  const compact = kind === "compact";
  const usesCurrency = kind === "currency" || (compact && currency !== undefined);
  const fallbackPlaces = compact || kind === "percent" ? 1 : 2;
  const decNum = decimalsRaw !== null && decimalsRaw !== undefined ? toFiniteNumber(decimalsRaw) : null;
  const places = decNum !== null ? Math.min(10, Math.max(0, Math.trunc(decNum))) : fallbackPlaces;
  const amount = swiftFormatAmount(val, places, kind === "currency", compact);
  const prefix = usesCurrency ? swiftCurrencyPrefix(currency ?? "USD", amount.abbreviated) : "";
  return `${amount.sign}${prefix}${amount.text}${kind === "percent" ? "%" : ""}`;
}

/** Matches Swift `OIUFn.primitiveText`: primitive values convert to JS text; containers return `null`. */
function openUiPrimitiveText(val: EvalVal): string | null {
  if (val === null) return "null";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : String(val);
  if (typeof val === "string") return val;
  return null;
}

/** Matches upstream `JSCoercion.swift:215-221` (`toNumber`): invalid strings/objects/null coerce to `0`. */
function openUiToNumber(val: EvalVal): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function evalBuiltinFunction(name: string, args: readonly EvalVal[], budget: StringBudget): EvalVal {
  if (OPENUI_VOLATILE_FUNCTIONS.has(name)) return INDETERMINATE;
  // Taint propagation: any function receiving an indeterminate argument returns indeterminate.
  for (const arg of args) {
    if (arg === INDETERMINATE) return INDETERMINATE;
  }

  switch (name) {
    case "Default": {
      const [val, fallback = null] = args;
      if (val === null || val === undefined || val === "") return fallback;
      return val;
    }
    case "Count": {
      // SF-3: Match upstream `Builtins.swift:91` — only counts array items (non-arrays yield 0).
      const target = args[0] ?? null;
      return Array.isArray(target) ? target.length : 0;
    }
    case "First": {
      const target = args[0];
      return Array.isArray(target) && target.length > 0 ? (target[0] ?? null) : null;
    }
    case "Last": {
      const target = args[0];
      return Array.isArray(target) && target.length > 0 ? (target[target.length - 1] ?? null) : null;
    }
    case "Sum": {
      // S2: Match upstream `Builtins.swift:87-94` — single array arg, JS `toNumber` coercion, non/empty array -> 0.
      const list = args[0];
      if (!Array.isArray(list) || list.length === 0) return 0;
      let total = 0;
      for (const item of list) {
        if (containsIndeterminate(item)) return INDETERMINATE;
        total += openUiToNumber(item);
      }
      return total;
    }
    case "Avg": {
      // S2: Match upstream `Builtins.swift:95` — single array arg, denominator is full `list.length`, non/empty -> 0.
      const list = args[0];
      if (!Array.isArray(list) || list.length === 0) return 0;
      let total = 0;
      for (const item of list) {
        if (containsIndeterminate(item)) return INDETERMINATE;
        total += openUiToNumber(item);
      }
      return total / list.length;
    }
    case "Min": {
      // S2: Match upstream `Builtins.swift:96-101` — single array arg only, non/empty array -> 0.
      const list = args[0];
      if (!Array.isArray(list) || list.length === 0) return 0;
      let acc = Number.POSITIVE_INFINITY;
      for (const item of list) {
        if (containsIndeterminate(item)) return INDETERMINATE;
        const n = openUiToNumber(item);
        if (n < acc) acc = n;
      }
      return acc;
    }
    case "Max": {
      // S2: Match upstream `Builtins.swift:96-101` — single array arg only, non/empty array -> 0.
      const list = args[0];
      if (!Array.isArray(list) || list.length === 0) return 0;
      let acc = Number.NEGATIVE_INFINITY;
      for (const item of list) {
        if (containsIndeterminate(item)) return INDETERMINATE;
        const n = openUiToNumber(item);
        if (n > acc) acc = n;
      }
      return acc;
    }
    case "Round": {
      const n = toFiniteNumber(args[0] ?? null);
      if (n === null) return null;
      const digits = toFiniteNumber(args[1] ?? null);
      if (digits !== null && digits > 0) {
        const factor = 10 ** Math.min(8, Math.floor(digits));
        return Math.round(n * factor) / factor;
      }
      return Math.round(n);
    }
    case "Abs": {
      const n = toFiniteNumber(args[0] ?? null);
      return n === null ? null : Math.abs(n);
    }
    case "Floor": {
      const n = toFiniteNumber(args[0] ?? null);
      return n === null ? null : Math.floor(n);
    }
    case "Ceil": {
      const n = toFiniteNumber(args[0] ?? null);
      return n === null ? null : Math.ceil(n);
    }
    case "Clamp": {
      const v = toFiniteNumber(args[0] ?? null);
      const lo = toFiniteNumber(args[1] ?? null);
      const hi = toFiniteNumber(args[2] ?? null);
      if (v === null || lo === null || hi === null) return null;
      return Math.min(Math.max(v, lo), hi);
    }
    case "Percent": {
      const part = toFiniteNumber(args[0] ?? null);
      const total = toFiniteNumber(args[1] ?? null);
      if (part === null || total === null || total === 0) return 0;
      return (part / total) * 100;
    }
    case "Pow": {
      const b = toFiniteNumber(args[0] ?? null);
      const e = toFiniteNumber(args[1] ?? null);
      if (b === null || e === null) return null;
      const r = Math.pow(b, e);
      return Number.isFinite(r) ? r : null;
    }
    case "Sqrt": {
      const v = toFiniteNumber(args[0] ?? null);
      return v !== null && v >= 0 ? Math.sqrt(v) : null;
    }
    case "Lerp": {
      const a = toFiniteNumber(args[0] ?? null);
      const b = toFiniteNumber(args[1] ?? null);
      const t = toFiniteNumber(args[2] ?? null);
      return a !== null && b !== null && t !== null ? a + (b - a) * t : null;
    }
    case "Format": {
      const val = toFiniteNumber(args[0] ?? null);
      if (val === null) return toDisplayString(args[0] ?? null);
      const formatted = formatOpenUiAmount(val, args[1] ?? null, args[2] ?? null, args[3] ?? null);
      if (typeof formatted === "string" && !budget.charge(formatted.length)) return INDETERMINATE;
      return formatted;
    }
    case "Plural": {
      const count = toFiniteNumber(args[0] ?? null);
      const singular = typeof args[1] === "string" ? args[1] : "";
      const plural = typeof args[2] === "string" ? args[2] : `${singular}s`;
      if (count === null) return null;
      const out = `${formatDeterministicNumber(count, 2, false)} ${Math.abs(count) === 1 ? singular : plural}`;
      if (!budget.charge(out.length)) return INDETERMINATE;
      return out;
    }
    case "Join": {
      const list = args[0];
      const sep = typeof args[1] === "string" ? args[1] : ", ";
      const field = typeof args[2] === "string" && args[2] !== "" ? args[2] : undefined;
      if (!Array.isArray(list)) return "";
      const parts: string[] = [];
      let totalLen = 0;
      for (const item of list) {
        const val = readFieldPath(item, field, budget);
        if (val === INDETERMINATE) return INDETERMINATE;
        if (val === null) continue;
        let s: string | null;
        if (Array.isArray(val) || isPlainObject(val)) {
          if (containsIndeterminate(val)) return INDETERMINATE;
          s = stringifyOpenUiContainer(val, budget);
          if (s === null) return INDETERMINATE;
        } else {
          s = toDisplayString(val);
        }
        if (s !== null) {
          const added = s.length + (parts.length > 0 ? sep.length : 0);
          totalLen += added;
          if (!budget.charge(added)) return INDETERMINATE;
          parts.push(s);
        }
      }
      if (totalLen > OPENUI_PROJECTOR_MAX_STRING_CHARS) return INDETERMINATE;
      return parts.join(sep);
    }
    case "Upper": {
      if (typeof args[0] !== "string") return null;
      if (args[0].length > OPENUI_PROJECTOR_MAX_STRING_CHARS) return INDETERMINATE;
      const out = args[0].toUpperCase();
      if (!budget.charge(Math.max(args[0].length, out.length))) return INDETERMINATE;
      return out;
    }
    case "Lower": {
      if (typeof args[0] !== "string") return null;
      if (args[0].length > OPENUI_PROJECTOR_MAX_STRING_CHARS) return INDETERMINATE;
      const out = args[0].toLowerCase();
      if (!budget.charge(Math.max(args[0].length, out.length))) return INDETERMINATE;
      return out;
    }
    case "Trim": {
      if (typeof args[0] !== "string") return null;
      if (args[0].length > OPENUI_PROJECTOR_MAX_STRING_CHARS) return INDETERMINATE;
      const out = args[0].trim();
      if (!budget.charge(Math.max(args[0].length, out.length))) return INDETERMINATE;
      return out;
    }
    case "Replace": {
      const src = typeof args[0] === "string" ? args[0] : null;
      const from = typeof args[1] === "string" ? args[1] : null;
      const to = typeof args[2] === "string" ? args[2] : "";
      if (src === null || from === null || from.length === 0) return src;
      // Compute exact literal replacement length and perform literal replacement (no JS `$&`/`$'` expansion),
      // matching Swift `OIUReplace` and enforcing the 64 KiB intermediate string budget strictly.
      let matches = 0;
      let pos = 0;
      while (pos <= src.length) {
        const hit = src.indexOf(from, pos);
        if (hit === -1) break;
        matches += 1;
        pos = hit + from.length;
        if (src.length + matches * Math.max(0, to.length - from.length) > OPENUI_PROJECTOR_MAX_STRING_CHARS) {
          return INDETERMINATE;
        }
      }
      const exactOutLen = src.length + matches * (to.length - from.length);
      if (exactOutLen > OPENUI_PROJECTOR_MAX_STRING_CHARS) return INDETERMINATE;
      if (!budget.charge(Math.max(src.length, exactOutLen))) return INDETERMINATE;
      return matches === 0 ? src : src.replaceAll(from, () => to);
    }
    case "Split": {
      // Exact port of locked Swift `OIUSplit` (TextFunctions.swift:171-189):
      // trims each part, drops empty parts, splits empty separator `""` by non-whitespace UTF-16 code units,
      // and propagates `INDETERMINATE` if item count exceeds `OPENUI_PROJECTOR_MAX_EACH_ITEMS`.
      const src = typeof args[0] === "string" ? args[0] : null;
      if (src === null) return [];
      const sep = args[1] === undefined || args[1] === null ? "," : typeof args[1] === "string" ? args[1] : null;
      if (sep === null) return INDETERMINATE;
      if (src.length > OPENUI_PROJECTOR_MAX_STRING_CHARS || !budget.charge(src.length)) return INDETERMINATE;

      const out: string[] = [];
      if (sep.length === 0) {
        // SF-2: Match upstream `TextFunctions.swift:171-189` (`OIUSplit` iterates individual UTF-16 code units,
        // skipping JS whitespace and decoding lone surrogate units `0xD800..0xDFFF` as U+FFFD).
        for (let i = 0; i < src.length; i++) {
          const code = src.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdfff) {
            if (out.length >= OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
            out.push("\uFFFD");
            continue;
          }
          const ch = String.fromCharCode(code);
          if (ch.trim().length === 0) continue;
          if (out.length >= OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
          out.push(ch);
        }
        return out;
      }

      let pos = 0;
      while (true) {
        const hit = src.indexOf(sep, pos);
        const rawPart = hit === -1 ? src.slice(pos) : src.slice(pos, hit);
        const trimmed = rawPart.trim();
        if (trimmed.length > 0) {
          if (out.length >= OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
          out.push(trimmed);
        }
        if (hit === -1) break;
        pos = hit + sep.length;
      }
      return out;
    }
    case "Slice": {
      const target = args[0];
      const start = toFiniteNumber(args[1] ?? 0) ?? 0;
      const end = args[2] !== undefined && args[2] !== null ? (toFiniteNumber(args[2]) ?? undefined) : undefined;
      if (Array.isArray(target)) return target.slice(start, end);
      if (typeof target === "string") {
        const out = target.slice(start, end);
        if (!budget.charge(out.length)) return INDETERMINATE;
        return out;
      }
      return null;
    }
    case "Range": {
      const start = toFiniteNumber(args[0] ?? null);
      const end = toFiniteNumber(args[1] ?? null);
      const step = args[2] === undefined || args[2] === null ? 1 : toFiniteNumber(args[2]);
      if (start === null || end === null || step === null || step === 0) return [];
      const rawCount = Math.ceil((end - start) / step);
      const count = Math.max(0, rawCount);
      // Semantic computation truncation MUST propagate INDETERMINATE so downstream `@Count`/branches never mis-evaluate.
      if (count > OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
      const whole = Number.isInteger(start) && Number.isInteger(step);
      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        const value = start + i * step;
        out.push(whole ? value : Number(value.toPrecision(12)));
      }
      return out;
    }
    case "Includes": {
      const container = args[0];
      const needle = args[1] ?? null;
      if (Array.isArray(container)) {
        // Match Swift `OIUIncludes` (`OIUFn.key` structural equality) and propagate nested container taint.
        if (containsIndeterminate(needle)) return INDETERMINATE;
        const needleKey = openUiStructuralKey(needle, budget);
        if (needleKey === null) return INDETERMINATE;
        let sawIndeterminate = false;
        for (const item of container) {
          if (containsIndeterminate(item)) {
            sawIndeterminate = true;
            continue;
          }
          const itemKey = openUiStructuralKey(item, budget);
          if (itemKey === null) return INDETERMINATE;
          if (itemKey === needleKey) return true;
        }
        return sawIndeterminate ? INDETERMINATE : false;
      }
      if (typeof container === "string") {
        const needleText = toDisplayString(needle);
        return needleText !== null ? container.includes(needleText) : false;
      }
      return false;
    }
    case "Concat": {
      // SF-3: Match upstream `ListFunctions.swift:38-45` (`OIUConcat(list, more)` — 2-arg signature only).
      const first = args[0];
      const second = args[1];
      if (!Array.isArray(first) || !Array.isArray(second)) return null;
      if (first.length + second.length > OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
      return [...first, ...second];
    }
    case "Flatten": {
      const list = args[0];
      if (!Array.isArray(list)) return [];
      const out: EvalVal[] = [];
      for (const item of list) {
        if (item === INDETERMINATE) return INDETERMINATE;
        if (Array.isArray(item)) {
          if (out.length + item.length > OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
          for (const sub of item) out.push(sub);
        } else {
          if (out.length >= OPENUI_PROJECTOR_MAX_EACH_ITEMS) return INDETERMINATE;
          out.push(item);
        }
      }
      return out;
    }
    case "Reverse": {
      const list = args[0];
      return Array.isArray(list) ? list.toReversed() : [];
    }
    case "Unique": {
      const list = args[0];
      const field = typeof args[1] === "string" && args[1] !== "" ? args[1] : undefined;
      if (!Array.isArray(list)) return [];
      // Match Swift `OIUUnique`: primitives deduplicate by `primitiveText` (`1` matches `"1"`),
      // containers deduplicate by structural key (`OIUFn.key`), and nested `INDETERMINATE` propagates.
      const seenPrimitives = new Set<string>();
      const seenContainers = new Set<string>();
      const out: EvalVal[] = [];
      for (const item of list) {
        const keyVal = readFieldPath(item, field, budget);
        if (containsIndeterminate(keyVal)) return INDETERMINATE;
        const prim = openUiPrimitiveText(keyVal);
        if (prim !== null) {
          if (!budget.charge(prim.length)) return INDETERMINATE;
          if (!seenPrimitives.has(prim)) {
            seenPrimitives.add(prim);
            out.push(item);
          }
          continue;
        }
        const k = openUiStructuralKey(keyVal, budget);
        if (k === null) return INDETERMINATE;
        if (!seenContainers.has(k)) {
          seenContainers.add(k);
          out.push(item);
        }
      }
      return out;
    }
    case "Filter": {
      const list = args[0];
      const field = typeof args[1] === "string" ? args[1] : "";
      const op = typeof args[2] === "string" ? args[2] : "==";
      const target = args[3] ?? null;
      if (!Array.isArray(list)) return [];
      if (containsIndeterminate(target)) return INDETERMINATE;
      // Match Swift `Builtins.swift:220-239`: empty `field` filters on the element itself.
      const out: EvalVal[] = [];
      for (const item of list) {
        const val = field === "" ? item : readFieldPath(item, field, budget);
        if (containsIndeterminate(val)) return INDETERMINATE;
        let keep = false;
        if (op === "==" || op === "===") {
          if (val === target) keep = true;
          else if (
            (typeof val === "number" || typeof val === "string") &&
            (typeof target === "number" || typeof target === "string")
          ) {
            const k1 = openUiStructuralKey(val, budget);
            const k2 = openUiStructuralKey(target, budget);
            if (k1 === null || k2 === null) return INDETERMINATE;
            keep = k1 === k2;
          }
        } else if (op === "!=" || op === "!==") {
          if (val === target) keep = false;
          else if (
            (typeof val === "number" || typeof val === "string") &&
            (typeof target === "number" || typeof target === "string")
          ) {
            const k1 = openUiStructuralKey(val, budget);
            const k2 = openUiStructuralKey(target, budget);
            if (k1 === null || k2 === null) return INDETERMINATE;
            keep = k1 !== k2;
          } else {
            keep = true;
          }
        } else if (op === ">") keep = (toFiniteNumber(val) ?? NaN) > (toFiniteNumber(target) ?? NaN);
        else if (op === ">=") keep = (toFiniteNumber(val) ?? NaN) >= (toFiniteNumber(target) ?? NaN);
        else if (op === "<") keep = (toFiniteNumber(val) ?? NaN) < (toFiniteNumber(target) ?? NaN);
        else if (op === "<=") keep = (toFiniteNumber(val) ?? NaN) <= (toFiniteNumber(target) ?? NaN);
        else if (op === "contains") {
          const hay = toDisplayString(val) ?? "";
          const needle = toDisplayString(target) ?? "";
          keep = hay.includes(needle);
        }
        if (keep) out.push(item);
      }
      return out;
    }
    case "Sort": {
      const list = args[0];
      const field = typeof args[1] === "string" && args[1] !== "" ? args[1] : undefined;
      const dir = typeof args[2] === "string" && args[2].toLowerCase() === "desc" ? -1 : 1;
      if (!Array.isArray(list)) return [];
      for (const item of list) {
        const keyVal = readFieldPath(item, field, budget);
        if (containsIndeterminate(keyVal)) return INDETERMINATE;
      }
      return [...list].toSorted((a, b) => {
        const va = readFieldPath(a, field);
        const vb = readFieldPath(b, field);
        const na = toFiniteNumber(va);
        const nb = toFiniteNumber(vb);
        if (na !== null && nb !== null) return (na - nb) * dir;
        const sa = toDisplayString(va) ?? "";
        const sb = toDisplayString(vb) ?? "";
        return sa < sb ? -dir : sa > sb ? dir : 0;
      });
    }
    case "Keys":
      return isPlainObject(args[0] ?? null) ? Object.keys(args[0] as Record<string, EvalVal>) : [];
    case "Values":
      return isPlainObject(args[0] ?? null) ? Object.values(args[0] as Record<string, EvalVal>) : [];
    default:
      // Unknown library/extension function (e.g. FormatDate, DaysBetween, Payment): mark indeterminate rather than
      // fabricating a bogus fallback or guessing locale-dependent formatting.
      return INDETERMINATE;
  }
}

// Locale resource consistency check for apps/client/locales/{zh-CN,en}.json.
// Verifies:
// 1. Valid JSON with no duplicate keys at any nesting level
// 2. Non-empty string leaf values (no empty/whitespace strings or arrays)
// 3. Key parity between zh-CN.json and en.json
// 4. Placeholder (%{param}) set parity across locales
// 5. All static t/tr/tp/trPlural key references in client source resolve to real keys
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const LOCALES_DIR = join(ROOT, "apps/client/locales");
const CLIENT_SRC = join(ROOT, "apps/client/src");
const CLIENT_APP = join(ROOT, "apps/client/App.tsx");
const LOCALE_FILES = ["zh-CN", "en"] as const;

interface DuplicateKey {
  path: string;
  line: number;
}

/** Lightweight recursive-descent JSON parser that reports duplicate object keys with line numbers. */
function findDuplicateJsonKeys(source: string): DuplicateKey[] {
  const duplicates: DuplicateKey[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  function skipWs() {
    while (i < len) {
      const ch = source.charCodeAt(i);
      if (ch === 10) {
        line++;
        i++;
      } else if (ch === 32 || ch === 9 || ch === 13) {
        i++;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (source[i] !== '"') throw new Error(`Expected '"' at line ${line}`);
    i++;
    let out = "";
    while (i < len) {
      const ch = source[i]!;
      if (ch === '"') {
        i++;
        return out;
      }
      if (ch === "\\") {
        i++;
        const esc = source[i++];
        if (esc === "u") {
          const hex = source.slice(i, i + 4);
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else out += esc ?? "";
      } else {
        if (ch === "\n") line++;
        out += ch;
        i++;
      }
    }
    throw new Error(`Unterminated string at line ${line}`);
  }

  function parseValue(prefix: string): void {
    skipWs();
    if (i >= len) return;
    const ch = source[i];
    if (ch === "{") {
      i++;
      const seen = new Set<string>();
      skipWs();
      if (source[i] === "}") {
        i++;
        return;
      }
      while (i < len) {
        skipWs();
        const keyLine = line;
        const key = parseString();
        const fullPath = prefix ? `${prefix}.${key}` : key;
        if (seen.has(key)) duplicates.push({ path: fullPath, line: keyLine });
        else seen.add(key);
        skipWs();
        if (source[i] !== ":") throw new Error(`Expected ':' after "${fullPath}" at line ${line}`);
        i++;
        parseValue(fullPath);
        skipWs();
        if (source[i] === ",") {
          i++;
          continue;
        }
        if (source[i] === "}") {
          i++;
          return;
        }
        throw new Error(`Expected ',' or '}' at line ${line}`);
      }
    } else if (ch === "[") {
      i++;
      skipWs();
      if (source[i] === "]") {
        i++;
        return;
      }
      let idx = 0;
      while (i < len) {
        parseValue(`${prefix}[${idx++}]`);
        skipWs();
        if (source[i] === ",") {
          i++;
          continue;
        }
        if (source[i] === "]") {
          i++;
          return;
        }
        throw new Error(`Expected ',' or ']' at line ${line}`);
      }
    } else if (ch === '"') {
      parseString();
    } else {
      while (i < len && !",}] \t\r\n".includes(source[i]!)) i++;
    }
  }

  parseValue("");
  return duplicates;
}

function flattenAndValidate(
  node: unknown,
  locale: string,
  prefix: string,
  out: Map<string, string>,
  errors: string[],
): void {
  if (typeof node === "string") {
    if (node.trim().length === 0) {
      errors.push(`[${locale}] empty translation value for key "${prefix}"`);
      return;
    }
    out.set(prefix, node);
    return;
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    errors.push(`[${locale}] invalid non-string/non-object value at "${prefix || "<root>"}"`);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    flattenAndValidate(value, locale, fullKey, out, errors);
  }
}

function extractPlaceholders(value: string): string[] {
  const names = new Set<string>();
  for (const match of value.matchAll(/%\{([A-Za-z0-9_]+)\}/g)) {
    names.add(match[1]!);
  }
  return [...names].toSorted();
}

function walkClientSourceFiles(dir: string, acc: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkClientSourceFiles(full, acc);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
      acc.push(full);
    }
  }
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");
}

function findStaticKeyReferences(files: readonly string[]): Array<{ file: string; line: number; key: string }> {
  const refs: Array<{ file: string; line: number; key: string }> = [];
  const singleArgRe = /\b(?:t|tr|deferredError)\(\s*(["'])([A-Za-z0-9_.-]+)\1/g;
  const pluralArgRe = /\b(?:tp|trPlural)\(\s*(["'])([A-Za-z0-9_.-]+)\1\s*,\s*(["'])([A-Za-z0-9_.-]+)\3/g;

  for (const file of files) {
    const cleaned = stripComments(readFileSync(file, "utf8"));
    const lineOf = (index: number) => cleaned.slice(0, index).split("\n").length;
    const rel = relative(ROOT, file);

    for (const match of cleaned.matchAll(singleArgRe)) {
      refs.push({ file: rel, line: lineOf(match.index), key: match[2]! });
    }
    for (const match of cleaned.matchAll(pluralArgRe)) {
      const line = lineOf(match.index);
      refs.push({ file: rel, line, key: match[2]! });
      refs.push({ file: rel, line, key: match[4]! });
    }
  }
  return refs;
}

const errors: string[] = [];
const maps = new Map<(typeof LOCALE_FILES)[number], Map<string, string>>();

for (const locale of LOCALE_FILES) {
  const filePath = join(LOCALES_DIR, `${locale}.json`);
  const raw = readFileSync(filePath, "utf8");
  for (const dup of findDuplicateJsonKeys(raw)) {
    errors.push(`[${locale}] duplicate JSON key "${dup.path}" at line ${dup.line}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    errors.push(`[${locale}] invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    continue;
  }
  const flat = new Map<string, string>();
  flattenAndValidate(parsed, locale, "", flat, errors);
  maps.set(locale, flat);
}

const zhMap = maps.get("zh-CN") ?? new Map<string, string>();
const enMap = maps.get("en") ?? new Map<string, string>();

let missingCount = 0;
for (const key of zhMap.keys()) {
  if (!enMap.has(key)) {
    missingCount++;
    errors.push(`[en] missing key "${key}" (present in zh-CN)`);
  }
}
for (const key of enMap.keys()) {
  if (!zhMap.has(key)) {
    missingCount++;
    errors.push(`[zh-CN] missing key "${key}" (present in en)`);
  }
}

for (const [key, zhValue] of zhMap) {
  const enValue = enMap.get(key);
  if (enValue === undefined) continue;
  const zhParams = extractPlaceholders(zhValue);
  const enParams = extractPlaceholders(enValue);
  if (zhParams.join(",") !== enParams.join(",")) {
    errors.push(`[placeholders] key "${key}" mismatch: zh-CN=[${zhParams.join(", ")}] vs en=[${enParams.join(", ")}]`);
  }
}

const sourceFiles = [CLIENT_APP];
walkClientSourceFiles(CLIENT_SRC, sourceFiles);
const refs = findStaticKeyReferences(sourceFiles);
const knownKeys = new Set([...zhMap.keys(), ...enMap.keys()]);

for (const ref of refs) {
  if (!knownKeys.has(ref.key)) {
    errors.push(`[ref] ${ref.file}:${ref.line} references unknown translation key "${ref.key}"`);
  }
}

if (errors.length > 0) {
  console.error(`Locale check failed with ${errors.length} error(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `Locale check passed: zh-CN=${zhMap.size} keys, en=${enMap.size} keys, missing=${missingCount}, static refs=${refs.length}`,
);

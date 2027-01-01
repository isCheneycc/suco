// Safe, cross-process locked, CAS-verified atomic updater for `~/.grok/trusted_folders.toml`.
// Preserves existing entries, indentation, inline comments, and extra keys; never touches Grok's own
// `trusted_folders.toml.lock`; refuses symlinks and corrupted/non-TOML-1.0.0 files.
import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeTrustFolderPath } from "../workspaceTrustPath.ts";

export class GrokTrustFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GrokTrustFileError";
  }
}

export interface GrokTrustedFolderEntry {
  path: string;
  trusted: boolean;
  decidedAt: number | null;
}

export interface GrantGrokFolderTrustOptions {
  home?: string;
  now?: () => number;
  /** Optional lock wait timeout override in ms (primarily for deterministic tests). */
  lockTimeoutMs?: number;
  /** Synchronous authorization/checkout guard invoked immediately before writing/renaming. */
  beforeWrite?: (resolvedTargetPath: string) => void;
}

interface ParsedFolderSection {
  headerLine: number;
  endLine: number;
  rawPath: string;
  normalizedPath: string;
  headerIndent: string;
  headerComment: string;
  trustedLine: number | null;
  trustedIndent: string;
  trustedComment: string;
  decidedAtLine: number | null;
  decidedAtIndent: string;
  decidedAtComment: string;
  trusted: boolean | undefined;
  decidedAt: number | null;
}

interface ParsedTrustDocument {
  lines: string[];
  eol: "\n" | "\r\n";
  sections: Map<string, ParsedFolderSection>;
  entries: Map<string, GrokTrustedFolderEntry>;
}

type TableOrigin = "header" | "super" | "dotted";

type NamespaceNode =
  | { kind: "scalar" }
  | { kind: "table"; origin: TableOrigin; inline: boolean; children: Map<string, NamespaceNode> };

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const MAX_CAS_ATTEMPTS = 3;

const fileLocks = new Map<string, Promise<void>>();

async function withInProcessLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => gate);
  fileLocks.set(key, tail);
  await prev;
  try {
    return await work();
  } finally {
    release();
    if (fileLocks.get(key) === tail) {
      fileLocks.delete(key);
    }
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

interface AcquiredLockFile {
  lockPath: string;
  token: string;
  dev: number;
  ino: number;
}

function isStaleLockContent(raw: string, mtimeMs: number, nowMs: number): boolean {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
    const pid = typeof parsed.pid === "number" ? parsed.pid : -1;
    const token = typeof parsed.token === "string" ? parsed.token : "";
    if (Number.isInteger(pid) && pid > 0 && token.length > 0) {
      // A live holder process must NEVER be evicted by lock age alone (e.g. across sleep or slow I/O).
      return !isProcessAlive(pid);
    }
  } catch {
    // Fall through to malformed/incomplete lock grace check.
  }
  return nowMs - mtimeMs > LOCK_STALE_MS;
}

async function publishLockFile(lockPath: string, token: string, nowMs: number): Promise<AcquiredLockFile | null> {
  const payload = JSON.stringify({ pid: process.pid, createdAt: nowMs, token });
  const stagePath = `${lockPath}.stage.${process.pid}.${randomBytes(6).toString("hex")}`;
  let stageCreated = false;
  try {
    const handle = await open(stagePath, "wx", 0o600);
    stageCreated = true;
    try {
      await handle.writeFile(payload, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const stagedInfo = await lstat(stagePath);
    try {
      await link(stagePath, lockPath);
      return { lockPath, token, dev: stagedInfo.dev, ino: stagedInfo.ino };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") return null;
      if (code !== "EXDEV" && code !== "ENOSYS" && code !== "EPERM") throw err;
    }
  } finally {
    if (stageCreated) {
      await unlink(stagePath).catch(() => {});
    }
  }

  // Fallback for filesystems without hard-link support.
  try {
    const handle = await open(lockPath, "wx", 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const info = await lstat(lockPath);
    return { lockPath, token, dev: info.dev, ino: info.ino };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return null;
    throw err;
  }
}

async function isOwnedLockActive(lock: AcquiredLockFile): Promise<boolean> {
  try {
    const info = await lstat(lock.lockPath);
    if (info.isSymbolicLink() || !info.isFile() || info.dev !== lock.dev || info.ino !== lock.ino) return false;
    const parsed = JSON.parse(await readFile(lock.lockPath, "utf8")) as { token?: unknown };
    return parsed.token === lock.token;
  } catch {
    return false;
  }
}

async function releaseOwnedLock(lock: AcquiredLockFile): Promise<void> {
  if (!(await isOwnedLockActive(lock))) return;
  await unlink(lock.lockPath).catch(() => {});
}

async function assertOwnedLockHeld(lock: AcquiredLockFile): Promise<void> {
  if (!(await isOwnedLockActive(lock))) {
    throw new GrokTrustFileError("Lost Suco trusted_folders lock before commit");
  }
}

async function tryCleanStaleCrossProcessLock(grokDir: string, lockPath: string): Promise<void> {
  let info;
  try {
    info = await lstat(lockPath);
  } catch {
    return;
  }
  if (info.isSymbolicLink() || !info.isFile()) return;
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch {
    return;
  }
  const nowMs = Date.now();
  if (!isStaleLockContent(raw, info.mtimeMs, nowMs)) return;

  // Serialize stale-lock cleanup across concurrent waiters so two cleaners cannot race and remove a newly acquired lock.
  const reclaimPath = join(grokDir, ".trusted_folders.toml.suco.reclaim");
  const reclaimToken = `${process.pid}:${nowMs}:${randomBytes(8).toString("hex")}`;
  let reclaimLock = await publishLockFile(reclaimPath, reclaimToken, nowMs);
  if (!reclaimLock) {
    // Only clean an abandoned reclaim guard when its holder is dead (or corrupt & stale).
    try {
      const rInfo = await lstat(reclaimPath);
      if (!rInfo.isSymbolicLink() && rInfo.isFile()) {
        const rRaw = await readFile(reclaimPath, "utf8");
        if (isStaleLockContent(rRaw, rInfo.mtimeMs, Date.now())) {
          const rCheck = await lstat(reclaimPath);
          if (rCheck.dev === rInfo.dev && rCheck.ino === rInfo.ino) {
            await unlink(reclaimPath).catch(() => {});
            reclaimLock = await publishLockFile(reclaimPath, reclaimToken, Date.now());
          }
        }
      }
    } catch {
      // Another cleaner already finished.
    }
    if (!reclaimLock) return;
  }

  try {
    const current = await lstat(lockPath);
    if (current.isSymbolicLink() || !current.isFile()) return;
    if (current.dev !== info.dev || current.ino !== info.ino) return;
    const currentRaw = await readFile(lockPath, "utf8");
    if (!isStaleLockContent(currentRaw, current.mtimeMs, Date.now())) return;
    await unlink(lockPath);
  } catch {
    // Already cleaned or replaced.
  } finally {
    await releaseOwnedLock(reclaimLock);
  }
}

async function withCrossProcessLock<T>(
  grokDir: string,
  lockTimeoutMs: number,
  work: (assertLockHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  await mkdir(grokDir, { recursive: true });
  // Dedicated Suco lock file: NEVER touch, truncate, or delete Grok's own `trusted_folders.toml.lock`.
  const lockPath = join(grokDir, ".trusted_folders.toml.suco.lock");
  const token = `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + lockTimeoutMs;
  let acquired: AcquiredLockFile | null = null;

  for (let attempt = 0; ; attempt++) {
    acquired = await publishLockFile(lockPath, token, Date.now());
    if (acquired) break;
    await tryCleanStaleCrossProcessLock(grokDir, lockPath);
    if (Date.now() >= deadline) {
      throw new GrokTrustFileError("Timed out waiting for Suco trusted_folders lock");
    }
    const delayMs = Math.min(40, 8 + attempt * 4 + (randomBytes(1)[0]! % 8));
    await new Promise<void>((r) => {
      setTimeout(r, delayMs);
    });
  }

  try {
    return await work(() => assertOwnedLockHeld(acquired));
  } finally {
    await releaseOwnedLock(acquired);
  }
}

/** Encodes a TOML 1.0 basic string (`"..."`), escaping backslashes, quotes, and control characters. */
export function encodeTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default:
        if (code < 0x20 || code === 0x7f) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
    }
  }
  return `${out}"`;
}

function skipWs(line: string, pos: number): number {
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) pos++;
  return pos;
}

function parseBasicString(line: string, start: number, lineNo: number): { value: string; next: number } {
  if (line.startsWith('"""', start)) {
    throw new GrokTrustFileError(`Unsupported multiline basic string at line ${lineNo}`);
  }
  let pos = start + 1;
  let out = "";
  while (pos < line.length) {
    const ch = line[pos]!;
    const code = line.charCodeAt(pos);
    if (ch === '"') return { value: out, next: pos + 1 };
    if (code < 0x20 && ch !== "\t") {
      throw new GrokTrustFileError(`Unescaped control character in TOML string at line ${lineNo}`);
    }
    if (code === 0x7f) {
      throw new GrokTrustFileError(`Control character DEL in TOML string at line ${lineNo}`);
    }
    if (ch === "\\") {
      pos++;
      if (pos >= line.length) {
        throw new GrokTrustFileError(`Unterminated escape sequence in TOML string at line ${lineNo}`);
      }
      const esc = line[pos]!;
      switch (esc) {
        case '"':
          out += '"';
          pos++;
          break;
        case "\\":
          out += "\\";
          pos++;
          break;
        case "b":
          out += "\b";
          pos++;
          break;
        case "t":
          out += "\t";
          pos++;
          break;
        case "n":
          out += "\n";
          pos++;
          break;
        case "f":
          out += "\f";
          pos++;
          break;
        case "r":
          out += "\r";
          pos++;
          break;
        case "u": {
          const hex = line.slice(pos + 1, pos + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new GrokTrustFileError(`Invalid \\u escape in TOML string at line ${lineNo}`);
          }
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) {
            throw new GrokTrustFileError(`Invalid surrogate \\u escape in TOML string at line ${lineNo}`);
          }
          out += String.fromCodePoint(cp);
          pos += 5;
          break;
        }
        case "U": {
          const hex = line.slice(pos + 1, pos + 9);
          if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
            throw new GrokTrustFileError(`Invalid \\U escape in TOML string at line ${lineNo}`);
          }
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
            throw new GrokTrustFileError(`Invalid Unicode scalar \\U escape in TOML string at line ${lineNo}`);
          }
          out += String.fromCodePoint(cp);
          pos += 9;
          break;
        }
        default:
          throw new GrokTrustFileError(`Unknown TOML escape \\${esc} at line ${lineNo}`);
      }
      continue;
    }
    out += ch;
    pos++;
  }
  throw new GrokTrustFileError(`Unterminated TOML basic string at line ${lineNo}`);
}

function parseLiteralString(line: string, start: number, lineNo: number): { value: string; next: number } {
  if (line.startsWith("'''", start)) {
    throw new GrokTrustFileError(`Unsupported multiline literal string at line ${lineNo}`);
  }
  let pos = start + 1;
  while (pos < line.length) {
    const ch = line[pos]!;
    const code = line.charCodeAt(pos);
    if (ch === "'") return { value: line.slice(start + 1, pos), next: pos + 1 };
    if ((code < 0x20 && ch !== "\t") || code === 0x7f) {
      throw new GrokTrustFileError(`Invalid control character in TOML literal string at line ${lineNo}`);
    }
    pos++;
  }
  throw new GrokTrustFileError(`Unterminated TOML literal string at line ${lineNo}`);
}

function parseKeySegment(line: string, start: number, lineNo: number): { key: string; next: number } {
  const ch = line[start];
  if (ch === '"') {
    const parsed = parseBasicString(line, start, lineNo);
    return { key: parsed.value, next: parsed.next };
  }
  if (ch === "'") {
    const parsed = parseLiteralString(line, start, lineNo);
    return { key: parsed.value, next: parsed.next };
  }
  let pos = start;
  while (pos < line.length && /[A-Za-z0-9_-]/.test(line[pos]!)) pos++;
  if (pos === start) {
    throw new GrokTrustFileError(`Expected TOML key at line ${lineNo}`);
  }
  return { key: line.slice(start, pos), next: pos };
}

function parseDottedKey(
  line: string,
  start: number,
  lineNo: number,
  terminators: readonly string[],
): { segments: string[]; next: number } {
  const segments: string[] = [];
  let pos = skipWs(line, start);
  for (;;) {
    const seg = parseKeySegment(line, pos, lineNo);
    segments.push(seg.key);
    pos = skipWs(line, seg.next);
    if (line[pos] === ".") {
      pos = skipWs(line, pos + 1);
      continue;
    }
    if (pos < line.length && terminators.includes(line[pos]!)) {
      return { segments, next: pos };
    }
    throw new GrokTrustFileError(`Malformed TOML key at line ${lineNo}`);
  }
}

function defineNamespaceTable(
  root: Extract<NamespaceNode, { kind: "table" }>,
  segments: readonly string[],
  lineNo: number,
): Extract<NamespaceNode, { kind: "table" }> {
  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const existing = cursor.children.get(seg);
    if (!existing) {
      const created: Extract<NamespaceNode, { kind: "table" }> = {
        kind: "table",
        origin: isLast ? "header" : "super",
        inline: false,
        children: new Map(),
      };
      cursor.children.set(seg, created);
      cursor = created;
      continue;
    }
    if (existing.kind !== "table" || existing.inline) {
      throw new GrokTrustFileError(
        `TOML table header conflicts with existing key ${JSON.stringify(seg)} at line ${lineNo}`,
      );
    }
    if (isLast) {
      // TOML 1.0.0: only implicit super-tables (created as parents of earlier `[a.b]` headers) may later be
      // declared with `[a]`; explicit headers and tables created via dotted keys (`a.b = 1`) cannot be reopened.
      if (existing.origin !== "super") {
        throw new GrokTrustFileError(`Duplicate or redefined TOML table header at line ${lineNo}`);
      }
      existing.origin = "header";
    }
    cursor = existing;
  }
  return cursor;
}

function defineNamespaceValue(
  table: Extract<NamespaceNode, { kind: "table" }>,
  segments: readonly string[],
  isInlineTable: boolean,
  lineNo: number,
): void {
  let cursor = table;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const existing = cursor.children.get(seg);
    if (!existing) {
      const created: Extract<NamespaceNode, { kind: "table" }> = {
        kind: "table",
        origin: "dotted",
        inline: false,
        children: new Map(),
      };
      cursor.children.set(seg, created);
      cursor = created;
      continue;
    }
    // TOML 1.0.0: dotted keys cannot extend an inline table or a table already explicitly declared via `[table]`.
    if (existing.kind !== "table" || existing.inline || existing.origin === "header") {
      throw new GrokTrustFileError(
        `TOML dotted key conflicts with existing table or value ${JSON.stringify(seg)} at line ${lineNo}`,
      );
    }
    // Once extended by dotted keys, an implicit super-table cannot later be declared via `[table]` header.
    existing.origin = "dotted";
    cursor = existing;
  }
  const leaf = segments.at(-1)!;
  if (cursor.children.has(leaf)) {
    throw new GrokTrustFileError(
      `Duplicate or conflicting TOML key ${JSON.stringify(segments.join("."))} at line ${lineNo}`,
    );
  }
  cursor.children.set(
    leaf,
    isInlineTable ? { kind: "table", origin: "header", inline: true, children: new Map() } : { kind: "scalar" },
  );
}

// Strict TOML 1.0.0 scalar patterns (forbids leading zeros on decimal integers/floats such as `01` or `01.5`).
const TOML_DEC_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_UNSIGNED_DEC_INT_RE = /^(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_RADIX_INT_RE = /^(?:0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/;
const TOML_FLOAT_RE =
  /^[+-]?(?:(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)|inf|nan)$/;
const TOML_DATE_PART_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOML_TIME_PART_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const TOML_DATETIME_PARTS_RE =
  /^(?:(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))?)?|(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?)$/;

function daysInCalendarMonth(year: number, month: number): number {
  switch (month) {
    case 2: {
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      return leap ? 29 : 28;
    }
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function isValidTomlDateTime(token: string): boolean {
  const m = TOML_DATETIME_PARTS_RE.exec(token);
  if (!m) return false;
  if (m[1] !== undefined) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > daysInCalendarMonth(year, month)) return false;
    if (m[4] !== undefined) {
      const hour = Number(m[4]);
      const minute = Number(m[5]);
      const second = Number(m[6]);
      if (hour > 23 || minute > 59 || second > 59) return false;
    }
    if (m[8] !== undefined) {
      const offHour = Number(m[8]);
      const offMinute = Number(m[9]);
      if (offHour > 23 || offMinute > 59) return false;
    }
    return true;
  }
  const hour = Number(m[10]);
  const minute = Number(m[11]);
  const second = Number(m[12]);
  return hour <= 23 && minute <= 59 && second <= 59;
}

function assertValidTomlComment(comment: string, lineNo: number): void {
  for (let i = 0; i < comment.length; i++) {
    const code = comment.charCodeAt(i);
    // TOML 1.0.0 comment ABNF allows HTAB (0x09), 0x20-0x7E, and non-ASCII; forbids 0x00-0x08, 0x0A-0x1F, 0x7F.
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      throw new GrokTrustFileError(`Invalid control character in TOML comment at line ${lineNo}`);
    }
  }
}

interface ParsedTomlValue {
  kind: "boolean" | "integer" | "float" | "string" | "datetime" | "array" | "inline_table";
  raw: string;
  next: number;
}

function parseSingleLineValue(line: string, start: number, lineNo: number, depth = 0): ParsedTomlValue {
  if (depth > 32) {
    throw new GrokTrustFileError(`Excessively nested TOML value at line ${lineNo}`);
  }
  const pos = skipWs(line, start);
  if (pos >= line.length || line[pos] === "#") {
    throw new GrokTrustFileError(`Missing TOML value at line ${lineNo}`);
  }
  const ch = line[pos]!;
  if (ch === '"') {
    const parsed = parseBasicString(line, pos, lineNo);
    return { kind: "string", raw: line.slice(pos, parsed.next), next: parsed.next };
  }
  if (ch === "'") {
    const parsed = parseLiteralString(line, pos, lineNo);
    return { kind: "string", raw: line.slice(pos, parsed.next), next: parsed.next };
  }
  if (ch === "[") {
    let cursor = skipWs(line, pos + 1);
    if (line[cursor] === "]") {
      return { kind: "array", raw: line.slice(pos, cursor + 1), next: cursor + 1 };
    }
    for (;;) {
      const elem = parseSingleLineValue(line, cursor, lineNo, depth + 1);
      cursor = skipWs(line, elem.next);
      if (line[cursor] === ",") {
        cursor = skipWs(line, cursor + 1);
        if (line[cursor] === "]") {
          return { kind: "array", raw: line.slice(pos, cursor + 1), next: cursor + 1 };
        }
        continue;
      }
      if (line[cursor] === "]") {
        return { kind: "array", raw: line.slice(pos, cursor + 1), next: cursor + 1 };
      }
      throw new GrokTrustFileError(`Malformed TOML array at line ${lineNo}`);
    }
  }
  if (ch === "{") {
    let cursor = skipWs(line, pos + 1);
    if (line[cursor] === "}") {
      return { kind: "inline_table", raw: line.slice(pos, cursor + 1), next: cursor + 1 };
    }
    const inlineRoot: Extract<NamespaceNode, { kind: "table" }> = {
      kind: "table",
      origin: "header",
      inline: true,
      children: new Map(),
    };
    for (;;) {
      const parsedKey = parseDottedKey(line, cursor, lineNo, ["="]);
      const parsedVal = parseSingleLineValue(line, parsedKey.next + 1, lineNo, depth + 1);
      defineNamespaceValue(inlineRoot, parsedKey.segments, parsedVal.kind === "inline_table", lineNo);
      cursor = skipWs(line, parsedVal.next);
      if (line[cursor] === ",") {
        cursor = skipWs(line, cursor + 1);
        if (line[cursor] === "}") {
          throw new GrokTrustFileError(`Trailing comma is not allowed in TOML inline table at line ${lineNo}`);
        }
        continue;
      }
      if (line[cursor] === "}") {
        return { kind: "inline_table", raw: line.slice(pos, cursor + 1), next: cursor + 1 };
      }
      throw new GrokTrustFileError(`Malformed TOML inline table at line ${lineNo}`);
    }
  }

  // Scalar token (handle space-separated RFC 3339 date + time such as `2027-01-01 12:00:00Z`).
  let end = pos;
  while (
    end < line.length &&
    line[end] !== " " &&
    line[end] !== "\t" &&
    line[end] !== "#" &&
    line[end] !== "," &&
    line[end] !== "]" &&
    line[end] !== "}"
  ) {
    end++;
  }
  let token = line.slice(pos, end);
  if (TOML_DATE_PART_RE.test(token) && line[end] === " ") {
    let timeEnd = end + 1;
    while (
      timeEnd < line.length &&
      line[timeEnd] !== " " &&
      line[timeEnd] !== "\t" &&
      line[timeEnd] !== "#" &&
      line[timeEnd] !== "," &&
      line[timeEnd] !== "]" &&
      line[timeEnd] !== "}"
    ) {
      timeEnd++;
    }
    const candidate = line.slice(pos, timeEnd);
    const timePart = line.slice(end + 1, timeEnd);
    if (TOML_TIME_PART_RE.test(timePart.replace(/(?:[Zz]|[+-]\d{2}:\d{2})$/, "")) && isValidTomlDateTime(candidate)) {
      token = candidate;
      end = timeEnd;
    }
  }

  if (token === "true" || token === "false") {
    return { kind: "boolean", raw: token, next: end };
  }
  if (TOML_DEC_INT_RE.test(token) || TOML_RADIX_INT_RE.test(token)) {
    return { kind: "integer", raw: token, next: end };
  }
  if (TOML_FLOAT_RE.test(token)) {
    return { kind: "float", raw: token, next: end };
  }
  if (isValidTomlDateTime(token)) {
    return { kind: "datetime", raw: token, next: end };
  }
  throw new GrokTrustFileError(`Invalid TOML value ${JSON.stringify(token)} at line ${lineNo}`);
}

function assertTrailingCommentOrEmpty(line: string, pos: number, lineNo: number): string {
  const after = skipWs(line, pos);
  if (after >= line.length) return "";
  if (line[after] === "#") {
    assertValidTomlComment(line.slice(after), lineNo);
    return line.slice(pos);
  }
  throw new GrokTrustFileError(`Unexpected trailing content in TOML at line ${lineNo}`);
}

function parseTrustedFoldersDocument(content: string): ParsedTrustDocument {
  if (content.includes("\0")) {
    throw new GrokTrustFileError("Refusing to parse trusted_folders.toml containing NUL bytes");
  }
  const eol: "\n" | "\r\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = content === "" ? [] : content.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();

  const rootNamespace: Extract<NamespaceNode, { kind: "table" }> = {
    kind: "table",
    origin: "header",
    inline: false,
    children: new Map(),
  };
  let currentNamespace: Extract<NamespaceNode, { kind: "table" }> = rootNamespace;
  const sections = new Map<string, ParsedFolderSection>();
  let currentFolder: ParsedFolderSection | null = null;

  const finalizeCurrent = (endLine: number) => {
    if (currentFolder) {
      if (currentFolder.trusted === undefined) {
        throw new GrokTrustFileError(
          `Incomplete [folders.${encodeTomlBasicString(currentFolder.rawPath)}] entry missing 'trusted'`,
        );
      }
      currentFolder.endLine = endLine;
    }
    currentFolder = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const line = rawLines[i]!;
    const start = skipWs(line, 0);
    if (start >= line.length) continue;
    if (line[start] === "#") {
      assertValidTomlComment(line.slice(start), lineNo);
      continue;
    }
    const indent = line.slice(0, start);

    if (line[start] === "[") {
      if (line.startsWith("[[", start)) {
        throw new GrokTrustFileError(`Unsupported TOML array-of-tables header at line ${lineNo}`);
      }
      finalizeCurrent(i);
      const parsedHeader = parseDottedKey(line, start + 1, lineNo, ["]"]);
      const comment = assertTrailingCommentOrEmpty(line, parsedHeader.next + 1, lineNo);
      const segments = parsedHeader.segments;

      if (segments.length === 1 && segments[0] === "folders") {
        throw new GrokTrustFileError(
          `Unsupported bare [folders] table at line ${lineNo}; refusing to overwrite trusted_folders.toml`,
        );
      }

      currentNamespace = defineNamespaceTable(rootNamespace, segments, lineNo);

      if (segments.length === 2 && segments[0] === "folders") {
        const rawPath = segments[1]!;
        if (rawPath.length === 0 || rawPath.includes("\0")) {
          throw new GrokTrustFileError(`Invalid folder path in [folders] header at line ${lineNo}`);
        }
        const normalizedPath = normalizeTrustFolderPath(rawPath);
        if (sections.has(normalizedPath)) {
          throw new GrokTrustFileError(
            `Duplicate [folders] entry for ${JSON.stringify(normalizedPath)} at line ${lineNo}`,
          );
        }
        currentFolder = {
          headerLine: i,
          endLine: rawLines.length,
          rawPath,
          normalizedPath,
          headerIndent: indent,
          headerComment: comment,
          trustedLine: null,
          trustedIndent: "",
          trustedComment: "",
          decidedAtLine: null,
          decidedAtIndent: "",
          decidedAtComment: "",
          trusted: undefined,
          decidedAt: null,
        };
        sections.set(normalizedPath, currentFolder);
      }
      continue;
    }

    const parsedKey = parseDottedKey(line, start, lineNo, ["="]);
    const parsedValue = parseSingleLineValue(line, parsedKey.next + 1, lineNo);
    const comment = assertTrailingCommentOrEmpty(line, parsedValue.next, lineNo);

    if (currentNamespace === rootNamespace && parsedKey.segments[0] === "folders") {
      throw new GrokTrustFileError(`Unsupported root-level 'folders' assignment at line ${lineNo}`);
    }

    defineNamespaceValue(currentNamespace, parsedKey.segments, parsedValue.kind === "inline_table", lineNo);

    if (currentFolder) {
      if (parsedKey.segments.length === 1 && parsedKey.segments[0] === "trusted") {
        if (parsedValue.kind !== "boolean") {
          throw new GrokTrustFileError(`Invalid boolean value for 'trusted' at line ${lineNo}`);
        }
        currentFolder.trusted = parsedValue.raw === "true";
        currentFolder.trustedLine = i;
        currentFolder.trustedIndent = indent;
        currentFolder.trustedComment = comment;
      } else if (parsedKey.segments.length === 1 && parsedKey.segments[0] === "decided_at") {
        if (parsedValue.kind !== "integer" || !TOML_UNSIGNED_DEC_INT_RE.test(parsedValue.raw)) {
          throw new GrokTrustFileError(`Invalid integer value for 'decided_at' at line ${lineNo}`);
        }
        const n = Number(parsedValue.raw.replaceAll("_", ""));
        if (!Number.isSafeInteger(n)) {
          throw new GrokTrustFileError(`Out-of-range integer for 'decided_at' at line ${lineNo}`);
        }
        currentFolder.decidedAt = n;
        currentFolder.decidedAtLine = i;
        currentFolder.decidedAtIndent = indent;
        currentFolder.decidedAtComment = comment;
      }
    }
  }
  finalizeCurrent(rawLines.length);

  const entries = new Map<string, GrokTrustedFolderEntry>();
  for (const [normalizedPath, section] of sections) {
    entries.set(normalizedPath, {
      path: normalizedPath,
      trusted: section.trusted === true,
      decidedAt: section.decidedAt,
    });
  }
  return { lines: rawLines, eol, sections, entries };
}

/**
 * Parses a `~/.grok/trusted_folders.toml` document into normalized-path -> entry mappings.
 * Throws `GrokTrustFileError` on corrupted, non-TOML-1.0.0, duplicate, or conflicting structures.
 */
export function parseGrokTrustedFolders(content: string): Map<string, GrokTrustedFolderEntry> {
  return parseTrustedFoldersDocument(content).entries;
}

function validateTargetPath(targetPath: string): string {
  if (typeof targetPath !== "string" || targetPath.length === 0) {
    throw new GrokTrustFileError("Target folder path must be non-empty");
  }
  if (/[\0\r\n]/.test(targetPath)) {
    throw new GrokTrustFileError("Target folder path contains invalid control characters");
  }
  return targetPath;
}

type TargetFileSnapshot = { exists: false } | { exists: true; dev: number; ino: number; size: number; mtimeMs: number };

async function snapshotTargetFile(filePath: string): Promise<TargetFileSnapshot> {
  let info;
  try {
    info = await lstat(filePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false };
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new GrokTrustFileError("Refusing to overwrite symlink trusted_folders.toml");
  }
  if (!info.isFile()) {
    throw new GrokTrustFileError("Refusing to overwrite non-regular trusted_folders.toml");
  }
  return { exists: true, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs };
}

function sameSnapshot(a: TargetFileSnapshot, b: TargetFileSnapshot): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists || !b.exists) return true;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Grants trust for `targetPath` in `<home>/.grok/trusted_folders.toml`:
 * - Verifies `targetPath` exists and is a real directory (no fallback to raw unverified strings).
 * - Serializes writes in-process AND across processes via `.trusted_folders.toml.suco.lock` (never touches
 *   Grok's own `trusted_folders.toml.lock`).
 * - Refuses symlinks and corrupted / non-TOML-1.0.0 files.
 * - Preserves all other `[folders."..."]` entries, extra keys, leading indentation, and inline comments.
 * - Detects concurrent external writers via CAS metadata/hash check and retries merge before atomic `rename`.
 */
export async function grantGrokFolderTrust(
  targetPath: string,
  options: GrantGrokFolderTrustOptions = {},
): Promise<string> {
  const checkedInput = validateTargetPath(targetPath);
  const info = await stat(checkedInput);
  if (!info.isDirectory()) {
    throw new GrokTrustFileError("Target folder path is not a directory");
  }
  const canonicalPath = normalizeTrustFolderPath(await realpath(checkedInput));

  const home = options.home ?? homedir();
  const grokDir = join(home, ".grok");
  const filePath = join(grokDir, "trusted_folders.toml");
  const lockKey = resolve(filePath);

  const lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;

  return withInProcessLock(lockKey, () =>
    withCrossProcessLock(grokDir, lockTimeoutMs, async (assertLockHeld) => {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        await assertLockHeld();
        const beforeSnap = await snapshotTargetFile(filePath);
        let rawBuf: Buffer;
        if (beforeSnap.exists) {
          try {
            rawBuf = await readFile(filePath);
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
            throw err;
          }
        } else {
          rawBuf = Buffer.alloc(0);
        }
        const beforeHash = sha256Hex(rawBuf);

        let existingText = "";
        if (rawBuf.length > 0) {
          if (rawBuf.includes(0)) {
            throw new GrokTrustFileError("Refusing to overwrite trusted_folders.toml containing NUL bytes");
          }
          try {
            existingText = new TextDecoder("utf-8", { fatal: true }).decode(rawBuf);
          } catch (decodeErr) {
            throw new GrokTrustFileError("Refusing to overwrite trusted_folders.toml with invalid UTF-8", {
              cause: decodeErr,
            });
          }
        }

        const doc = parseTrustedFoldersDocument(existingText);
        const nowMs = (options.now ?? Date.now)();
        const decidedAt = Math.max(0, Math.floor(nowMs / 1000));
        const nextLines = [...doc.lines];
        const encodedHeader = `[folders.${encodeTomlBasicString(canonicalPath)}]`;
        const existing = doc.sections.get(canonicalPath);

        if (existing) {
          if (existing.rawPath !== canonicalPath) {
            nextLines[existing.headerLine] = `${existing.headerIndent}${encodedHeader}${existing.headerComment}`;
          }
          const trustedLineIdx = existing.trustedLine;
          if (trustedLineIdx !== null) {
            nextLines[trustedLineIdx] = `${existing.trustedIndent}trusted = true${existing.trustedComment}`;
          }
          if (existing.decidedAtLine !== null) {
            nextLines[existing.decidedAtLine] =
              `${existing.decidedAtIndent}decided_at = ${decidedAt}${existing.decidedAtComment}`;
          } else {
            const insertAt = trustedLineIdx !== null ? trustedLineIdx + 1 : existing.headerLine + 1;
            nextLines.splice(insertAt, 0, `${existing.trustedIndent}decided_at = ${decidedAt}`);
          }
        } else {
          const hasContent = nextLines.some((l) => l.trim() !== "");
          if (hasContent && nextLines.at(-1)?.trim() !== "") {
            nextLines.push("");
          }
          nextLines.push(encodedHeader, "trusted = true", `decided_at = ${decidedAt}`);
        }

        const nextContent = `${nextLines.join(doc.eol)}${doc.eol}`;
        const verified = parseGrokTrustedFolders(nextContent);
        if (verified.get(canonicalPath)?.trusted !== true) {
          throw new GrokTrustFileError("Internal serialization check failed for trusted_folders.toml");
        }

        // Invoke authorization / checkout guard right before staging the temp file.
        await assertLockHeld();
        options.beforeWrite?.(canonicalPath);

        const tmpPath = join(
          dirname(filePath),
          `.trusted_folders.toml.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
        );
        let renamed = false;
        try {
          const handle = await open(tmpPath, "wx", 0o600);
          try {
            await handle.writeFile(nextContent, "utf8");
            await handle.chmod(0o600);
            await handle.sync();
          } finally {
            await handle.close();
          }

          // Re-verify lock ownership AND CAS target state right before atomic rename.
          await assertLockHeld();
          const preRenameSnap = await snapshotTargetFile(filePath);
          let changedExternally = !sameSnapshot(beforeSnap, preRenameSnap);
          if (!changedExternally && preRenameSnap.exists) {
            try {
              const currentBuf = await readFile(filePath);
              if (sha256Hex(currentBuf) !== beforeHash) changedExternally = true;
            } catch {
              changedExternally = true;
            }
          }
          if (changedExternally) continue;

          // Final lock ownership + authorization guard immediately before atomic rename.
          options.beforeWrite?.(canonicalPath);
          await assertLockHeld();
          await rename(tmpPath, filePath);
          renamed = true;
          return canonicalPath;
        } finally {
          if (!renamed) {
            await unlink(tmpPath).catch(() => {});
          }
        }
      }

      throw new GrokTrustFileError("trusted_folders.toml changed concurrently during update; please retry");
    }),
  );
}

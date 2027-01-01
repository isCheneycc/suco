// Shared Git HEAD and stage-0 index state formatting and bounded batch lookup for repo-relative paths.
// Both turn capture (write side) and `git.changes` / `git.fileChange` (read side) share this module so
// formatting (`"absent"` or `"<mode>:<oid>"`), validation, unborn-vs-error detection, and argv limits stay unified.
import { projectRelativePath } from "@suco/protocol";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";
import { gitCommand, type GitCheckout } from "./checkout.ts";
import { gitEnvironment } from "./environment.ts";

export const HEAD_STATE_ABSENT = "absent";

const GIT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 32 * 1024 * 1024;
const MAX_PATHS_PER_BATCH = 200;
/** Well below macOS ARG_MAX (1 MiB) after reserving space for envp and wrapper args. */
const MAX_BATCH_BYTES = 64 * 1024;
const GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;
const VALID_MODES = new Set(["100644", "100755", "120000", "160000"]);

const isValidGitOid = (oid: string): boolean => GIT_OID.test(oid) && !ZERO_OID.test(oid);

/**
 * Formats a Git mode + full OID pair (porcelain v2 `mH`/`hH` or `mI`/`hI`, `ls-tree`, `ls-files --stage`) into
 * `"absent"` or `"<mode>:<oid>"`. Returns `undefined` for malformed, abbreviated, or inconsistent pairs.
 */
export function tryFormatGitState(mode: string | undefined, oid: string | undefined): string | undefined {
  if (!mode || !oid || !GIT_OID.test(oid)) return undefined;
  if (mode === "000000") return ZERO_OID.test(oid) ? HEAD_STATE_ABSENT : undefined;
  if (VALID_MODES.has(mode) && !ZERO_OID.test(oid)) return `${mode}:${oid}`;
  return undefined;
}

function formatGitState(mode: string, oid: string): string {
  const formatted = tryFormatGitState(mode, oid);
  if (formatted === undefined) throw new Error(`invalid Git tree/index entry (${mode} ${oid})`);
  return formatted;
}

function batchRepoPaths(paths: readonly string[]): string[][] {
  const seen = new Set<string>();
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const path of paths) {
    if (projectRelativePath(path) === null || path.includes("\ufffd")) {
      throw new Error(`invalid repository path: ${path}`);
    }
    if (seen.has(path)) continue;
    seen.add(path);
    const cost = Buffer.byteLength(path, "utf8") + 16;
    if (current.length > 0 && (current.length >= MAX_PATHS_PER_BATCH || currentBytes + cost > MAX_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(path);
    currentBytes += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function parseNullTabRecords(raw: string, command: string): { parts: [string, string, string]; path: string }[] {
  if (raw === "") return [];
  const records = raw.split("\0");
  if (records.pop() !== "") throw new Error(`truncated git ${command} output`);
  const parsed: { parts: [string, string, string]; path: string }[] = [];
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error(`invalid git ${command} record`);
    const parts = record.slice(0, tab).split(" ");
    if (parts.length !== 3) throw new Error(`invalid git ${command} header`);
    parsed.push({ parts: [parts[0]!, parts[1]!, parts[2]!], path: record.slice(tab + 1) });
  }
  return parsed;
}

async function runControlledGit(
  supervisor: ProcessSupervisor,
  identity: GitCheckout,
  args: readonly string[],
): Promise<RunResult> {
  return supervisor.run({
    ...gitCommand(identity, ["--literal-pathspecs", "-c", "core.quotePath=false", ...args]),
    label: `git ${args[0] ?? "state"}`,
    env: gitEnvironment(),
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_CHARS,
  });
}

async function runGitChecked(
  supervisor: ProcessSupervisor,
  identity: GitCheckout,
  args: readonly string[],
): Promise<string> {
  const result = await runControlledGit(supervisor, identity, args);
  if (result.code !== 0 || result.timedOut) {
    const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
    throw new Error(`git ${args[0]} ${why}: ${result.stderr.trim().slice(-500)}`);
  }
  if (result.stdout.length >= MAX_OUTPUT_CHARS) {
    throw new Error(`git ${args[0]} output exceeded limit`);
  }
  return result.stdout;
}

async function resolveHeadTree(
  supervisor: ProcessSupervisor,
  identity: GitCheckout,
): Promise<{ kind: "unborn" } | { kind: "tree"; oid: string }> {
  const rev = await runControlledGit(supervisor, identity, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]);
  if (rev.timedOut) throw new Error("git rev-parse timed out");
  if (rev.code === 0) {
    const oid = rev.stdout.trim();
    if (!isValidGitOid(oid)) throw new Error("git rev-parse returned an invalid tree oid");
    return { kind: "tree", oid };
  }
  if (rev.code !== 1 || rev.stdout !== "" || rev.stderr !== "") {
    throw new Error(`git rev-parse exited with ${rev.code}: ${rev.stderr.trim().slice(-500)}`);
  }
  // Distinguish a genuine unborn branch (symbolic HEAD pointing to a non-existent ref) from corrupt refs,
  // missing objects, detached broken HEAD, or checkout identity mismatches.
  const sym = await runControlledGit(supervisor, identity, ["symbolic-ref", "--quiet", "HEAD"]);
  if (sym.timedOut) throw new Error("git symbolic-ref timed out");
  if (sym.code !== 0 || sym.stderr !== "") {
    throw new Error(`git symbolic-ref exited with ${sym.code}: ${sym.stderr.trim().slice(-500)}`);
  }
  const targetRef = sym.stdout.replace(/\r?\n$/, "");
  if (!targetRef.startsWith("refs/") || targetRef.includes("\n") || targetRef.includes("\0")) {
    throw new Error("git symbolic-ref returned an invalid ref name");
  }
  const refCheck = await runControlledGit(supervisor, identity, ["show-ref", "--verify", "--quiet", "--", targetRef]);
  if (refCheck.timedOut) throw new Error("git show-ref timed out");
  if (refCheck.code === 1 && refCheck.stdout === "" && refCheck.stderr === "") return { kind: "unborn" };
  throw new Error(
    refCheck.code === 0
      ? `HEAD ref ${targetRef} exists but its tree could not be resolved`
      : `git show-ref exited with ${refCheck.code}: ${refCheck.stderr.trim().slice(-500)}`,
  );
}

/**
 * Reads Git `HEAD` (or explicit commit/tree `oid`) baseline state for each repo-relative path in bounded batches.
 * Throws on any Git, checkout, or truncation failure rather than returning `"absent"`.
 */
export async function readHeadStates(
  supervisor: ProcessSupervisor,
  identity: GitCheckout,
  paths: readonly string[],
  oid?: string,
): Promise<Map<string, string>> {
  if (oid !== undefined && !isValidGitOid(oid)) throw new Error("invalid Git object id");
  const batches = batchRepoPaths(paths);
  if (batches.length === 0) return new Map();

  let treeish = oid;
  if (treeish === undefined) {
    const resolved = await resolveHeadTree(supervisor, identity);
    if (resolved.kind === "unborn") {
      return new Map(batches.flat().map((path) => [path, HEAD_STATE_ABSENT]));
    }
    treeish = resolved.oid;
  }

  const states = new Map<string, string>();
  for (const batch of batches) {
    const requested = new Set(batch);
    const raw = await runGitChecked(supervisor, identity, [
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      treeish,
      "--",
      ...batch,
    ]);
    const found = new Map<string, string>();
    for (const {
      parts: [mode, type, entryOid],
      path,
    } of parseNullTabRecords(raw, "ls-tree")) {
      if (!requested.has(path) || type === "tree") continue;
      const valid =
        (type === "blob" && (mode === "100644" || mode === "100755" || mode === "120000")) ||
        (type === "commit" && mode === "160000");
      if (!valid) throw new Error(`unsupported git ls-tree entry: ${mode} ${type}`);
      found.set(path, formatGitState(mode, entryOid));
    }
    for (const path of requested) states.set(path, found.get(path) ?? HEAD_STATE_ABSENT);
  }
  return states;
}

/**
 * Reads stage-0 Git index state for each repo-relative path in bounded batches via `git ls-files --stage -z`.
 * Paths with no index entry resolve to `"absent"`; unmerged paths (stages 1/2/3) are omitted as unknown.
 */
export async function readIndexStates(
  supervisor: ProcessSupervisor,
  identity: GitCheckout,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const batches = batchRepoPaths(paths);
  if (batches.length === 0) return new Map();

  const states = new Map<string, string>();
  for (const batch of batches) {
    const requested = new Set(batch);
    const raw = await runGitChecked(supervisor, identity, ["ls-files", "--stage", "-z", "--", ...batch]);
    const stage0 = new Map<string, string>();
    const unmerged = new Set<string>();
    for (const {
      parts: [mode, entryOid, stage],
      path,
    } of parseNullTabRecords(raw, "ls-files")) {
      if (!requested.has(path)) continue;
      if (stage === "0") {
        if (!unmerged.has(path)) stage0.set(path, formatGitState(mode, entryOid));
      } else if (stage === "1" || stage === "2" || stage === "3") {
        unmerged.add(path);
        stage0.delete(path);
      } else {
        throw new Error(`invalid git ls-files stage: ${stage}`);
      }
    }
    for (const path of requested) {
      if (!unmerged.has(path)) states.set(path, stage0.get(path) ?? HEAD_STATE_ABSENT);
    }
  }
  return states;
}

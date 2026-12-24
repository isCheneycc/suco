// Read-only release manifest and artifact consistency verifier.
// Reusable from `scripts/release-macos.ts`, unit tests, or standalone CLI without modifying any artifact.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pdfFiles } from "../apps/agent-host/src/api/pdfAssets.ts";
import { BUNDLED_HOST_DIR } from "../apps/client/macos/hostAssets.ts";
import {
  type ReleaseArch,
  releaseArch,
  releaseBaseUrl,
  releaseDmgName,
  releasePlatformKey,
  releaseTag,
  releaseZipName,
} from "./macos-distribution.ts";

export interface ReleaseManifestInput {
  id?: unknown;
  name?: unknown;
  version?: unknown;
  build?: unknown;
  updater?: {
    github?: unknown;
    publicKey?: unknown;
  } | null;
}

export interface NormalizedReleaseManifest {
  id: string;
  name: string;
  version: string;
  build: number;
  updater: {
    github: string;
    publicKey: string;
  };
}

export interface VerificationIssue {
  file: string;
  field: string;
  expected: string;
  actual: string;
}

export interface ManifestValidationOptions {
  /** Override local `v*` git tags for deterministic testing; when omitted, queries `git tag --list 'v*'` read-only. */
  gitTags?: readonly string[];
  /** Skip local `v*` tag checks (used by `release-macos.ts`, which defers version/tag ordering to authoritative remote checks). */
  skipLocalTagCheck?: boolean;
  /** Optional reader for a previous tag's `apps/client/nsh.json` (defaults to read-only `git show <tag>:apps/client/nsh.json`). */
  readTagManifest?: (tag: string) => ReleaseManifestInput | null;
  cwd?: string;
  manifestFile?: string;
}

export interface ManifestValidationResult {
  ok: boolean;
  manifest: NormalizedReleaseManifest | null;
  previousTag: string | null;
  needsManualPreviousVersionCheck: boolean;
  warnings: string[];
  issues: VerificationIssue[];
}

export interface VerifyReleaseArtifactsInput {
  releaseDir: string;
  zipName: string;
  dmgName: string;
  tag: string;
  title: string;
  manifest: NormalizedReleaseManifest;
  arch: ReleaseArch;
  notesFile?: string;
  /** The verified archive passed to NSH, if any. */
  previousVersion?: string | null;
  expectedProtocolVersion?: number;
  expectedSchemaVersion?: number;
  /** Optional dependency injection for tests. */
  extractZip?: (zipPath: string, destDir: string) => void;
  /** Optional dependency injection for tests. */
  readPlist?: (plistPath: string) => Record<string, unknown>;
}

export interface ArtifactVerificationSummary {
  tag: string;
  title: string;
  platform: string;
  zipName: string;
  dmgName: string;
  patchName: string | null;
  zipSize: number | null;
  zipSha256: string | null;
  hostMeta: {
    version: unknown;
    build: unknown;
    protocolVersion: unknown;
    schemaVersion: unknown;
    hostSha256: unknown;
  } | null;
  signatureFilePresentAndNonEmpty: boolean;
  cryptographicVerificationPerformed: boolean;
  cryptographicVerificationPassed: boolean;
}

export interface ArtifactVerificationResult {
  ok: boolean;
  issues: VerificationIssue[];
  summary: ArtifactVerificationSummary;
}

export interface CommandExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (cmd: string, args: readonly string[], options?: { cwd?: string }) => CommandExecResult;

export interface RemoteGitTag {
  tag: string;
  objectSha: string | null;
  commitSha: string | null;
  isAnnotated: boolean;
}

export interface RemoteGitHubRelease {
  tagName: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  htmlUrl: string | null;
}

export type RemoteTargetStatus = "exists" | "not_found" | "permission_denied" | "query_failed";

export type RemoteReleaseCheckStatus =
  | "exists"
  | "not_found"
  | "permission_denied"
  | "query_failed"
  | "missing_trusted_record";

export interface PrebuildGitAndRemoteInput {
  cwd: string;
  manifest: NormalizedReleaseManifest;
  /** Optional command runner injection for deterministic offline unit tests. */
  exec?: CommandRunner;
  /** Optional reader for a previous release commit's `apps/client/nsh.json` (defaults to read-only `git show <remoteCommitSha>:apps/client/nsh.json`). */
  readCommitManifest?: (commitSha: string, tag: string) => ReleaseManifestInput | null;
}

export interface PrebuildGitAndRemoteResult {
  ok: boolean;
  /** Full 40-char lowercase hex SHA captured from local HEAD and verified equal to remote origin/main. */
  targetCommitSha: string | null;
  remoteMainSha: string | null;
  originRepo: string | null;
  branch: string | null;
  targetStatus: RemoteTargetStatus | "skipped";
  remoteStatus: RemoteReleaseCheckStatus | "skipped";
  previousTag: string | null;
  previousVersion: string | null;
  previousPublished?: boolean;
  needsManualPreviousVersionCheck: boolean;
  needsManualBuildCheck: boolean;
  warnings: string[];
  issues: VerificationIssue[];
}

export interface PostbuildGitStateInput {
  cwd: string;
  expectedCommitSha: string;
  exec?: CommandRunner;
}

export interface PostbuildGitStateResult {
  ok: boolean;
  actualCommitSha: string | null;
  branch: string | null;
  clean: boolean;
  issues: VerificationIssue[];
}

export type StrictBase64Result = { ok: true; bytes: Buffer; normalized: string } | { ok: false; reason: string };

export type UpdaterSignatureVerificationResult =
  | { performed: true; passed: true; issue: null }
  | { performed: boolean; passed: false; issue: VerificationIssue };

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA40_RE = /^[0-9a-f]{40}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ASCII_EDGE_WHITESPACE_RE = /^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const NSH_UPDATER_SIGNATURE_PREFIX = Buffer.from("nsh-updater-manifest\0", "ascii");
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** Standard semver ordering (ignores build metadata); returns -1, 0, or 1. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`Invalid semver comparison: ${a} vs ${b}`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;
    const numA = /^(?:0|[1-9]\d*)$/.test(segA);
    const numB = /^(?:0|[1-9]\d*)$/.test(segB);
    if (numA && numB) {
      const na = BigInt(segA);
      const nb = BigInt(segB);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return segA < segB ? -1 : 1;
  }
  return 0;
}

function defaultCommandRunner(cmd: string, args: readonly string[], options: { cwd?: string } = {}): CommandExecResult {
  const res = spawnSync(cmd, [...args], {
    cwd: options.cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
  };
}

function formatCommandError(cmd: string, args: readonly string[], res: CommandExecResult): string {
  if (res.error) return res.error.message;
  const stderr = res.stderr.trim();
  const stdout = res.stdout.trim();
  const detail = [stderr, stdout].filter(Boolean).join(" | ");
  return detail || `${cmd} ${args.join(" ")} exited with status ${String(res.status)}`;
}

/**
 * Strictly decodes standard padded Base64 per NSH 0.9.0 updater format.
 * Allows leading/trailing ASCII whitespace when `allowEdgeWhitespace` is true (default),
 * rejects internal whitespace, non-ASCII characters, invalid padding, non-canonical trailing bits,
 * and decoded lengths other than `expectedByteLength`.
 */
export function decodeStrictBase64(
  input: string,
  expectedByteLength: number,
  options: { allowEdgeWhitespace?: boolean } = {},
): StrictBase64Result {
  const allowEdgeWhitespace = options.allowEdgeWhitespace ?? true;
  const trimmed = allowEdgeWhitespace ? input.replace(ASCII_EDGE_WHITESPACE_RE, "") : input;
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty Base64 input" };
  }
  if (/[ \t\r\n\f\v]/.test(trimmed)) {
    return { ok: false, reason: "contains internal whitespace" };
  }
  if (/[^\x20-\x7e]/.test(trimmed)) {
    return { ok: false, reason: "contains non-ASCII or control characters" };
  }
  if (trimmed.length % 4 !== 0 || !STRICT_BASE64_RE.test(trimmed)) {
    return { ok: false, reason: "invalid standard Base64 syntax or padding" };
  }
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.toString("base64") !== trimmed) {
    return { ok: false, reason: "non-canonical Base64 encoding (non-zero trailing padding bits)" };
  }
  if (bytes.length !== expectedByteLength) {
    return {
      ok: false,
      reason: `decoded length ${bytes.length} bytes, expected ${expectedByteLength} bytes`,
    };
  }
  return { ok: true, bytes, normalized: trimmed };
}

/**
 * Verifies an NSH updater manifest signature (`latest.json.sig`) using Node's built-in Ed25519 crypto.
 * Exact signed payload: ASCII `nsh-updater-manifest\0` + raw `latest.json` bytes as stored on disk.
 */
export function verifyUpdaterManifestSignature(input: {
  publicKeyBase64: string;
  signatureText: string;
  latestJsonRawBytes: Buffer;
  signatureFile?: string;
  publicKeyFile?: string;
}): UpdaterSignatureVerificationResult {
  const sigFile = input.signatureFile ?? "latest.json.sig";
  const keyFile = input.publicKeyFile ?? "apps/client/nsh.json";

  const keyDecoded = decodeStrictBase64(input.publicKeyBase64, ED25519_PUBLIC_KEY_BYTES, {
    allowEdgeWhitespace: true,
  });
  if (!keyDecoded.ok) {
    return {
      performed: false,
      passed: false,
      issue: {
        file: keyFile,
        field: "updater.publicKey",
        expected: "canonical Base64-encoded 32-byte Ed25519 public key",
        actual: keyDecoded.reason,
      },
    };
  }

  const sigDecoded = decodeStrictBase64(input.signatureText, ED25519_SIGNATURE_BYTES, {
    allowEdgeWhitespace: true,
  });
  if (!sigDecoded.ok) {
    return {
      performed: false,
      passed: false,
      issue: {
        file: sigFile,
        field: "signature",
        expected: "canonical Base64-encoded 64-byte Ed25519 signature",
        actual: sigDecoded.reason,
      },
    };
  }

  let publicKey;
  try {
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, keyDecoded.bytes]);
    publicKey = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  } catch (error) {
    return {
      performed: false,
      passed: false,
      issue: {
        file: keyFile,
        field: "updater.publicKey",
        expected: "valid Ed25519 SPKI public key",
        actual: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const signedMessage = Buffer.concat([NSH_UPDATER_SIGNATURE_PREFIX, input.latestJsonRawBytes]);
  const passed = verify(null, signedMessage, publicKey, sigDecoded.bytes);
  if (!passed) {
    return {
      performed: true,
      passed: false,
      issue: {
        file: sigFile,
        field: "signature",
        expected: "valid Ed25519 signature over nsh-updater-manifest\\0 || raw latest.json bytes",
        actual:
          "Ed25519 signature verification failed (manifest modified, wrong public key, wrong context prefix, or invalid signature)",
      },
    };
  }

  return { performed: true, passed: true, issue: null };
}

/** Sanitizes a remote URL before printing in diagnostics so credentials, query strings, and fragments are never leaked. */
export function sanitizeRemoteUrlForError(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hasAuth = parsed.username !== "" || parsed.password !== "";
      const authPrefix = hasAuth ? "<redacted>@" : "";
      const querySuffix = parsed.search ? "?<redacted>" : "";
      const hashSuffix = parsed.hash ? "#<redacted>" : "";
      return `${parsed.protocol}//${authPrefix}${parsed.host}${parsed.pathname}${querySuffix}${hashSuffix}`;
    } catch {
      // Fall through to malformed URL redaction.
    }
  }

  let redacted = trimmed;
  let hashSuffix = "";
  const hashIdx = redacted.indexOf("#");
  if (hashIdx !== -1) {
    redacted = redacted.slice(0, hashIdx);
    hashSuffix = "#<redacted>";
  }
  let querySuffix = "";
  const queryIdx = redacted.indexOf("?");
  if (queryIdx !== -1) {
    redacted = redacted.slice(0, queryIdx);
    querySuffix = "?<redacted>";
  }

  const scpMatch = /^([^/\s]+)@([^/\s:]+):(.*)$/.exec(redacted);
  if (scpMatch) {
    return `<redacted>@${scpMatch[2]}:${scpMatch[3]}${querySuffix}${hashSuffix}`;
  }

  redacted = redacted.replace(/:\/\/[^/\s]+@/g, "://<redacted>@").replace(/^[^/\s]+@/, "<redacted>@");
  return `${redacted}${querySuffix}${hashSuffix}`;
}

/** Parses `owner/repo` from a GitHub HTTPS or SSH remote URL (optional `.git` suffix). */
export function parseGitHubRepoFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  const scpMatch = /^[^@/\s]+@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) {
    const owner = scpMatch[1]!;
    const repo = scpMatch[2]!.replace(/\.git$/i, "");
    if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") return null;
    const candidate = `${owner}/${repo}`;
    return GITHUB_REPO_RE.test(candidate) ? candidate : null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return null;
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;

  const rawPath = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = rawPath.split("/");
  if (segments.length !== 2) return null;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  const candidate = `${owner}/${repo}`;
  return GITHUB_REPO_RE.test(candidate) ? candidate : null;
}

/** Parses `git ls-remote origin refs/heads/main refs/tags/v*` output, covering both lightweight and annotated tags. */
export function parseGitLsRemoteOutput(
  stdout: string,
): { ok: true; mainSha: string | null; tags: RemoteGitTag[] } | { ok: false; reason: string } {
  let mainSha: string | null = null;
  const tagMap = new Map<string, RemoteGitTag>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40})\t(\S+)$/.exec(line);
    if (!match) {
      return { ok: false, reason: `unexpected git ls-remote line: ${JSON.stringify(rawLine)}` };
    }
    const sha = match[1]!;
    const ref = match[2]!;
    if (ref === "refs/heads/main") {
      if (mainSha !== null) {
        return { ok: false, reason: "duplicate refs/heads/main entry in git ls-remote output" };
      }
      mainSha = sha;
    } else if (ref.startsWith("refs/tags/")) {
      const rawTag = ref.slice("refs/tags/".length);
      if (rawTag.endsWith("^{}")) {
        const tag = rawTag.slice(0, -3);
        if (!tag) return { ok: false, reason: `malformed peeled tag ref: ${JSON.stringify(ref)}` };
        const existing = tagMap.get(tag);
        if (existing) {
          existing.commitSha = sha;
          existing.isAnnotated = true;
        } else {
          tagMap.set(tag, { tag, objectSha: null, commitSha: sha, isAnnotated: true });
        }
      } else {
        if (!rawTag) return { ok: false, reason: `malformed tag ref: ${JSON.stringify(ref)}` };
        const existing = tagMap.get(rawTag);
        if (existing) {
          existing.objectSha = sha;
          if (!existing.isAnnotated && existing.commitSha === null) {
            existing.commitSha = sha;
          }
        } else {
          tagMap.set(rawTag, { tag: rawTag, objectSha: sha, commitSha: sha, isAnnotated: false });
        }
      }
    }
  }

  return { ok: true, mainSha, tags: [...tagMap.values()] };
}

function readLocalVersionTags(cwd: string): { ok: true; tags: string[] } | { ok: false; reason: string } {
  const res = spawnSync("git", ["tag", "--list", "v*"], { cwd, encoding: "utf8" });
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      reason: res.error?.message ?? (res.stderr.trim() || `git tag exited with ${String(res.status)}`),
    };
  }
  const tags = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { ok: true, tags };
}

function readManifestFromGitRef(
  cwd: string,
  refOrCommit: string,
  exec: CommandRunner = defaultCommandRunner,
): ReleaseManifestInput | null {
  const res = exec("git", ["show", `${refOrCommit}:apps/client/nsh.json`], { cwd });
  if (res.error || res.status !== 0) return null;
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as ReleaseManifestInput;
  } catch {
    return null;
  }
}

function extractHttpStatusFromGh(res: CommandExecResult): number | null {
  const stderrMatch = /\(HTTP\s+(\d{3})\)/i.exec(res.stderr);
  if (stderrMatch) return Number(stderrMatch[1]);
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "status" in parsed) {
      const raw = (parsed as { status?: unknown }).status;
      const num = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{3}$/.test(raw) ? Number(raw) : NaN;
      if (Number.isInteger(num)) return num;
    }
  } catch {
    // non-JSON stdout
  }
  return null;
}

function classifyGhError(res: CommandExecResult): "permission_denied" | "query_failed" {
  if (res.error) return "query_failed";
  const httpStatus = extractHttpStatusFromGh(res);
  if (httpStatus === 401 || httpStatus === 403) return "permission_denied";
  const combined = `${res.stderr}\n${res.stdout}`;
  if (
    /gh auth login|not logged into|bad credentials|requires authentication|must have push access|resource not accessible|insufficient.*scope|forbidden/i.test(
      combined,
    )
  ) {
    return "permission_denied";
  }
  return "query_failed";
}

function classifyGitRemoteError(res: CommandExecResult): "permission_denied" | "query_failed" {
  if (res.error) return "query_failed";
  const combined = `${res.stderr}\n${res.stdout}`;
  if (
    /authentication failed|permission denied|could not read username|terminal prompts disabled|401|403|publickey|access denied/i.test(
      combined,
    )
  ) {
    return "permission_denied";
  }
  return "query_failed";
}

function parseGitHubReleasesJson(
  stdout: string,
): { ok: true; releases: RemoteGitHubRelease[] } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    return {
      ok: false,
      reason: `invalid JSON from GitHub Releases API: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: `expected JSON array from GitHub Releases API, got ${typeof parsed}` };
  }

  const flattened: unknown[] = [];
  for (const item of parsed) {
    if (Array.isArray(item)) {
      for (const inner of item) {
        if (Array.isArray(inner)) {
          return { ok: false, reason: "unexpected deeply nested array in GitHub Releases API response" };
        }
        flattened.push(inner);
      }
    } else {
      flattened.push(item);
    }
  }

  const releases: RemoteGitHubRelease[] = [];
  for (const entry of flattened) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, reason: "unexpected non-object release entry in GitHub Releases API response" };
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.draft !== "boolean") {
      return { ok: false, reason: "release entry missing boolean draft field" };
    }
    if (typeof record.prerelease !== "boolean") {
      return { ok: false, reason: "release entry missing boolean prerelease field" };
    }
    if (record.name !== undefined && record.name !== null && typeof record.name !== "string") {
      return { ok: false, reason: "release entry has non-string name" };
    }
    if (!record.draft) {
      if (typeof record.tag_name !== "string" || record.tag_name.trim() === "") {
        return { ok: false, reason: "non-draft release entry missing non-empty string tag_name" };
      }
    } else {
      if (record.tag_name !== null && typeof record.tag_name !== "string") {
        return { ok: false, reason: "draft release entry has invalid tag_name (expected string or null)" };
      }
      if ((record.tag_name === null || record.tag_name.trim() === "") && typeof record.name !== "string") {
        return { ok: false, reason: "draft release entry without tag_name must include string name" };
      }
    }
    releases.push({
      tagName: typeof record.tag_name === "string" ? record.tag_name.trim() : "",
      name: typeof record.name === "string" ? record.name.trim() : "",
      draft: record.draft,
      prerelease: record.prerelease,
      htmlUrl: typeof record.html_url === "string" ? record.html_url : null,
    });
  }

  return { ok: true, releases };
}

/**
 * Production release pre-build gate (read-only):
 * 1. Verifies clean local worktree, `main` branch, `origin` repo identity, and captures 40-char local HEAD SHA.
 * 2. Runs a single `git ls-remote origin refs/heads/main refs/tags/v*` to confirm HEAD === remote main and list remote tags.
 * 3. Queries GitHub repository reachability/permissions and all Releases (including drafts & prereleases) via read-only `gh api`.
 * 4. Fails on target tag/release conflict, version regression/duplicate, permission denied, or any unconfirmed remote query.
 */
export function verifyPrebuildGitAndRemote(input: PrebuildGitAndRemoteInput): PrebuildGitAndRemoteResult {
  const exec = input.exec ?? defaultCommandRunner;
  const { cwd, manifest } = input;
  const issues: VerificationIssue[] = [];
  const warnings: string[] = [];

  let branch: string | null = null;
  let localHeadSha: string | null = null;
  let originRepo: string | null = null;
  let remoteMainSha: string | null = null;

  // 1. Clean working tree (including staged & untracked files)
  const statusRes = exec("git", ["status", "--porcelain", "--untracked-files=all"], { cwd });
  if (statusRes.error || statusRes.status !== 0) {
    issues.push({
      file: "git",
      field: "worktree",
      expected: "clean working tree",
      actual: formatCommandError("git", ["status", "--porcelain", "--untracked-files=all"], statusRes),
    });
  } else {
    const dirtyLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (dirtyLines.length > 0) {
      const preview = dirtyLines.slice(0, 5).join("; ");
      const extra = dirtyLines.length > 5 ? ` (+${dirtyLines.length - 5} more)` : "";
      issues.push({
        file: "git",
        field: "worktree",
        expected: "clean working tree (no staged, unstaged, or untracked files)",
        actual: `${dirtyLines.length} dirty path(s): ${preview}${extra}`,
      });
    }
  }

  // 2. Current branch must be `main` (reject detached HEAD or any other branch)
  const branchRes = exec("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd });
  if (!branchRes.error && branchRes.status === 0) {
    const ref = branchRes.stdout.trim();
    branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    if (ref !== "refs/heads/main") {
      issues.push({
        file: "git",
        field: "branch",
        expected: '"main"',
        actual: formatValue(branch),
      });
    }
  } else if (!branchRes.error && branchRes.status === 1 && branchRes.stderr.trim() === "") {
    issues.push({
      file: "git",
      field: "branch",
      expected: '"main"',
      actual: "detached HEAD",
    });
  } else {
    issues.push({
      file: "git",
      field: "branch",
      expected: '"main"',
      actual: formatCommandError("git", ["symbolic-ref", "--quiet", "HEAD"], branchRes),
    });
  }

  // 3. Capture full 40-char lowercase hex local HEAD SHA
  const headRes = exec("git", ["rev-parse", "--verify", "HEAD"], { cwd });
  if (headRes.error || headRes.status !== 0) {
    issues.push({
      file: "git",
      field: "HEAD",
      expected: "40-character lowercase hex commit SHA",
      actual: formatCommandError("git", ["rev-parse", "--verify", "HEAD"], headRes),
    });
  } else {
    const sha = headRes.stdout.trim();
    if (!GIT_SHA40_RE.test(sha)) {
      issues.push({
        file: "git",
        field: "HEAD",
        expected: "40-character lowercase hex commit SHA",
        actual: formatValue(sha),
      });
    } else {
      localHeadSha = sha;
    }
  }

  // 4. Verify `origin` remote URL matches `manifest.updater.github` (case-insensitive)
  const originRes = exec("git", ["remote", "get-url", "origin"], { cwd });
  if (originRes.error || originRes.status !== 0) {
    issues.push({
      file: "git",
      field: "origin",
      expected: manifest.updater.github,
      actual: formatCommandError("git", ["remote", "get-url", "origin"], originRes),
    });
  } else {
    const rawUrl = originRes.stdout.trim();
    const parsedRepo = parseGitHubRepoFromRemoteUrl(rawUrl);
    if (!parsedRepo) {
      issues.push({
        file: "git",
        field: "origin",
        expected: `GitHub remote URL for ${manifest.updater.github}`,
        actual: formatValue(sanitizeRemoteUrlForError(rawUrl)),
      });
    } else {
      originRepo = parsedRepo;
      if (parsedRepo.toLowerCase() !== manifest.updater.github.toLowerCase()) {
        issues.push({
          file: "git",
          field: "origin",
          expected: manifest.updater.github,
          actual: parsedRepo,
        });
      }
    }
  }

  if (issues.length > 0 || !localHeadSha) {
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha: null,
      originRepo,
      branch,
      targetStatus: "skipped",
      remoteStatus: "skipped",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  // 5. Query actual remote `origin` refs/heads/main and refs/tags/v* (single call reused for HEAD sync + tag checks)
  const lsRemoteArgs = ["ls-remote", "origin", "refs/heads/main", "refs/tags/v*"] as const;
  const lsRes = exec("git", lsRemoteArgs, { cwd });
  if (lsRes.error || lsRes.status !== 0) {
    const errStatus = classifyGitRemoteError(lsRes);
    issues.push({
      file: "remote git (origin)",
      field: "ls-remote",
      expected: "reachable origin remote with refs/heads/main and v* tags",
      actual: formatCommandError("git", lsRemoteArgs, lsRes),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha: null,
      originRepo,
      branch,
      targetStatus: errStatus,
      remoteStatus: errStatus,
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  const parsedLsRemote = parseGitLsRemoteOutput(lsRes.stdout);
  if (!parsedLsRemote.ok) {
    issues.push({
      file: "remote git (origin)",
      field: "ls-remote",
      expected: "valid git ls-remote output",
      actual: parsedLsRemote.reason,
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha: null,
      originRepo,
      branch,
      targetStatus: "query_failed",
      remoteStatus: "query_failed",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  remoteMainSha = parsedLsRemote.mainSha;
  if (!remoteMainSha) {
    issues.push({
      file: "remote git (origin)",
      field: "refs/heads/main",
      expected: `40-char SHA matching local HEAD (${localHeadSha})`,
      actual: "<missing>",
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha: null,
      originRepo,
      branch,
      targetStatus: "query_failed",
      remoteStatus: "query_failed",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  if (localHeadSha !== remoteMainSha) {
    issues.push({
      file: "git",
      field: "HEAD",
      expected: `local HEAD equal to actual remote origin/main (${remoteMainSha})`,
      actual: `${localHeadSha} (local HEAD does not match remote origin/main)`,
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: "skipped",
      remoteStatus: "skipped",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  // 6. Confirm GitHub repository reachability, canonical name, and push permission (required to see draft releases)
  const repoApiArgs = ["api", `repos/${manifest.updater.github}`] as const;
  const repoApiRes = exec("gh", repoApiArgs, { cwd });
  if (repoApiRes.error || repoApiRes.status !== 0) {
    const errStatus = classifyGhError(repoApiRes);
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "repository",
      expected: "reachable GitHub repository with push permission",
      actual: formatCommandError("gh", repoApiArgs, repoApiRes),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: errStatus,
      remoteStatus: errStatus,
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  let repoInfo: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(repoApiRes.stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`expected JSON object, got ${typeof parsed}`);
    }
    repoInfo = parsed as Record<string, unknown>;
  } catch (error) {
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "repository",
      expected: "valid JSON repository metadata from gh api",
      actual: error instanceof Error ? error.message : String(error),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: "query_failed",
      remoteStatus: "query_failed",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  if (
    typeof repoInfo.full_name !== "string" ||
    repoInfo.full_name.toLowerCase() !== manifest.updater.github.toLowerCase()
  ) {
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "repository.full_name",
      expected: manifest.updater.github,
      actual: formatValue(repoInfo.full_name),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: "query_failed",
      remoteStatus: "query_failed",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  const permissions = repoInfo.permissions;
  const hasPushPermission =
    Boolean(permissions) &&
    typeof permissions === "object" &&
    !Array.isArray(permissions) &&
    (permissions as Record<string, unknown>).push === true;
  if (!hasPushPermission) {
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "repository.permissions.push",
      expected: "true (authenticated push access required to inspect draft releases and publish)",
      actual: formatValue(
        permissions && typeof permissions === "object" && !Array.isArray(permissions)
          ? (permissions as Record<string, unknown>).push
          : undefined,
      ),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: "permission_denied",
      remoteStatus: "permission_denied",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  // 7. Query all GitHub Releases (including drafts and prereleases) via paginated read-only API
  const releasesApiArgs = [
    "api",
    "--paginate",
    "--slurp",
    `repos/${manifest.updater.github}/releases?per_page=100`,
  ] as const;
  const releasesApiRes = exec("gh", releasesApiArgs, { cwd });
  if (releasesApiRes.error || releasesApiRes.status !== 0) {
    const errStatus = classifyGhError(releasesApiRes);
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "releases",
      expected: "readable GitHub Releases list (including drafts and prereleases)",
      actual: formatCommandError("gh", releasesApiArgs, releasesApiRes),
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: errStatus,
      remoteStatus: errStatus,
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  const parsedReleases = parseGitHubReleasesJson(releasesApiRes.stdout);
  if (!parsedReleases.ok) {
    issues.push({
      file: `github:${manifest.updater.github}`,
      field: "releases",
      expected: "valid GitHub Releases JSON array",
      actual: parsedReleases.reason,
    });
    return {
      ok: false,
      targetCommitSha: null,
      remoteMainSha,
      originRepo,
      branch,
      targetStatus: "query_failed",
      remoteStatus: "query_failed",
      previousTag: null,
      previousVersion: null,
      needsManualPreviousVersionCheck: false,
      needsManualBuildCheck: false,
      warnings,
      issues,
    };
  }

  // 8. Target tag/release conflict check (only reached once repo, permissions, tags, and releases are all confirmed)
  const targetTag = releaseTag(manifest.version);
  let hasTargetConflict = false;

  const conflictingGitTag = parsedLsRemote.tags.find((entry) => entry.tag === targetTag);
  if (conflictingGitTag) {
    hasTargetConflict = true;
    const tagKind = conflictingGitTag.isAnnotated ? "annotated" : "lightweight";
    const targetShaInfo = conflictingGitTag.commitSha ?? conflictingGitTag.objectSha ?? "unknown";
    issues.push({
      file: "remote git tags",
      field: "tag",
      expected: `${targetTag} not already present on origin (existing tags cannot be repointed with --target)`,
      actual: `${targetTag} already exists (${tagKind} tag -> ${targetShaInfo})`,
    });
  }

  const conflictingReleases = parsedReleases.releases.filter(
    (rel) => rel.tagName === targetTag || (rel.draft && rel.tagName === "" && rel.name === targetTag),
  );
  for (const rel of conflictingReleases) {
    hasTargetConflict = true;
    const kind = rel.draft ? "draft" : rel.prerelease ? "prerelease" : "published";
    const urlSuffix = rel.htmlUrl ? ` (${rel.htmlUrl})` : "";
    issues.push({
      file: `github:${manifest.updater.github} releases`,
      field: "release",
      expected: `no existing GitHub Release (including draft or prerelease) for ${targetTag}`,
      actual: `${kind} release already exists for ${targetTag}${urlSuffix}`,
    });
  }

  // 9. Compute previous formal release version ONLY from trusted published formal records
  //    (non-draft, non-prerelease GitHub Releases and non-prerelease remote v* git tags).
  //    Drafts and prereleases are checked for target conflict above, never treated as a published previous formal release.
  const prereleaseReleaseTags = new Set(
    parsedReleases.releases
      .filter((rel) => !rel.draft && rel.prerelease && rel.tagName !== "")
      .map((rel) => rel.tagName),
  );
  const remoteCommitByTag = new Map<string, string>();
  for (const tagEntry of parsedLsRemote.tags) {
    if (tagEntry.commitSha && GIT_SHA40_RE.test(tagEntry.commitSha)) {
      remoteCommitByTag.set(tagEntry.tag, tagEntry.commitSha);
    }
  }

  const mergedRemoteFormalVersions = new Map<
    string,
    { tag: string; version: string; sources: string[]; remoteCommitSha: string | null }
  >();
  const addFormalVersionSource = (tag: string, source: string) => {
    const version = tag.startsWith("v") ? tag.slice(1) : "";
    const parsed = parseSemver(version);
    if (!parsed || parsed.prerelease.length > 0) return;
    const existing = mergedRemoteFormalVersions.get(tag);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (!existing.remoteCommitSha) existing.remoteCommitSha = remoteCommitByTag.get(tag) ?? null;
    } else {
      mergedRemoteFormalVersions.set(tag, {
        tag,
        version,
        sources: [source],
        remoteCommitSha: remoteCommitByTag.get(tag) ?? null,
      });
    }
  };

  for (const tagEntry of parsedLsRemote.tags) {
    if (prereleaseReleaseTags.has(tagEntry.tag)) continue;
    addFormalVersionSource(
      tagEntry.tag,
      tagEntry.isAnnotated ? "remote git tag (annotated)" : "remote git tag (lightweight)",
    );
  }
  for (const rel of parsedReleases.releases) {
    if (rel.draft || rel.prerelease || !rel.tagName) continue;
    addFormalVersionSource(rel.tagName, "GitHub Release (published)");
  }

  const targetStatus: RemoteTargetStatus = hasTargetConflict ? "exists" : "not_found";
  let remoteStatus: RemoteReleaseCheckStatus = targetStatus;
  let previousTag: string | null = null;
  let previousVersion: string | null = null;
  let needsManualPreviousVersionCheck = false;
  let needsManualBuildCheck = false;

  if (mergedRemoteFormalVersions.size === 0) {
    if (!hasTargetConflict) {
      remoteStatus = "missing_trusted_record";
    }
    needsManualPreviousVersionCheck = true;
    warnings.push(
      `远端仓库 ${manifest.updater.github} 未发现任何已发布的正式 v* 标签或 Release（缺少可信上一版记录）：请人工核对上一正式版本与 build (${manifest.build})，切勿仅凭缺少记录当作首次发布。`,
    );
  } else {
    const sorted = [...mergedRemoteFormalVersions.values()].toSorted((a, b) => compareSemver(a.version, b.version));
    const highest = sorted.at(-1)!;
    previousTag = highest.tag;
    previousVersion = highest.version;

    if (!hasTargetConflict) {
      const cmp = compareSemver(manifest.version, highest.version);
      if (cmp <= 0) {
        issues.push({
          file: "apps/client/nsh.json",
          field: "version",
          expected: `version strictly greater than highest remote formal release ${highest.tag} (${highest.version}; sources: ${highest.sources.join(", ")})`,
          actual: manifest.version,
        });
      } else if (!highest.remoteCommitSha) {
        needsManualBuildCheck = true;
        warnings.push(
          `上一远端正式版本为 ${highest.tag}（来源：${highest.sources.join("、")}），但远端未找到该标签对应的提交 SHA；请人工核对上一正式版的 build，确认本次 build (${manifest.build}) 严格递增。`,
        );
      } else {
        const prevManifest = input.readCommitManifest
          ? input.readCommitManifest(highest.remoteCommitSha, highest.tag)
          : readManifestFromGitRef(cwd, highest.remoteCommitSha, exec);
        if (!prevManifest) {
          needsManualBuildCheck = true;
          warnings.push(
            `上一远端正式版本为 ${highest.tag}（来源：${highest.sources.join("、")}，远端提交 ${highest.remoteCommitSha}），但未能从该提交读取 apps/client/nsh.json（例如本地缺少该提交对象或早期标签不含该文件）；请人工核对上一正式版的 build，确认本次 build (${manifest.build}) 严格递增。`,
          );
        } else if (prevManifest.version !== highest.version) {
          needsManualBuildCheck = true;
          warnings.push(
            `上一远端正式版本为 ${highest.tag}（远端提交 ${highest.remoteCommitSha}），但该提交中 apps/client/nsh.json 的 version (${formatValue(prevManifest.version)}) 与标签版本 (${highest.version}) 不一致；请人工核对上一正式版的 build，确认本次 build (${manifest.build}) 严格递增。`,
          );
        } else {
          const prevBuild =
            typeof prevManifest.build === "number" &&
            Number.isSafeInteger(prevManifest.build) &&
            prevManifest.build >= 1
              ? prevManifest.build
              : null;
          if (prevBuild !== null) {
            if (manifest.build <= prevBuild) {
              issues.push({
                file: "apps/client/nsh.json",
                field: "build",
                expected: `positive integer strictly greater than previous release ${highest.tag} (commit ${highest.remoteCommitSha}) build (${prevBuild})`,
                actual: formatValue(manifest.build),
              });
            }
          } else {
            needsManualBuildCheck = true;
            warnings.push(
              `上一远端正式版本为 ${highest.tag}（远端提交 ${highest.remoteCommitSha}），但 apps/client/nsh.json 未包含合法 build；请人工核对上一正式版的 build，确认本次 build (${manifest.build}) 严格递增。`,
            );
          }
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    targetCommitSha: issues.length === 0 ? localHeadSha : null,
    remoteMainSha,
    originRepo,
    branch,
    targetStatus,
    remoteStatus,
    previousTag,
    previousVersion,
    previousPublished: parsedReleases.releases.some((r) => !r.draft && !r.prerelease && r.tagName === previousTag),
    needsManualPreviousVersionCheck,
    needsManualBuildCheck,
    warnings,
    issues,
  };
}

/**
 * Post-build local Git integrity check: ensures local HEAD still equals the pre-build commit SHA `A`,
 * the branch is still `main`, and no tracked/untracked source changes occurred during packaging.
 */
export function verifyPostbuildGitState(input: PostbuildGitStateInput): PostbuildGitStateResult {
  const exec = input.exec ?? defaultCommandRunner;
  const issues: VerificationIssue[] = [];
  let actualCommitSha: string | null = null;
  let branch: string | null = null;
  let clean = false;

  if (!GIT_SHA40_RE.test(input.expectedCommitSha)) {
    issues.push({
      file: "git",
      field: "expectedCommitSha",
      expected: "40-character lowercase hex commit SHA",
      actual: formatValue(input.expectedCommitSha),
    });
  }

  const headRes = exec("git", ["rev-parse", "--verify", "HEAD"], { cwd: input.cwd });
  if (headRes.error || headRes.status !== 0) {
    issues.push({
      file: "git",
      field: "HEAD",
      expected: input.expectedCommitSha,
      actual: formatCommandError("git", ["rev-parse", "--verify", "HEAD"], headRes),
    });
  } else {
    const sha = headRes.stdout.trim();
    if (!GIT_SHA40_RE.test(sha)) {
      issues.push({
        file: "git",
        field: "HEAD",
        expected: input.expectedCommitSha,
        actual: formatValue(sha),
      });
    } else {
      actualCommitSha = sha;
      if (sha !== input.expectedCommitSha) {
        issues.push({
          file: "git",
          field: "HEAD",
          expected: `${input.expectedCommitSha} (unchanged since pre-build)`,
          actual: `${sha} (local HEAD changed during build)`,
        });
      }
    }
  }

  const branchRes = exec("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: input.cwd });
  if (!branchRes.error && branchRes.status === 0) {
    const ref = branchRes.stdout.trim();
    branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    if (ref !== "refs/heads/main") {
      issues.push({
        file: "git",
        field: "branch",
        expected: '"main" (unchanged since pre-build)',
        actual: formatValue(branch),
      });
    }
  } else if (!branchRes.error && branchRes.status === 1 && branchRes.stderr.trim() === "") {
    issues.push({
      file: "git",
      field: "branch",
      expected: '"main" (unchanged since pre-build)',
      actual: "detached HEAD",
    });
  } else {
    issues.push({
      file: "git",
      field: "branch",
      expected: '"main" (unchanged since pre-build)',
      actual: formatCommandError("git", ["symbolic-ref", "--quiet", "HEAD"], branchRes),
    });
  }

  const statusRes = exec("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: input.cwd });
  if (statusRes.error || statusRes.status !== 0) {
    issues.push({
      file: "git",
      field: "worktree",
      expected: "clean working tree (unchanged during build)",
      actual: formatCommandError("git", ["status", "--porcelain", "--untracked-files=all"], statusRes),
    });
  } else {
    const dirtyLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (dirtyLines.length === 0) {
      clean = true;
    } else {
      const preview = dirtyLines.slice(0, 5).join("; ");
      const extra = dirtyLines.length > 5 ? ` (+${dirtyLines.length - 5} more)` : "";
      issues.push({
        file: "git",
        field: "worktree",
        expected: "clean working tree (unchanged during build)",
        actual: `${dirtyLines.length} dirty path(s): ${preview}${extra}`,
      });
    }
  }

  return {
    ok: issues.length === 0,
    actualCommitSha,
    branch,
    clean,
    issues,
  };
}

function formatValue(value: unknown): string {
  if (value === undefined) return "<missing>";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/** Pre-build validation of `apps/client/nsh.json` and local release tag ordering. */
export function validateReleaseManifest(
  input: ReleaseManifestInput,
  options: ManifestValidationOptions = {},
): ManifestValidationResult {
  const file = options.manifestFile ?? "apps/client/nsh.json";
  const issues: VerificationIssue[] = [];
  const warnings: string[] = [];

  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  if (typeof input.id !== "string" || rawId === "" || /\s/.test(input.id)) {
    issues.push({
      file,
      field: "id",
      expected: "non-empty bundle id without whitespace",
      actual: formatValue(input.id),
    });
  } else if (rawId.endsWith(".verify")) {
    issues.push({
      file,
      field: "id",
      expected: "production bundle id (not ending with .verify)",
      actual: formatValue(input.id),
    });
  }

  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  if (typeof input.name !== "string" || rawName === "") {
    issues.push({ file, field: "name", expected: "non-empty app name", actual: formatValue(input.name) });
  } else if (/\bverify$/i.test(rawName)) {
    issues.push({
      file,
      field: "name",
      expected: "production app name (not ending with Verify)",
      actual: formatValue(input.name),
    });
  }

  const rawVersion = typeof input.version === "string" ? input.version : "";
  if (typeof input.version !== "string" || rawVersion === "" || /\s/.test(rawVersion) || !parseSemver(rawVersion)) {
    issues.push({
      file,
      field: "version",
      expected: "valid semver string without whitespace (e.g. 0.2.0)",
      actual: formatValue(input.version),
    });
  }

  if (typeof input.build !== "number" || !Number.isSafeInteger(input.build) || input.build < 1) {
    issues.push({
      file,
      field: "build",
      expected: "positive integer >= 1",
      actual: formatValue(input.build),
    });
  }

  const rawGithub = typeof input.updater?.github === "string" ? input.updater.github.trim() : "";
  if (typeof input.updater?.github !== "string" || !GITHUB_REPO_RE.test(rawGithub)) {
    issues.push({
      file,
      field: "updater.github",
      expected: "GitHub repository in owner/repo format",
      actual: formatValue(input.updater?.github),
    });
  }

  let normalizedPublicKey = "";
  if (typeof input.updater?.publicKey !== "string") {
    issues.push({
      file,
      field: "updater.publicKey",
      expected: "canonical Base64-encoded 32-byte Ed25519 public key",
      actual: formatValue(input.updater?.publicKey),
    });
  } else {
    const decodedKey = decodeStrictBase64(input.updater.publicKey, ED25519_PUBLIC_KEY_BYTES, {
      allowEdgeWhitespace: true,
    });
    if (!decodedKey.ok) {
      issues.push({
        file,
        field: "updater.publicKey",
        expected: "canonical Base64-encoded 32-byte Ed25519 public key",
        actual: `${formatValue(input.updater.publicKey)} (${decodedKey.reason})`,
      });
    } else {
      normalizedPublicKey = decodedKey.normalized;
    }
  }

  let previousTag: string | null = null;
  let needsManualPreviousVersionCheck = false;

  if (!options.skipLocalTagCheck && parseSemver(rawVersion)) {
    const tagLookup =
      options.gitTags !== undefined
        ? { ok: true as const, tags: [...options.gitTags] }
        : readLocalVersionTags(options.cwd ?? process.cwd());

    if (!tagLookup.ok) {
      needsManualPreviousVersionCheck = true;
      warnings.push(
        `无法读取本地 git v* 标签（${tagLookup.reason}）：请人工核对上一正式版，确认本次 version (${rawVersion}) 高于上一正式版且 build (${String(input.build)}) 严格递增；不要将缺失本地标签当作首次发布。`,
      );
    } else {
      const targetTag = releaseTag(rawVersion);
      const parsedTags = tagLookup.tags
        .map((tag) => {
          const ver = tag.startsWith("v") ? tag.slice(1) : "";
          return parseSemver(ver) ? { tag, version: ver } : null;
        })
        .filter((entry): entry is { tag: string; version: string } => entry !== null);

      if (parsedTags.length === 0) {
        needsManualPreviousVersionCheck = true;
        warnings.push(
          `本地未发现任何 v* 正式版标签（缺少可信上一版记录）：请人工核对 GitHub Releases 上一正式版，确认本次 version (${rawVersion}) 高于上一正式版且 build (${String(input.build)}) 严格递增；不要将缺失本地标签当作首次发布。`,
        );
      } else {
        const sorted = [...parsedTags].toSorted((a, b) => compareSemver(a.version, b.version));
        const highest = sorted.at(-1)!;
        previousTag = highest.tag;

        if (tagLookup.tags.includes(targetTag)) {
          issues.push({
            file: "git tags",
            field: "tag",
            expected: `new release tag not already present (version must exceed ${highest.version}; changing build alone cannot trigger desktop full-package updates)`,
            actual: `${targetTag} already exists`,
          });
        } else {
          const cmp = compareSemver(rawVersion, highest.version);
          if (cmp <= 0) {
            issues.push({
              file,
              field: "version",
              expected: `version strictly greater than highest local release tag ${highest.tag} (${highest.version}; changing build alone cannot trigger desktop full-package updates)`,
              actual: rawVersion,
            });
          } else {
            const cwd = options.cwd ?? process.cwd();
            const prevManifest = options.readTagManifest
              ? options.readTagManifest(highest.tag)
              : options.gitTags === undefined
                ? readManifestFromGitRef(cwd, highest.tag)
                : null;
            const prevBuild =
              prevManifest &&
              prevManifest.version === highest.version &&
              typeof prevManifest.build === "number" &&
              Number.isSafeInteger(prevManifest.build) &&
              prevManifest.build >= 1
                ? prevManifest.build
                : null;
            if (prevBuild !== null) {
              if (typeof input.build === "number" && Number.isSafeInteger(input.build) && input.build <= prevBuild) {
                issues.push({
                  file,
                  field: "build",
                  expected: `positive integer strictly greater than previous release ${highest.tag} build (${prevBuild})`,
                  actual: formatValue(input.build),
                });
              }
            } else {
              warnings.push(
                `上一本地正式版标签为 ${highest.tag}（未能读取该标签的 build）；发布前请确认本次 build (${String(input.build)}) 严格大于上一正式版的 build。`,
              );
            }
          }
        }
      }
    }
  }

  const manifest: NormalizedReleaseManifest | null =
    issues.length === 0
      ? {
          id: rawId,
          name: rawName,
          version: rawVersion,
          build: input.build as number,
          updater: {
            github: rawGithub,
            publicKey: normalizedPublicKey,
          },
        }
      : null;

  return {
    ok: issues.length === 0,
    manifest,
    previousTag,
    needsManualPreviousVersionCheck,
    warnings,
    issues,
  };
}

function validateZipEntries(zipPath: string): void {
  const res = spawnSync("unzip", ["-Z1", zipPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    throw new Error(res.error?.message ?? (res.stderr.trim() || `unzip -Z1 exited with ${String(res.status)}`));
  }
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (rawLine === "") continue;
    if (rawLine.includes("\0") || rawLine.startsWith("/") || rawLine.startsWith("\\")) {
      throw new Error(`unsafe archive entry path: ${JSON.stringify(rawLine)}`);
    }
    const parts = rawLine.split(/[\\/]+/);
    if (parts.some((segment) => segment === "..")) {
      throw new Error(`archive entry contains parent traversal: ${JSON.stringify(rawLine)}`);
    }
  }
}

function defaultExtractZip(zipPath: string, destDir: string): void {
  validateZipEntries(zipPath);
  execFileSync("ditto", ["-x", "-k", zipPath, destDir], { stdio: ["ignore", "pipe", "pipe"] });
}

function isWithinDirectory(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && resolve(rootPath, rel) === candidatePath);
}

/** Rejects symlinks anywhere along the path from `boundaryRoot` to `targetPath` and enforces containment. */
function assertContainedWithoutSymlinks(
  boundaryRoot: string,
  targetPath: string,
  displayFile: string,
  issues: VerificationIssue[],
): boolean {
  const resolvedRoot = realpathSync(boundaryRoot);
  const absTarget = resolve(targetPath);
  if (!isWithinDirectory(resolve(boundaryRoot), absTarget)) {
    issues.push({
      file: displayFile,
      field: "path",
      expected: "path inside extracted archive root",
      actual: "escapes archive root",
    });
    return false;
  }
  const rel = relative(resolve(boundaryRoot), absTarget);
  const segments = rel.split(sep).filter(Boolean);
  let cursor = resolve(boundaryRoot);
  for (const segment of segments) {
    cursor = join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      return true;
    }
    if (stat.isSymbolicLink()) {
      issues.push({
        file: displayFile,
        field: "file",
        expected: "regular file/directory without symlinks inside archive",
        actual: `symlink at ${relative(resolve(boundaryRoot), cursor)}`,
      });
      return false;
    }
  }
  const parentPath = dirname(absTarget);
  if (existsSync(parentPath)) {
    const resolvedParent = realpathSync(parentPath);
    if (!isWithinDirectory(resolvedRoot, resolvedParent)) {
      issues.push({
        file: displayFile,
        field: "path",
        expected: "real path inside extracted archive root",
        actual: "resolves outside archive root",
      });
      return false;
    }
  }
  return true;
}

function defaultReadPlist(plistPath: string): Record<string, unknown> {
  const stdout = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed: unknown = JSON.parse(stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Info.plist did not decode to a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function checkRegularNonEmptyFile(
  filePath: string,
  displayFile: string,
  issues: VerificationIssue[],
  options: { requireNonWhitespaceText?: boolean; boundaryRoot?: string; metadataOnly?: "file" | "executable" } = {},
): { exists: boolean; size: number; bytes: Buffer | null } {
  if (options.boundaryRoot && !assertContainedWithoutSymlinks(options.boundaryRoot, filePath, displayFile, issues)) {
    return { exists: false, size: 0, bytes: null };
  }
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      issues.push({ file: displayFile, field: "file", expected: "existing non-empty file", actual: "<missing>" });
      return { exists: false, size: 0, bytes: null };
    }
    issues.push({
      file: displayFile,
      field: "file",
      expected: "readable file",
      actual: error instanceof Error ? error.message : String(error),
    });
    return { exists: false, size: 0, bytes: null };
  }
  if (stat.isSymbolicLink()) {
    issues.push({ file: displayFile, field: "file", expected: "regular file (not symlink)", actual: "symlink" });
    return { exists: false, size: 0, bytes: null };
  }
  if (!stat.isFile()) {
    issues.push({ file: displayFile, field: "file", expected: "regular file", actual: "not a regular file" });
    return { exists: false, size: 0, bytes: null };
  }
  if (stat.size === 0) {
    issues.push({ file: displayFile, field: "size", expected: "> 0 bytes", actual: "0 bytes" });
    return { exists: true, size: 0, bytes: null };
  }
  if (options.metadataOnly) {
    if (options.metadataOnly === "executable" && !(stat.mode & 0o100))
      issues.push({ file: displayFile, field: "mode", expected: "owner executable", actual: stat.mode.toString(8) });
    return { exists: true, size: stat.size, bytes: null };
  }
  try {
    const bytes = readFileSync(filePath);
    if (options.requireNonWhitespaceText && bytes.toString("utf8").trim().length === 0) {
      issues.push({
        file: displayFile,
        field: "content",
        expected: "non-empty non-whitespace text",
        actual: "whitespace only",
      });
      return { exists: true, size: bytes.length, bytes };
    }
    return { exists: true, size: bytes.length, bytes };
  } catch (error) {
    issues.push({
      file: displayFile,
      field: "file",
      expected: "readable file",
      actual: error instanceof Error ? error.message : String(error),
    });
    return { exists: false, size: 0, bytes: null };
  }
}

function readJsonObject(
  filePath: string,
  displayFile: string,
  issues: VerificationIssue[],
  options: { boundaryRoot?: string } = {},
): Record<string, unknown> | null {
  const checked = checkRegularNonEmptyFile(filePath, displayFile, issues, options);
  if (!checked.bytes) return null;
  try {
    const parsed: unknown = JSON.parse(checked.bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push({ file: displayFile, field: "json", expected: "JSON object", actual: typeof parsed });
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    issues.push({
      file: displayFile,
      field: "json",
      expected: "valid JSON object",
      actual: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function expectEqual(
  issues: VerificationIssue[],
  file: string,
  field: string,
  expected: string | number,
  actual: unknown,
): void {
  if (actual !== expected) {
    issues.push({
      file,
      field,
      expected: formatValue(expected),
      actual: formatValue(actual),
    });
  }
}

function expectPositiveInteger(issues: VerificationIssue[], file: string, field: string, actual: unknown): void {
  if (typeof actual !== "number" || !Number.isSafeInteger(actual) || actual < 1) {
    issues.push({
      file,
      field,
      expected: "positive integer >= 1",
      actual: formatValue(actual),
    });
  }
}

/** NSH emits at most one delta for our single --previous and omits it when savings are below 10%. */
function verifyDelta(deltas: unknown, input: VerifyReleaseArtifactsInput, issues: VerificationIssue[]): string | null {
  if (deltas === undefined) return null;
  const { manifest, arch, previousVersion } = input;
  const field = `platforms.${releasePlatformKey(arch)}.deltas`;
  const delta = Array.isArray(deltas) && deltas.length === 1 ? deltas[0] : null;
  if (!previousVersion || !delta || typeof delta !== "object" || Array.isArray(delta)) {
    issues.push({
      file: "latest.json",
      field,
      expected: previousVersion ? "one desktop delta" : "absent without a verified previous ZIP",
      actual: JSON.stringify(deltas),
    });
    return null;
  }
  const zip = releaseZipName(manifest.name, manifest.version, arch);
  const patch = `${zip.slice(0, -4)}.from-${previousVersion}.patch`;
  const url = `${releaseBaseUrl(manifest.updater.github, releaseTag(manifest.version))}/${patch}`;
  expectEqual(issues, "latest.json", `${field}[0].from`, previousVersion, delta.from);
  expectEqual(issues, "latest.json", `${field}[0].url`, url, delta.url);
  // NSH hashes the old and reconstructed app trees, not their ZIPs.
  for (const key of ["base", "result"]) {
    if (typeof delta[key] !== "string" || !SHA256_HEX_RE.test(delta[key]))
      issues.push({
        file: "latest.json",
        field: `${field}[0].${key}`,
        expected: "SHA-256 hex",
        actual: formatValue(delta[key]),
      });
  }
  const { bytes } = checkRegularNonEmptyFile(join(input.releaseDir, patch), patch, issues);
  if (bytes) {
    expectEqual(issues, "latest.json", `${field}[0].size`, bytes.length, delta.size);
    expectEqual(
      issues,
      "latest.json",
      `${field}[0].sha256`,
      createHash("sha256").update(bytes).digest("hex"),
      delta.sha256,
    );
  }
  return patch;
}

/**
 * Post-build read-only consistency check over the explicit release output files only.
 * Never scans for unrelated archives and never modifies any artifact.
 */
export function verifyReleaseArtifacts(input: VerifyReleaseArtifactsInput): ArtifactVerificationResult {
  const issues: VerificationIssue[] = [];
  const { manifest, arch, releaseDir } = input;
  const notesFile = input.notesFile ?? "release-notes.md";
  const expectedTag = releaseTag(manifest.version);
  const expectedTitle = expectedTag;
  const expectedPlatform = releasePlatformKey(arch);
  const expectedZipName = releaseZipName(manifest.name, manifest.version, arch);
  const expectedDmgName = releaseDmgName(expectedZipName);
  const expectedUrl = `${releaseBaseUrl(manifest.updater.github, expectedTag)}/${expectedZipName}`;

  // 1. Release coordinates & naming consistency
  expectEqual(issues, "release", "tag", expectedTag, input.tag);
  expectEqual(issues, "release", "title", expectedTitle, input.title);
  expectEqual(issues, "release", "zipName", expectedZipName, input.zipName);
  expectEqual(issues, "release", "dmgName", expectedDmgName, input.dmgName);

  // 2. Explicit output artifacts exist and are non-empty
  checkRegularNonEmptyFile(join(releaseDir, notesFile), notesFile, issues, { requireNonWhitespaceText: true });
  checkRegularNonEmptyFile(join(releaseDir, input.dmgName), input.dmgName, issues);

  const zipPath = join(releaseDir, input.zipName);
  const zipCheck = checkRegularNonEmptyFile(zipPath, input.zipName, issues);
  const actualZipSize = zipCheck.bytes ? zipCheck.bytes.length : null;
  const actualZipSha256 = zipCheck.bytes ? createHash("sha256").update(zipCheck.bytes).digest("hex") : null;

  const sigCheck = checkRegularNonEmptyFile(join(releaseDir, "latest.json.sig"), "latest.json.sig", issues, {
    requireNonWhitespaceText: true,
  });
  const signatureFilePresentAndNonEmpty =
    sigCheck.exists && sigCheck.bytes !== null && sigCheck.bytes.toString("utf8").trim().length > 0;

  // 3. latest.json raw bytes, cryptographic Ed25519 signature verification, and JSON/zip digest consistency
  const latestJsonCheck = checkRegularNonEmptyFile(join(releaseDir, "latest.json"), "latest.json", issues);
  let latestJson: Record<string, unknown> | null = null;
  if (latestJsonCheck.bytes) {
    try {
      const parsed: unknown = JSON.parse(latestJsonCheck.bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        issues.push({ file: "latest.json", field: "json", expected: "JSON object", actual: typeof parsed });
      } else {
        latestJson = parsed as Record<string, unknown>;
      }
    } catch (error) {
      issues.push({
        file: "latest.json",
        field: "json",
        expected: "valid JSON object",
        actual: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let cryptographicVerificationPerformed = false;
  let cryptographicVerificationPassed = false;
  if (signatureFilePresentAndNonEmpty && sigCheck.bytes && latestJsonCheck.bytes) {
    const cryptoResult = verifyUpdaterManifestSignature({
      publicKeyBase64: manifest.updater.publicKey,
      signatureText: sigCheck.bytes.toString("utf8"),
      latestJsonRawBytes: latestJsonCheck.bytes,
    });
    cryptographicVerificationPerformed = cryptoResult.performed;
    cryptographicVerificationPassed = cryptoResult.passed;
    if (cryptoResult.issue) {
      issues.push(cryptoResult.issue);
    }
  }

  let patchName: string | null = null;
  if (latestJson) {
    expectEqual(issues, "latest.json", "id", manifest.id, latestJson.id);
    expectEqual(issues, "latest.json", "version", manifest.version, latestJson.version);
    const platforms = latestJson.platforms;
    if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
      issues.push({
        file: "latest.json",
        field: "platforms",
        expected: `object containing ${expectedPlatform}`,
        actual: formatValue(platforms),
      });
    } else {
      const platformKeys = Object.keys(platforms as Record<string, unknown>).toSorted();
      if (platformKeys.length !== 1 || platformKeys[0] !== expectedPlatform) {
        issues.push({
          file: "latest.json",
          field: "platforms",
          expected: JSON.stringify([expectedPlatform]),
          actual: JSON.stringify(platformKeys),
        });
      }
      const entry = (platforms as Record<string, unknown>)[expectedPlatform];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        issues.push({
          file: "latest.json",
          field: `platforms.${expectedPlatform}`,
          expected: "platform artifact entry",
          actual: formatValue(entry),
        });
      } else {
        const record = entry as Record<string, unknown>;
        patchName = verifyDelta(record.deltas, input, issues);
        expectEqual(issues, "latest.json", `platforms.${expectedPlatform}.url`, expectedUrl, record.url);
        if (actualZipSize !== null) {
          expectEqual(issues, "latest.json", `platforms.${expectedPlatform}.size`, actualZipSize, record.size);
        }
        if (actualZipSha256 !== null) {
          expectEqual(issues, "latest.json", `platforms.${expectedPlatform}.sha256`, actualZipSha256, record.sha256);
        }
      }
    }
  }

  // 4. Inspect actual packaged .app inside the exact ZIP archive in a dedicated temp directory
  let hostMetaSummary: ArtifactVerificationSummary["hostMeta"] = null;
  if (zipCheck.bytes) {
    const extractDir = mkdtempSync(join(tmpdir(), "suco-verify-release-"));
    try {
      const extractZip = input.extractZip ?? defaultExtractZip;
      const readPlist = input.readPlist ?? defaultReadPlist;
      let extracted = false;
      try {
        extractZip(zipPath, extractDir);
        extracted = true;
      } catch (error) {
        issues.push({
          file: input.zipName,
          field: "archive",
          expected: "extractable macOS app zip archive",
          actual: error instanceof Error ? error.message : String(error),
        });
      }

      if (extracted) {
        const appName = `${manifest.name}.app`;
        const appDir = join(extractDir, appName);
        const appDirSafe = assertContainedWithoutSymlinks(extractDir, appDir, `${input.zipName}!/${appName}`, issues);
        const appDirStat = appDirSafe && existsSync(appDir) ? lstatSync(appDir) : null;
        if (appDirSafe && (!appDirStat || !appDirStat.isDirectory())) {
          issues.push({
            file: `${input.zipName}!/${appName}`,
            field: "bundle",
            expected: `directory ${appName}`,
            actual: "<missing>",
          });
        } else if (appDirSafe) {
          // 4.1 Contents/Info.plist
          const plistRel = `${appName}/Contents/Info.plist`;
          const plistPath = join(appDir, "Contents/Info.plist");
          const plistCheck = checkRegularNonEmptyFile(plistPath, plistRel, issues, { boundaryRoot: extractDir });
          if (plistCheck.bytes) {
            try {
              const plist = readPlist(plistPath);
              expectEqual(issues, plistRel, "CFBundleIdentifier", manifest.id, plist.CFBundleIdentifier);
              expectEqual(issues, plistRel, "CFBundleName", manifest.name, plist.CFBundleName);
              expectEqual(
                issues,
                plistRel,
                "CFBundleShortVersionString",
                manifest.version,
                plist.CFBundleShortVersionString,
              );
              expectEqual(issues, plistRel, "CFBundleVersion", String(manifest.build), plist.CFBundleVersion);
            } catch (error) {
              issues.push({
                file: plistRel,
                field: "plist",
                expected: "readable Info.plist",
                actual: error instanceof Error ? error.message : String(error),
              });
            }
          }

          // 4.2 Contents/Resources/nsh/app.json
          const appJsonRel = `${appName}/Contents/Resources/nsh/app.json`;
          const appJson = readJsonObject(join(appDir, "Contents/Resources/nsh/app.json"), appJsonRel, issues, {
            boundaryRoot: extractDir,
          });
          if (appJson) {
            expectEqual(issues, appJsonRel, "id", manifest.id, appJson.id);
            expectEqual(issues, appJsonRel, "name", manifest.name, appJson.name);
            expectEqual(issues, appJsonRel, "version", manifest.version, appJson.version);
          }

          // 4.3 Contents/Resources/nsh/assets/nsh-updater.json (must exist in production releases)
          const updaterRel = `${appName}/Contents/Resources/nsh/assets/nsh-updater.json`;
          const updaterJson = readJsonObject(
            join(appDir, "Contents/Resources/nsh/assets/nsh-updater.json"),
            updaterRel,
            issues,
            { boundaryRoot: extractDir },
          );
          if (updaterJson) {
            expectEqual(issues, updaterRel, "id", manifest.id, updaterJson.id);
            expectEqual(issues, updaterRel, "name", manifest.name, updaterJson.name);
            expectEqual(issues, updaterRel, "version", manifest.version, updaterJson.version);
            expectEqual(issues, updaterRel, "build", manifest.build, updaterJson.build);
            expectEqual(issues, updaterRel, "github", manifest.updater.github, updaterJson.github);
            const expectedKeyDecoded = decodeStrictBase64(manifest.updater.publicKey, ED25519_PUBLIC_KEY_BYTES, {
              allowEdgeWhitespace: true,
            });
            const expectedPublicKey = expectedKeyDecoded.ok
              ? expectedKeyDecoded.normalized
              : manifest.updater.publicKey;
            if (typeof updaterJson.publicKey !== "string") {
              issues.push({
                file: updaterRel,
                field: "publicKey",
                expected: formatValue(expectedPublicKey),
                actual: formatValue(updaterJson.publicKey),
              });
            } else {
              const actualKeyDecoded = decodeStrictBase64(updaterJson.publicKey, ED25519_PUBLIC_KEY_BYTES, {
                allowEdgeWhitespace: true,
              });
              if (!actualKeyDecoded.ok) {
                issues.push({
                  file: updaterRel,
                  field: "publicKey",
                  expected: "canonical Base64-encoded 32-byte Ed25519 public key",
                  actual: `${formatValue(updaterJson.publicKey)} (${actualKeyDecoded.reason})`,
                });
              } else {
                expectEqual(issues, updaterRel, "publicKey", expectedPublicKey, actualKeyDecoded.normalized);
              }
            }
          }

          // 4.4 Embedded Host bundle & stable build metadata (bound via hostSha256; no service startup, no regex over JS)
          const hostDir = join(appDir, BUNDLED_HOST_DIR);
          const hostRel = `${appName}/${BUNDLED_HOST_DIR}`;
          checkRegularNonEmptyFile(join(hostDir, "node"), `${hostRel}/node`, issues, {
            boundaryRoot: extractDir,
            metadataOnly: "executable",
          });
          for (const name of pdfFiles().keys()) {
            checkRegularNonEmptyFile(join(hostDir, "pdf", name), `${hostRel}/pdf/${name}`, issues, {
              boundaryRoot: extractDir,
              metadataOnly: "file",
            });
          }
          const hostMjsRel = `${hostRel}/host.mjs`;
          const hostMjsCheck = checkRegularNonEmptyFile(join(hostDir, "host.mjs"), hostMjsRel, issues, {
            boundaryRoot: extractDir,
          });
          const actualHostSha256 = hostMjsCheck.bytes
            ? createHash("sha256").update(hostMjsCheck.bytes).digest("hex")
            : null;

          const hostMetaRel = `${hostRel}/host-meta.json`;
          const hostMeta = readJsonObject(join(hostDir, "host-meta.json"), hostMetaRel, issues, {
            boundaryRoot: extractDir,
          });
          if (hostMeta) {
            hostMetaSummary = {
              version: hostMeta.version,
              build: hostMeta.build,
              protocolVersion: hostMeta.protocolVersion,
              schemaVersion: hostMeta.schemaVersion,
              hostSha256: hostMeta.hostSha256,
            };
            expectEqual(issues, hostMetaRel, "version", manifest.version, hostMeta.version);
            expectEqual(issues, hostMetaRel, "build", manifest.build, hostMeta.build);
            if (typeof hostMeta.hostSha256 !== "string" || !SHA256_HEX_RE.test(hostMeta.hostSha256)) {
              issues.push({
                file: hostMetaRel,
                field: "hostSha256",
                expected: "64-char lowercase hex sha256 of host.mjs",
                actual: formatValue(hostMeta.hostSha256),
              });
            } else if (actualHostSha256 !== null) {
              expectEqual(issues, hostMetaRel, "hostSha256", actualHostSha256, hostMeta.hostSha256);
            }
            if (input.expectedProtocolVersion !== undefined) {
              expectEqual(
                issues,
                hostMetaRel,
                "protocolVersion",
                input.expectedProtocolVersion,
                hostMeta.protocolVersion,
              );
            } else {
              expectPositiveInteger(issues, hostMetaRel, "protocolVersion", hostMeta.protocolVersion);
            }
            if (input.expectedSchemaVersion !== undefined) {
              expectEqual(issues, hostMetaRel, "schemaVersion", input.expectedSchemaVersion, hostMeta.schemaVersion);
            } else {
              expectPositiveInteger(issues, hostMetaRel, "schemaVersion", hostMeta.schemaVersion);
            }
          }
        }
      }
    } finally {
      rmSync(extractDir, { recursive: true, force: true });
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    summary: {
      tag: input.tag,
      title: input.title,
      platform: expectedPlatform,
      zipName: input.zipName,
      dmgName: input.dmgName,
      patchName,
      zipSize: actualZipSize,
      zipSha256: actualZipSha256,
      hostMeta: hostMetaSummary,
      signatureFilePresentAndNonEmpty,
      cryptographicVerificationPerformed,
      cryptographicVerificationPassed,
    },
  };
}

export function formatVerificationIssues(issues: readonly VerificationIssue[]): string {
  return issues
    .map(
      (issue, index) =>
        `${index + 1}. [${issue.file}] ${issue.field}: expected ${issue.expected}, actual ${issue.actual}`,
    )
    .join("\n");
}

export function formatVerificationSummary(result: ArtifactVerificationResult): string {
  const { summary } = result;
  const hostInfo = summary.hostMeta
    ? `version=${String(summary.hostMeta.version)} build=${String(summary.hostMeta.build)} protocol=${String(summary.hostMeta.protocolVersion)} schema=${String(summary.hostMeta.schemaVersion)}`
    : "unavailable";
  let sigLine: string;
  if (!summary.signatureFilePresentAndNonEmpty) {
    sigLine = "latest.json.sig 缺失或为空；未执行 Ed25519 密码学验签";
  } else if (!summary.cryptographicVerificationPerformed) {
    sigLine = "latest.json.sig 存在且非空；未执行 Ed25519 密码学验签（公钥/签名解码失败或缺少 latest.json 原始字节）";
  } else if (summary.cryptographicVerificationPassed) {
    sigLine = "latest.json.sig 存在且非空；已执行 Ed25519 密码学验签：通过";
  } else {
    sigLine = "latest.json.sig 存在且非空；已执行 Ed25519 密码学验签：失败";
  }
  const heading = result.ok ? "产物一致性校验通过" : "产物一致性校验失败";
  return [
    `${heading} (${summary.tag} / ${summary.platform})`,
    `  ZIP: ${summary.zipName} (${summary.zipSize ?? 0} bytes, sha256=${summary.zipSha256 ?? "n/a"})`,
    `  DMG: ${summary.dmgName}`,
    `  差分: ${summary.patchName ?? "仅整包"}`,
    `  Host: ${hostInfo}`,
    `  签名校验: ${sigLine}`,
  ].join("\n");
}

const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * Formats the final `gh release create` command ONLY when artifact & Ed25519 verification succeeded
 * and `targetCommitSha` is a full 40-character lowercase hex Git commit SHA.
 * Returns `null` on any failure so callers never emit an executable publish command without a pinned SHA.
 */
export function formatPublishCommand(input: {
  dir: string;
  tag: string;
  repo: string;
  targetCommitSha: string;
  title: string;
  notesFile: string;
  dmgName: string;
  zipName: string;
  verification: ArtifactVerificationResult;
}): string | null {
  if (!input.verification.ok) return null;
  if (
    !input.verification.summary.cryptographicVerificationPerformed ||
    !input.verification.summary.cryptographicVerificationPassed
  ) {
    return null;
  }
  if (typeof input.targetCommitSha !== "string" || !GIT_SHA40_RE.test(input.targetCommitSha)) {
    return null;
  }
  const args = [
    "gh",
    "release",
    "create",
    input.tag,
    "--repo",
    input.repo,
    "--target",
    input.targetCommitSha,
    "--title",
    input.title,
    "--notes-file",
    input.notesFile,
    basename(input.dmgName),
    basename(input.zipName),
    ...(input.verification.summary.patchName ? [input.verification.summary.patchName] : []),
    "latest.json",
    "latest.json.sig",
  ];
  return `cd ${shellQuote(input.dir)} && ${args.map(shellQuote).join(" ")}`;
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === resolve(fileURLToPath(metaUrl));
}

function runCli(): void {
  const args = process.argv.slice(2);
  let manifestPath = fileURLToPath(new URL("../apps/client/nsh.json", import.meta.url));
  let releaseDir: string | null = null;
  let zipArg: string | null = null;
  let dmgArg: string | null = null;
  let tagArg: string | null = null;
  let titleArg: string | null = null;
  let notesArg = "release-notes.md";
  let archArg: ReleaseArch = releaseArch();
  let manifestOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--manifest-only") manifestOnly = true;
    else if (arg === "--manifest" && args[i + 1]) manifestPath = resolve(args[++i]!);
    else if (arg === "--release-dir" && args[i + 1]) releaseDir = resolve(args[++i]!);
    else if (arg === "--zip" && args[i + 1]) zipArg = args[++i]!;
    else if (arg === "--dmg" && args[i + 1]) dmgArg = args[++i]!;
    else if (arg === "--tag" && args[i + 1]) tagArg = args[++i]!;
    else if (arg === "--title" && args[i + 1]) titleArg = args[++i]!;
    else if (arg === "--notes" && args[i + 1]) notesArg = args[++i]!;
    else if (arg === "--arch" && args[i + 1]) archArg = releaseArch(args[++i]!);
    else {
      process.stderr.write(
        "Usage: node scripts/verify-release.ts [--manifest <nsh.json>] [--manifest-only] [--release-dir <dir> [--zip <file>] [--dmg <file>] [--tag <tag>] [--title <title>] [--notes <file>] [--arch <aarch64|x86_64>]]\n",
      );
      process.exit(2);
    }
  }

  const rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReleaseManifestInput;
  const manifestCheck = validateReleaseManifest(rawManifest, {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    manifestFile: manifestPath,
  });

  for (const warning of manifestCheck.warnings) {
    process.stderr.write(`! ${warning}\n`);
  }

  if (!manifestCheck.ok || !manifestCheck.manifest) {
    process.stderr.write(`Release manifest check failed:\n${formatVerificationIssues(manifestCheck.issues)}\n`);
    process.exit(1);
  }

  if (manifestOnly || !releaseDir) {
    process.stdout.write(
      `Release manifest OK: ${manifestCheck.manifest.name} (${manifestCheck.manifest.id}) v${manifestCheck.manifest.version} (build ${manifestCheck.manifest.build})\n`,
    );
    return;
  }

  const manifest = manifestCheck.manifest;
  const expectedTag = releaseTag(manifest.version);
  const expectedZip = releaseZipName(manifest.name, manifest.version, archArg);
  const expectedDmg = releaseDmgName(expectedZip);

  const verification = verifyReleaseArtifacts({
    releaseDir,
    zipName: zipArg ?? expectedZip,
    dmgName: dmgArg ?? expectedDmg,
    tag: tagArg ?? expectedTag,
    title: titleArg ?? expectedTag,
    manifest,
    arch: archArg,
    previousVersion: manifestCheck.previousTag?.slice(1),
    notesFile: notesArg,
  });

  if (!verification.ok) {
    process.stderr.write(`Release artifact verification failed:\n${formatVerificationIssues(verification.issues)}\n`);
    process.exit(1);
  }

  process.stdout.write(`${formatVerificationSummary(verification)}\n`);
}

if (isMainModule(import.meta.url)) {
  runCli();
}

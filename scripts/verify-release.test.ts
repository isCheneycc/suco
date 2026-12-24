import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pdfFiles } from "../apps/agent-host/src/api/pdfAssets.ts";
import {
  releaseArch,
  releaseBaseUrl,
  releaseDmgName,
  releasePlatformKey,
  releaseTag,
  releaseZipName,
} from "./macos-distribution.ts";
import { downloadPreviousZip } from "./previous-release.ts";
import {
  type CommandExecResult,
  type CommandRunner,
  compareSemver,
  decodeStrictBase64,
  formatPublishCommand,
  formatVerificationIssues,
  formatVerificationSummary,
  type NormalizedReleaseManifest,
  parseGitHubRepoFromRemoteUrl,
  parseGitLsRemoteOutput,
  parseSemver,
  sanitizeRemoteUrlForError,
  validateReleaseManifest,
  verifyPostbuildGitState,
  verifyPrebuildGitAndRemote,
  verifyReleaseArtifacts,
  verifyUpdaterManifestSignature,
} from "./verify-release.ts";

const COMMIT_A = "38d4e56c8bce3a7b6f3f19c5bfdfdf1406c12925";
const COMMIT_B = "9f8e7d6c5b4a392817161514131211100f0e0d0c";
const TAG_OBJ_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TAG_COMMIT_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const NSH_SIGNATURE_PREFIX = Buffer.from("nsh-updater-manifest\0", "ascii");

function createEphemeralEd25519KeyPair(): {
  publicKeyBase64: string;
  privateKey: KeyObject;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  // RFC 8410 Ed25519 SPKI DER = 12-byte header + 32-byte raw public key
  return {
    publicKeyBase64: spkiDer.subarray(12).toString("base64"),
    privateKey,
  };
}

function signUpdaterManifest(
  privateKey: KeyObject,
  rawManifestBytes: Buffer,
  prefix: Buffer = NSH_SIGNATURE_PREFIX,
): string {
  const payload = Buffer.concat([prefix, rawManifestBytes]);
  return `${sign(null, payload, privateKey).toString("base64")}\n`;
}

const TEST_KEYPAIR = createEphemeralEd25519KeyPair();

const SAMPLE_MANIFEST: NormalizedReleaseManifest = {
  id: "dev.suco.app",
  name: "Suco",
  version: "0.2.0",
  build: 2,
  updater: {
    github: "isCheneycc/suco",
    publicKey: TEST_KEYPAIR.publicKeyBase64,
  },
};

function readJsonPlist(plistPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(plistPath, "utf8")) as Record<string, unknown>;
}

interface FixtureOverrides {
  manifest?: NormalizedReleaseManifest;
  signingPrivateKey?: KeyObject;
  signaturePrefix?: Buffer;
  tag?: string;
  title?: string;
  zipName?: string;
  dmgName?: string;
  notesContent?: string | null;
  dmgContent?: Buffer | null;
  zipContent?: Buffer;
  sigContent?: string | null;
  deltas?: unknown;
  latestJson?: Record<string, unknown> | null;
  latestJsonRaw?: string | null;
  plist?: Record<string, unknown> | null;
  appJson?: Record<string, unknown> | null;
  updaterJson?: Record<string, unknown> | null;
  hostMjsContent?: string | null;
  hostMeta?: Record<string, unknown> | null;
  omitAppDir?: boolean;
  extraStaleZip?: boolean;
}

function withReleaseFixture(
  overrides: FixtureOverrides,
  run: (ctx: {
    dir: string;
    manifest: NormalizedReleaseManifest;
    zipName: string;
    dmgName: string;
    tag: string;
    title: string;
    extractZip: (zipPath: string, destDir: string) => void;
    readPlist: (plistPath: string) => Record<string, unknown>;
  }) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "suco-verify-release-test-"));
  try {
    const manifest = overrides.manifest ?? SAMPLE_MANIFEST;
    const arch = "aarch64" as const;
    const expectedTag = releaseTag(manifest.version);
    const expectedZipName = releaseZipName(manifest.name, manifest.version, arch);
    const expectedDmgName = releaseDmgName(expectedZipName);
    const expectedPlatform = releasePlatformKey(arch);

    const tag = overrides.tag ?? expectedTag;
    const title = overrides.title ?? expectedTag;
    const zipName = overrides.zipName ?? expectedZipName;
    const dmgName = overrides.dmgName ?? expectedDmgName;

    if (overrides.notesContent !== null) {
      writeFileSync(join(dir, "release-notes.md"), overrides.notesContent ?? "Suco 0.2.0 release notes.\n", "utf8");
    }

    if (overrides.dmgContent !== null) {
      writeFileSync(join(dir, dmgName), overrides.dmgContent ?? Buffer.from("fake-dmg-payload-0.2.0"));
    }

    const zipBytes = overrides.zipContent ?? Buffer.from("fake-zip-payload-0.2.0-build-2");
    writeFileSync(join(dir, zipName), zipBytes);

    if (overrides.extraStaleZip) {
      writeFileSync(join(dir, "Suco-0.1.0-macos-aarch64.zip"), Buffer.from("stale-archive-from-previous-run"));
    }

    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    const defaultLatestJson = {
      id: manifest.id,
      version: manifest.version,
      notes: "Suco 0.2.0 release notes.\n",
      platforms: {
        [expectedPlatform]: {
          url: `${releaseBaseUrl(manifest.updater.github, expectedTag)}/${expectedZipName}`,
          sha256,
          size: zipBytes.length,
          deltas: overrides.deltas,
        },
      },
    };
    let latestJsonBytes: Buffer | null = null;
    if (overrides.latestJsonRaw !== undefined) {
      if (overrides.latestJsonRaw !== null) {
        latestJsonBytes = Buffer.from(overrides.latestJsonRaw, "utf8");
        writeFileSync(join(dir, "latest.json"), latestJsonBytes);
      }
    } else if (overrides.latestJson !== null) {
      // Preserve trailing newline just like `nsh update-manifest` output on disk.
      latestJsonBytes = Buffer.from(`${JSON.stringify(overrides.latestJson ?? defaultLatestJson, null, 2)}\n`, "utf8");
      writeFileSync(join(dir, "latest.json"), latestJsonBytes);
    }

    if (overrides.sigContent !== null) {
      const sigContent =
        overrides.sigContent !== undefined
          ? overrides.sigContent
          : signUpdaterManifest(
              overrides.signingPrivateKey ?? TEST_KEYPAIR.privateKey,
              latestJsonBytes ?? Buffer.from("{}\n", "utf8"),
              overrides.signaturePrefix ?? NSH_SIGNATURE_PREFIX,
            );
      writeFileSync(join(dir, "latest.json.sig"), sigContent, "utf8");
    }

    const plistData: Record<string, unknown> | null =
      overrides.plist === null
        ? null
        : (overrides.plist ?? {
            CFBundleIdentifier: manifest.id,
            CFBundleName: manifest.name,
            CFBundleShortVersionString: manifest.version,
            CFBundleVersion: String(manifest.build),
          });

    const extractZip = (zipPath: string, destDir: string) => {
      assert.equal(zipPath, join(dir, zipName), "verifier must inspect only the explicit release zip");
      if (overrides.omitAppDir) return;
      const appDir = join(destDir, `${manifest.name}.app`);
      mkdirSync(join(appDir, "Contents/Resources/nsh/assets"), { recursive: true });
      const host = join(appDir, "Contents/Resources/nsh/assets/.nsh/host");
      mkdirSync(join(host, "pdf/cmaps"), { recursive: true });
      writeFileSync(join(host, "node"), "node", { mode: 0o755 });
      for (const name of pdfFiles().keys()) writeFileSync(join(host, "pdf", name), "pdf");

      if (plistData !== null) {
        writeFileSync(join(appDir, "Contents/Info.plist"), JSON.stringify(plistData), "utf8");
      }

      if (overrides.appJson !== null) {
        const appJson = overrides.appJson ?? {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
        };
        writeFileSync(join(appDir, "Contents/Resources/nsh/app.json"), JSON.stringify(appJson), "utf8");
      }

      if (overrides.updaterJson !== null) {
        const updaterJson = overrides.updaterJson ?? {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          build: manifest.build,
          github: manifest.updater.github,
          publicKey: manifest.updater.publicKey,
        };
        writeFileSync(
          join(appDir, "Contents/Resources/nsh/assets/nsh-updater.json"),
          JSON.stringify(updaterJson),
          "utf8",
        );
      }

      const hostMjsBytes =
        overrides.hostMjsContent !== null
          ? Buffer.from(overrides.hostMjsContent ?? "// bundled host stub\n", "utf8")
          : null;
      if (hostMjsBytes !== null) {
        writeFileSync(join(host, "host.mjs"), hostMjsBytes);
      }

      if (overrides.hostMeta !== null) {
        const hostSha256 = createHash("sha256")
          .update(hostMjsBytes ?? Buffer.from("// bundled host stub\n", "utf8"))
          .digest("hex");
        const hostMeta = overrides.hostMeta ?? {
          version: manifest.version,
          build: manifest.build,
          protocolVersion: 34,
          schemaVersion: 38,
          hostSha256,
        };
        writeFileSync(join(host, "host-meta.json"), JSON.stringify(hostMeta), "utf8");
      }
    };

    run({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist: readJsonPlist });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface MockGitAndRemoteState {
  status?: CommandExecResult;
  branch?: CommandExecResult;
  head?: CommandExecResult;
  originUrl?: CommandExecResult;
  lsRemote?: CommandExecResult;
  ghRepo?: CommandExecResult;
  ghReleases?: CommandExecResult;
  gitShowByRef?: Record<string, CommandExecResult>;
}

function okExec(stdout: string): CommandExecResult {
  return { status: 0, stdout, stderr: "" };
}

function createMockExec(state: MockGitAndRemoteState = {}): {
  exec: CommandRunner;
  calls: Array<{ cmd: string; args: readonly string[] }>;
} {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const defaults: Required<Omit<MockGitAndRemoteState, "gitShowByRef">> = {
    status: okExec(""),
    branch: okExec("refs/heads/main\n"),
    head: okExec(`${COMMIT_A}\n`),
    originUrl: okExec("git@github.com:isCheneycc/suco.git\n"),
    lsRemote: okExec(
      `${COMMIT_A}\trefs/heads/main\n${TAG_OBJ_SHA}\trefs/tags/v0.1.0\n${TAG_COMMIT_SHA}\trefs/tags/v0.1.0^{}\n`,
    ),
    ghRepo: okExec(
      JSON.stringify({
        full_name: "isCheneycc/suco",
        permissions: { admin: true, push: true, pull: true },
      }),
    ),
    ghReleases: okExec(
      JSON.stringify([
        [
          {
            tag_name: "v0.1.0",
            name: "v0.1.0",
            draft: false,
            prerelease: false,
            html_url: "https://github.com/isCheneycc/suco/releases/tag/v0.1.0",
          },
        ],
      ]),
    ),
  };

  const exec: CommandRunner = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git") {
      if (args[0] === "status") return state.status ?? defaults.status;
      if (args[0] === "symbolic-ref") return state.branch ?? defaults.branch;
      if (args[0] === "rev-parse") return state.head ?? defaults.head;
      if (args[0] === "remote" && args[1] === "get-url") return state.originUrl ?? defaults.originUrl;
      if (args[0] === "ls-remote") return state.lsRemote ?? defaults.lsRemote;
      if (args[0] === "show") {
        const spec = args[1] ?? "";
        const ref = spec.split(":")[0] ?? "";
        if (state.gitShowByRef && ref in state.gitShowByRef) {
          return state.gitShowByRef[ref]!;
        }
        return {
          status: 128,
          stdout: "",
          stderr: `fatal: path 'apps/client/nsh.json' does not exist in '${ref}'\n`,
        };
      }
    }
    if (cmd === "gh" && args[0] === "api") {
      if (args.includes("--paginate")) return state.ghReleases ?? defaults.ghReleases;
      return state.ghRepo ?? defaults.ghRepo;
    }
    throw new Error(`Unexpected mocked command: ${cmd} ${args.join(" ")}`);
  };

  return { exec, calls };
}

describe("macos-distribution shared naming helpers", () => {
  test("derive canonical arch, platform key, zip/dmg names, tag, and download base URL", () => {
    assert.equal(releaseArch("arm64"), "aarch64");
    assert.equal(releaseArch("aarch64"), "aarch64");
    assert.equal(releaseArch("x64"), "x86_64");
    assert.equal(releaseArch("x86_64"), "x86_64");
    assert.throws(() => releaseArch("riscv64"), /Unsupported macOS release architecture/);

    assert.equal(releasePlatformKey("aarch64"), "macos-aarch64");
    const zip = releaseZipName("Suco", "0.2.0", "aarch64");
    assert.equal(zip, "Suco-0.2.0-macos-aarch64.zip");
    assert.equal(releaseDmgName(zip), "Suco-0.2.0-macos-aarch64.dmg");
    assert.equal(releaseDmgName(`/tmp/out/${zip}`), "Suco-0.2.0-macos-aarch64.dmg");
    assert.equal(releaseTag("0.2.0"), "v0.2.0");
    assert.equal(
      releaseBaseUrl("isCheneycc/suco", "v0.2.0"),
      "https://github.com/isCheneycc/suco/releases/download/v0.2.0",
    );
  });
});

describe("validateReleaseManifest", () => {
  test("accepts a valid production manifest newer than existing local tags", () => {
    const result = validateReleaseManifest(SAMPLE_MANIFEST, { gitTags: ["v0.1.0"] });
    assert.equal(result.ok, true);
    assert.equal(result.previousTag, "v0.1.0");
    assert.equal(result.needsManualPreviousVersionCheck, false);
    assert.deepEqual(result.issues, []);
    assert.equal(result.manifest?.version, "0.2.0");
    assert.equal(result.manifest?.build, 2);
  });

  test("warns to verify previous release manually when no local v* tags exist (never assumes first release)", () => {
    const result = validateReleaseManifest(SAMPLE_MANIFEST, { gitTags: [] });
    assert.equal(result.ok, true);
    assert.equal(result.previousTag, null);
    assert.equal(result.needsManualPreviousVersionCheck, true);
    assert.ok(result.warnings.some((w) => w.includes("人工核对") && w.includes("不要将缺失本地标签当作首次发布")));
  });

  test("rejects duplicate version tag even if build was incremented", () => {
    const result = validateReleaseManifest({ ...SAMPLE_MANIFEST, version: "0.1.0", build: 2 }, { gitTags: ["v0.1.0"] });
    assert.equal(result.ok, false);
    assert.equal(result.manifest, null);
    assert.ok(result.issues.some((i) => i.field === "tag" && i.actual.includes("v0.1.0 already exists")));
    assert.ok(result.issues.some((i) => i.expected.includes("changing build alone cannot trigger")));
  });

  test("rejects version lower than an existing local release tag", () => {
    const result = validateReleaseManifest(
      { ...SAMPLE_MANIFEST, version: "0.1.5", build: 3 },
      { gitTags: ["v0.1.0", "v0.2.0"] },
    );
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.field === "version" && i.expected.includes("v0.2.0")));
  });

  test("rejects verify identity, invalid build, and invalid updater fields including malformed Ed25519 publicKey", () => {
    const result = validateReleaseManifest(
      {
        id: "dev.suco.app.verify",
        name: "Suco Verify",
        version: "0.2.0 beta",
        build: 0,
        updater: { github: "not-a-repo", publicKey: "  " },
      },
      { gitTags: [] },
    );
    assert.equal(result.ok, false);
    const fields = new Set(result.issues.map((i) => i.field));
    assert.ok(fields.has("id"));
    assert.ok(fields.has("name"));
    assert.ok(fields.has("version"));
    assert.ok(fields.has("build"));
    assert.ok(fields.has("updater.github"));
    assert.ok(fields.has("updater.publicKey"));

    const shortKey = validateReleaseManifest(
      {
        ...SAMPLE_MANIFEST,
        updater: { github: SAMPLE_MANIFEST.updater.github, publicKey: Buffer.alloc(31).toString("base64") },
      },
      { gitTags: ["v0.1.0"] },
    );
    assert.equal(shortKey.ok, false);
    assert.ok(shortKey.issues.some((i) => i.field === "updater.publicKey" && i.actual.includes("31 bytes")));
  });
});

describe("verifyReleaseArtifacts & Ed25519 cryptographic signature verification", () => {
  test("passes on complete consistent virtual 0.2.0/build 2 release with real Ed25519 signature and pinned --target SHA", () => {
    withReleaseFixture(
      { extraStaleZip: true },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, true, formatVerificationIssues(result.issues));
        assert.deepEqual(result.issues, []);
        assert.equal(result.summary.signatureFilePresentAndNonEmpty, true);
        assert.equal(result.summary.cryptographicVerificationPerformed, true);
        assert.equal(result.summary.cryptographicVerificationPassed, true);
        assert.equal(result.summary.hostMeta?.version, "0.2.0");
        assert.equal(result.summary.hostMeta?.build, 2);

        const summaryText = formatVerificationSummary(result);
        assert.match(summaryText, /存在且非空/);
        assert.match(summaryText, /已执行 Ed25519 密码学验签：通过/);

        const cmd = formatPublishCommand({
          dir,
          tag,
          repo: manifest.updater.github,
          targetCommitSha: COMMIT_A,
          title,
          notesFile: "release-notes.md",
          dmgName,
          zipName,
          verification: result,
        });
        assert.ok(cmd !== null);
        assert.equal(
          cmd,
          `cd '${dir}' && 'gh' 'release' 'create' 'v0.2.0' '--repo' 'isCheneycc/suco' '--target' '${COMMIT_A}' '--title' 'v0.2.0' '--notes-file' 'release-notes.md' 'Suco-0.2.0-macos-aarch64.dmg' 'Suco-0.2.0-macos-aarch64.zip' 'latest.json' 'latest.json.sig'`,
        );
      },
    );
  });

  test("accepts leading/trailing ASCII whitespace in latest.json.sig and preserves exact trailing newline of latest.json", () => {
    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const rawLatest = readFileSync(join(dir, "latest.json"));
      assert.equal(rawLatest.at(-1), 0x0a, "fixture latest.json must keep trailing newline");
      const rawSig = signUpdaterManifest(TEST_KEYPAIR.privateKey, rawLatest).trim();
      writeFileSync(join(dir, "latest.json.sig"), `  \t${rawSig}\r\n  `, "utf8");

      const result = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      assert.equal(result.ok, true, formatVerificationIssues(result.issues));
      assert.equal(result.summary.cryptographicVerificationPerformed, true);
      assert.equal(result.summary.cryptographicVerificationPassed, true);
    });
  });

  test("fails Ed25519 verification when latest.json gets an extra space, loses trailing newline, or has a 1-byte edit", () => {
    // 1. Extra space (identical JSON semantics, different raw bytes)
    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const original = readFileSync(join(dir, "latest.json"), "utf8");
      const tampered = original.replace('"version": "0.2.0"', '"version":  "0.2.0"');
      assert.notEqual(tampered, original);
      writeFileSync(join(dir, "latest.json"), tampered, "utf8");

      const result = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      assert.equal(result.ok, false);
      assert.equal(result.summary.signatureFilePresentAndNonEmpty, true);
      assert.equal(result.summary.cryptographicVerificationPerformed, true);
      assert.equal(result.summary.cryptographicVerificationPassed, false);
      assert.ok(result.issues.some((i) => i.file === "latest.json.sig" && i.field === "signature"));
      assert.match(formatVerificationSummary(result), /已执行 Ed25519 密码学验签：失败/);
      assert.equal(
        formatPublishCommand({
          dir,
          tag,
          repo: manifest.updater.github,
          targetCommitSha: COMMIT_A,
          title,
          notesFile: "release-notes.md",
          dmgName,
          zipName,
          verification: result,
        }),
        null,
      );
    });

    // 2. Trailing newline stripped (raw bytes changed)
    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const original = readFileSync(join(dir, "latest.json"), "utf8");
      writeFileSync(join(dir, "latest.json"), original.trimEnd(), "utf8");

      const result = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      assert.equal(result.ok, false);
      assert.equal(result.summary.cryptographicVerificationPerformed, true);
      assert.equal(result.summary.cryptographicVerificationPassed, false);
    });

    // 3. Single-byte tamper in notes text
    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const original = readFileSync(join(dir, "latest.json"), "utf8");
      writeFileSync(join(dir, "latest.json"), original.replace("release notes.", "release notes!"), "utf8");

      const result = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      assert.equal(result.ok, false);
      assert.equal(result.summary.cryptographicVerificationPerformed, true);
      assert.equal(result.summary.cryptographicVerificationPassed, false);
    });
  });

  test("rejects corrupted, non-canonical, internal-whitespace, or wrong-length Base64 signatures and distinguishes unperformed verification", () => {
    const sampleBytes = Buffer.from('{"version":"0.2.0"}\n', "utf8");
    const validSig = signUpdaterManifest(TEST_KEYPAIR.privateKey, sampleBytes).trim();
    // Create a non-canonical Base64 string: 64 bytes -> 86 Base64 chars + "==", last char has 4 unused low bits.
    const char86 = validSig[85]!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const nonCanonicalChar = alphabet[(alphabet.indexOf(char86) ^ 0x01) & 0x3f]!;
    const nonCanonicalSig = `${validSig.slice(0, 85)}${nonCanonicalChar}==`;
    // Confirm Node's permissive Buffer.from would decode it to the same 64 bytes, while decodeStrictBase64 rejects it.
    assert.deepEqual(Buffer.from(nonCanonicalSig, "base64"), Buffer.from(validSig, "base64"));
    assert.equal(decodeStrictBase64(nonCanonicalSig, 64).ok, false);

    const badSignatures: Array<{ label: string; value: string; reasonPattern: RegExp }> = [
      {
        label: "internal space",
        value: `${validSig.slice(0, 10)} ${validSig.slice(10)}`,
        reasonPattern: /internal whitespace/,
      },
      {
        label: "internal newline",
        value: `${validSig.slice(0, 44)}\n${validSig.slice(44)}`,
        reasonPattern: /internal whitespace/,
      },
      { label: "non-ASCII edge whitespace", value: `\u00a0${validSig}`, reasonPattern: /non-ASCII/ },
      { label: "illegal Base64 char", value: `${validSig.slice(0, 84)}-_==`, reasonPattern: /invalid standard Base64/ },
      { label: "missing padding", value: validSig.replace(/=+$/, ""), reasonPattern: /invalid standard Base64/ },
      { label: "non-canonical trailing bits", value: nonCanonicalSig, reasonPattern: /non-canonical/ },
      {
        label: "63-byte decoded length",
        value: Buffer.alloc(63, 7).toString("base64"),
        reasonPattern: /63 bytes, expected 64 bytes/,
      },
      {
        label: "65-byte decoded length",
        value: Buffer.alloc(65, 7).toString("base64"),
        reasonPattern: /65 bytes, expected 64 bytes/,
      },
      {
        label: "32-byte decoded length",
        value: Buffer.alloc(32, 7).toString("base64"),
        reasonPattern: /32 bytes, expected 64 bytes/,
      },
    ];

    for (const { label, value, reasonPattern } of badSignatures) {
      withReleaseFixture(
        { sigContent: value },
        ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
          const result = verifyReleaseArtifacts({
            releaseDir: dir,
            zipName,
            dmgName,
            tag,
            title,
            manifest,
            arch: "aarch64",
            extractZip,
            readPlist,
          });
          assert.equal(result.ok, false, `expected failure for ${label}`);
          assert.equal(result.summary.signatureFilePresentAndNonEmpty, true, `file present for ${label}`);
          assert.equal(result.summary.cryptographicVerificationPerformed, false, `not performed for ${label}`);
          assert.equal(result.summary.cryptographicVerificationPassed, false, `not passed for ${label}`);
          assert.ok(
            result.issues.some(
              (i) => i.file === "latest.json.sig" && i.field === "signature" && reasonPattern.test(i.actual),
            ),
            `expected issue matching ${reasonPattern} for ${label}, got: ${formatVerificationIssues(result.issues)}`,
          );
        },
      );
    }
  });

  test("fails Ed25519 verification on wrong public key or wrong signature context prefix", () => {
    const otherKeyPair = createEphemeralEd25519KeyPair();

    // 1. Signed by a different keypair than manifest.updater.publicKey
    withReleaseFixture(
      { signingPrivateKey: otherKeyPair.privateKey },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });
        assert.equal(result.ok, false);
        assert.equal(result.summary.signatureFilePresentAndNonEmpty, true);
        assert.equal(result.summary.cryptographicVerificationPerformed, true);
        assert.equal(result.summary.cryptographicVerificationPassed, false);
      },
    );

    // 2. Signed without `nsh-updater-manifest\0` prefix
    withReleaseFixture(
      { signaturePrefix: Buffer.alloc(0) },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });
        assert.equal(result.ok, false);
        assert.equal(result.summary.cryptographicVerificationPerformed, true);
        assert.equal(result.summary.cryptographicVerificationPassed, false);
      },
    );

    // 3. Signed with prefix missing trailing NUL byte
    const missingNul = verifyUpdaterManifestSignature({
      publicKeyBase64: TEST_KEYPAIR.publicKeyBase64,
      signatureText: signUpdaterManifest(
        TEST_KEYPAIR.privateKey,
        Buffer.from('{"id":"dev.suco.app"}\n', "utf8"),
        Buffer.from("nsh-updater-manifest", "ascii"),
      ),
      latestJsonRawBytes: Buffer.from('{"id":"dev.suco.app"}\n', "utf8"),
    });
    assert.equal(missingNul.performed, true);
    assert.equal(missingNul.passed, false);

    // 4. Signed with wrong prefix
    const wrongPrefix = verifyUpdaterManifestSignature({
      publicKeyBase64: TEST_KEYPAIR.publicKeyBase64,
      signatureText: signUpdaterManifest(
        TEST_KEYPAIR.privateKey,
        Buffer.from('{"id":"dev.suco.app"}\n', "utf8"),
        Buffer.from("other-updater-manifest\0", "ascii"),
      ),
      latestJsonRawBytes: Buffer.from('{"id":"dev.suco.app"}\n', "utf8"),
    });
    assert.equal(wrongPrefix.performed, true);
    assert.equal(wrongPrefix.passed, false);

    // 5. Invalid public key length passed directly to verifier
    const badPubKey = verifyUpdaterManifestSignature({
      publicKeyBase64: Buffer.alloc(33, 1).toString("base64"),
      signatureText: signUpdaterManifest(TEST_KEYPAIR.privateKey, Buffer.from("{}\n", "utf8")),
      latestJsonRawBytes: Buffer.from("{}\n", "utf8"),
    });
    assert.equal(badPubKey.performed, false);
    assert.equal(badPubKey.passed, false);
    assert.equal(badPubKey.issue?.field, "updater.publicKey");
  });

  test("fails when nsh-updater.json is missing (ordinary Verify bundle disguised as release) and suppresses publish command", () => {
    withReleaseFixture(
      { updaterJson: null },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.file.endsWith("nsh-updater.json") && i.actual === "<missing>"));
        assert.equal(
          formatPublishCommand({
            dir,
            tag,
            repo: manifest.updater.github,
            targetCommitSha: COMMIT_A,
            title,
            notesFile: "release-notes.md",
            dmgName,
            zipName,
            verification: result,
          }),
          null,
        );
      },
    );
  });

  test("fails on mismatched Info.plist CFBundleVersion / build number", () => {
    withReleaseFixture(
      {
        plist: {
          CFBundleIdentifier: SAMPLE_MANIFEST.id,
          CFBundleName: SAMPLE_MANIFEST.name,
          CFBundleShortVersionString: SAMPLE_MANIFEST.version,
          CFBundleVersion: "1",
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(
          result.issues.some(
            (i) =>
              i.file.endsWith("Info.plist") &&
              i.field === "CFBundleVersion" &&
              i.expected === '"2"' &&
              i.actual === '"1"',
          ),
        );
      },
    );
  });

  test("requires a runnable Node and the PDF worker inside NSH assets", () => {
    withReleaseFixture({}, (ctx) => {
      const result = verifyReleaseArtifacts({
        ...ctx,
        releaseDir: ctx.dir,
        arch: "aarch64",
        extractZip(zip, dir) {
          ctx.extractZip(zip, dir);
          const host = join(dir, "Suco.app/Contents/Resources/nsh/assets/.nsh/host");
          chmodSync(join(host, "node"), 0o644);
          rmSync(join(host, "pdf/pdf.worker.mjs"));
        },
      });
      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => i.file.endsWith("/node") && i.field === "mode"));
      assert.ok(result.issues.some((i) => i.file.endsWith("/pdf/pdf.worker.mjs") && i.actual === "<missing>"));
    });
  });

  test("fails on stale Host version or build in host-meta.json and when host-meta.json is missing", () => {
    withReleaseFixture(
      { hostMeta: { version: "0.1.0", build: 1, protocolVersion: 34, schemaVersion: 38 } },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.file.endsWith("host-meta.json") && i.field === "version"));
        assert.ok(result.issues.some((i) => i.file.endsWith("host-meta.json") && i.field === "build"));
      },
    );

    withReleaseFixture({ hostMeta: null }, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const result = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });

      assert.equal(result.ok, false);
      assert.ok(result.issues.some((i) => i.file.endsWith("host-meta.json") && i.actual === "<missing>"));
    });
  });

  test("fails on mismatched tag, title, and latest.json download URL", () => {
    const zipBytes = Buffer.from("zip-bytes-for-url-test");
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    withReleaseFixture(
      {
        tag: "v0.1.0",
        title: "Suco 0.1.0",
        zipContent: zipBytes,
        latestJson: {
          id: SAMPLE_MANIFEST.id,
          version: SAMPLE_MANIFEST.version,
          platforms: {
            "macos-aarch64": {
              url: "https://github.com/isCheneycc/suco/releases/download/v0.1.0/Suco-0.1.0-macos-aarch64.zip",
              sha256,
              size: zipBytes.length,
            },
          },
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.file === "release" && i.field === "tag"));
        assert.ok(result.issues.some((i) => i.file === "release" && i.field === "title"));
        assert.ok(result.issues.some((i) => i.file === "latest.json" && i.field === "platforms.macos-aarch64.url"));
      },
    );
  });

  test("fails when DMG or latest.json.sig is missing or empty", () => {
    withReleaseFixture(
      { dmgContent: null, sigContent: "   \n" },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.equal(result.summary.signatureFilePresentAndNonEmpty, false);
        assert.equal(result.summary.cryptographicVerificationPerformed, false);
        assert.equal(result.summary.cryptographicVerificationPassed, false);
        assert.ok(result.issues.some((i) => i.file === dmgName && i.actual === "<missing>"));
        assert.ok(result.issues.some((i) => i.file === "latest.json.sig" && i.field === "content"));
      },
    );

    withReleaseFixture(
      { sigContent: null },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.equal(result.summary.signatureFilePresentAndNonEmpty, false);
        assert.equal(result.summary.cryptographicVerificationPerformed, false);
        assert.equal(result.summary.cryptographicVerificationPassed, false);
        assert.ok(result.issues.some((i) => i.file === "latest.json.sig" && i.actual === "<missing>"));
      },
    );
  });

  test("fails on ZIP size or SHA-256 mismatch and leaves artifacts untouched", () => {
    const zipBytes = Buffer.from("actual-zip-bytes");
    withReleaseFixture(
      {
        zipContent: zipBytes,
        latestJson: {
          id: SAMPLE_MANIFEST.id,
          version: SAMPLE_MANIFEST.version,
          platforms: {
            "macos-aarch64": {
              url: "https://github.com/isCheneycc/suco/releases/download/v0.2.0/Suco-0.2.0-macos-aarch64.zip",
              sha256: "0000000000000000000000000000000000000000000000000000000000000000",
              size: zipBytes.length + 123,
            },
          },
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const beforeLatest = readFileSync(join(dir, "latest.json"), "utf8");
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.field === "platforms.macos-aarch64.size"));
        assert.ok(result.issues.some((i) => i.field === "platforms.macos-aarch64.sha256"));
        assert.equal(
          readFileSync(join(dir, "latest.json"), "utf8"),
          beforeLatest,
          "read-only verifier must not mutate artifacts",
        );
        assert.equal(
          formatPublishCommand({
            dir,
            tag,
            repo: manifest.updater.github,
            targetCommitSha: COMMIT_A,
            title,
            notesFile: "release-notes.md",
            dmgName,
            zipName,
            verification: result,
          }),
          null,
        );
      },
    );
  });

  test("R1-3: fails when host.mjs is swapped with stale bundle even if host-meta.json matches manifest", () => {
    const expectedHostSha = createHash("sha256").update("// fresh 0.2.0 host\n", "utf8").digest("hex");
    withReleaseFixture(
      {
        hostMjsContent: "// stale 0.1.0 host bundle\n",
        hostMeta: {
          version: SAMPLE_MANIFEST.version,
          build: SAMPLE_MANIFEST.build,
          protocolVersion: 34,
          schemaVersion: 38,
          hostSha256: expectedHostSha,
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });

        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.file.endsWith("host-meta.json") && i.field === "hostSha256"));
        assert.equal(
          formatPublishCommand({
            dir,
            tag,
            repo: manifest.updater.github,
            targetCommitSha: COMMIT_A,
            title,
            notesFile: "release-notes.md",
            dmgName,
            zipName,
            verification: result,
          }),
          null,
        );
      },
    );
  });

  test("R1-4: rejects symlinks inside extracted app bundle", () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "suco-verify-outside-"));
    try {
      const outsideUpdater = join(outsideDir, "nsh-updater.json");
      writeFileSync(
        outsideUpdater,
        JSON.stringify({
          id: SAMPLE_MANIFEST.id,
          name: SAMPLE_MANIFEST.name,
          version: SAMPLE_MANIFEST.version,
          build: SAMPLE_MANIFEST.build,
          github: SAMPLE_MANIFEST.updater.github,
          publicKey: SAMPLE_MANIFEST.updater.publicKey,
        }),
        "utf8",
      );
      withReleaseFixture(
        { updaterJson: null },
        ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
          const extractWithSymlink = (zipPath: string, destDir: string) => {
            extractZip(zipPath, destDir);
            symlinkSync(outsideUpdater, join(destDir, "Suco.app/Contents/Resources/nsh/assets/nsh-updater.json"));
          };
          const result = verifyReleaseArtifacts({
            releaseDir: dir,
            zipName,
            dmgName,
            tag,
            title,
            manifest,
            arch: "aarch64",
            extractZip: extractWithSymlink,
            readPlist,
          });
          assert.equal(result.ok, false);
          assert.ok(result.issues.some((i) => i.file.endsWith("nsh-updater.json") && i.actual.includes("symlink")));
        },
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("R1-5 & R1-6: enforces strict SemVer and strictly increasing build when previous tag manifest is readable", () => {
    assert.equal(parseSemver("01.2.3"), null);
    assert.equal(parseSemver("1.2.3-rc..1"), null);
    assert.equal(parseSemver("1.2.3-01"), null);
    assert.equal(parseSemver("1.2.3-rc.1")?.major, 1);
    assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
    assert.equal(compareSemver("1.0.0-alpha.10", "1.0.0-alpha.2"), 1);

    const sameBuild = validateReleaseManifest(
      { ...SAMPLE_MANIFEST, version: "0.2.0", build: 1 },
      { gitTags: ["v0.1.0"], readTagManifest: () => ({ version: "0.1.0", build: 1 }) },
    );
    assert.equal(sameBuild.ok, false);
    assert.ok(sameBuild.issues.some((i) => i.field === "build" && i.expected.includes("strictly greater")));

    const higherBuild = validateReleaseManifest(
      { ...SAMPLE_MANIFEST, version: "0.2.0", build: 2 },
      { gitTags: ["v0.1.0"], readTagManifest: () => ({ version: "0.1.0", build: 1 }) },
    );
    assert.equal(higherBuild.ok, true);
    assert.deepEqual(higherBuild.warnings, []);
  });

  test("R1-8: rejects unexpected extra platform keys in latest.json", () => {
    const zipBytes = Buffer.from("zip-bytes-extra-platform");
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");
    withReleaseFixture(
      {
        zipContent: zipBytes,
        latestJson: {
          id: SAMPLE_MANIFEST.id,
          version: SAMPLE_MANIFEST.version,
          platforms: {
            "macos-aarch64": {
              url: "https://github.com/isCheneycc/suco/releases/download/v0.2.0/Suco-0.2.0-macos-aarch64.zip",
              sha256,
              size: zipBytes.length,
            },
            "macos-x86_64": {
              url: "https://github.com/isCheneycc/suco/releases/download/v0.1.0/Suco-0.1.0-macos-x86_64.zip",
              sha256,
              size: zipBytes.length,
            },
          },
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const result = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });
        assert.equal(result.ok, false);
        assert.ok(result.issues.some((i) => i.file === "latest.json" && i.field === "platforms"));
      },
    );
  });
});

describe("Git remote URL parsing, ls-remote parsing, and pinned --target publish command", () => {
  test("parses GitHub owner/repo from HTTPS and SSH URLs and rejects invalid remotes", () => {
    assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/isCheneycc/suco.git"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/isCheneycc/suco"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/isCheneycc/suco/"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("https://token@github.com/IsCheneyCC/Suco.git"), "IsCheneyCC/Suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("git@github.com:isCheneycc/suco.git"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("git@github.com:isCheneycc/suco"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("git@github.com:isCheneycc/suco.app.git"), "isCheneycc/suco.app");
    assert.equal(parseGitHubRepoFromRemoteUrl("ssh://git@github.com/isCheneycc/suco.git"), "isCheneycc/suco");
    assert.equal(parseGitHubRepoFromRemoteUrl("ssh://git@github.com:22/isCheneycc/suco"), "isCheneycc/suco");

    assert.equal(parseGitHubRepoFromRemoteUrl("http://github.com/isCheneycc/suco.git"), null);
    assert.equal(parseGitHubRepoFromRemoteUrl("https://gitlab.com/isCheneycc/suco.git"), null);
    assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/isCheneycc/suco/extra.git"), null);
    assert.equal(parseGitHubRepoFromRemoteUrl("git@github.com:isCheneycc/.git"), null);
    assert.equal(parseGitHubRepoFromRemoteUrl("https://github.com/isCheneycc/suco?foo=bar"), null);
    assert.equal(parseGitHubRepoFromRemoteUrl("not-a-url"), null);
  });

  test("parses git ls-remote output for main, lightweight tags, and annotated tags (^{})", () => {
    const parsed = parseGitLsRemoteOutput(
      [
        `${COMMIT_A}\trefs/heads/main`,
        `${TAG_COMMIT_SHA}\trefs/tags/v0.0.9`,
        `${TAG_OBJ_SHA}\trefs/tags/v0.1.0`,
        `${TAG_COMMIT_SHA}\trefs/tags/v0.1.0^{}`,
      ].join("\n"),
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.mainSha, COMMIT_A);
    assert.equal(parsed.tags.length, 2);
    assert.deepEqual(parsed.tags[0], {
      tag: "v0.0.9",
      objectSha: TAG_COMMIT_SHA,
      commitSha: TAG_COMMIT_SHA,
      isAnnotated: false,
    });
    assert.deepEqual(parsed.tags[1], {
      tag: "v0.1.0",
      objectSha: TAG_OBJ_SHA,
      commitSha: TAG_COMMIT_SHA,
      isAnnotated: true,
    });

    assert.equal(parseGitLsRemoteOutput("malformed-line").ok, false);
    assert.equal(parseGitLsRemoteOutput(`${COMMIT_A}\trefs/heads/main\n${COMMIT_B}\trefs/heads/main`).ok, false);
  });

  test("formatPublishCommand requires a strict 40-char lowercase hex SHA and rejects main/HEAD/short/invalid targets", () => {
    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const verification = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      assert.equal(verification.ok, true);

      const invalidTargets = [
        "",
        "main",
        "HEAD",
        "$(git rev-parse HEAD)",
        COMMIT_A.slice(0, 7),
        COMMIT_A.slice(0, 39),
        `${COMMIT_A}0`,
        COMMIT_A.toUpperCase(),
        ` ${COMMIT_A}`,
      ];
      for (const badTarget of invalidTargets) {
        assert.equal(
          formatPublishCommand({
            dir,
            tag,
            repo: manifest.updater.github,
            targetCommitSha: badTarget,
            title,
            notesFile: "release-notes.md",
            dmgName,
            zipName,
            verification,
          }),
          null,
          `must reject invalid target ${JSON.stringify(badTarget)}`,
        );
      }

      // Also rejects if cryptographicVerificationPassed is forced false even if ok were forged true
      assert.equal(
        formatPublishCommand({
          dir,
          tag,
          repo: manifest.updater.github,
          targetCommitSha: COMMIT_A,
          title,
          notesFile: "release-notes.md",
          dmgName,
          zipName,
          verification: {
            ...verification,
            summary: { ...verification.summary, cryptographicVerificationPassed: false },
          },
        }),
        null,
      );
    });
  });

  test("distinguishes (a) main advancing to B after A is built vs (b) local worktree dirty or HEAD changing during build", () => {
    // (a) Pre-build passes at A, build completes at A, post-build passes at A, publish command is pinned to --target A.
    // Even if remote main later advances to B during manual acceptance, the generated command still targets A.
    const { exec: preExec } = createMockExec({
      head: okExec(`${COMMIT_A}\n`),
      lsRemote: okExec(
        `${COMMIT_A}\trefs/heads/main\n${TAG_OBJ_SHA}\trefs/tags/v0.1.0\n${TAG_COMMIT_SHA}\trefs/tags/v0.1.0^{}\n`,
      ),
    });
    const pre = verifyPrebuildGitAndRemote({ cwd: "/mock/repo", manifest: SAMPLE_MANIFEST, exec: preExec });
    assert.equal(pre.ok, true, formatVerificationIssues(pre.issues));
    assert.equal(pre.targetCommitSha, COMMIT_A);

    const { exec: postOkExec } = createMockExec({
      head: okExec(`${COMMIT_A}\n`),
      status: okExec(""),
      branch: okExec("refs/heads/main\n"),
    });
    const postOk = verifyPostbuildGitState({
      cwd: "/mock/repo",
      expectedCommitSha: pre.targetCommitSha!,
      exec: postOkExec,
    });
    assert.equal(postOk.ok, true, formatVerificationIssues(postOk.issues));

    withReleaseFixture({}, ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
      const verification = verifyReleaseArtifacts({
        releaseDir: dir,
        zipName,
        dmgName,
        tag,
        title,
        manifest,
        arch: "aarch64",
        extractZip,
        readPlist,
      });
      const publishCmd = formatPublishCommand({
        dir,
        tag,
        repo: manifest.updater.github,
        targetCommitSha: pre.targetCommitSha!,
        title,
        notesFile: "release-notes.md",
        dmgName,
        zipName,
        verification,
      });
      assert.ok(publishCmd !== null);
      assert.ok(publishCmd.includes(`'--target' '${COMMIT_A}'`));
      assert.ok(!publishCmd.includes(`'--target' '${COMMIT_B}'`));
      assert.ok(!publishCmd.includes("'--target' 'main'"));
      assert.ok(!publishCmd.includes("'--target' 'HEAD'"));
    });

    // (b1) Local HEAD changed from A to B during build -> blocked
    const { exec: postMovedHeadExec } = createMockExec({
      head: okExec(`${COMMIT_B}\n`),
      status: okExec(""),
      branch: okExec("refs/heads/main\n"),
    });
    const postMovedHead = verifyPostbuildGitState({
      cwd: "/mock/repo",
      expectedCommitSha: COMMIT_A,
      exec: postMovedHeadExec,
    });
    assert.equal(postMovedHead.ok, false);
    assert.ok(postMovedHead.issues.some((i) => i.field === "HEAD" && i.actual.includes(COMMIT_B)));

    // (b2) Working tree became dirty during build (e.g. untracked or modified source file) -> blocked
    const { exec: postDirtyExec } = createMockExec({
      head: okExec(`${COMMIT_A}\n`),
      status: okExec("?? scripts/scratch.ts\n M apps/client/App.tsx\n"),
      branch: okExec("refs/heads/main\n"),
    });
    const postDirty = verifyPostbuildGitState({
      cwd: "/mock/repo",
      expectedCommitSha: COMMIT_A,
      exec: postDirtyExec,
    });
    assert.equal(postDirty.ok, false);
    assert.equal(postDirty.clean, false);
    assert.ok(postDirty.issues.some((i) => i.field === "worktree" && i.actual.includes("scripts/scratch.ts")));
  });
});

describe("verifyPrebuildGitAndRemote: local git gates & remote conflict / version / error states", () => {
  test("rejects dirty worktree, non-main branch, detached HEAD, mismatched origin, or local HEAD != remote main", () => {
    // Dirty worktree (staged + untracked)
    const dirty = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ status: okExec("M  scripts/release-macos.ts\n?? tmp-note.md\n") }).exec,
    });
    assert.equal(dirty.ok, false);
    assert.equal(dirty.targetCommitSha, null);
    assert.equal(dirty.remoteStatus, "skipped");
    assert.ok(dirty.issues.some((i) => i.field === "worktree"));

    // Feature branch
    const wrongBranch = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ branch: okExec("refs/heads/feat/release\n") }).exec,
    });
    assert.equal(wrongBranch.ok, false);
    assert.ok(wrongBranch.issues.some((i) => i.field === "branch" && i.actual.includes("feat/release")));

    // Detached HEAD
    const detached = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ branch: { status: 1, stdout: "", stderr: "" } }).exec,
    });
    assert.equal(detached.ok, false);
    assert.ok(detached.issues.some((i) => i.field === "branch" && i.actual === "detached HEAD"));

    // Mismatched origin repository
    const wrongOrigin = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ originUrl: okExec("https://github.com/someone-else/suco.git\n") }).exec,
    });
    assert.equal(wrongOrigin.ok, false);
    assert.ok(wrongOrigin.issues.some((i) => i.field === "origin" && i.actual === "someone-else/suco"));

    // Case-insensitive HTTPS origin URL succeeds
    const caseInsensitiveOrigin = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ originUrl: okExec("https://github.com/IsCheneyCC/Suco.git\n") }).exec,
    });
    assert.equal(caseInsensitiveOrigin.ok, true, formatVerificationIssues(caseInsensitiveOrigin.issues));

    // Local HEAD (A) differs from actual remote origin/main (B)
    const unpushed = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        head: okExec(`${COMMIT_A}\n`),
        lsRemote: okExec(`${COMMIT_B}\trefs/heads/main\n${TAG_COMMIT_SHA}\trefs/tags/v0.1.0\n`),
      }).exec,
    });
    assert.equal(unpushed.ok, false);
    assert.equal(unpushed.targetCommitSha, null);
    assert.ok(unpushed.issues.some((i) => i.field === "HEAD" && i.expected.includes(COMMIT_B)));
  });

  test("blocks on remote tag conflicts (lightweight & annotated) and GitHub Release conflicts (published, draft, prerelease)", () => {
    // 1. Lightweight remote tag v0.2.0 already exists
    const lightweightConflict = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        lsRemote: okExec(`${COMMIT_A}\trefs/heads/main\n${TAG_COMMIT_SHA}\trefs/tags/v0.2.0\n`),
      }).exec,
    });
    assert.equal(lightweightConflict.ok, false);
    assert.equal(lightweightConflict.targetStatus, "exists");
    assert.equal(lightweightConflict.remoteStatus, "exists");
    assert.ok(
      lightweightConflict.issues.some(
        (i) => i.field === "tag" && i.actual.includes("lightweight tag") && i.expected.includes("--target"),
      ),
    );

    // 2. Annotated remote tag v0.2.0 + v0.2.0^{} already exists
    const annotatedConflict = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        lsRemote: okExec(
          `${COMMIT_A}\trefs/heads/main\n${TAG_OBJ_SHA}\trefs/tags/v0.2.0\n${TAG_COMMIT_SHA}\trefs/tags/v0.2.0^{}\n`,
        ),
      }).exec,
    });
    assert.equal(annotatedConflict.ok, false);
    assert.equal(annotatedConflict.targetStatus, "exists");
    assert.equal(annotatedConflict.remoteStatus, "exists");
    assert.ok(annotatedConflict.issues.some((i) => i.field === "tag" && i.actual.includes("annotated tag")));

    // 3. Draft GitHub Release for v0.2.0 (tag does not exist yet in git, only draft release on GitHub)
    const draftConflict = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghReleases: okExec(
          JSON.stringify([
            [
              {
                tag_name: "v0.1.0",
                name: "v0.1.0",
                draft: false,
                prerelease: false,
                html_url: "https://github.com/isCheneycc/suco/releases/tag/v0.1.0",
              },
              {
                tag_name: "v0.2.0",
                name: "Suco 0.2.0",
                draft: true,
                prerelease: false,
                html_url: "https://github.com/isCheneycc/suco/releases/tag/untagged-123",
              },
            ],
          ]),
        ),
      }).exec,
    });
    assert.equal(draftConflict.ok, false);
    assert.equal(draftConflict.targetStatus, "exists");
    assert.equal(draftConflict.remoteStatus, "exists");
    assert.ok(draftConflict.issues.some((i) => i.field === "release" && i.actual.includes("draft release")));

    // 4. Draft GitHub Release with empty tag_name and matching name "v0.2.0"
    const untaggedDraftConflict = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghReleases: okExec(JSON.stringify([[{ tag_name: "", name: "v0.2.0", draft: true, prerelease: false }]])),
      }).exec,
    });
    assert.equal(untaggedDraftConflict.ok, false);
    assert.equal(untaggedDraftConflict.targetStatus, "exists");

    // 5. Prerelease GitHub Release for v0.2.0
    const prereleaseConflict = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghReleases: okExec(JSON.stringify([[{ tag_name: "v0.2.0", name: "v0.2.0", draft: false, prerelease: true }]])),
      }).exec,
    });
    assert.equal(prereleaseConflict.ok, false);
    assert.equal(prereleaseConflict.targetStatus, "exists");
    assert.ok(prereleaseConflict.issues.some((i) => i.field === "release" && i.actual.includes("prerelease release")));
  });

  test("merges remote tags and paginated releases to block version regression", () => {
    // Paginated --slurp response where page 2 contains v0.3.0
    const regression = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST, // 0.2.0
      exec: createMockExec({
        ghReleases: okExec(
          JSON.stringify([
            [{ tag_name: "v0.1.0", name: "v0.1.0", draft: false, prerelease: false }],
            [{ tag_name: "v0.3.0", name: "v0.3.0", draft: false, prerelease: false }],
          ]),
        ),
      }).exec,
    });
    assert.equal(regression.ok, false);
    assert.equal(regression.targetStatus, "not_found");
    assert.equal(regression.previousTag, "v0.3.0");
    assert.ok(regression.issues.some((i) => i.field === "version" && i.expected.includes("v0.3.0")));
  });

  test("distinguishes permission_denied (401/403/missing push), query_failed (404/network/malformed), and missing_trusted_record", () => {
    // 1. HTTP 401 -> permission_denied
    const http401 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghRepo: {
          status: 1,
          stdout: JSON.stringify({ message: "Bad credentials", status: "401" }),
          stderr: "gh: Bad credentials (HTTP 401)\n",
        },
      }).exec,
    });
    assert.equal(http401.ok, false);
    assert.equal(http401.targetStatus, "permission_denied");
    assert.equal(http401.remoteStatus, "permission_denied");
    assert.ok(http401.issues.some((i) => i.actual.includes("HTTP 401")));

    // 2. HTTP 403 -> permission_denied
    const http403 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghReleases: {
          status: 1,
          stdout: JSON.stringify({ message: "Resource not accessible by integration", status: "403" }),
          stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
        },
      }).exec,
    });
    assert.equal(http403.ok, false);
    assert.equal(http403.targetStatus, "permission_denied");
    assert.equal(http403.remoteStatus, "permission_denied");
    assert.ok(http403.issues.some((i) => i.actual.includes("HTTP 403")));

    // 3. Repo accessible read-only (permissions.push === false) -> permission_denied (cannot inspect drafts)
    const noPush = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghRepo: okExec(JSON.stringify({ full_name: "isCheneycc/suco", permissions: { push: false, pull: true } })),
      }).exec,
    });
    assert.equal(noPush.ok, false);
    assert.equal(noPush.targetStatus, "permission_denied");
    assert.equal(noPush.remoteStatus, "permission_denied");

    // 4. HTTP 404 on repo endpoint -> query_failed (NEVER guessed as not_found!)
    const http404 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghRepo: {
          status: 1,
          stdout: JSON.stringify({ message: "Not Found", status: "404" }),
          stderr: "gh: Not Found (HTTP 404)\n",
        },
      }).exec,
    });
    assert.equal(http404.ok, false);
    assert.equal(http404.targetStatus, "query_failed");
    assert.equal(http404.remoteStatus, "query_failed");
    assert.ok(http404.issues.some((i) => i.actual.includes("HTTP 404")));

    // 5. Network failure / ENOENT -> query_failed with raw error preserved
    const missingGh = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghRepo: { status: null, stdout: "", stderr: "", error: new Error("spawnSync gh ENOENT") },
      }).exec,
    });
    assert.equal(missingGh.ok, false);
    assert.equal(missingGh.remoteStatus, "query_failed");
    assert.ok(missingGh.issues.some((i) => i.actual.includes("ENOENT")));

    // 6. Malformed JSON response -> query_failed
    const malformedJson = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ ghReleases: okExec("not-json") }).exec,
    });
    assert.equal(malformedJson.ok, false);
    assert.equal(malformedJson.remoteStatus, "query_failed");

    // 7. Repo confirmed reachable & authorized, zero remote v* tags & zero remote releases -> missing_trusted_record
    const missingRecord = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        lsRemote: okExec(`${COMMIT_A}\trefs/heads/main\n`),
        ghReleases: okExec("[[]]"),
      }).exec,
    });
    assert.equal(missingRecord.ok, true);
    assert.equal(missingRecord.targetStatus, "not_found");
    assert.equal(missingRecord.remoteStatus, "missing_trusted_record");
    assert.equal(missingRecord.needsManualPreviousVersionCheck, true);
    assert.ok(missingRecord.warnings.some((w) => w.includes("缺少可信上一版记录")));
  });

  test("handles early v0.1.0 tag without apps/client/nsh.json gracefully (warning with evidence, no false error)", () => {
    // v0.1.0 only had README, so `git show v0.1.0:apps/client/nsh.json` exits 128
    const earlyV010 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST, // 0.2.0 build 2
      exec: createMockExec().exec,
    });
    assert.equal(earlyV010.ok, true, formatVerificationIssues(earlyV010.issues));
    assert.equal(earlyV010.targetStatus, "not_found");
    assert.equal(earlyV010.remoteStatus, "not_found");
    assert.equal(earlyV010.previousTag, "v0.1.0");
    assert.equal(earlyV010.needsManualPreviousVersionCheck, false);
    assert.equal(earlyV010.needsManualBuildCheck, true);
    assert.ok(
      earlyV010.warnings.some(
        (w) => w.includes("v0.1.0") && w.includes("apps/client/nsh.json") && w.includes("build (2)"),
      ),
    );

    // When previous tag's remote commit DOES contain apps/client/nsh.json, build increment is strictly enforced
    const nonIncrementedBuild = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: { ...SAMPLE_MANIFEST, version: "0.3.0", build: 2 },
      exec: createMockExec({
        lsRemote: okExec(`${COMMIT_A}\trefs/heads/main\n${TAG_COMMIT_SHA}\trefs/tags/v0.2.0\n`),
        ghReleases: okExec(JSON.stringify([[{ tag_name: "v0.2.0", name: "v0.2.0", draft: false, prerelease: false }]])),
        gitShowByRef: {
          [TAG_COMMIT_SHA]: okExec(JSON.stringify({ version: "0.2.0", build: 2 })),
        },
      }).exec,
    });
    assert.equal(nonIncrementedBuild.ok, false);
    assert.ok(nonIncrementedBuild.issues.some((i) => i.field === "build" && i.expected.includes("build (2)")));
  });

  test("R1-1: future draft or prerelease never blocks an earlier formal release, while still blocking exact target conflicts", () => {
    const mockState: MockGitAndRemoteState = {
      lsRemote: okExec(
        [
          `${COMMIT_A}\trefs/heads/main`,
          `${TAG_OBJ_SHA}\trefs/tags/v0.1.0`,
          `${TAG_COMMIT_SHA}\trefs/tags/v0.1.0^{}`,
          `${COMMIT_B}\trefs/tags/v0.3.0-rc.1`,
        ].join("\n"),
      ),
      ghReleases: okExec(
        JSON.stringify([
          [
            {
              tag_name: "v0.1.0",
              name: "v0.1.0",
              draft: false,
              prerelease: false,
              html_url: "https://github.com/isCheneycc/suco/releases/tag/v0.1.0",
            },
            {
              tag_name: "v0.3.0",
              name: "v0.3.0",
              draft: true,
              prerelease: false,
              html_url: "https://github.com/isCheneycc/suco/releases/tag/untagged-draft",
            },
            {
              tag_name: "v0.3.0-rc.1",
              name: "v0.3.0-rc.1",
              draft: false,
              prerelease: true,
              html_url: "https://github.com/isCheneycc/suco/releases/tag/v0.3.0-rc.1",
            },
          ],
        ]),
      ),
    };

    // Releasing v0.2.0 succeeds against formal baseline v0.1.0 despite untagged v0.3.0 draft & v0.3.0-rc.1 prerelease
    const formalV020 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST, // 0.2.0 build 2
      exec: createMockExec(mockState).exec,
    });
    assert.equal(formalV020.ok, true, formatVerificationIssues(formalV020.issues));
    assert.equal(formalV020.targetStatus, "not_found");
    assert.equal(formalV020.remoteStatus, "not_found");
    assert.equal(formalV020.previousTag, "v0.1.0");
    assert.equal(formalV020.previousVersion, "0.1.0");
    assert.equal(formalV020.previousPublished, true);
    const tagOnly = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({ ...mockState, ghReleases: okExec("[]") }).exec,
    });
    assert.equal(tagOnly.previousVersion, "0.1.0");
    assert.equal(tagOnly.previousPublished, false);

    // Releasing v0.3.0 itself is still blocked by the v0.3.0 draft release conflict
    const targetDraftV030 = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: { ...SAMPLE_MANIFEST, version: "0.3.0", build: 3 },
      exec: createMockExec(mockState).exec,
    });
    assert.equal(targetDraftV030.ok, false);
    assert.equal(targetDraftV030.targetStatus, "exists");
    assert.equal(targetDraftV030.remoteStatus, "exists");
    assert.ok(targetDraftV030.issues.some((i) => i.field === "release" && i.actual.includes("draft release")));
  });

  test("R1-2: reads previous build strictly from remote tag commit SHA (never unverified local tag) and skips stale local tag check when requested", () => {
    const shaRemote = "1111111111111111111111111111111111111111";
    const { exec: divergedExec, calls } = createMockExec({
      lsRemote: okExec(
        [`${COMMIT_A}\trefs/heads/main`, `${TAG_OBJ_SHA}\trefs/tags/v0.2.0`, `${shaRemote}\trefs/tags/v0.2.0^{}`].join(
          "\n",
        ),
      ),
      ghReleases: okExec(JSON.stringify([[{ tag_name: "v0.2.0", name: "v0.2.0", draft: false, prerelease: false }]])),
      gitShowByRef: {
        // Diverged local tag `v0.2.0` would falsely report build 2; remote peeled SHA has build 5.
        "v0.2.0": okExec(JSON.stringify({ version: "0.2.0", build: 2 })),
        [shaRemote]: okExec(JSON.stringify({ version: "0.2.0", build: 5 })),
      },
    });

    const divergedResult = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: { ...SAMPLE_MANIFEST, version: "0.3.0", build: 3 },
      exec: divergedExec,
    });
    assert.equal(divergedResult.ok, false);
    assert.ok(
      divergedResult.issues.some(
        (i) => i.field === "build" && i.expected.includes("build (5)") && i.expected.includes(shaRemote),
      ),
    );
    const showCalls = calls.filter((c) => c.cmd === "git" && c.args[0] === "show");
    assert.deepEqual(
      showCalls.map((c) => c.args[1]),
      [`${shaRemote}:apps/client/nsh.json`],
      "must query peeled remote commit SHA, never unverified local tag name",
    );

    // Missing local object for remote commit SHA -> explicit manual build check warning (not false error, not silent)
    const missingObjResult = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: { ...SAMPLE_MANIFEST, version: "0.3.0", build: 3 },
      exec: createMockExec({
        lsRemote: okExec(`${COMMIT_A}\trefs/heads/main\n${shaRemote}\trefs/tags/v0.2.0\n`),
        ghReleases: okExec(JSON.stringify([[{ tag_name: "v0.2.0", name: "v0.2.0", draft: false, prerelease: false }]])),
        gitShowByRef: {
          "v0.2.0": okExec(JSON.stringify({ version: "0.2.0", build: 2 })),
        },
      }).exec,
    });
    assert.equal(missingObjResult.ok, true, formatVerificationIssues(missingObjResult.issues));
    assert.equal(missingObjResult.needsManualBuildCheck, true);
    assert.ok(missingObjResult.warnings.some((w) => w.includes("v0.2.0") && w.includes(shaRemote)));

    // Mismatched version inside remote commit's nsh.json -> manual build check warning instead of trusting mismatched build
    const mismatchedVerResult = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: { ...SAMPLE_MANIFEST, version: "0.3.0", build: 3 },
      exec: createMockExec({
        lsRemote: okExec(`${COMMIT_A}\trefs/heads/main\n${shaRemote}\trefs/tags/v0.2.0\n`),
        ghReleases: okExec(JSON.stringify([[{ tag_name: "v0.2.0", name: "v0.2.0", draft: false, prerelease: false }]])),
        gitShowByRef: {
          [shaRemote]: okExec(JSON.stringify({ version: "0.1.9", build: 99 })),
        },
      }).exec,
    });
    assert.equal(mismatchedVerResult.ok, true, formatVerificationIssues(mismatchedVerResult.issues));
    assert.equal(mismatchedVerResult.needsManualBuildCheck, true);
    assert.ok(mismatchedVerResult.warnings.some((w) => w.includes("不一致") && w.includes(shaRemote)));

    // release-macos path: validateReleaseManifest with skipLocalTagCheck does not prematurely fail on stale local tags
    const skippedLocal = validateReleaseManifest(
      { ...SAMPLE_MANIFEST, version: "0.2.0", build: 2 },
      { gitTags: ["v0.2.0", "v0.9.0"], skipLocalTagCheck: true },
    );
    assert.equal(skippedLocal.ok, true, formatVerificationIssues(skippedLocal.issues));
    assert.equal(skippedLocal.previousTag, null);
    assert.deepEqual(skippedLocal.warnings, []);
  });

  test("R1-3: accepts valid 32-byte Ed25519 publicKey with leading/trailing ASCII whitespace across manifest and artifact verification, while rejecting internal/non-ASCII whitespace", () => {
    const paddedKey = `  \t${TEST_KEYPAIR.publicKeyBase64}\r\n `;
    const manifestCheck = validateReleaseManifest(
      {
        ...SAMPLE_MANIFEST,
        updater: {
          github: SAMPLE_MANIFEST.updater.github,
          publicKey: paddedKey,
        },
      },
      { gitTags: ["v0.1.0"] },
    );
    assert.equal(manifestCheck.ok, true, formatVerificationIssues(manifestCheck.issues));
    assert.equal(manifestCheck.manifest?.updater.publicKey, TEST_KEYPAIR.publicKeyBase64);

    // Packed nsh-updater.json may also carry the original edge-padded publicKey string
    withReleaseFixture(
      {
        manifest: manifestCheck.manifest!,
        updaterJson: {
          id: SAMPLE_MANIFEST.id,
          name: SAMPLE_MANIFEST.name,
          version: SAMPLE_MANIFEST.version,
          build: SAMPLE_MANIFEST.build,
          github: SAMPLE_MANIFEST.updater.github,
          publicKey: paddedKey,
        },
      },
      ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
        const verified = verifyReleaseArtifacts({
          releaseDir: dir,
          zipName,
          dmgName,
          tag,
          title,
          manifest,
          arch: "aarch64",
          extractZip,
          readPlist,
        });
        assert.equal(verified.ok, true, formatVerificationIssues(verified.issues));
        assert.equal(verified.summary.cryptographicVerificationPerformed, true);
        assert.equal(verified.summary.cryptographicVerificationPassed, true);
      },
    );

    // Internal whitespace and non-ASCII edge whitespace must still be rejected
    const internalSpaceKey = `${TEST_KEYPAIR.publicKeyBase64.slice(0, 10)} ${TEST_KEYPAIR.publicKeyBase64.slice(10)}`;
    const nonAsciiEdgeKey = `\u00a0${TEST_KEYPAIR.publicKeyBase64}`;
    for (const badKey of [internalSpaceKey, nonAsciiEdgeKey]) {
      const badManifest = validateReleaseManifest(
        {
          ...SAMPLE_MANIFEST,
          updater: { github: SAMPLE_MANIFEST.updater.github, publicKey: badKey },
        },
        { gitTags: ["v0.1.0"] },
      );
      assert.equal(badManifest.ok, false);
      assert.ok(badManifest.issues.some((i) => i.field === "updater.publicKey"));

      withReleaseFixture(
        {
          updaterJson: {
            id: SAMPLE_MANIFEST.id,
            name: SAMPLE_MANIFEST.name,
            version: SAMPLE_MANIFEST.version,
            build: SAMPLE_MANIFEST.build,
            github: SAMPLE_MANIFEST.updater.github,
            publicKey: badKey,
          },
        },
        ({ dir, manifest, zipName, dmgName, tag, title, extractZip, readPlist }) => {
          const verified = verifyReleaseArtifacts({
            releaseDir: dir,
            zipName,
            dmgName,
            tag,
            title,
            manifest,
            arch: "aarch64",
            extractZip,
            readPlist,
          });
          assert.equal(verified.ok, false);
          assert.ok(verified.issues.some((i) => i.file.endsWith("nsh-updater.json") && i.field === "publicKey"));
        },
      );
    }
  });

  test("R1-4: rejects incomplete or malformed GitHub Releases entries as query_failed instead of not_found", () => {
    const malformedPayloads = [
      "[[{}]]",
      JSON.stringify([[{ draft: false, prerelease: false }]]),
      JSON.stringify([[{ draft: false, prerelease: false, tag_name: "" }]]),
      JSON.stringify([[{ draft: true, prerelease: false, tag_name: null }]]),
      JSON.stringify([[{ tag_name: "v0.1.0" }]]),
    ];

    for (const payload of malformedPayloads) {
      const res = verifyPrebuildGitAndRemote({
        cwd: "/mock/repo",
        manifest: SAMPLE_MANIFEST,
        exec: createMockExec({ ghReleases: okExec(payload) }).exec,
      });
      assert.equal(res.ok, false, `must fail for payload ${payload}`);
      assert.equal(res.targetStatus, "query_failed", `must report query_failed for ${payload}`);
      assert.equal(res.remoteStatus, "query_failed", `must report query_failed for ${payload}`);
    }

    // Valid draft with tag_name: null and string name matching targetTag is accepted and caught as conflict
    const nullTagDraft = verifyPrebuildGitAndRemote({
      cwd: "/mock/repo",
      manifest: SAMPLE_MANIFEST,
      exec: createMockExec({
        ghReleases: okExec(JSON.stringify([[{ draft: true, prerelease: false, tag_name: null, name: "v0.2.0" }]])),
      }).exec,
    });
    assert.equal(nullTagDraft.ok, false);
    assert.equal(nullTagDraft.targetStatus, "exists");
    assert.equal(nullTagDraft.remoteStatus, "exists");
  });

  test("R1-5: redacts credentials, query parameters, and fragments from unparseable origin URL error diagnostics", () => {
    const cases = [
      {
        raw: "https://x-access-token:ghp_FAKE_SECRET_123@gitlab.com/org/repo.git?access_token=QUERY_SECRET_456#FRAG_SECRET_789",
        secrets: ["x-access-token", "ghp_FAKE_SECRET_123", "access_token", "QUERY_SECRET_456", "FRAG_SECRET_789"],
      },
      {
        raw: "FAKE_SSH_USER:FAKE_SSH_PASS@gitlab.com:org/repo/extra.git?token=SSH_QUERY_SECRET#SSH_FRAG_SECRET",
        secrets: ["FAKE_SSH_USER", "FAKE_SSH_PASS", "SSH_QUERY_SECRET", "SSH_FRAG_SECRET"],
      },
      {
        raw: "https://FAKE_USER:FAKE_PASS@github.com/isCheneycc/suco/extra.git?secret=GH_QUERY_SECRET",
        secrets: ["FAKE_USER", "FAKE_PASS", "GH_QUERY_SECRET"],
      },
    ];

    for (const { raw, secrets } of cases) {
      const sanitized = sanitizeRemoteUrlForError(raw);
      for (const secret of secrets) {
        assert.ok(!sanitized.includes(secret), `sanitized URL leaked ${secret}: ${sanitized}`);
      }

      const res = verifyPrebuildGitAndRemote({
        cwd: "/mock/repo",
        manifest: SAMPLE_MANIFEST,
        exec: createMockExec({ originUrl: okExec(`${raw}\n`) }).exec,
      });
      assert.equal(res.ok, false);
      const formatted = formatVerificationIssues(res.issues);
      for (const secret of secrets) {
        assert.ok(!formatted.includes(secret), `diagnostic output leaked ${secret}: ${formatted}`);
      }
    }
  });
});

describe("previous release and desktop ZIP deltas", () => {
  const next = { ...SAMPLE_MANIFEST, version: "0.3.0", build: 3 };
  test("only fetches an archive listed for this architecture in the verified previous manifest", () => {
    withReleaseFixture({}, ({ dir, zipName }) => {
      const downloads: string[] = [];
      const download = (name: string) => {
        downloads.push(name);
      };
      assert.equal(downloadPreviousZip(next, "0.2.0", "x86_64", dir, download), null);
      assert.deepEqual(downloads, ["latest.json", "latest.json.sig"]);
      assert.equal(downloadPreviousZip(next, "0.2.0", "aarch64", dir, download), join(dir, zipName));
      assert.equal(downloads.at(-1), zipName);
      assert.throws(() => downloadPreviousZip(next, "0.1.9", "aarch64", dir, download), /版本/);
      assert.throws(() => downloadPreviousZip({ ...next, id: "other" }, "0.2.0", "aarch64", dir, download), /ID/);
      writeFileSync(join(dir, zipName), Buffer.alloc(readFileSync(join(dir, zipName)).length));
      assert.throws(() => downloadPreviousZip(next, "0.2.0", "aarch64", dir, download), /SHA-256/);
      writeFileSync(join(dir, "latest.json.sig"), "bad");
      assert.throws(() => downloadPreviousZip(next, "0.2.0", "x86_64", dir, download), /验签/);
      assert.throws(
        () =>
          downloadPreviousZip(next, "0.2.0", "aarch64", dir, () => {
            throw Error("offline");
          }),
        /offline/,
      );
    });
    withReleaseFixture(
      {
        latestJson: {
          id: next.id,
          version: "0.2.0",
          platforms: { "macos-aarch64": { url: "https://example.org/other.zip" } },
        },
      },
      ({ dir }) => {
        assert.throws(() => downloadPreviousZip(next, "0.2.0", "aarch64", dir, () => {}), /URL/);
      },
    );
  });

  const patch = "Suco-0.2.0-macos-aarch64.from-0.1.0.patch";
  const bytes = Buffer.from("patch");
  const delta = {
    from: "0.1.0",
    base: "a".repeat(64),
    result: "b".repeat(64),
    url: `${releaseBaseUrl(SAMPLE_MANIFEST.updater.github, "v0.2.0")}/${patch}`,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  test("publishes the exact signed patch beside the ZIP and DMG and blocks missing or modified bytes", () => {
    withReleaseFixture({ deltas: [delta] }, (ctx) => {
      const input = { ...ctx, releaseDir: ctx.dir, arch: "aarch64" as const, previousVersion: "0.1.0" };
      const command = (verification: ReturnType<typeof verifyReleaseArtifacts>) =>
        formatPublishCommand({
          ...ctx,
          verification,
          targetCommitSha: COMMIT_A,
          repo: ctx.manifest.updater.github,
          notesFile: "release-notes.md",
        });
      assert.equal(command(verifyReleaseArtifacts(input)), null);
      writeFileSync(join(ctx.dir, patch), bytes);
      const verification = verifyReleaseArtifacts(input);
      assert.ok(verification.ok, formatVerificationIssues(verification.issues));
      const publish = command(verification);
      for (const attachment of [patch, ctx.zipName, ctx.dmgName, "latest.json", "latest.json.sig"])
        assert.ok(publish?.includes(`'${attachment}'`));
      assert.equal(command(verifyReleaseArtifacts({ ...input, previousVersion: null })), null);
      writeFileSync(join(ctx.dir, patch), "other");
      assert.equal(command(verifyReleaseArtifacts(input)), null);
    });
  });

  test("rejects invalid signed delta coordinates and supports NSH omitting a low-saving patch", () => {
    for (const deltas of [
      undefined,
      [delta, delta],
      [{ ...delta, from: "0.0.9" }],
      [{ ...delta, url: "https://example.org/p.patch" }],
      [{ ...delta, base: "bad" }],
      [{ ...delta, result: null }],
      [{ ...delta, size: 99 }],
    ]) {
      withReleaseFixture({ deltas }, (ctx) => {
        writeFileSync(join(ctx.dir, patch), bytes);
        const verification = verifyReleaseArtifacts({
          ...ctx,
          releaseDir: ctx.dir,
          arch: "aarch64",
          previousVersion: "0.1.0",
        });
        assert.equal(verification.ok, deltas === undefined, formatVerificationIssues(verification.issues));
        if (!deltas) assert.equal(verification.summary.patchName, null);
      });
    }
  });
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "../../temp.ts";
import { normalizeTrustFolderPath } from "../workspaceTrustPath.ts";
import { grantGrokFolderTrust, GrokTrustFileError, parseGrokTrustedFolders } from "./trust.ts";

describe("normalizeTrustFolderPath", () => {
  test("preserves trailing spaces, POSIX trailing backslashes, distinct prefixes, and root", () => {
    assert.equal(normalizeTrustFolderPath("/"), "/");
    assert.equal(normalizeTrustFolderPath("///"), "/");
    assert.equal(normalizeTrustFolderPath("/work/repo/"), "/work/repo");
    assert.equal(normalizeTrustFolderPath("/work/repo "), "/work/repo ");
    assert.notEqual(normalizeTrustFolderPath("/work/repo "), normalizeTrustFolderPath("/work/repo"));
    assert.notEqual(normalizeTrustFolderPath("/work/app"), normalizeTrustFolderPath("/work/app2"));
    if (process.platform !== "win32") {
      assert.equal(normalizeTrustFolderPath("/work/repo\\"), "/work/repo\\");
    }
  });
});

describe("Grok trusted_folders.toml updater", () => {
  test("creates ~/.grok/trusted_folders.toml with 0600 permissions for real dirs with spaces, quotes, and backslashes", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const specialDir = join(tmp, 'my "quoted" \\ project dir ');
    mkdirSync(specialDir, { recursive: true });
    const canonicalSpecial = realpathSync(specialDir);

    const savedPath = await grantGrokFolderTrust(specialDir, { home, now: () => 1_789_000_123_456 });
    assert.equal(savedPath, canonicalSpecial);
    assert.ok(savedPath.endsWith(" "), "trailing space in real directory name must be preserved");

    const filePath = join(home, ".grok", "trusted_folders.toml");
    const mode = statSync(filePath).mode & 0o777;
    assert.equal(mode, 0o600);

    const raw = readFileSync(filePath, "utf8");
    const parsed = parseGrokTrustedFolders(raw);
    assert.deepEqual(parsed.get(canonicalSpecial), {
      path: canonicalSpecial,
      trusted: true,
      decidedAt: 1_789_000_123,
    });
  });

  test("rejects missing paths, non-directories, and aborted beforeWrite", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-validate-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const fileTarget = join(tmp, "not-a-dir");
    const realDir = join(tmp, "real-dir");
    writeFileSync(fileTarget, "hello");
    mkdirSync(realDir, { recursive: true });

    await assert.rejects(() => grantGrokFolderTrust(join(tmp, "missing-dir"), { home }));
    await assert.rejects(() => grantGrokFolderTrust(fileTarget, { home }), GrokTrustFileError);
    await assert.rejects(
      () =>
        grantGrokFolderTrust(realDir, {
          home,
          beforeWrite() {
            throw new Error("cancelled before write");
          },
        }),
      /cancelled before write/,
    );
    assert.equal(existsSync(join(home, ".grok", "trusted_folders.toml")), false);
  });

  test("updates existing trusted = false to true, preserves indentation, inline comments, other entries, and .lock file", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-preserve-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const grokDir = join(home, ".grok");
    const repo = join(tmp, "repo");
    mkdirSync(grokDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const canonicalRepo = realpathSync(repo);

    const lockFile = join(grokDir, "trusted_folders.toml.lock");
    writeFileSync(lockFile, "lock-marker");
    const lockInoBefore = statSync(lockFile).ino;

    const initial = [
      "# User comment header",
      '[folders."/other/project"]',
      "trusted = true",
      "decided_at = 1700000000",
      "",
      `[folders.${JSON.stringify(`${canonicalRepo}/`)}] # header comment`,
      "  trusted = false # previously declined",
      '  note = "keep me"',
      "  decided_at = 1700000100 # original timestamp",
      "",
    ].join("\n");
    const filePath = join(grokDir, "trusted_folders.toml");
    writeFileSync(filePath, initial, { mode: 0o600 });

    await grantGrokFolderTrust(repo, { home, now: () => 1_789_500_000_000 });

    const updated = readFileSync(filePath, "utf8");
    assert.ok(updated.includes("# User comment header"));
    assert.ok(updated.includes('[folders."/other/project"]'));
    assert.ok(updated.includes('  note = "keep me"'));
    assert.ok(updated.includes("# header comment"));
    assert.ok(updated.includes("  trusted = true # previously declined"));
    assert.ok(updated.includes("  decided_at = 1789500000 # original timestamp"));

    const parsed = parseGrokTrustedFolders(updated);
    assert.deepEqual(parsed.get("/other/project"), {
      path: "/other/project",
      trusted: true,
      decidedAt: 1700000000,
    });
    assert.deepEqual(parsed.get(canonicalRepo), {
      path: canonicalRepo,
      trusted: true,
      decidedAt: 1_789_500_000,
    });

    // Grok's own lock file must remain untouched.
    assert.equal(readFileSync(lockFile, "utf8"), "lock-marker");
    assert.equal(statSync(lockFile).ino, lockInoBefore);

    // Idempotent re-grant updates timestamp without duplicating section.
    await grantGrokFolderTrust(repo, { home, now: () => 1_789_600_000_000 });
    const regranted = readFileSync(filePath, "utf8");
    assert.equal(regranted.split(`[folders.${JSON.stringify(canonicalRepo)}]`).length - 1, 1);
    assert.equal(parseGrokTrustedFolders(regranted).get(canonicalRepo)?.decidedAt, 1_789_600_000);
  });

  test("serializes concurrent in-process and dual-subprocess grants without losing any entry", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-race-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const grokDir = join(home, ".grok");
    mkdirSync(grokDir, { recursive: true });
    const grokLock = join(grokDir, "trusted_folders.toml.lock");
    writeFileSync(grokLock, "grok-owned");

    const dirs = ["a", "b", "c", "p1", "p2"].map((name) => {
      const dir = join(tmp, name);
      mkdirSync(dir, { recursive: true });
      return realpathSync(dir);
    });

    // In-process concurrency.
    await Promise.all([
      grantGrokFolderTrust(dirs[0]!, { home, now: () => 1_700_000_001_000 }),
      grantGrokFolderTrust(dirs[1]!, { home, now: () => 1_700_000_002_000 }),
      grantGrokFolderTrust(dirs[2]!, { home, now: () => 1_700_000_003_000 }),
    ]);

    // Cross-process concurrency via two Node child processes racing on the same trusted_folders.toml.
    const trustModuleUrl = pathToFileURL(join(import.meta.dirname, "trust.ts")).href;
    const runChild = (dir: string) =>
      new Promise<void>((resolve, reject) => {
        const script = `import { grantGrokFolderTrust } from ${JSON.stringify(trustModuleUrl)};
await grantGrokFolderTrust(${JSON.stringify(dir)}, { home: ${JSON.stringify(home)} });`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`child exited ${code}: ${stderr}`));
        });
      });

    await Promise.all([runChild(dirs[3]!), runChild(dirs[4]!)]);

    const parsed = parseGrokTrustedFolders(readFileSync(join(grokDir, "trusted_folders.toml"), "utf8"));
    for (const dir of dirs) {
      assert.equal(parsed.get(dir)?.trusted, true, `expected ${dir} to be trusted`);
    }
    assert.equal(readFileSync(grokLock, "utf8"), "grok-owned");
    assert.equal(existsSync(join(grokDir, ".trusted_folders.toml.suco.lock")), false, "suco lock cleaned up");
  });

  test("refuses symlinks and corrupted, NUL, invalid UTF-8, or non-TOML-1.0.0 files", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-corrupt-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const grokDir = join(home, ".grok");
    const targetDir = join(tmp, "new-project");
    mkdirSync(grokDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    const filePath = join(grokDir, "trusted_folders.toml");

    // 1. Symlink target must be rejected without modifying link destination.
    const outsideTarget = join(tmp, "outside.toml");
    writeFileSync(outsideTarget, '[folders."/outside"]\ntrusted = true\n');
    symlinkSync(outsideTarget, filePath);
    await assert.rejects(() => grantGrokFolderTrust(targetDir, { home }), GrokTrustFileError);
    assert.equal(readFileSync(outsideTarget, "utf8"), '[folders."/outside"]\ntrusted = true\n');
    rmSync(filePath);

    // 2. Strict TOML 1.0.0 rejections leave original bytes untouched.
    const badPayloads: Array<{ label: string; bytes: Buffer }> = [
      { label: "garbage syntax", bytes: Buffer.from("<<<corrupt>>>\n", "utf8") },
      { label: "unclosed quote", bytes: Buffer.from('[folders."/unclosed]\ntrusted = true\n', "utf8") },
      { label: "NUL byte", bytes: Buffer.from('[folders."/ok"]\ntrusted = true\0\n', "utf8") },
      { label: "invalid UTF-8", bytes: Buffer.from([0x5b, 0x66, 0xff, 0xfe, 0x5d, 0x0a]) },
      { label: "bare [folders] table", bytes: Buffer.from('[folders]\n"/a" = { trusted = true }\n', "utf8") },
      {
        label: "duplicate folder section",
        bytes: Buffer.from('[folders."/dup"]\ntrusted = true\n[folders."/dup/"]\ntrusted = false\n', "utf8"),
      },
      { label: "non-boolean trusted", bytes: Buffer.from('[folders."/x"]\ntrusted = "yes"\n', "utf8") },
      {
        label: "leading zero decimal int",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\ndecided_at = 01\n', "utf8"),
      },
      {
        label: "invalid array element",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\nextra = [bad token]\n', "utf8"),
      },
      {
        label: "scalar redefined as table",
        bytes: Buffer.from("foo = 1\n[foo]\nbar = 2\n", "utf8"),
      },
      {
        label: "inline table redefined as table",
        bytes: Buffer.from("a = { b = 1 }\n[a]\nc = 2\n", "utf8"),
      },
      {
        label: "scalar key redefined as subtable",
        bytes: Buffer.from("[foo]\nbar = 2\n[foo.bar]\nx = 1\n", "utf8"),
      },
      {
        label: "dotted-key table reopened as header",
        bytes: Buffer.from("a.b = 1\n[a]\nc = 2\n", "utf8"),
      },
      {
        label: "explicit header table extended via dotted key",
        bytes: Buffer.from("[a.b]\nx = 1\n[a]\nb.y = 2\n", "utf8"),
      },
      {
        label: "nested dotted-key table reopened as header",
        bytes: Buffer.from("[a]\nb.x = 1\n[a.b]\nd = 2\n", "utf8"),
      },
      {
        label: "invalid calendar date in array",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\nextra = [2027-02-29]\n', "utf8"),
      },
      {
        label: "invalid time in inline table",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\nextra = { at = 25:99:00 }\n', "utf8"),
      },
      {
        label: "invalid leap second 60",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\nextra = 2027-01-01T12:00:60Z\n', "utf8"),
      },
      {
        label: "invalid timezone offset hour 24",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true\nextra = 2027-01-01T12:00:00+24:00\n', "utf8"),
      },
      {
        label: "raw control char in full-line comment",
        bytes: Buffer.from('# comment \x01 bad\n[folders."/x"]\ntrusted = true\n', "utf8"),
      },
      {
        label: "raw control char in trailing comment",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true # bad \x01\n', "utf8"),
      },
      {
        label: "DEL char in trailing comment",
        bytes: Buffer.from('[folders."/x"]\ntrusted = true # bad \x7f\n', "utf8"),
      },
    ];

    for (const { label, bytes } of badPayloads) {
      writeFileSync(filePath, bytes);
      await assert.rejects(
        () => grantGrokFolderTrust(targetDir, { home }),
        (err: unknown) => err instanceof GrokTrustFileError,
        `expected GrokTrustFileError for ${label}`,
      );
      assert.deepEqual(readFileSync(filePath), bytes, `${label} must remain unmodified on disk`);
    }

    // 3. Valid TOML 1.0.0 edge cases (leap day, valid offset, super-table dotted extension, tab in comment) succeed.
    const validToml = [
      "# tab\tin comment ok",
      "[a.b.c]",
      "x = 1",
      "[a]",
      "b.y = 2",
      "leap = [2024-02-29, 2027-01-01T12:00:00+23:59]",
      "",
    ].join("\n");
    writeFileSync(filePath, validToml);
    const saved = await grantGrokFolderTrust(targetDir, { home, now: () => 1_750_000_000_000 });
    const parsedValid = parseGrokTrustedFolders(readFileSync(filePath, "utf8"));
    assert.equal(parsedValid.get(saved)?.trusted, true);
  });

  test("never steals lock held by a live PID even when aged, cleans dead-PID locks, and aborts if lock is lost before rename", async (t) => {
    const tmp = makeTempDir("suco-grok-trust-lock-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const grokDir = join(home, ".grok");
    const targetDir = join(tmp, "proj");
    mkdirSync(grokDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    const lockPath = join(grokDir, ".trusted_folders.toml.suco.lock");
    const filePath = join(grokDir, "trusted_folders.toml");

    // 1. Live PID with aged timestamp must NOT be evicted.
    const livePayload = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now() - 120_000,
      token: "live-holder-token",
    });
    writeFileSync(lockPath, livePayload, { mode: 0o600 });
    await assert.rejects(
      () => grantGrokFolderTrust(targetDir, { home, lockTimeoutMs: 80 }),
      (err: unknown) => err instanceof GrokTrustFileError && /Timed out/.test(err.message),
    );
    assert.equal(readFileSync(lockPath, "utf8"), livePayload, "live PID lock must remain untouched");
    assert.equal(existsSync(filePath), false);

    // 2. Dead PID lock is reclaimed cleanly.
    const deadPayload = JSON.stringify({
      pid: 2_000_000_001,
      createdAt: Date.now(),
      token: "dead-holder-token",
    });
    writeFileSync(lockPath, deadPayload, { mode: 0o600 });
    const saved = await grantGrokFolderTrust(targetDir, { home, now: () => 1_760_000_000_000 });
    assert.equal(parseGrokTrustedFolders(readFileSync(filePath, "utf8")).get(saved)?.trusted, true);
    assert.equal(existsSync(lockPath), false);

    // 3. If lock ownership is compromised before rename, commit aborts without overwriting trusted_folders.toml.
    const beforeContent = readFileSync(filePath, "utf8");
    const otherDir = join(tmp, "other");
    mkdirSync(otherDir, { recursive: true });
    let guardCalls = 0;
    await assert.rejects(
      () =>
        grantGrokFolderTrust(otherDir, {
          home,
          beforeWrite: () => {
            guardCalls++;
            if (guardCalls === 2) {
              // Simulate lock replaced by another holder immediately before final rename.
              rmSync(lockPath, { force: true });
              writeFileSync(
                lockPath,
                JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "other-holder" }),
                { mode: 0o600 },
              );
            }
          },
        }),
      (err: unknown) => err instanceof GrokTrustFileError && /Lost Suco trusted_folders lock/.test(err.message),
    );
    assert.equal(readFileSync(filePath, "utf8"), beforeContent, "file must stay intact when lock is lost");
    rmSync(lockPath, { force: true });
  });
});

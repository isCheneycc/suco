import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { normalizeTrustFolderPath } from "../workspaceTrustPath.ts";
import { CodexAdapter, findCodexGitRoot, resolveCodexProjectTrust } from "./adapter.ts";

describe("normalizeTrustFolderPath & resolveCodexProjectTrust", () => {
  test("preserves trailing spaces, POSIX backslashes, prefix boundaries, and root", () => {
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

  test("follows Codex 0.180.0 rules: inherits git root, never inherits across nested repos or non-git parents", () => {
    const projects = {
      "/work/": { trust_level: "trusted" },
      "/work/repo": { trust_level: "trusted" },
      "/work/repo/explicit-untrusted": { trust_level: "untrusted" },
    };

    // Subdirectory inside git repo inherits gitRoot.
    assert.deepEqual(
      resolveCodexProjectTrust({ projects, canonicalCwd: "/work/repo/packages/ui", gitRoot: "/work/repo" }),
      { state: "trusted", targetPath: "/work/repo" },
    );

    // Legal POSIX folder names starting with `..\` under trusted `/work/repo` still inherit gitRoot.
    if (process.platform !== "win32") {
      assert.deepEqual(resolveCodexProjectTrust({ projects, canonicalCwd: "/work/repo/..\\", gitRoot: "/work/repo" }), {
        state: "trusted",
        targetPath: "/work/repo",
      });
      assert.deepEqual(
        resolveCodexProjectTrust({ projects, canonicalCwd: "/work/repo/..\\sub", gitRoot: "/work/repo" }),
        { state: "trusted", targetPath: "/work/repo" },
      );
    }

    // Explicit untrusted on subdirectory overrides gitRoot AND sets targetPath to that subdirectory.
    assert.deepEqual(
      resolveCodexProjectTrust({ projects, canonicalCwd: "/work/repo/explicit-untrusted", gitRoot: "/work/repo" }),
      { state: "untrusted", targetPath: "/work/repo/explicit-untrusted" },
    );

    // Independent nested git repo under `/work` does NOT inherit `/work`!
    assert.deepEqual(
      resolveCodexProjectTrust({ projects, canonicalCwd: "/work/nested-repo", gitRoot: "/work/nested-repo" }),
      { state: "untrusted", targetPath: "/work/nested-repo" },
    );

    // Non-git folder under `/work` does NOT inherit `/work`!
    assert.deepEqual(resolveCodexProjectTrust({ projects, canonicalCwd: "/work/non-git-dir", gitRoot: null }), {
      state: "untrusted",
      targetPath: "/work/non-git-dir",
    });

    // Prefix sibling `/work/repo2` does NOT match `/work/repo`.
    assert.deepEqual(resolveCodexProjectTrust({ projects, canonicalCwd: "/work/repo2", gitRoot: "/work/repo2" }), {
      state: "untrusted",
      targetPath: "/work/repo2",
    });

    // Disabled project layer from `config/read` forces untrusted even if cwd was listed as trusted.
    assert.deepEqual(
      resolveCodexProjectTrust({
        projects: { "/work/repo/sub": { trust_level: "trusted" } },
        layers: [{ name: { type: "project", dotCodexFolder: "/work/repo/.codex" }, disabledReason: "untrusted" }],
        canonicalCwd: "/work/repo/sub",
        gitRoot: "/work/repo",
      }),
      { state: "untrusted", targetPath: "/work/repo" },
    );
  });

  test("fails closed when normalized duplicate keys conflict", () => {
    const projects = {
      "/work": { trust_level: "trusted" },
      "/work/": { trust_level: "untrusted" },
    };
    assert.equal(resolveCodexProjectTrust({ projects, canonicalCwd: "/work", gitRoot: null }).state, "untrusted");
  });

  test("findCodexGitRoot detects regular repos, independent nested repos, and git worktree .git files", async (t) => {
    const tmp = makeTempDir("suco-codex-gitroot-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const outer = join(tmp, "outer");
    const sub = join(outer, "packages", "a");
    const nested = join(outer, "nested");
    const worktree = join(tmp, "wt");
    const worktreeSub = join(worktree, "src");
    const nonGit = join(tmp, "plain");
    mkdirSync(join(outer, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(nested, ".git"), { recursive: true });
    mkdirSync(worktreeSub, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /some/repo/.git/worktrees/wt\n");
    mkdirSync(nonGit, { recursive: true });

    const cOuter = realpathSync(outer);
    const cNested = realpathSync(nested);
    const cWorktree = realpathSync(worktree);

    assert.equal(await findCodexGitRoot(realpathSync(sub)), cOuter);
    assert.equal(await findCodexGitRoot(cNested), cNested);
    assert.equal(await findCodexGitRoot(realpathSync(worktreeSub)), cWorktree);
    assert.equal(await findCodexGitRoot(realpathSync(nonGit)), null);
  });
});

describe("CodexAdapter workspaceTrust", () => {
  test("checks git root/worktree/override, enforces beforeWrite and strict status whitelist, and verifies post-grant read", async (t) => {
    const tmp = makeTempDir("suco-codex-trust-");
    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const binDir = join(tmp, "bin");
    const stateFile = join(tmp, "projects.json");
    const logFile = join(tmp, "rpc-log.jsonl");
    const repo = join(tmp, "repo");
    const repoSub = join(repo, "sub");
    const linkedSub = join(tmp, "sub-link");
    const worktree = join(tmp, "wt");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(repoSub, { recursive: true });
    symlinkSync(repoSub, linkedSub);
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /fake/.git/worktrees/wt\n");
    const canonicalRepo = realpathSync(repo);
    const canonicalSub = realpathSync(repoSub);
    const canonicalWorktree = realpathSync(worktree);

    writeFileSync(stateFile, JSON.stringify({ projects: {}, layers: [], nextWriteStatus: "ok", persistWrite: true }));

    const fakeCodex = join(binDir, "codex");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.180.0\\n");
  process.exit(0);
}
const stateFile = ${JSON.stringify(stateFile)};
const logFile = ${JSON.stringify(logFile)};
const readState = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.id === undefined) return;
  const reply = (result) => send({ id: msg.id, result });
  if (msg.method === "initialize") return reply({ userAgent: "fake-codex" });
  if (msg.method === "account/read") return reply({ account: { type: "chatgpt", email: "me@example.com", planType: "pro" } });
  if (msg.method === "config/read") {
    const state = readState();
    return reply({ config: { projects: state.projects }, layers: state.layers ?? [] });
  }
  if (msg.method === "config/value/write") {
    const state = readState();
    const status = state.nextWriteStatus;
    state.nextWriteStatus = "ok";
    if (status === "okOverridden") {
      writeState(state);
      return reply({
        status: "okOverridden",
        version: "v2",
        filePath: "/fake/config.toml",
        overriddenMetadata: { message: "blocked by policy", effectiveValue: "trusted" },
      });
    }
    if (status !== "ok") {
      writeState(state);
      return reply({ status, version: "v2", filePath: "/fake/config.toml" });
    }
    const m = /^projects\\.(".*")\\.trust_level$/.exec(msg.params.keyPath);
    if (!m) return send({ id: msg.id, error: { code: -32602, message: "bad keyPath" } });
    const folder = JSON.parse(m[1]);
    if (state.persistWrite !== false) {
      state.projects[folder] = { trust_level: msg.params.value };
    }
    writeState(state);
    return reply({ status: "ok", version: "v1", filePath: "/fake/config.toml", overriddenMetadata: null });
  }
  return send({ id: msg.id, error: { code: -32601, message: "unknown method " + msg.method } });
});
`,
      { mode: 0o755 },
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = new CodexAdapter({
      processes,
      log: () => {},
      path: async () => `${binDir}:${process.env.PATH ?? ""}`,
      clientVersion: "0.1.0",
      idleServerMs: 0,
    });
    t.after(async () => {
      await adapter.close();
      await processes.stopAll();
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    });

    const trust = adapter.workspaceTrust;
    assert.equal(trust.supported, true);
    if (!trust.supported) assert.fail("expected workspaceTrust.supported");

    const status = await adapter.detect();
    assert.equal(status.state, "ready");

    // 1. Subdir of untrusted git repo resolves targetPath to gitRoot.
    assert.deepEqual(await trust.check(linkedSub), {
      state: "untrusted",
      targetPath: canonicalRepo,
      canGrant: true,
    });

    // 2. beforeWrite abort prevents config/value/write from ever being called.
    const writeCountBeforeAbort = () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { method: string })
        .filter((e) => e.method === "config/value/write").length;
    const writesBefore = writeCountBeforeAbort();
    await assert.rejects(
      () =>
        trust.grant(linkedSub, {
          beforeWrite(resolvedTargetPath) {
            assert.equal(resolvedTargetPath, canonicalRepo);
            throw new Error("blocked by beforeWrite");
          },
        }),
      /blocked by beforeWrite/,
    );
    assert.equal(writeCountBeforeAbort(), writesBefore);

    // 3. Granting subdir trusts gitRoot, returns { targetPath: canonicalRepo }, and invalidates skills.
    let invalidated = 0;
    adapter.skillDiscovery.onInvalidate(() => {
      invalidated++;
    });
    const granted = await trust.grant(linkedSub);
    assert.deepEqual(granted, { targetPath: canonicalRepo });
    assert.ok(invalidated >= 1);
    assert.deepEqual(await trust.check(linkedSub), {
      state: "trusted",
      targetPath: canonicalRepo,
      canGrant: true,
    });

    // 4. Explicit untrusted on subdir overrides repo root, and grant writes subdir key.
    writeFileSync(
      stateFile,
      JSON.stringify({
        projects: { [canonicalRepo]: { trust_level: "trusted" }, [canonicalSub]: { trust_level: "untrusted" } },
        layers: [],
        nextWriteStatus: "ok",
        persistWrite: true,
      }),
    );
    assert.deepEqual(await trust.check(linkedSub), {
      state: "untrusted",
      targetPath: canonicalSub,
      canGrant: true,
    });
    assert.deepEqual(await trust.grant(linkedSub), { targetPath: canonicalSub });
    assert.deepEqual(await trust.check(linkedSub), {
      state: "trusted",
      targetPath: canonicalRepo,
      canGrant: true,
    });

    // 5. Git worktree uses worktree root.
    assert.deepEqual(await trust.check(worktree), {
      state: "untrusted",
      targetPath: canonicalWorktree,
      canGrant: true,
    });
    assert.deepEqual(await trust.grant(worktree), { targetPath: canonicalWorktree });

    // 6. Strict status whitelist: reject okOverridden, unknown status, missing status, and failed post-write recheck.
    for (const badStatus of ["okOverridden", "unknown_status", undefined] as const) {
      writeFileSync(
        stateFile,
        JSON.stringify({ projects: {}, layers: [], nextWriteStatus: badStatus, persistWrite: true }),
      );
      await assert.rejects(() => trust.grant(repo));
    }
    writeFileSync(stateFile, JSON.stringify({ projects: {}, layers: [], nextWriteStatus: "ok", persistWrite: false }));
    await assert.rejects(() => trust.grant(repo), /still reports .* as untrusted/);

    // 7. Missing cwd rejects.
    await assert.rejects(() => trust.check(join(tmp, "does-not-exist")));
  });
});

import {
  discoverAntigravityPluginSkillRoots,
  expandSkillsJson,
  isSafeRelativeSkillPath,
  readSkillFrontmatter,
  scanSkillRoot,
} from "../harnesses/antigravity/scanner.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "../temp.ts";
import {
  hashNativeSkillIdentity,
  hashSessionSkillIdentity,
  hashSkillRealPath,
  isIdentityDowngrade,
  matchSkillDescriptor,
  parseSkillIdentityTier,
  redactSkillPaths,
  SkillCatalog,
  type SkillDescriptor,
  type SkillDiscovery,
  SkillResolver,
  splitInputParts,
  toNativeCommand,
} from "./index.ts";

function addSkill(dir: string, header: string, body = "body") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\n${header}\n---\n${body}\n`);
}

test("identity tiers prevent silent downgrade and redact host paths", () => {
  const fileId = hashSkillRealPath("/Users/alice/repo/.agents/skills/deploy/SKILL.md");
  const nativeId = hashNativeSkillIdentity("antigravity", "user", "deploy");
  const sessionId = hashSessionSkillIdentity("antigravity", "sess-1", "deploy");

  assert.equal(parseSkillIdentityTier(fileId), "file");
  assert.equal(parseSkillIdentityTier(nativeId), "native");
  assert.equal(parseSkillIdentityTier(sessionId), "session");
  assert.equal(parseSkillIdentityTier("bad:1234"), null);

  assert.equal(isIdentityDowngrade(fileId, fileId), false);
  assert.equal(isIdentityDowngrade(fileId, nativeId), true);
  assert.equal(isIdentityDowngrade(fileId, sessionId), true);
  assert.equal(isIdentityDowngrade(nativeId, sessionId), true);
  assert.equal(isIdentityDowngrade(nativeId, fileId), false);

  const redacted = redactSkillPaths("Failed to read /Users/alice/secret/SKILL.md and /private/tmp/x", [
    "/Users/alice/secret",
  ]);
  assert.ok(!redacted.includes("/Users/alice"));
  assert.ok(!redacted.includes("/private/tmp"));
  assert.match(redacted, /<path>/);
});

test("skill metadata truncation keeps Unicode intact", (t) => {
  const root = makeTempDir("suco-skill-unicode-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "SKILL.md");
  const description = "a".repeat(1023);
  const hint = "b".repeat(255);
  writeFileSync(
    path,
    ["---", "name: demo", "description: " + description + "🚀", "argument-hint: " + hint + "🚀", "---", "body"].join(
      "\n",
    ),
  );
  const metadata = readSkillFrontmatter(path);
  assert.equal(metadata?.description, description);
  assert.equal(metadata?.argumentHint, hint);
});

test("scanner parses frontmatter, follows symlinks pragmatically, expands skills.json, and discovers enabled plugins", async (t) => {
  assert.equal(isSafeRelativeSkillPath(".agents/skills/demo/SKILL.md"), true);
  assert.equal(isSafeRelativeSkillPath("../escape/SKILL.md"), false);
  assert.equal(isSafeRelativeSkillPath("/abs/SKILL.md"), false);

  const root = makeTempDir("suco-skills-scan-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const skillsDir = join(workspace, ".agents/skills");
  mkdirSync(skillsDir, { recursive: true });

  addSkill(
    join(skillsDir, "deploy"),
    'name: deploy\ndescription: Deploy service\nargument-hint: "[env]"\nuser-invocable: true\ndisable-model-invocation: true',
  );
  const fm = readSkillFrontmatter(join(skillsDir, "deploy/SKILL.md"));
  assert.equal(fm.name, "deploy");
  assert.equal(fm.argumentHint, "[env]");
  assert.equal(fm.userInvocable, true);
  assert.equal(fm.disableModelInvocation, true);

  // Project external symlink pointing completely outside `[home, cwd]` (e.g. shared hub or /opt)
  const externalApp = join(root, "external-app/ego-browser");
  addSkill(externalApp, "name: ego-browser\ndescription: External browser skill");
  symlinkSync(externalApp, join(skillsDir, "ext-skill"));

  const scanned = await scanSkillRoot(
    { root: skillsDir, workspace, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.equal(scanned.errors.length, 0);
  assert.equal(scanned.entries.length, 2);
  const ext = scanned.entries.find((e) => e.name === "ext-skill");
  assert.equal(ext?.externalRelativePath, ".agents/skills/ext-skill/SKILL.md");
  assert.equal(ext?.description, "External browser skill");
  assert.ok(/^file:[a-f0-9]{32}$/.test(ext?.identity ?? ""));

  // Global user symlink pointing outside `$HOME` (simulating `/Applications/ego lite.app/.../ego-browser`)
  const userSkillsDir = join(home, ".gemini/config/skills");
  mkdirSync(userSkillsDir, { recursive: true });
  symlinkSync(externalApp, join(userSkillsDir, "ego-browser"));
  const globalScanned = await scanSkillRoot(
    { root: userSkillsDir, workspace: null, source: "user", allowExternalLinks: false },
    { home },
  );
  assert.equal(globalScanned.errors.length, 0);
  assert.equal(globalScanned.entries.length, 1);
  assert.equal(globalScanned.entries[0]?.name, "ego-browser");
  assert.equal(globalScanned.entries[0]?.description, "External browser skill");
  assert.equal(globalScanned.entries[0]?.externalRelativePath, undefined);
  assert.ok(/^file:[a-f0-9]{32}$/.test(globalScanned.entries[0]?.identity ?? ""));

  // skills.json with inherits + include_only + exclude
  const sharedA = join(workspace, "shared-a");
  const sharedB = join(workspace, "shared-b");
  addSkill(join(sharedA, "alpha"), "name: alpha\ndescription: Alpha");
  addSkill(join(sharedA, "skip-me"), "name: skip-me\ndescription: Skip");
  addSkill(join(sharedB, "beta"), "name: beta\ndescription: Beta");
  writeFileSync(join(workspace, ".agents/base.json"), JSON.stringify({ entries: [{ path: "shared-b" }] }));
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({
      inherits: [{ path: ".agents/base.json" }],
      entries: [{ path: "shared-a", exclude: ["skip-me"] }],
    }),
  );
  const expanded = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(expanded.errors.length, 0);
  const jsonEntries: string[] = [];
  for (const spec of expanded.roots) {
    const r = await scanSkillRoot(spec, { home });
    jsonEntries.push(...r.entries.map((e) => e.name));
  }
  assert.deepEqual(jsonEntries.toSorted(), ["alpha", "beta"]);

  // Antigravity plugin discovery honors config.json override & plugin.json disabled
  const pluginsRoot = join(home, ".gemini/config/plugins");
  mkdirSync(join(pluginsRoot, "figma/skills/figma-use"), { recursive: true });
  writeFileSync(join(pluginsRoot, "figma/plugin.json"), JSON.stringify({ name: "figma" }));
  addSkill(join(pluginsRoot, "figma/skills/figma-use"), "name: figma-use\ndescription: Figma");

  mkdirSync(join(pluginsRoot, "off-by-config/skills/hidden"), { recursive: true });
  writeFileSync(join(pluginsRoot, "off-by-config/plugin.json"), JSON.stringify({ name: "off-by-config" }));
  addSkill(join(pluginsRoot, "off-by-config/skills/hidden"), "name: hidden\ndescription: Hidden");

  mkdirSync(join(pluginsRoot, "off-by-manifest/skills/disabled-one"), { recursive: true });
  writeFileSync(
    join(pluginsRoot, "off-by-manifest/plugin.json"),
    JSON.stringify({ name: "off-by-manifest", disabled: true }),
  );
  addSkill(join(pluginsRoot, "off-by-manifest/skills/disabled-one"), "name: disabled-one\ndescription: Disabled");

  const configPath = join(home, ".gemini/config/config.json");
  writeFileSync(configPath, JSON.stringify({ plugins: { "off-by-config": { enabled: false } } }));

  const pluginRes = await discoverAntigravityPluginSkillRoots(pluginsRoot, configPath, home);
  assert.equal(pluginRes.roots.length, 1);
  assert.equal(pluginRes.roots[0]?.source, "plugin:figma");
});

test("SkillCatalog isolates session results with TTL, single-flight and explicit invalidation without leaking handles", async () => {
  let now = 1000;
  let calls = 0;

  let overlay: SkillDescriptor<{ secretPath: string }>[] | null = null;
  let invalidateFn: ((scope: { cwd?: string | null }) => void) | undefined;

  const baseSkill: SkillDescriptor<{ secretPath: string }> = {
    name: "deploy",
    description: "Deploy",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: hashSkillRealPath("/repo/.agents/skills/deploy/SKILL.md"),
    handle: { secretPath: "/repo/.agents/skills/deploy/SKILL.md" },
  };

  const discovery: SkillDiscovery<{ secretPath: string }> = {
    provider: "antigravity",
    async discover(ctx) {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return { skills: ctx.nativeThreadId && overlay !== null ? overlay : [baseSkill], error: null };
    },
    onInvalidate(listener) {
      invalidateFn = listener;
      return () => {
        invalidateFn = undefined;
      };
    },
  };

  const catalog = new SkillCatalog({ ttlMs: 5_000, now: () => now });
  catalog.register(discovery);

  // Single-flight: concurrent calls share one discover invocation
  const [r1, r2] = await Promise.all([
    catalog.list("antigravity", { cwd: "/repo" }),
    catalog.list("antigravity", { cwd: "/repo" }),
  ]);
  assert.equal(calls, 1);
  assert.equal(r1.commands.length, 1);
  assert.equal(r2.commands.length, 1);
  assert.ok(!JSON.stringify(r1.commands).includes("secretPath"), "handle must never leak to NativeCommand");
  assert.deepEqual(r1.commands[0], toNativeCommand(baseSkill));

  // Within TTL and no invalidation -> cached
  now += 1_000;
  await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(calls, 1);

  // Adapter notification -> immediate re-probe even within TTL
  invalidateFn?.({ cwd: "/repo" });
  await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(calls, 2);

  // TTL expiry -> re-probe
  now += 10_000;
  await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(calls, 3);

  // Explicit invalidation channel
  invalidateFn?.({ cwd: "/repo" });
  await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(calls, 4);

  // Session overlay distinguishes null (inactive) vs [] (explicitly empty)
  overlay = [];
  const emptyOverlay = await catalog.list("antigravity", { cwd: "/repo", nativeThreadId: "s1" });
  assert.equal(emptyOverlay.commands.length, 0);
  // Baseline itself must remain intact when sessionId is omitted
  const stillBaseline = await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(stillBaseline.commands.length, 1);
});

test("SkillResolver splits only confirmed mentions and keeps unmatched text intact", async () => {
  const repoId = hashSkillRealPath("/repo/.agents/skills/deploy/SKILL.md");
  const userId = hashSkillRealPath("/home/user/.codex/skills/deploy/SKILL.md");
  const nativeId = hashNativeSkillIdentity("antigravity", "antigravity", "deploy");

  const repoDesc: SkillDescriptor<string> = {
    name: "deploy",
    description: "Repo deploy",
    precedence: 1,
    argumentHint: null,
    kind: "skill",
    source: "repo",
    identity: repoId,
    handle: "/repo/.agents/skills/deploy/SKILL.md",
  };
  const userDesc: SkillDescriptor<string> = {
    name: "deploy",
    description: "User deploy",
    precedence: 2,
    argumentHint: null,
    kind: "skill",
    source: "user",
    identity: userId,
    handle: "/home/user/.codex/skills/deploy/SKILL.md",
  };
  const nativeDesc: SkillDescriptor<string> = {
    name: "deploy",
    description: "Native only",
    argumentHint: null,
    kind: "skill",
    source: "antigravity",
    identity: nativeId,
    handle: "native:deploy",
  };

  // Same-name disambiguation by identity
  const pickedUser = matchSkillDescriptor({ name: "deploy", identity: userId }, [repoDesc, userDesc]);
  assert.equal(pickedUser?.source, "user");

  // Name-only precedence picks repo over user
  const pickedDefault = matchSkillDescriptor({ name: "deploy" }, [userDesc, repoDesc]);
  assert.equal(pickedDefault?.source, "repo");

  // Anti-downgrade: file identity never silently matches native-only entry
  assert.equal(matchSkillDescriptor({ name: "deploy", identity: repoId }, [nativeDesc]), undefined);

  const catalog = new SkillCatalog();
  catalog.register({
    provider: "codex",
    async discover() {
      return { skills: [repoDesc, userDesc], error: null };
    },
  });
  const resolver = new SkillResolver(catalog);

  const text = "Please run $deploy now";
  const resolved = await resolver.resolveMentions<string>("codex", { cwd: "/repo" }, text, [
    { start: 11, end: 18, name: "deploy", identity: repoId },
  ]);
  assert.deepEqual(
    resolved.map((p) => (p.kind === "text" ? p.text : p.descriptor.source)),
    ["Please run ", "repo", " now"],
  );

  const mixed = "$other  $deploy, $deploy!";
  const partsMixed = await resolver.resolveMentions("codex", { cwd: null }, mixed, [
    { name: "other", start: 0, end: 6 },
    { name: "deploy", start: 8, end: 15, identity: repoId },
    { name: "deploy", start: 17, end: 24, identity: nativeId },
  ]);
  assert.deepEqual(
    partsMixed.map((p) => (p.kind === "text" ? p.text : p.descriptor.source)),
    ["$other  ", "repo", ", $deploy!"],
  );
  const mention = { name: "deploy", start: 0, end: 7 };
  assert.deepEqual(await resolver.resolveMentions("unknown", { cwd: null }, "$deploy", [mention]), [
    { kind: "text", text: "$deploy" },
  ]);
  await assert.rejects(resolver.resolveMentions("unknown", { cwd: null }, "invalid", [mention]));
  assert.equal(matchSkillDescriptor(mention, [userDesc, { ...repoDesc, precedence: userDesc.precedence }]), undefined);

  // splitInputParts standalone check
  const parts = splitInputParts("$deploy", [
    { mention: { start: 0, end: 7, name: "deploy", identity: repoId }, descriptor: repoDesc },
  ]);
  assert.equal(parts.length, 1);
  assert.equal(parts[0]?.kind, "skill");
});

test("scanner silently skips broken entries, dangling/cyclic symlinks, non-regular files, and malformed/oversized skills.json while keeping valid siblings and bounds", async (t) => {
  const root = makeTempDir("suco-skills-sec-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, ".agents/skills"), { recursive: true });
  mkdirSync(join(outside, "shared-hub"), { recursive: true });

  // 1. Valid sibling skill alongside broken YAML, missing SKILL.md, dangling symlink, symlink loop (ELOOP),
  //    and non-regular directory SKILL.md -> valid skill returned, broken ones silently skipped, errors === []
  addSkill(join(workspace, ".agents/skills/good"), "name: good\ndescription: Works fine");
  addSkill(join(workspace, ".agents/skills/bad-yaml"), "name: [broken");
  mkdirSync(join(workspace, ".agents/skills/empty-folder"), { recursive: true });
  symlinkSync(join(outside, "does-not-exist"), join(workspace, ".agents/skills/dangling"));
  symlinkSync(join(workspace, ".agents/skills/loop-b"), join(workspace, ".agents/skills/loop-a"));
  symlinkSync(join(workspace, ".agents/skills/loop-a"), join(workspace, ".agents/skills/loop-b"));
  mkdirSync(join(outside, "dir-skill/SKILL.md"), { recursive: true });
  symlinkSync(join(outside, "dir-skill"), join(workspace, ".agents/skills/dir-skill"));

  // External symlinks to regular files with missing or malformed frontmatter are silently skipped without bubbling errors
  mkdirSync(join(outside, "plain-ext"), { recursive: true });
  writeFileSync(join(outside, "plain-ext/SKILL.md"), "no frontmatter here");
  symlinkSync(join(outside, "plain-ext"), join(workspace, ".agents/skills/plain-ext"));
  addSkill(join(outside, "bad-yaml-ext"), "name: [broken");
  symlinkSync(join(outside, "bad-yaml-ext"), join(workspace, ".agents/skills/bad-yaml-ext"));

  const scanned = await scanSkillRoot(
    { root: join(workspace, ".agents/skills"), workspace, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.deepEqual(scanned.entries.map((e) => e.name).toSorted(), ["good"]);
  assert.deepEqual(scanned.errors, [], "per-entry problems must not bubble into catalog-level error banner");

  // 2. Malformed JSON, oversized JSON (> 256 KiB), and cyclic skills.json inherits are silently skipped safely
  writeFileSync(join(workspace, ".agents/skills.json"), "SECRET_TOKEN_12345_NOT_JSON");
  const badJson = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(badJson.roots.length, 0);
  assert.deepEqual(badJson.errors, []);

  writeFileSync(join(workspace, ".agents/skills.json"), `{"entries":[${'"a",'.repeat(80_000)}]}`);
  const oversizedJson = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(oversizedJson.roots.length, 0);
  assert.deepEqual(oversizedJson.errors, []);

  // Cyclic inherits must terminate safely without throwing or looping
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({ inherits: [{ path: ".agents/skills.json" }] }),
  );
  const cyclicJson = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(cyclicJson.roots.length, 0);
  assert.deepEqual(cyclicJson.errors, []);

  // skills.json referencing an external shared folder outside [home, cwd] works cleanly
  addSkill(join(outside, "shared-hub/shared-one"), "name: shared-one\ndescription: Shared");
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({ entries: [{ path: join(outside, "shared-hub") }] }),
  );
  const extJson = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(extJson.roots.length, 1);
  assert.deepEqual(extJson.errors, []);
  const extScanned = await scanSkillRoot(extJson.roots[0]!, { home });
  assert.deepEqual(
    extScanned.entries.map((e) => e.name),
    ["shared-one"],
  );
  assert.deepEqual(extScanned.errors, []);
});

test("R1-13 & R1-16: SkillCatalog invalidation prevents stale concurrent overwrite and redacts thrown discovery errors", async () => {
  let resolveSlow!: (value: { skills: SkillDescriptor<string>[]; error: null }) => void;
  let calls = 0;
  const catalog = new SkillCatalog({ ttlMs: 10_000 });
  catalog.register<string>({
    provider: "codex",
    async discover(ctx) {
      calls++;
      if (ctx.cwd === "/secret/user/repo-err") {
        throw new Error(`failed reading /secret/user/repo-err/.agents/skills`);
      }
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return {
        skills: [
          {
            name: "new-skill",
            description: "Fresh",
            argumentHint: null,
            kind: "skill",
            source: "repo",
            identity: `file:${"b".repeat(32)}`,
            handle: "new",
          },
        ],
        error: null,
      };
    },
  });

  // Start slow request 1, invalidate, then complete fresh request 2 before request 1 settles
  const slowPromise = catalog.list("codex", { cwd: "/repo" });
  catalog.invalidate("codex", { cwd: "/repo" });
  const freshRes = await catalog.list("codex", { cwd: "/repo" });
  assert.deepEqual(
    freshRes.commands.map((c) => c.name),
    ["new-skill"],
  );

  resolveSlow({
    skills: [
      {
        name: "stale-skill",
        description: "Stale",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: `file:${"a".repeat(32)}`,
        handle: "stale",
      },
    ],
    error: null,
  });
  await slowPromise;

  // Subsequent cached read MUST still return `new-skill`, never overwritten by `stale-skill`
  const cached = await catalog.list("codex", { cwd: "/repo" });
  assert.deepEqual(
    cached.commands.map((c) => c.name),
    ["new-skill"],
  );

  // R1-16: Thrown discovery errors AND returned result.error redact arbitrary absolute host paths (e.g. /data/shared/...)
  await assert.rejects(
    () => catalog.list("codex", { cwd: "/secret/user/repo-err" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes("/secret/user/repo-err"), "thrown error message must redact workspace path");
      assert.ok(err.cause instanceof Error);
      return true;
    },
  );
  assert.equal(
    redactSkillPaths("/data/shared/foo/SKILL.md: missing name (see https://example.com/a/b and /review)"),
    "<path>: missing name (see https://example.com/a/b and /review)",
  );
  assert.equal(redactSkillPaths("bad/SKILL.md: missing name"), "bad/SKILL.md: missing name");

  catalog.register<string>({
    provider: "antigravity",
    async discover() {
      return {
        skills: [],
        error: "/data/shared/foo/SKILL.md: invalid frontmatter",
      };
    },
  });
  const agyListed = await catalog.list("antigravity", { cwd: "/repo" });
  assert.equal(agyListed.error, "<path>: invalid frontmatter");
});

test("R6-1..R6-4: invalid skills.json filters skip cleanly, nested checkout stays isolated across file/json links, symlinked skills root discovers normal children, and plugin source stays bounded", async (t) => {
  const root = makeTempDir("suco-skills-r6-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  mkdirSync(join(workspace, ".agents/skills"), { recursive: true });
  mkdirSync(join(workspace, "nested/.git"), { recursive: true });
  mkdirSync(outside, { recursive: true });

  // R6-1: Malformed include_only / exclude entries and non-array inherit exclude never reject discovery
  addSkill(join(workspace, "ok-dir/good"), "name: good\ndescription: Good");
  writeFileSync(join(workspace, ".agents/child.json"), JSON.stringify({ entries: [{ path: "ok-dir" }] }));
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({
      inherits: [{ path: ".agents/child.json", exclude: "not-an-array" }],
      entries: [{ path: "ok-dir", include_only: [null] }, { path: "ok-dir", exclude: [17] }, { path: "ok-dir" }],
    }),
  );
  const r61 = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(r61.roots.length, 1);
  assert.deepEqual(r61.errors, []);
  const r61Scanned = await scanSkillRoot(r61.roots[0]!, { home });
  assert.deepEqual(
    r61Scanned.entries.map((e) => e.name),
    ["good"],
  );
  assert.deepEqual(r61Scanned.errors, []);

  // R6-2: Nested checkout isolation across (a) SKILL.md symlink inside normal dir, (b) SKILL.md symlink inside external dir,
  //       and (c) project skills.json directly registering a nested checkout directory (plus external skills.json dir pointing into nested)
  addSkill(join(workspace, "nested/secret"), "name: secret-name\ndescription: secret-desc");
  mkdirSync(join(workspace, ".agents/skills/normal-file-link"), { recursive: true });
  symlinkSync(join(workspace, "nested/secret/SKILL.md"), join(workspace, ".agents/skills/normal-file-link/SKILL.md"));
  mkdirSync(join(outside, "ext-to-nested"), { recursive: true });
  symlinkSync(join(workspace, "nested/secret/SKILL.md"), join(outside, "ext-to-nested/SKILL.md"));
  symlinkSync(join(outside, "ext-to-nested"), join(workspace, ".agents/skills/ext-to-nested"));

  const r62Scanned = await scanSkillRoot(
    { root: join(workspace, ".agents/skills"), workspace, source: "project", allowExternalLinks: true },
    { home },
  );
  // (a) Normal folder whose SKILL.md symlinks into nested checkout is skipped; (b) external link keeps empty metadata
  assert.equal(
    r62Scanned.entries.find((e) => e.name === "normal-file-link" || e.name === "secret-name"),
    undefined,
  );
  const extNested = r62Scanned.entries.find((e) => e.name === "ext-to-nested");
  assert.ok(extNested);
  assert.equal(
    extNested.description,
    "",
    "external dir whose SKILL.md points into nested checkout must not leak metadata",
  );

  // (c) Project skills.json referencing nested checkout directly OR via external folder symlink into nested
  mkdirSync(join(outside, "ext-json-root/proxy"), { recursive: true });
  symlinkSync(join(workspace, "nested/secret/SKILL.md"), join(outside, "ext-json-root/proxy/SKILL.md"));
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({
      entries: [{ path: "nested" }, { path: join(outside, "ext-json-root") }],
    }),
  );
  const r62Json = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(r62Json.roots.length, 1, "nested checkout dir must not be registered by project skills.json");
  const r62ExtJsonScanned = await scanSkillRoot(r62Json.roots[0]!, { home });
  assert.equal(
    r62ExtJsonScanned.entries.length,
    0,
    "external skills.json entry pointing into nested checkout must be isolated",
  );

  // R6-3: Whole `.agents/skills` directory is a symlink pointing to an external shared directory with normal subdirs
  const workspace2 = join(root, "repo-symlink-root");
  const sharedRoot = join(outside, "shared-skills-root");
  mkdirSync(join(workspace2, ".agents"), { recursive: true });
  addSkill(join(sharedRoot, "normal-child"), "name: normal-child\ndescription: From shared root");
  symlinkSync(sharedRoot, join(workspace2, ".agents/skills"));
  const r63Scanned = await scanSkillRoot(
    { root: join(workspace2, ".agents/skills"), workspace: workspace2, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.deepEqual(r63Scanned.errors, []);
  assert.equal(r63Scanned.entries.length, 1);
  assert.equal(r63Scanned.entries[0]?.name, "normal-child");
  assert.equal(r63Scanned.entries[0]?.externalRelativePath, ".agents/skills/normal-child/SKILL.md");
  assert.equal(r63Scanned.entries[0]?.description, "From shared root");

  // R6-4: Plugin name exceeding SKILL_SOURCE_MAX_LENGTH falls back to valid folder name, or skips if both exceed limit
  const pluginsRoot = join(home, ".gemini/config/plugins");
  const longName = "a".repeat(200);
  mkdirSync(join(pluginsRoot, "short-dir/skills/s1"), { recursive: true });
  writeFileSync(join(pluginsRoot, "short-dir/plugin.json"), JSON.stringify({ name: longName }));
  addSkill(join(pluginsRoot, "short-dir/skills/s1"), "name: s1\ndescription: S1");

  const longDir = "b".repeat(160);
  mkdirSync(join(pluginsRoot, longDir, "skills/s2"), { recursive: true });
  writeFileSync(join(pluginsRoot, longDir, "plugin.json"), JSON.stringify({ name: longName }));
  addSkill(join(pluginsRoot, longDir, "skills/s2"), "name: s2\ndescription: S2");

  const r64Plugins = await discoverAntigravityPluginSkillRoots(pluginsRoot, null, home);
  assert.deepEqual(
    r64Plugins.roots.map((r) => r.source),
    ["plugin:short-dir"],
    "oversized manifest.name must fall back to bounded dir name and skip plugins whose source would exceed 160 chars",
  );
  assert.ok(r64Plugins.roots.every((r) => r.source.length <= 160));
});

test("R7-1..R7-3: regular file in skills.json skips cleanly, physical nested checkout root stays isolated, and file-level SKILL.md external symlink works", async (t) => {
  const root = makeTempDir("suco-skills-r7-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  mkdirSync(join(workspace, ".agents/skills"), { recursive: true });
  mkdirSync(outside, { recursive: true });

  // R7-1: Regular file listed as a path in skills.json skips cleanly instead of throwing ENOTDIR
  writeFileSync(join(workspace, "AGENTS.md"), "# agents");
  addSkill(join(workspace, "valid-dir/ok-skill"), "name: ok-skill\ndescription: OK");
  writeFileSync(
    join(workspace, ".agents/skills.json"),
    JSON.stringify({ entries: [{ path: "AGENTS.md" }, { path: "valid-dir" }] }),
  );
  const r71 = await expandSkillsJson(join(workspace, ".agents/skills.json"), {
    workspace,
    home,
    source: "project",
  });
  assert.equal(r71.roots.length, 1);
  assert.deepEqual(r71.errors, []);

  // R7-2: Physical nested checkout root (`.agents/skills/.git`) is isolated and never exposed as external links
  const nestedRepo = join(root, "repo-nested-root");
  mkdirSync(join(nestedRepo, ".git"), { recursive: true });
  mkdirSync(join(nestedRepo, ".agents/skills/.git"), { recursive: true });
  addSkill(join(nestedRepo, ".agents/skills/inner"), "name: inner\ndescription: Inside nested git root");
  const r72 = await scanSkillRoot(
    { root: join(nestedRepo, ".agents/skills"), workspace: nestedRepo, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.deepEqual(r72.entries, []);
  assert.deepEqual(r72.errors, []);

  // R7-3: Normal skill directory whose SKILL.md alone is a symlink to a genuinely external file works as external_link
  addSkill(join(outside, "shared-file-skill"), "name: shared-file-skill\ndescription: Shared file skill");
  mkdirSync(join(workspace, ".agents/skills/file-linked"), { recursive: true });
  symlinkSync(join(outside, "shared-file-skill/SKILL.md"), join(workspace, ".agents/skills/file-linked/SKILL.md"));
  // R8-1: Physical nested checkout skill directory whose SKILL.md is a file-level symlink (either external or
  // pointing back into parent checkout) must stay isolated, while an explicit directory symlink into a nested
  // checkout retains its metadata-free external_link behavior.
  mkdirSync(join(workspace, ".agents/skills/nested-file-linked/.git"), { recursive: true });
  symlinkSync(
    join(outside, "shared-file-skill/SKILL.md"),
    join(workspace, ".agents/skills/nested-file-linked/SKILL.md"),
  );
  addSkill(join(workspace, "subrepo/skills/nested-dir-skill"), "name: nested-dir-skill\ndescription: Secret");
  mkdirSync(join(workspace, "subrepo/.git"), { recursive: true });
  symlinkSync(
    join(workspace, "subrepo/skills/nested-dir-skill"),
    join(workspace, ".agents/skills/explicit-nested-dir-link"),
  );

  const r73 = await scanSkillRoot(
    { root: join(workspace, ".agents/skills"), workspace, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.deepEqual(r73.errors, []);
  const byName = new Map(r73.entries.map((entry) => [entry.name, entry]));
  assert.equal(byName.size, 2);
  assert.equal(byName.has("nested-file-linked"), false);
  assert.equal(byName.get("file-linked")?.description, "Shared file skill");
  assert.equal(byName.get("file-linked")?.externalRelativePath, ".agents/skills/file-linked/SKILL.md");
  assert.equal(byName.get("explicit-nested-dir-link")?.description, "");
  assert.equal(
    byName.get("explicit-nested-dir-link")?.externalRelativePath,
    ".agents/skills/explicit-nested-dir-link/SKILL.md",
  );
});

test("external links require valid frontmatter, allow valid dir/renamed-file symlinks, report root read errors, and never silently fall back to global same-name skills", async (t) => {
  const root = makeTempDir("suco-skills-ext-meta-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const skillsDir = join(workspace, ".agents/skills");
  const userSkillsDir = join(home, ".gemini/config/skills");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, ".git"), { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(userSkillsDir, { recursive: true });
  mkdirSync(join(outside, "shared"), { recursive: true });

  // Valid local sibling
  addSkill(join(skillsDir, "good"), "name: good\ndescription: Local good");

  // Valid directory symlink preserving link entry name and parsed frontmatter fields
  addSkill(
    join(outside, "dir-target"),
    'name: original-name\ndescription: External dir skill\nargument-hint: "[target]"\nuser-invocable: true\ndisable-model-invocation: true',
  );
  symlinkSync(join(outside, "dir-target"), join(skillsDir, "dir-ext"));

  // Valid file-level symlink whose entry is `SKILL.md` while final target has a different filename
  const renamedTarget = join(outside, "shared/code-review.md");
  writeFileSync(renamedTarget, "---\nname: code-review\ndescription: Shared renamed skill\n---\nbody\n");
  mkdirSync(join(skillsDir, "review"), { recursive: true });
  symlinkSync(renamedTarget, join(skillsDir, "review/SKILL.md"));

  // Invalid external links: missing frontmatter (dir & file), malformed YAML
  mkdirSync(join(outside, "no-header"), { recursive: true });
  writeFileSync(join(outside, "no-header/SKILL.md"), "# plain markdown without yaml\n");
  symlinkSync(join(outside, "no-header"), join(skillsDir, "no-header-ext"));

  addSkill(join(outside, "bad-yaml"), "name: [broken");
  symlinkSync(join(outside, "bad-yaml"), join(skillsDir, "bad-yaml-ext"));

  const plainDoc = join(outside, "shared/notes.md");
  writeFileSync(plainDoc, "plain notes without frontmatter\n");
  mkdirSync(join(skillsDir, "notes-ext"), { recursive: true });
  symlinkSync(plainDoc, join(skillsDir, "notes-ext/SKILL.md"));

  const scanned = await scanSkillRoot(
    { root: skillsDir, workspace, source: "project", allowExternalLinks: true },
    { home },
  );
  assert.deepEqual(scanned.errors, []);
  assert.deepEqual(scanned.entries.map((e) => e.name).toSorted(), ["dir-ext", "good", "review"]);

  const dirExt = scanned.entries.find((e) => e.name === "dir-ext");
  assert.ok(dirExt);
  assert.equal(dirExt.description, "External dir skill");
  assert.equal(dirExt.argumentHint, "[target]");
  assert.equal(dirExt.userInvocable, true);
  assert.equal(dirExt.disableModelInvocation, true);
  assert.equal(dirExt.externalRelativePath, ".agents/skills/dir-ext/SKILL.md");
  assert.ok(/^file:[a-f0-9]{32}$/.test(dirExt.identity));

  const reviewExt = scanned.entries.find((e) => e.name === "review");
  assert.ok(reviewExt);
  assert.equal(reviewExt.description, "Shared renamed skill");
  assert.equal(reviewExt.externalRelativePath, ".agents/skills/review/SKILL.md");
  assert.ok(/^file:[a-f0-9]{32}$/.test(reviewExt.identity));

  // Real root-level read error is still reported and redacted
  if (process.getuid?.() !== 0) {
    const unreadableRoot = join(workspace, ".agents/unreadable-skills");
    mkdirSync(unreadableRoot, { recursive: true });
    chmodSync(unreadableRoot, 0o000);
    try {
      const rootErr = await scanSkillRoot(
        { root: unreadableRoot, workspace, source: "project", allowExternalLinks: true },
        { home },
      );
      assert.equal(rootErr.entries.length, 0);
      assert.equal(rootErr.errors.length, 1);
      assert.ok(!rootErr.errors[0]!.includes(root));
    } finally {
      chmodSync(unreadableRoot, 0o755);
    }
  }

  // Re-verification after an external link becomes invalid (frontmatter removed or target deleted) must NEVER silently
  // substitute a same-name global skill.
  addSkill(join(userSkillsDir, "review"), "name: review\ndescription: Global review");
  const catalog = new SkillCatalog({ ttlMs: 0 });
  catalog.register<string>({
    provider: "antigravity",
    async discover(ctx) {
      const projectRes = await scanSkillRoot(
        { root: skillsDir, workspace: ctx.cwd, source: "project", allowExternalLinks: true },
        { home: ctx.home ?? home },
      );
      const userRes = await scanSkillRoot(
        { root: userSkillsDir, workspace: null, source: "user", allowExternalLinks: false },
        { home: ctx.home ?? home },
      );
      const byName = new Map<string, SkillDescriptor<string>>();
      for (const entry of userRes.entries) {
        if (!entry.userInvocable) continue;
        byName.set(entry.name, {
          name: entry.name,
          description: entry.description,
          argumentHint: entry.argumentHint,
          kind: "skill",
          source: entry.source,
          identity: entry.identity,
          handle: entry.realPath,
        });
      }
      for (const entry of projectRes.entries) {
        if (!entry.userInvocable) continue;
        byName.set(entry.name, {
          name: entry.name,
          description: entry.description,
          argumentHint: entry.argumentHint,
          kind: "skill",
          source: entry.source,
          identity: entry.identity,
          handle: entry.externalRelativePath ?? entry.realPath,
        });
      }
      const allErrors = [...projectRes.errors, ...userRes.errors];
      return { skills: [...byName.values()], error: allErrors.length > 0 ? allErrors.join("\n") : null };
    },
  });
  const resolver = new SkillResolver(catalog);
  const pinnedMention = { start: 4, end: 11, name: "review", identity: reviewExt.identity, source: "project" };

  // Initially resolves to the pinned external link skill
  const initial = await resolver.resolveMentions<string>(
    "antigravity",
    { cwd: workspace, home, fresh: true },
    "Run $review",
    [pinnedMention],
  );
  assert.ok(initial[1]?.kind === "skill");
  assert.equal(initial[1].descriptor.identity, reviewExt.identity);
  assert.equal(initial[1].descriptor.source, "project");

  // Case 1: External target loses its frontmatter -> skipped by scanner, global same-name skill must NOT substitute
  writeFileSync(renamedTarget, "# plain markdown without frontmatter\n");
  const afterInvalidated = await resolver.resolveMentions<string>(
    "antigravity",
    { cwd: workspace, home, fresh: true },
    "Run $review",
    [pinnedMention],
  );
  assert.deepEqual(afterInvalidated, [{ kind: "text", text: "Run $review" }]);
  // Case 2: External target is deleted -> dangling symlink skipped, global same-name skill must NOT substitute
  rmSync(renamedTarget);
  const afterDeleted = await resolver.resolveMentions<string>(
    "antigravity",
    { cwd: workspace, home, fresh: true },
    "Run $review",
    [pinnedMention],
  );
  assert.deepEqual(afterDeleted, [{ kind: "text", text: "Run $review" }]);
});

test("session readiness, invalidation and runtime replacement are scoped to their target", async () => {
  const catalog = new SkillCatalog();
  let reads = 0;
  let ready = false;
  catalog.register({
    provider: "remote",
    async discover() {
      reads++;
      return { skills: [], pendingSession: !ready, error: null };
    },
  });
  const a = { cwd: null, nativeThreadId: "a", runtimeInstanceId: "1" };
  const b = { ...a, nativeThreadId: "b" };
  const resolver = new SkillResolver(catalog);
  assert.equal((await catalog.list("remote", a)).pendingSession, true);
  ready = true;
  assert.ok(!(await catalog.list("remote", a)).pendingSession);
  await catalog.list("remote", b);
  await catalog.list("remote", a);
  assert.equal(reads, 3);
  catalog.invalidate("remote", { nativeThreadId: "a" });
  await catalog.list("remote", b);
  await catalog.list("remote", a);
  assert.equal(reads, 4);
  await catalog.list("remote", { ...a, runtimeInstanceId: "2" });
  assert.equal(reads, 5);
  await resolver.resolveMentions("remote", a, "$example", [{ name: "example", start: 0, end: 8 }]);
  assert.equal(reads, 6);
  catalog.close();
});

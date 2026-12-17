import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  antigravityCommand,
  antigravityManifestTarget,
  compareSemver,
  createProviderCliUpdater,
  fetchLatestCliVersion,
  inspectCliInstall,
  type InspectInstallDeps,
  isNewerVersion,
  shellQuote,
} from "./cliUpdates.ts";
import { StructuredHostError } from "../errors.ts";

describe("semver comparison", () => {
  test("compares releases and never reports prereleases or older versions as updates over stable", () => {
    assert.equal(compareSemver("0.177.0", "0.175.0"), 1);
    assert.equal(compareSemver("1.5.28", "1.5.28"), 0);
    assert.equal(compareSemver("1.5.26", "1.5.28"), -1);
    assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
    assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);

    assert.equal(isNewerVersion("0.175.0", "0.177.0"), true);
    assert.equal(isNewerVersion("0.177.0", "0.177.0"), false);
    assert.equal(isNewerVersion("0.178.0", "0.177.0"), false);
    assert.equal(isNewerVersion("0.177.0", "0.178.0-alpha.1"), false, "no prerelease over stable");
    assert.equal(isNewerVersion("0.177.0-alpha.1", "0.177.0"), true, "stable beats prerelease");
    assert.equal(isNewerVersion("0.177.0-alpha.1", "0.177.0-alpha.2"), true);
    assert.equal(isNewerVersion(null, "0.177.0"), false);
    assert.equal(isNewerVersion("0.175.0", "not-a-version"), false);
  });
});

describe("upstream version fetch", () => {
  test("fetches Codex version from npm registry and Antigravity version from official manifest", async () => {
    const requested: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("@openai/codex")) {
        return new Response(JSON.stringify({ name: "@openai/codex", version: "0.177.0" }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: "1.5.28", url: "https://example.invalid/agy.tar.gz" }), {
        status: 200,
      });
    }) as typeof globalThis.fetch;

    const codex = await fetchLatestCliVersion("codex", { fetch: fakeFetch });
    assert.deepEqual(codex, { latestVersion: "0.177.0", error: null });

    const agy = await fetchLatestCliVersion("antigravity", {
      fetch: fakeFetch,
      platform: "darwin",
      arch: "arm64",
    });
    assert.deepEqual(agy, { latestVersion: "1.5.28", error: null });
    assert.ok(requested[1]?.endsWith("/manifests/darwin_arm64.json"), requested[1]);
    assert.equal(antigravityManifestTarget("darwin", "x64"), "darwin_amd64");
    assert.equal(antigravityManifestTarget("linux", "arm64"), "linux_arm64");
    assert.equal(antigravityManifestTarget("win32", "x64"), null);
  });

  test("preserves raw HTTP and network errors without swallowing", async () => {
    const httpErr = await fetchLatestCliVersion("codex", {
      fetch: (async () => new Response("nope", { status: 503 })) as typeof globalThis.fetch,
    });
    assert.equal(httpErr.latestVersion, null);
    assert.match(httpErr.error ?? "", /HTTP 503/);

    const netErr = await fetchLatestCliVersion("antigravity", {
      platform: "darwin",
      arch: "arm64",
      fetch: (async () => {
        throw new Error("getaddrinfo ENOTFOUND");
      }) as typeof globalThis.fetch,
    });
    assert.equal(netErr.latestVersion, null);
    assert.equal(netErr.error, "getaddrinfo ENOTFOUND");
  });
});

function fakeDeps(overrides: Partial<InspectInstallDeps> = {}): InspectInstallDeps {
  return {
    realpath: async (p) => p,
    isWritable: async () => true,
    exists: async (p) => p.endsWith("/package-lock.json") || p.endsWith("/.package-lock.json"),
    isNativeBinary: async () => true,
    readFile: async () => {
      throw new Error("ENOENT");
    },
    findExecutable: (name) => (name === "npm" ? "/usr/local/bin/npm" : null),
    npmGlobalRoot: async () => "/usr/local/lib/node_modules",
    ...overrides,
  };
}

describe("install source detection", () => {
  test("codex local npm prefix (like ~/.local/share/codex-cli) uses npm install --prefix", async () => {
    const plan = await inspectCliInstall(
      "codex",
      "/Users/me/.local/bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () => "/Users/me/.local/share/codex-cli/node_modules/@openai/codex/bin/codex.js",
        readFile: async (p) => {
          if (p === "/Users/me/.local/share/codex-cli/package.json") {
            return JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } });
          }
          throw new Error("ENOENT");
        },
      }),
    );
    assert.equal(plan.installKind, "npm-prefix");
    assert.equal(plan.canUpdate, true);
    assert.equal(plan.updateCommand, "npm install --prefix /Users/me/.local/share/codex-cli @openai/codex@latest");
    assert.deepEqual(plan.exec, {
      command: "/usr/local/bin/npm",
      args: ["install", "--prefix", "/Users/me/.local/share/codex-cli", "@openai/codex@latest"],
    });
  });

  test("codex local npm prefix without write permission refuses in-place update and shows real path + command", async () => {
    const plan = await inspectCliInstall(
      "codex",
      "/Users/me/.local/bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () => "/opt/codex cli/node_modules/@openai/codex/bin/codex.js",
        isWritable: async () => false,
        readFile: async () => JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } }),
      }),
    );
    assert.equal(plan.installKind, "npm-prefix");
    assert.equal(plan.canUpdate, false);
    assert.equal(plan.exec, null);
    assert.equal(plan.updateCommand, "npm install --prefix '/opt/codex cli' @openai/codex@latest");
    assert.match(plan.reason ?? "", /\/opt\/codex cli\/node_modules\/@openai\/codex\/bin\/codex\.js/);
  });

  test("codex global npm root uses npm install -g only when realpath matches npm root -g", async () => {
    const globalPlan = await inspectCliInstall(
      "codex",
      "/usr/local/bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async (p) =>
          p === "/usr/local/bin/codex" ? "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" : p,
        npmGlobalRoot: async () => "/usr/local/lib/node_modules",
      }),
    );
    assert.equal(globalPlan.installKind, "npm-global");
    assert.equal(globalPlan.canUpdate, true);
    assert.deepEqual(globalPlan.exec, {
      command: "/usr/local/bin/npm",
      args: ["install", "-g", "@openai/codex@latest"],
    });

    // Different node_modules without package.json and not matching npm root -g -> never mutates global!
    const externalPlan = await inspectCliInstall(
      "codex",
      "/Users/me/.local/bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async (p) =>
          p === "/Users/me/.local/bin/codex" ? "/opt/other/node_modules/@openai/codex/bin/codex.js" : p,
        npmGlobalRoot: async () => "/usr/local/lib/node_modules",
      }),
    );
    assert.equal(externalPlan.installKind, "external");
    assert.equal(externalPlan.canUpdate, false);
    assert.equal(externalPlan.exec, null);
    assert.match(externalPlan.reason ?? "", /\/opt\/other\/node_modules\/@openai\/codex\/bin\/codex\.js/);
  });

  test("codex Homebrew and pnpm managed installs refuse in-place update and return exact command", async () => {
    const brew = await inspectCliInstall(
      "codex",
      "/opt/homebrew/bin/codex",
      "/opt/homebrew/bin",
      fakeDeps({ realpath: async () => "/opt/homebrew/Cellar/codex/0.175.0/bin/codex" }),
    );
    assert.equal(brew.installKind, "homebrew");
    assert.equal(brew.canUpdate, false);
    assert.equal(brew.updateCommand, "brew upgrade codex");

    const pnpm = await inspectCliInstall(
      "codex",
      "/Users/me/Library/pnpm/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () =>
          "/Users/me/Library/pnpm/global/5/.pnpm/@openai+codex@0.175.0/node_modules/@openai/codex/bin/codex.js",
      }),
    );
    assert.equal(pnpm.installKind, "managed");
    assert.equal(pnpm.canUpdate, false);
    assert.equal(pnpm.updateCommand, "pnpm add -g @openai/codex@latest");
  });

  test("antigravity writable binary uses agy update; Homebrew and read-only refuse", async () => {
    const ok = await inspectCliInstall("antigravity", "/Users/me/.local/bin/agy", "/Users/me/.local/bin", fakeDeps());
    assert.equal(ok.installKind, "standalone");
    assert.equal(ok.canUpdate, true);
    assert.deepEqual(ok.exec, { command: "/Users/me/.local/bin/agy", args: ["update"] });

    const brew = await inspectCliInstall(
      "antigravity",
      "/opt/homebrew/bin/agy",
      "/opt/homebrew/bin",
      fakeDeps({ realpath: async () => "/opt/homebrew/Cellar/antigravity/1.5.26/bin/agy" }),
    );
    assert.equal(brew.installKind, "homebrew");
    assert.equal(brew.canUpdate, false);
    assert.equal(brew.updateCommand, "brew upgrade antigravity");

    const ro = await inspectCliInstall(
      "antigravity",
      "/usr/local/bin/agy",
      "/usr/local/bin",
      fakeDeps({ isWritable: async () => false }),
    );
    assert.equal(ro.installKind, "external");
    assert.equal(ro.canUpdate, false);
    assert.equal(ro.updateCommand, "/usr/local/bin/agy update");
    assert.equal(antigravityCommand("/path/with\nnewline/agy", "login"), null);
    assert.equal(antigravityCommand("/path/with\rreturn/agy", "update"), null);
    assert.equal(
      antigravityCommand("/custom/agy", "update", "/opt/homebrew/Caskroom/antigravity/bin/agy"),
      "brew upgrade --cask antigravity",
    );
  });

  test("refuses in-place update for Yarn projects, missing npm lockfile, app bundles, and shell shims (R1-1)", async () => {
    const yarnProject = await inspectCliInstall(
      "codex",
      "/Users/me/proj/node_modules/.bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () => "/Users/me/proj/node_modules/@openai/codex/bin/codex.js",
        readFile: async () => JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } }),
        exists: async (p) => p === "/Users/me/proj/yarn.lock",
      }),
    );
    assert.equal(yarnProject.installKind, "managed");
    assert.equal(yarnProject.canUpdate, false);
    assert.equal(yarnProject.exec, null);
    assert.match(yarnProject.reason ?? "", /Yarn/);

    const noLock = await inspectCliInstall(
      "codex",
      "/Users/me/custom/node_modules/.bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () => "/Users/me/custom/node_modules/@openai/codex/bin/codex.js",
        readFile: async () => JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } }),
        exists: async () => false,
      }),
    );
    assert.equal(noLock.installKind, "external");
    assert.equal(noLock.canUpdate, false);

    const appBundle = await inspectCliInstall(
      "antigravity",
      "/Users/me/Applications/Antigravity.app/Contents/MacOS/agy",
      "/usr/local/bin",
      fakeDeps(),
    );
    assert.equal(appBundle.installKind, "external");
    assert.equal(appBundle.canUpdate, false);

    const shellShim = await inspectCliInstall(
      "codex",
      "/Users/me/.local/bin/codex",
      "/usr/local/bin",
      fakeDeps({ isNativeBinary: async () => false }),
    );
    assert.equal(shellShim.installKind, "external");
    assert.equal(shellShim.canUpdate, false);

    // Writable .app bundle containing node_modules/@openai/codex + npm lockfile must still be rejected as external.
    const appBundleNpm = await inspectCliInstall(
      "codex",
      "/Users/me/Applications/Foo.app/Contents/Resources/cli/node_modules/@openai/codex/bin/codex.js",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () =>
          "/Users/me/Applications/Foo.app/Contents/Resources/cli/node_modules/@openai/codex/bin/codex.js",
        readFile: async () => JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } }),
        exists: async (p) => p.endsWith("package-lock.json"),
      }),
    );
    assert.equal(appBundleNpm.installKind, "external");
    assert.equal(appBundleNpm.canUpdate, false);
    assert.equal(appBundleNpm.exec, null);

    // Project-local .pnpm install must NOT recommend `pnpm add -g`.
    const localPnpm = await inspectCliInstall(
      "codex",
      "/Users/me/my-project/node_modules/.bin/codex",
      "/usr/local/bin",
      fakeDeps({
        realpath: async () =>
          "/Users/me/my-project/node_modules/.pnpm/@openai+codex@0.175.0/node_modules/@openai/codex/bin/codex.js",
      }),
    );
    assert.equal(localPnpm.installKind, "managed");
    assert.equal(localPnpm.canUpdate, false);
    assert.equal(localPnpm.updateCommand, "pnpm --dir /Users/me/my-project add @openai/codex@latest");

    // Project-local pnpm shell shim (realpath stays at `node_modules/.bin/codex`) still reports exact pnpm command.
    const localPnpmShim = await inspectCliInstall(
      "codex",
      "/Users/me/my-project/node_modules/.bin/codex",
      "/usr/local/bin",
      fakeDeps({
        isNativeBinary: async () => false,
        readFile: async () => JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } }),
        exists: async (p) => p === "/Users/me/my-project/pnpm-lock.yaml",
      }),
    );
    assert.equal(localPnpmShim.installKind, "managed");
    assert.equal(localPnpmShim.canUpdate, false);
    assert.equal(localPnpmShim.updateCommand, "pnpm --dir /Users/me/my-project add @openai/codex@latest");

    // pnpm workspace subpackage shim (lockfile lives at workspace root): detects pnpm and targets subpackage.
    const workspacePnpmShim = await inspectCliInstall(
      "codex",
      "/Users/me/monorepo/packages/app/node_modules/.bin/codex",
      "/usr/local/bin",
      fakeDeps({
        isNativeBinary: async () => false,
        readFile: async (p) =>
          p === "/Users/me/monorepo/packages/app/package.json"
            ? JSON.stringify({ dependencies: { "@openai/codex": "^0.175.0" } })
            : Promise.reject(new Error("ENOENT")),
        exists: async (p) => p === "/Users/me/monorepo/pnpm-lock.yaml",
      }),
    );
    assert.equal(workspacePnpmShim.installKind, "managed");
    assert.equal(workspacePnpmShim.canUpdate, false);
    assert.equal(
      workspacePnpmShim.updateCommand,
      "pnpm --dir /Users/me/monorepo/packages/app add @openai/codex@latest",
    );
  });

  test("shellQuote quotes only paths with special characters", () => {
    assert.equal(shellQuote("/Users/me/.local/share/codex-cli"), "/Users/me/.local/share/codex-cli");
    assert.equal(shellQuote("/Users/my name/codex's"), "'/Users/my name/codex'\\''s'");
  });

  test("emits structured errorCode/reasonCode and StructuredHostError while preserving raw CLI errors", async () => {
    const unsupported = await fetchLatestCliVersion("antigravity", { platform: "win32", arch: "x64" });
    assert.equal(unsupported.errorCode, "unsupported_platform");
    assert.deepEqual(unsupported.errorParams, { target: "win32/x64" });

    const malformed = await fetchLatestCliVersion("codex", {
      fetch: (async () =>
        new Response(JSON.stringify({ version: "not-semver" }), { status: 200 })) as typeof globalThis.fetch,
    });
    assert.equal(malformed.errorCode, "invalid_version_format");
    assert.match(String(malformed.errorParams?.url ?? ""), /@openai\/codex\/latest/);

    const brew = await inspectCliInstall(
      "antigravity",
      "/opt/homebrew/bin/agy",
      "/usr/bin",
      fakeDeps({ realpath: async () => "/opt/homebrew/Cellar/antigravity/1.0/bin/agy" }),
    );
    assert.equal(brew.reasonCode, "homebrew");
    assert.deepEqual(brew.reasonParams, { path: "/opt/homebrew/Cellar/antigravity/1.0/bin/agy" });

    const updater = createProviderCliUpdater({
      processes: {
        async run(opts: { args: string[] }) {
          if (opts.args[0] === "timeout") return { code: null, stdout: "", stderr: "", timedOut: true };
          return { code: 1, stdout: "", stderr: "EACCES: permission denied", timedOut: false };
        },
      } as never,
      shellPath: async () => "/usr/bin",
    });

    await assert.rejects(
      () => updater.runUpdate("antigravity", brew),
      (err: unknown) =>
        err instanceof StructuredHostError &&
        err.reason === "provider_update_homebrew" &&
        err.reasonParams?.path === "/opt/homebrew/Cellar/antigravity/1.0/bin/agy",
    );

    await assert.rejects(
      () =>
        updater.runUpdate("antigravity", {
          resolvedPath: "/usr/local/bin/agy",
          installKind: "standalone",
          canUpdate: true,
          updateCommand: "agy update",
          reason: null,
          exec: { command: "/usr/local/bin/agy", args: ["timeout"] },
        }),
      (err: unknown) =>
        err instanceof StructuredHostError &&
        err.reason === "provider_update_timeout" &&
        err.reasonParams?.seconds === 120,
    );

    // Raw non-zero CLI stderr stays an ordinary Error without a synthetic reason code.
    await assert.rejects(
      () =>
        updater.runUpdate("antigravity", {
          resolvedPath: "/usr/local/bin/agy",
          installKind: "standalone",
          canUpdate: true,
          updateCommand: "agy update",
          reason: null,
          exec: { command: "/usr/local/bin/agy", args: ["update"] },
        }),
      (err: unknown) =>
        !(err instanceof StructuredHostError) && err instanceof Error && err.message === "EACCES: permission denied",
    );

    // R1-4: legacy/custom CliInstallPlan with free-text reason and no reasonCode preserves its verbatim reason (whitespace included).
    const rawCustomReason = "  Custom manager\n  at /opt/custom\n";
    await assert.rejects(
      () =>
        updater.runUpdate("codex", {
          resolvedPath: "/opt/custom/codex",
          installKind: "external",
          canUpdate: false,
          updateCommand: null,
          reason: rawCustomReason,
          exec: null,
        }),
      (err: unknown) =>
        !(err instanceof StructuredHostError) && err instanceof Error && err.message === rawCustomReason,
    );

    // Plan with neither reasonCode nor non-blank free-text reason falls back to generic provider_update_unsupported_install.
    for (const blankReason of [null, "   \n  "]) {
      await assert.rejects(
        () =>
          updater.runUpdate("codex", {
            resolvedPath: "/opt/custom/codex",
            installKind: "external",
            canUpdate: false,
            updateCommand: null,
            reason: blankReason,
            exec: null,
          }),
        (err: unknown) =>
          err instanceof StructuredHostError &&
          err.reason === "provider_update_unsupported_install" &&
          err.reasonParams?.name === "codex",
      );
    }
  });
});

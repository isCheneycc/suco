// Upstream CLI release checks and safe installation-source detection for registered provider CLIs.
// Pure logic and filesystem/network calls are injectable so node:test covers every install layout without touching
// the user's real binaries or network.
import { constants } from "node:fs";
import { access, open, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ProviderId,
  ProviderInstallKind,
  ProviderUpdateErrorCode,
  ProviderUpdateInfo,
  ProviderUpdateReasonCode,
  StructuredTextParams,
} from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import { findExecutable } from "./environment.ts";

const FETCH_TIMEOUT_MS = 10_000;
const NPM_ROOT_TIMEOUT_MS = 10_000;
export const CLI_UPDATE_TIMEOUT_MS = 120_000;

const CODEX_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const ANTIGRAVITY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareIdentifiers(a: string, b: string): number {
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  if (numA && numB) return Math.sign(Number.parseInt(a, 10) - Number.parseInt(b, 10));
  if (numA) return -1;
  if (numB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Standard SemVer 2.0.0 comparison; returns -1, 0, 1, or `null` if either string is not valid semver. */
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return Math.sign(pa.major - pb.major);
  if (pa.minor !== pb.minor) return Math.sign(pa.minor - pb.minor);
  if (pa.patch !== pb.patch) return Math.sign(pa.patch - pb.patch);
  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const diff = compareIdentifiers(idA, idB);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Whether `latest` is a newer release than `current`.
 * Never flags a pre-release `latest` as an update over a stable `current`, and never flags older or unparseable versions.
 */
export function isNewerVersion(current: string | null | undefined, latest: string | null | undefined): boolean {
  if (!current || !latest) return false;
  const cur = parseSemver(current);
  const lat = parseSemver(latest);
  if (!cur || !lat) return false;
  if (lat.prerelease.length > 0 && cur.prerelease.length === 0) return false;
  const cmp = compareSemver(latest, current);
  return cmp !== null && cmp > 0;
}

export function antigravityManifestTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin") {
    if (arch === "arm64") return "darwin_arm64";
    if (arch === "x64") return "darwin_amd64";
    return null;
  }
  if (platform === "linux") {
    if (arch === "arm64") return "linux_arm64";
    if (arch === "x64") return "linux_amd64";
    return null;
  }
  return null;
}

export interface UpstreamVersionResult {
  latestVersion: string | null;
  error: string | null;
  errorCode?: ProviderUpdateErrorCode;
  errorParams?: StructuredTextParams;
}

export interface FetchLatestOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  arch?: string;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Queries the official upstream channel for a provider CLI's latest version; preserves raw errors without throwing. */
export async function fetchLatestCliVersion(
  provider: ProviderId,
  options: FetchLatestOptions = {},
): Promise<UpstreamVersionResult> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;

  let url: string;
  if (provider === "codex") {
    url = CODEX_LATEST_URL;
  } else if (provider === "antigravity") {
    const target = antigravityManifestTarget(options.platform, options.arch);
    if (!target) {
      const targetLabel = `${options.platform ?? process.platform}/${options.arch ?? process.arch}`;
      return {
        latestVersion: null,
        error: `暂不支持当前平台（${targetLabel}）的 Antigravity 版本检查`,
        errorCode: "unsupported_platform",
        errorParams: { target: targetLabel },
      };
    }
    url = `${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`;
  } else {
    return { latestVersion: null, error: null };
  }

  try {
    const response = await doFetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { latestVersion: null, error: `HTTP ${response.status} (${url})` };
    }
    const body = (await response.json()) as unknown;
    const version =
      body && typeof body === "object" && typeof (body as { version?: unknown }).version === "string"
        ? (body as { version: string }).version.trim()
        : null;
    if (!version || !parseSemver(version)) {
      return {
        latestVersion: null,
        error: `上游返回的版本格式无法解析（${url}）`,
        errorCode: "invalid_version_format",
        errorParams: { url },
      };
    }
    return { latestVersion: version, error: null };
  } catch (error) {
    return { latestVersion: null, error: errorText(error) };
  }
}

export interface CliUpdateExecution {
  command: string;
  args: string[];
}

export interface CliInstallPlan {
  resolvedPath: string;
  installKind: ProviderInstallKind;
  canUpdate: boolean;
  updateCommand: string | null;
  reason: string | null;
  reasonCode?: ProviderUpdateReasonCode;
  reasonParams?: StructuredTextParams;
  exec: CliUpdateExecution | null;
}

export interface InspectInstallDeps {
  realpath: (path: string) => Promise<string>;
  isWritable: (path: string) => Promise<boolean>;
  exists: (path: string) => Promise<boolean>;
  isNativeBinary: (path: string) => Promise<boolean>;
  readFile: (path: string) => Promise<string>;
  findExecutable: (name: string, path: string) => string | null;
  npmGlobalRoot: (npmPath: string, shellPath: string) => Promise<string | null>;
}

const SAFE_SHELL_ARG = /^[A-Za-z0-9_./~:@=-]+$/;
export function shellQuote(arg: string): string {
  if (SAFE_SHELL_ARG.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function isHomebrewPath(path: string): boolean {
  return path.includes("/Cellar/") || path.includes("/Caskroom/") || path.includes("/homebrew/Cellar/");
}

/** Copyable terminal commands must select the same binary as the adapter and stay on one line. */
export function antigravityCommand(
  executable: string,
  action: "login" | "update",
  resolvedPath = executable,
): string | null {
  if (action === "update" && (isHomebrewPath(resolvedPath) || isHomebrewPath(executable))) {
    const cask = resolvedPath.includes("/Caskroom/") || executable.includes("/Caskroom/");
    return cask ? "brew upgrade --cask antigravity" : "brew upgrade antigravity";
  }
  if (!executable.startsWith("/") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(executable)) return null;
  return `${shellQuote(executable)} ${action}`;
}

function isExternalBundleOrShimPath(path: string): boolean {
  return (
    path.includes(".app/Contents/") ||
    path.startsWith("/Applications/") ||
    path.includes("/.asdf/") ||
    path.includes("/.mise/") ||
    path.includes("/.volta/") ||
    path.includes("/.fnm/") ||
    path.includes("/.nvm/") ||
    path.startsWith("/nix/store/") ||
    path.startsWith("/System/") ||
    path.startsWith("/usr/bin/") ||
    path.startsWith("/bin/")
  );
}

function parsePackageJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hasDependency(pkg: Record<string, unknown>, pkgName: string): boolean {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const section = pkg[field];
    if (section && typeof section === "object" && Object.hasOwn(section, pkgName)) return true;
  }
  return false;
}

/** Detects non-npm package manager ownership from `packageManager` field or lockfiles in `prefixDir`. */
async function detectForeignPackageManager(
  prefixDir: string,
  pkg: Record<string, unknown>,
  exists: (path: string) => Promise<boolean>,
): Promise<{ name: string; command: string } | null> {
  const pm = typeof pkg.packageManager === "string" ? pkg.packageManager.trim().toLowerCase() : "";
  if (pm.startsWith("yarn@") || (await exists(join(prefixDir, "yarn.lock")))) {
    return { name: "Yarn", command: `yarn --cwd ${shellQuote(prefixDir)} upgrade @openai/codex` };
  }
  if (pm.startsWith("pnpm@") || (await exists(join(prefixDir, "pnpm-lock.yaml")))) {
    return { name: "pnpm", command: `pnpm --dir ${shellQuote(prefixDir)} add @openai/codex@latest` };
  }
  if (
    pm.startsWith("bun@") ||
    (await exists(join(prefixDir, "bun.lock"))) ||
    (await exists(join(prefixDir, "bun.lockb")))
  ) {
    return { name: "Bun", command: `bun add --cwd ${shellQuote(prefixDir)} @openai/codex@latest` };
  }
  return null;
}

/**
 * Resolves `executable` to its real path and determines whether Suco can safely update this exact installation
 * in place without mutating an unrelated global or externally managed installation.
 * In-place updates always require positive proof of installation ownership.
 */
export async function inspectCliInstall(
  provider: ProviderId,
  executable: string,
  shellPath: string,
  deps: InspectInstallDeps,
): Promise<CliInstallPlan> {
  const resolvedPath = await deps.realpath(executable).catch(() => executable);
  const parentDir = dirname(resolvedPath);
  const binaryWritable = async () => (await deps.isWritable(resolvedPath)) && (await deps.isWritable(parentDir));

  if (provider === "antigravity") {
    if (isHomebrewPath(resolvedPath) || isHomebrewPath(executable)) {
      const cmd = antigravityCommand(executable, "update", resolvedPath);
      return {
        resolvedPath,
        installKind: "homebrew",
        canUpdate: false,
        updateCommand: cmd,
        reason: `当前运行的 Antigravity 位于 Homebrew 目录（${resolvedPath}），请使用 Homebrew 更新。`,
        reasonCode: "homebrew",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }
    if (isExternalBundleOrShimPath(resolvedPath) || isExternalBundleOrShimPath(executable)) {
      return {
        resolvedPath,
        installKind: "external",
        canUpdate: false,
        updateCommand: null,
        reason: `当前运行的 Antigravity 位于外部或只读目录（${resolvedPath}），请使用安装它的应用或工具更新。`,
        reasonCode: "external_or_readonly",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }
    if (!(await deps.isNativeBinary(resolvedPath))) {
      return {
        resolvedPath,
        installKind: "external",
        canUpdate: false,
        updateCommand: null,
        reason: `当前运行的 Antigravity 不是独立二进制文件（${resolvedPath}），请使用安装它的工具更新。`,
        reasonCode: "not_standalone_binary",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }
    if (await binaryWritable()) {
      return {
        resolvedPath,
        installKind: "standalone",
        canUpdate: true,
        updateCommand: antigravityCommand(executable, "update"),
        reason: null,
        exec: { command: executable, args: ["update"] },
      };
    }
    return {
      resolvedPath,
      installKind: "external",
      canUpdate: false,
      updateCommand: antigravityCommand(executable, "update"),
      reason: `当前运行的 Antigravity（${resolvedPath}）无写权限，请在终端手动更新。`,
      reasonCode: "not_writable_manual",
      reasonParams: { path: resolvedPath },
      exec: null,
    };
  }

  if (provider === "codex") {
    if (isHomebrewPath(resolvedPath) || isHomebrewPath(executable)) {
      const cask = resolvedPath.includes("/Caskroom/") || executable.includes("/Caskroom/");
      const cmd = cask ? "brew upgrade --cask codex" : "brew upgrade codex";
      return {
        resolvedPath,
        installKind: "homebrew",
        canUpdate: false,
        updateCommand: cmd,
        reason: `当前运行的 Codex 位于 Homebrew 目录（${resolvedPath}），请使用 Homebrew 更新。`,
        reasonCode: "homebrew",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }

    if (isExternalBundleOrShimPath(resolvedPath) || isExternalBundleOrShimPath(executable)) {
      return {
        resolvedPath,
        installKind: "external",
        canUpdate: false,
        updateCommand: null,
        reason: `当前运行的 Codex 位于外部应用或只读目录（${resolvedPath}），请使用安装它的应用或工具更新。`,
        reasonCode: "external_or_readonly",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }

    const npmMatch = /^(.*)\/node_modules\/@openai\/codex(?:\/|$)/.exec(resolvedPath);
    if (npmMatch) {
      const prefixDir = npmMatch[1]!;
      const nodeModulesDir = join(prefixDir, "node_modules");

      // Package managers other than npm: report clearly with their exact command rather than mutating with npm.
      const isGlobalPnpm =
        resolvedPath.includes("/pnpm/global/") ||
        resolvedPath.includes("/Library/pnpm/") ||
        resolvedPath.includes("/.local/share/pnpm/global/");
      if (isGlobalPnpm) {
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: "pnpm add -g @openai/codex@latest",
          reason: `当前运行的 Codex 由 pnpm 全局管理（${resolvedPath}），请使用 pnpm 更新。`,
          reasonCode: "managed_global",
          reasonParams: { path: resolvedPath, manager: "pnpm" },
          exec: null,
        };
      }
      const localPnpmMatch = /^(.*)\/node_modules\/\.pnpm(?:\/|$)/.exec(resolvedPath);
      if (localPnpmMatch) {
        const projectDir = localPnpmMatch[1]!;
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: `pnpm --dir ${shellQuote(projectDir)} add @openai/codex@latest`,
          reason: `当前运行的 Codex 位于项目 pnpm 目录（${resolvedPath}），请在该项目中使用 pnpm 更新。`,
          reasonCode: "managed_project",
          reasonParams: { path: resolvedPath, manager: "pnpm" },
          exec: null,
        };
      }
      if (resolvedPath.includes("/.pnpm/")) {
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: null,
          reason: `当前运行的 Codex 由 pnpm 管理（${resolvedPath}），请使用安装它的 pnpm 环境更新。`,
          reasonCode: "managed_env",
          reasonParams: { path: resolvedPath, manager: "pnpm" },
          exec: null,
        };
      }
      if (resolvedPath.includes("/.bun/install/global/")) {
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: "bun add -g @openai/codex@latest",
          reason: `当前运行的 Codex 由 Bun 管理（${resolvedPath}），请使用 Bun 更新。`,
          reasonCode: "managed_by",
          reasonParams: { path: resolvedPath, manager: "Bun" },
          exec: null,
        };
      }
      if (resolvedPath.includes("/.config/yarn/global/") || resolvedPath.includes("/yarn/global/")) {
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: "yarn global add @openai/codex@latest",
          reason: `当前运行的 Codex 由 Yarn 管理（${resolvedPath}），请使用 Yarn 更新。`,
          reasonCode: "managed_by",
          reasonParams: { path: resolvedPath, manager: "Yarn" },
          exec: null,
        };
      }

      const npmPath = deps.findExecutable("npm", shellPath);

      // 1. Local npm prefix (e.g. ~/.local/share/codex-cli): requires positive npm ownership evidence
      // (`package.json` declaring `@openai/codex` + npm lockfile, and no Yarn/pnpm/Bun lockfile or packageManager).
      const pkgRaw = await deps.readFile(join(prefixDir, "package.json")).catch(() => null);
      const pkg = pkgRaw !== null ? parsePackageJson(pkgRaw) : null;
      if (pkg !== null && hasDependency(pkg, "@openai/codex")) {
        const foreign = await detectForeignPackageManager(prefixDir, pkg, deps.exists);
        if (foreign) {
          return {
            resolvedPath,
            installKind: "managed",
            canUpdate: false,
            updateCommand: foreign.command,
            reason: `当前运行的 Codex 由 ${foreign.name} 管理（${resolvedPath}），请使用 ${foreign.name} 更新。`,
            reasonCode: "managed_by",
            reasonParams: { path: resolvedPath, manager: foreign.name },
            exec: null,
          };
        }
        const hasNpmLock =
          (await deps.exists(join(prefixDir, "package-lock.json"))) ||
          (await deps.exists(join(nodeModulesDir, ".package-lock.json")));
        if (hasNpmLock) {
          const updateCommand = `npm install --prefix ${shellQuote(prefixDir)} @openai/codex@latest`;
          const writable = (await deps.isWritable(prefixDir)) && (await deps.isWritable(nodeModulesDir));
          if (npmPath && writable) {
            return {
              resolvedPath,
              installKind: "npm-prefix",
              canUpdate: true,
              updateCommand,
              reason: null,
              exec: { command: npmPath, args: ["install", "--prefix", prefixDir, "@openai/codex@latest"] },
            };
          }
          return {
            resolvedPath,
            installKind: "npm-prefix",
            canUpdate: false,
            updateCommand,
            reason: !npmPath
              ? `当前运行的 Codex 位于 ${resolvedPath}，但未在 PATH 中找到 npm，请在终端手动更新。`
              : `当前运行的 Codex 位于 ${resolvedPath}，所在目录无写权限，请手动更新。`,
            reasonCode: !npmPath ? "npm_not_found" : "dir_not_writable_manual",
            reasonParams: { path: resolvedPath },
            exec: null,
          };
        }
        return {
          resolvedPath,
          installKind: "external",
          canUpdate: false,
          updateCommand: null,
          reason: `当前运行的 Codex 位于 ${resolvedPath}，无法确认由 npm 管理，请使用安装它的工具更新。`,
          reasonCode: "npm_unconfirmed",
          reasonParams: { path: resolvedPath },
          exec: null,
        };
      }

      // 2. Global npm installation: verify this path actually belongs to the active `npm root -g`.
      if (npmPath) {
        const globalRoot = await deps.npmGlobalRoot(npmPath, shellPath).catch(() => null);
        const resolvedGlobalRoot = globalRoot ? await deps.realpath(globalRoot).catch(() => globalRoot) : null;
        if (resolvedGlobalRoot && resolvedGlobalRoot === nodeModulesDir) {
          const writable = await deps.isWritable(resolvedGlobalRoot);
          if (writable) {
            return {
              resolvedPath,
              installKind: "npm-global",
              canUpdate: true,
              updateCommand: "npm install -g @openai/codex@latest",
              reason: null,
              exec: { command: npmPath, args: ["install", "-g", "@openai/codex@latest"] },
            };
          }
          return {
            resolvedPath,
            installKind: "npm-global",
            canUpdate: false,
            updateCommand: "npm install -g @openai/codex@latest",
            reason: `当前运行的 Codex 位于全局 npm 目录（${resolvedPath}），该目录无写权限，请在终端手动更新。`,
            reasonCode: "npm_global_not_writable",
            reasonParams: { path: resolvedPath },
            exec: null,
          };
        }
      }

      return {
        resolvedPath,
        installKind: "external",
        canUpdate: false,
        updateCommand: null,
        reason: `当前运行的 Codex 位于 ${resolvedPath}，请使用安装它的应用或工具更新。`,
        reasonCode: "external_tool",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }

    // Project-local `.bin/codex` shell wrapper (e.g. pnpm's shim script where `realpath` stays in `node_modules/.bin`).
    // Walk up parent directories so workspace subpackages inherit the workspace root's package manager while keeping
    // the update command targeted at the subpackage directory where Codex is installed.
    const binMatch =
      /^(.*)\/node_modules\/\.bin\/codex$/.exec(resolvedPath) ?? /^(.*)\/node_modules\/\.bin\/codex$/.exec(executable);
    if (binMatch) {
      const projectDir = binMatch[1]!;
      const pkgRaw = await deps.readFile(join(projectDir, "package.json")).catch(() => null);
      const pkg = pkgRaw !== null ? parsePackageJson(pkgRaw) : null;
      let foreign: { name: string; command: string } | null = null;
      let searchDir = projectDir;
      for (let depth = 0; depth < 6; depth++) {
        const dirPkg =
          searchDir === projectDir
            ? pkg
            : await deps
                .readFile(join(searchDir, "package.json"))
                .then((raw) => parsePackageJson(raw))
                .catch(() => null);
        const found =
          (await detectForeignPackageManager(searchDir, dirPkg ?? {}, deps.exists)) ??
          ((await deps.exists(join(searchDir, "pnpm-workspace.yaml"))) ||
          (await deps.exists(join(searchDir, "node_modules", ".pnpm")))
            ? { name: "pnpm", command: `pnpm --dir ${shellQuote(projectDir)} add @openai/codex@latest` }
            : null);
        if (found) {
          foreign = {
            name: found.name,
            command:
              found.name === "pnpm"
                ? `pnpm --dir ${shellQuote(projectDir)} add @openai/codex@latest`
                : found.name === "Yarn"
                  ? `yarn --cwd ${shellQuote(projectDir)} upgrade @openai/codex`
                  : `bun add --cwd ${shellQuote(projectDir)} @openai/codex@latest`,
          };
          break;
        }
        const parent = dirname(searchDir);
        if (parent === searchDir) break;
        searchDir = parent;
      }
      if (foreign) {
        return {
          resolvedPath,
          installKind: "managed",
          canUpdate: false,
          updateCommand: foreign.command,
          reason: `当前运行的 Codex 由 ${foreign.name} 管理（${resolvedPath}），请在该项目中使用 ${foreign.name} 更新。`,
          reasonCode: "managed_project",
          reasonParams: { path: resolvedPath, manager: foreign.name },
          exec: null,
        };
      }
      if (
        pkg !== null &&
        hasDependency(pkg, "@openai/codex") &&
        ((await deps.exists(join(projectDir, "package-lock.json"))) ||
          (await deps.exists(join(projectDir, "node_modules", ".package-lock.json"))))
      ) {
        return {
          resolvedPath,
          installKind: "external",
          canUpdate: false,
          updateCommand: `npm install --prefix ${shellQuote(projectDir)} @openai/codex@latest`,
          reason: `当前运行的 Codex 为项目启动脚本（${resolvedPath}），请在终端手动更新。`,
          reasonCode: "project_launcher_script",
          reasonParams: { path: resolvedPath },
          exec: null,
        };
      }
    }

    // Standalone binary (not under node_modules/@openai/codex and not Homebrew): require positive native-binary proof.
    if (!(await deps.isNativeBinary(resolvedPath))) {
      return {
        resolvedPath,
        installKind: "external",
        canUpdate: false,
        updateCommand: null,
        reason: `当前运行的 Codex 不是独立二进制文件（${resolvedPath}），请使用安装它的应用或工具更新。`,
        reasonCode: "not_standalone_binary",
        reasonParams: { path: resolvedPath },
        exec: null,
      };
    }
    if (await binaryWritable()) {
      return {
        resolvedPath,
        installKind: "standalone",
        canUpdate: true,
        updateCommand: "codex update",
        reason: null,
        exec: { command: executable, args: ["update"] },
      };
    }
    return {
      resolvedPath,
      installKind: "external",
      canUpdate: false,
      updateCommand: null,
      reason: `当前运行的 Codex 位于 ${resolvedPath}，无写权限，请使用安装它的应用或工具更新。`,
      reasonCode: "not_writable_tool",
      reasonParams: { path: resolvedPath },
      exec: null,
    };
  }

  return {
    resolvedPath,
    installKind: "external",
    canUpdate: false,
    updateCommand: null,
    reason: `当前运行路径为 ${resolvedPath}，暂不支持在 Suco 内自动更新。`,
    reasonCode: "unsupported_path",
    reasonParams: { path: resolvedPath },
    exec: null,
  };
}

export interface ProviderCliUpdater {
  check(provider: ProviderId, currentVersion: string | null, executable: string | null): Promise<ProviderUpdateInfo>;
  inspect(provider: ProviderId, executable: string): Promise<CliInstallPlan>;
  runUpdate(provider: ProviderId, plan: CliInstallPlan): Promise<void>;
}

const isPathWritable = (path: string) =>
  access(path, constants.W_OK).then(
    () => true,
    () => false,
  );

const pathExists = (path: string) =>
  access(path, constants.F_OK).then(
    () => true,
    () => false,
  );

/** Checks Mach-O (32/64/universal) or ELF magic bytes so shell wrappers/launchers are never mistaken for native binaries. */
async function isNativeExecutableFile(path: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, "r");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magic = buf.readUInt32BE(0);
    // ELF: 0x7f 'E' 'L' 'F'; Mach-O: 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca
    return (
      magic === 0x7f454c46 ||
      magic === 0xfeedface ||
      magic === 0xfeedfacf ||
      magic === 0xcefaedfe ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Creates the production updater backed by `ProcessSupervisor`, local fs, and `fetch`. */
export function createProviderCliUpdater(options: {
  processes: ProcessSupervisor;
  shellPath: () => Promise<string>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}): ProviderCliUpdater {
  const now = options.now ?? Date.now;
  const npmGlobalRoot = async (npmPath: string, pathEnv: string): Promise<string | null> => {
    const res = await options.processes.run({
      command: npmPath,
      args: ["root", "-g"],
      label: "npm root -g",
      env: { ...process.env, PATH: pathEnv },
      timeoutMs: NPM_ROOT_TIMEOUT_MS,
    });
    if (res.timedOut || res.code !== 0) return null;
    const trimmed = res.stdout.trim();
    return trimmed || null;
  };
  const fsDeps: InspectInstallDeps = {
    realpath: (p) => realpath(p),
    isWritable: isPathWritable,
    exists: pathExists,
    isNativeBinary: isNativeExecutableFile,
    readFile: (p) => readFile(p, "utf8"),
    findExecutable,
    npmGlobalRoot,
  };

  return {
    async inspect(provider, executable) {
      const pathEnv = await options.shellPath();
      return inspectCliInstall(provider, executable, pathEnv, fsDeps);
    },
    async check(provider, currentVersion, executable) {
      const pathEnv = await options.shellPath();
      const [upstream, install] = await Promise.all([
        fetchLatestCliVersion(provider, { fetch: options.fetch }),
        executable ? inspectCliInstall(provider, executable, pathEnv, fsDeps) : Promise.resolve(null),
      ]);
      const checkedAt = now();
      const reasonFields = install?.reasonCode
        ? {
            reasonCode: install.reasonCode,
            ...(install.reasonParams ? { reasonParams: install.reasonParams } : {}),
          }
        : {};
      if (upstream.error) {
        return {
          latestVersion: null,
          hasUpdate: false,
          canUpdate: install?.canUpdate ?? false,
          ...(install ? { installKind: install.installKind } : {}),
          updateCommand: install?.updateCommand ?? null,
          reason: install?.reason ?? null,
          ...reasonFields,
          checkedAt,
          error: upstream.error,
          ...(upstream.errorCode
            ? {
                errorCode: upstream.errorCode,
                ...(upstream.errorParams ? { errorParams: upstream.errorParams } : {}),
              }
            : {}),
        };
      }
      const hasUpdate = isNewerVersion(currentVersion, upstream.latestVersion);
      return {
        latestVersion: upstream.latestVersion,
        hasUpdate,
        canUpdate: install?.canUpdate ?? false,
        ...(install ? { installKind: install.installKind } : {}),
        updateCommand: install?.updateCommand ?? null,
        reason: install?.reason ?? null,
        ...reasonFields,
        checkedAt,
        error: null,
      };
    },
    async runUpdate(provider, plan) {
      if (!plan.canUpdate || !plan.exec) {
        if (plan.reasonCode) {
          throw new StructuredHostError(
            `provider_update_${plan.reasonCode}`,
            plan.reason || `${provider} 当前安装方式不支持在 Suco 内直接更新`,
            { name: provider, ...plan.reasonParams },
          );
        }
        if (plan.reason && plan.reason.trim()) {
          throw new Error(plan.reason);
        }
        throw new StructuredHostError(
          "provider_update_unsupported_install",
          `${provider} 当前安装方式不支持在 Suco 内直接更新`,
          { name: provider },
        );
      }
      const pathEnv = await options.shellPath();
      const res = await options.processes.run({
        command: plan.exec.command,
        args: plan.exec.args,
        label: `${provider} cli update`,
        env: { ...process.env, PATH: pathEnv },
        timeoutMs: CLI_UPDATE_TIMEOUT_MS,
      });
      if (res.timedOut) {
        const seconds = Math.round(CLI_UPDATE_TIMEOUT_MS / 1000);
        throw new StructuredHostError("provider_update_timeout", `更新超时（超过 ${seconds} 秒）`, { seconds });
      }
      if (res.code !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
        throw new Error(detail);
      }
    },
  };
}

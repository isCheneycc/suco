// Passive, read-only `agy` CLI subcommands (`--version`, `login --status`, `models`, `plugin list`, `usage`),
// executed via `ProcessSupervisor` without starting MCP servers, hooks, or calling any model.
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Plugin, Quota } from "@suco/protocol";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { inspectFileIdentity } from "../../runtimes/cliUpdate.ts";
import type { CliVersionProbe, ProviderDiscovery } from "../contract.ts";
import { accountCheckError, discoveryCheckError, type DetectionResult } from "../detection.ts";
import { checkExecutable } from "../environment.ts";
import { compareVersions, MINIMUM_VERSIONS, readVersionOutput } from "../versions.ts";
import { cleanAntigravityEnv } from "./acpClient.ts";
import { parseLoginStatus, parseModelsOutput, parsePluginsJson, parseUsageJson } from "./mapping.ts";

const CLI_TIMEOUT_MS = 20_000;
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const antigravityInstallChanged = () =>
  ({
    state: "error",
    reason: "provider_install_changed",
    message: "agy changed during version check",
  }) as const;

export interface AntigravityCliContext {
  processes: ProcessSupervisor;
  log: Log;
  path: () => Promise<string>;
  now: () => number;
}

/** Resolve the same binary for foreground detection and background version checks.
 * Only inspect account state once the first compatible ACP CLI has been selected. */
export async function probeAntigravityVersion(
  ctx: AntigravityCliContext,
  configuredPath?: string | null,
  signal?: AbortSignal,
): Promise<CliVersionProbe> {
  try {
    signal?.throwIfAborted();
    const path = await ctx.path();
    signal?.throwIfAborted();
    const candidates = configuredPath
      ? [configuredPath]
      : path
          .split(":")
          .filter(isAbsolute)
          .map((dir) => join(dir, "agy"));
    const env = cleanAntigravityEnv(path);
    const seen = new Set<string>();
    let outdated: CliVersionProbe | undefined;
    const failures: string[] = [];
    const changedDuringProbe = (target: string, expected: string): boolean => {
      if (signal?.aborted) return false;
      try {
        return inspectFileIdentity(target)?.fileIdentity !== expected;
      } catch {
        return true;
      }
    };
    for (const executable of candidates) {
      signal?.throwIfAborted();
      let initialIdentity: string | null = null;
      try {
        // Distinguish a missing install from a broken symlink or non-executable file.
        if (!configuredPath && !lstatSync(executable, { throwIfNoEntry: false })) continue;
        checkExecutable(executable);
        const file = inspectFileIdentity(executable);
        if (!file) throw new Error("Expected an absolute CLI path");
        if (seen.has(file.resolvedPath)) continue;
        seen.add(file.resolvedPath);
        initialIdentity = file.fileIdentity;
        const run = (args: string[]) =>
          ctx.processes.run({
            command: executable,
            args,
            label: `agy ${args.join(" ")}`,
            env,
            signal,
            timeoutMs: 5_000,
            maxOutputBytes: 16_384,
          });
        const parsed = readVersionOutput("agy --version", await run(["--version"]));
        if (changedDuringProbe(executable, initialIdentity)) return antigravityInstallChanged();
        if ("error" in parsed) throw new Error(parsed.error);
        const probe = { state: "ok", version: parsed.version, executable, fileIdentity: initialIdentity } as const;
        if (compareVersions(parsed.version, MINIMUM_VERSIONS.antigravity) < 0) {
          outdated ??= probe;
          ctx.log(`${executable}: version ${parsed.version} < ${MINIMUM_VERSIONS.antigravity}`);
          continue;
        }
        const help = await run(["acp", "--help"]);
        if (changedDuringProbe(executable, initialIdentity)) return antigravityInstallChanged();
        const output = `${help.stdout}\n${help.stderr}`.trim();
        if (help.timedOut || help.code !== 0 || !/\b(?:agy|antigravity)\s+acp\b|Agent Client Protocol/i.test(output)) {
          const detail = help.timedOut ? "timed out" : `exit ${help.code}: ${output || "(empty)"}`;
          throw new Error(`agy acp --help: ${detail}`);
        }
        return probe;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (initialIdentity !== null && changedDuringProbe(executable, initialIdentity)) {
          return antigravityInstallChanged();
        }
        const message = `${executable}: ${errorMessage(error)}`;
        ctx.log("Antigravity CLI probe failed", message);
        failures.push(message);
      }
    }
    if (outdated) {
      if (
        outdated.state === "ok" &&
        outdated.fileIdentity &&
        changedDuringProbe(outdated.executable, outdated.fileIdentity)
      ) {
        return antigravityInstallChanged();
      }
      return outdated;
    }
    if (failures.length) return { state: "error", message: failures.join("\n") };
    return { state: "not_installed" };
  } catch (error) {
    return { state: "error", message: errorMessage(error) };
  }
}

export async function detectAntigravity(
  ctx: AntigravityCliContext,
  configuredPath?: string | null,
  probedVersion?: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<{ status: DetectionResult; executable: string | null; accountKey: string | null }> {
  const probe: CliVersionProbe =
    configuredPath && probedVersion
      ? { state: "ok", version: probedVersion, executable: configuredPath }
      : await probeAntigravityVersion(ctx, configuredPath);
  if (probe.state === "not_installed") {
    return {
      status: { state: "not_installed", message: "agy was not found on the shell PATH" },
      executable: null,
      accountKey: null,
    };
  }
  if (probe.state === "error") {
    return { status: { ...probe, at: ctx.now() }, executable: null, accountKey: null };
  }
  const { version, executable } = probe;
  try {
    if (compareVersions(version, MINIMUM_VERSIONS.antigravity) < 0) {
      return {
        status: { state: "version_too_old", version, minimum: MINIMUM_VERSIONS.antigravity, executable },
        executable,
        accountKey: null,
      };
    }
    const loginResult = await ctx.processes.run({
      command: executable,
      args: ["login", "--status"],
      label: "agy login --status",
      env: cleanAntigravityEnv(await ctx.path(), process.env, extraEnv),
      timeoutMs: CLI_TIMEOUT_MS,
    });
    // Login output may contain authorization links or credentials. Only expose parsed account fields and exit status.
    const login = parseLoginStatus(loginResult.stdout, loginResult.stderr);
    const exit = loginResult.code === null ? `signal ${loginResult.signal}` : `exit ${loginResult.code}`;
    if (login.status === "not_logged_in") {
      return {
        status: {
          state: "not_logged_in",
          version,
          message: loginResult.code === 0 ? "agy has no signed-in account" : `agy has no signed-in account (${exit})`,
        },
        executable,
        accountKey: null,
      };
    }
    if (loginResult.timedOut || loginResult.code !== 0) {
      const message = loginResult.timedOut ? "agy login --status timed out" : `agy login --status failed (${exit})`;
      return {
        status: accountCheckError(message, ctx.now(), login.rawMessage, loginResult.timedOut),
        executable,
        accountKey: null,
      };
    }
    if (login.status !== "logged_in") {
      return {
        status: accountCheckError(
          `agy login --status returned unrecognized output (${exit})`,
          ctx.now(),
          login.rawMessage,
        ),
        executable,
        accountKey: null,
      };
    }
    const label = login.label && !/[:/?#=]/.test(login.label) ? login.label : null;
    const accountKey = label && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label) ? `email:${label.toLowerCase()}` : null;
    return {
      status: {
        state: "ready",
        version,
        executable,
        account: {
          label,
          plan: login.plan,
          billing: login.billing,
        },
      },
      executable,
      accountKey,
    };
  } catch (error) {
    return {
      status: accountCheckError("agy login --status failed", ctx.now(), errorMessage(error)),
      executable,
      accountKey: null,
    };
  }
}

export async function discoverAntigravity(
  ctx: AntigravityCliContext,
  executable: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<ProviderDiscovery> {
  const path = await ctx.path();
  const env = cleanAntigravityEnv(path, process.env, extraEnv);

  const [modelsRes, pluginsRes] = await Promise.all([
    ctx.processes.run({
      command: executable,
      args: ["models"],
      label: "agy models",
      env,
      timeoutMs: CLI_TIMEOUT_MS,
    }),
    ctx.processes
      .run({
        command: executable,
        args: ["plugin", "list", "--json"],
        label: "agy plugin list",
        env,
        timeoutMs: CLI_TIMEOUT_MS,
      })
      .catch((error: unknown) => {
        ctx.log("antigravity plugin list failed", error);
        return null;
      }),
  ]);

  if (modelsRes.timedOut || modelsRes.code !== 0) {
    const output = modelsRes.stderr.trim() || modelsRes.stdout.trim();
    const diagnostic = [modelsRes.stderr, modelsRes.stdout].filter(Boolean).join("\n");
    const timedOut = modelsRes.timedOut || /\btimed out waiting for available models\b/i.test(diagnostic);
    throw discoveryCheckError(
      `agy models failed (${modelsRes.timedOut ? "timeout" : `exit ${modelsRes.code}`}): ${output}`,
      diagnostic,
      timedOut,
    );
  }
  const models = parseModelsOutput(modelsRes.stdout);
  if (models.length === 0) {
    throw new Error("agy models returned no Gemini models");
  }

  let plugins: Plugin[] = [];
  if (pluginsRes && !pluginsRes.timedOut && pluginsRes.code === 0) {
    try {
      plugins = parsePluginsJson(pluginsRes.stdout);
    } catch (error) {
      ctx.log("antigravity plugin list JSON parse failed", error);
      plugins = [];
    }
  } else if (pluginsRes) {
    ctx.log(`antigravity plugin list exited with ${pluginsRes.timedOut ? "timeout" : pluginsRes.code}`);
  }

  return { models, commands: [], plugins };
}

export async function readAntigravityQuota(
  ctx: AntigravityCliContext,
  executable: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<Quota> {
  const now = ctx.now();
  try {
    const path = await ctx.path();
    const env = cleanAntigravityEnv(path, process.env, extraEnv);
    const result = await ctx.processes.run({
      command: executable,
      args: ["usage", "--json"],
      label: "agy usage",
      env,
      timeoutMs: CLI_TIMEOUT_MS,
    });
    if (result.timedOut) {
      return { state: "unavailable", message: "agy usage timed out", updatedAt: ctx.now() };
    }
    if (result.code !== 0) {
      return {
        state: "unavailable",
        message: result.stderr.trim() || result.stdout.trim() || `agy usage exited with ${result.code}`,
        updatedAt: ctx.now(),
      };
    }
    return parseUsageJson(result.stdout, ctx.now());
  } catch (error) {
    return { state: "unavailable", message: errorMessage(error), updatedAt: now };
  }
}

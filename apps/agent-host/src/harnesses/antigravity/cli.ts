// Passive, read-only `agy` CLI subcommands (`--version`, `login --status`, `models`, `plugin list`, `usage`),
// executed via `ProcessSupervisor` without starting MCP servers, hooks, or calling any model.
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Plugin, ProviderStatus, Quota } from "@suco/protocol";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import type { CliVersionProbe, ProviderDiscovery } from "../contract.ts";
import { checkExecutable } from "../environment.ts";
import { compareVersions, MINIMUM_VERSIONS, readVersionOutput } from "../versions.ts";
import { cleanAntigravityEnv } from "./acpClient.ts";
import { parseLoginStatus, parseModelsOutput, parsePluginsJson, parseUsageJson } from "./mapping.ts";

const CLI_TIMEOUT_MS = 20_000;
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
): Promise<CliVersionProbe> {
  try {
    const path = await ctx.path();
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
    for (const executable of candidates) {
      try {
        // Distinguish a missing install from a broken symlink or non-executable file.
        if (!configuredPath && !lstatSync(executable, { throwIfNoEntry: false })) continue;
        checkExecutable(executable);
        const resolved = realpathSync(executable);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        const run = (args: string[]) =>
          ctx.processes.run({
            command: executable,
            args,
            label: `agy ${args.join(" ")}`,
            env,
            timeoutMs: 5_000,
            maxOutputBytes: 16_384,
          });
        const parsed = readVersionOutput("agy --version", await run(["--version"]));
        if ("error" in parsed) throw new Error(parsed.error);
        const probe = { state: "ok", version: parsed.version, executable } as const;
        if (compareVersions(parsed.version, MINIMUM_VERSIONS.antigravity) < 0) {
          outdated ??= probe;
          ctx.log(`${executable}: version ${parsed.version} < ${MINIMUM_VERSIONS.antigravity}`);
          continue;
        }
        const help = await run(["acp", "--help"]);
        const output = `${help.stdout}\n${help.stderr}`.trim();
        if (help.timedOut || help.code !== 0 || !/\b(?:agy|antigravity)\s+acp\b|Agent Client Protocol/i.test(output)) {
          const detail = help.timedOut ? "timed out" : `exit ${help.code}: ${output || "(empty)"}`;
          throw new Error(`agy acp --help: ${detail}`);
        }
        return probe;
      } catch (error) {
        const message = `${executable}: ${errorMessage(error)}`;
        ctx.log("Antigravity CLI probe failed", message);
        failures.push(message);
      }
    }
    if (outdated) return outdated;
    if (failures.length) return { state: "error", message: failures.join("\n") };
    return { state: "not_installed" };
  } catch (error) {
    return { state: "error", message: errorMessage(error) };
  }
}

export async function detectAntigravity(
  ctx: AntigravityCliContext,
  configuredPath?: string | null,
): Promise<{ status: ProviderStatus; executable: string | null }> {
  const probe = await probeAntigravityVersion(ctx, configuredPath);
  if (probe.state === "not_installed") {
    return {
      status: { state: "not_installed", message: "agy was not found on the shell PATH" },
      executable: null,
    };
  }
  if (probe.state === "error") {
    return { status: { ...probe, at: ctx.now() }, executable: null };
  }
  const { version, executable } = probe;
  try {
    if (compareVersions(version, MINIMUM_VERSIONS.antigravity) < 0) {
      return {
        status: { state: "version_too_old", version, minimum: MINIMUM_VERSIONS.antigravity, executable },
        executable,
      };
    }
    const loginResult = await ctx.processes.run({
      command: executable,
      args: ["login", "--status"],
      label: "agy login --status",
      env: cleanAntigravityEnv(await ctx.path()),
      timeoutMs: CLI_TIMEOUT_MS,
    });
    if (loginResult.timedOut) {
      return {
        status: { state: "error", message: "agy login --status timed out", at: ctx.now() },
        executable,
      };
    }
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
      };
    }
    if (loginResult.code !== 0) {
      return {
        status: {
          state: "error",
          message: `agy login --status failed (${exit})`,
          at: ctx.now(),
        },
        executable,
      };
    }
    if (login.status !== "logged_in") {
      return {
        status: {
          state: "error",
          message: `agy login --status returned unrecognized output (${exit})`,
          at: ctx.now(),
        },
        executable,
      };
    }
    return {
      status: {
        state: "ready",
        version,
        executable,
        account: {
          label: login.label && !/[:/?#=]/.test(login.label) ? login.label : null,
          plan: login.plan,
          billing: login.billing,
        },
      },
      executable,
    };
  } catch (error) {
    return {
      status: { state: "error", message: errorMessage(error), at: ctx.now() },
      executable,
    };
  }
}

export async function discoverAntigravity(ctx: AntigravityCliContext, executable: string): Promise<ProviderDiscovery> {
  const path = await ctx.path();
  const env = cleanAntigravityEnv(path);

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
    throw new Error(
      `agy models failed (${modelsRes.timedOut ? "timeout" : `exit ${modelsRes.code}`}): ${
        modelsRes.stderr.trim() || modelsRes.stdout.trim()
      }`,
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

export async function readAntigravityQuota(ctx: AntigravityCliContext, executable: string): Promise<Quota> {
  const now = ctx.now();
  try {
    const path = await ctx.path();
    const env = cleanAntigravityEnv(path);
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

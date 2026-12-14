// Passive, read-only `agy` CLI subcommands (`--version`, `login --status`, `models`, `plugin list`, `usage`),
// executed via `ProcessSupervisor` without starting MCP servers, hooks, or calling any model.
import type { Plugin, ProviderStatus, Quota } from "@suco/protocol";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import type { CliVersionProbe, ProviderDiscovery } from "../contract.ts";
import { findExecutable } from "../environment.ts";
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

/** Lightweight local CLI version probe (`agy --version` only; skips login status, discovery, and quota). */
export async function probeAntigravityVersion(ctx: AntigravityCliContext): Promise<CliVersionProbe> {
  try {
    const path = await ctx.path();
    const executable = findExecutable("agy", path);
    if (!executable) return { state: "not_installed" };
    const env = cleanAntigravityEnv(path);
    const verResult = await ctx.processes.run({
      command: executable,
      args: ["--version"],
      label: "agy --version",
      env,
      timeoutMs: CLI_TIMEOUT_MS,
    });
    const parsed = readVersionOutput("agy --version", verResult);
    if ("error" in parsed) return { state: "error", message: parsed.error };
    return { state: "ok", version: parsed.version, executable };
  } catch (error) {
    return { state: "error", message: errorMessage(error) };
  }
}

export async function detectAntigravity(
  ctx: AntigravityCliContext,
): Promise<{ status: ProviderStatus; executable: string | null }> {
  try {
    const path = await ctx.path();
    const executable = findExecutable("agy", path);
    if (!executable) {
      return {
        status: { state: "not_installed", message: "agy was not found on the login shell's PATH" },
        executable: null,
      };
    }
    const env = cleanAntigravityEnv(path);
    // Run version and login probes concurrently so startup detection does not pay both CLI round-trips serially.
    const [verResult, loginResult] = await Promise.all([
      ctx.processes.run({
        command: executable,
        args: ["--version"],
        label: "agy --version",
        env,
        timeoutMs: CLI_TIMEOUT_MS,
      }),
      ctx.processes.run({
        command: executable,
        args: ["login", "--status"],
        label: "agy login --status",
        env,
        timeoutMs: CLI_TIMEOUT_MS,
      }),
    ]);
    const parsed = readVersionOutput("agy --version", verResult);
    if ("error" in parsed) {
      return {
        status: {
          state: "error",
          message: parsed.error,
          at: ctx.now(),
        },
        executable: null,
      };
    }
    const { version } = parsed;
    if (compareVersions(version, MINIMUM_VERSIONS.antigravity) < 0) {
      return {
        status: { state: "version_too_old", version, minimum: MINIMUM_VERSIONS.antigravity, executable },
        executable,
      };
    }
    if (loginResult.timedOut) {
      return {
        status: { state: "error", message: "agy login --status timed out", at: ctx.now() },
        executable,
      };
    }
    const login = parseLoginStatus(loginResult.stdout, loginResult.stderr);
    if (login.status === "not_logged_in") {
      return {
        status: {
          state: "not_logged_in",
          version,
          message: login.rawMessage || "agy has no signed-in account (run `agy login`)",
        },
        executable,
      };
    }
    if (loginResult.code !== 0) {
      return {
        status: {
          state: "error",
          message: `agy login --status failed (exit ${loginResult.code}): ${login.rawMessage || "unknown error"}`,
          at: ctx.now(),
        },
        executable,
      };
    }
    if (login.status !== "logged_in") {
      return {
        status: {
          state: "error",
          message: `agy login --status returned unrecognized output: ${login.rawMessage || "(empty)"}`,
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
          label: login.label,
          plan: login.plan,
          billing: login.billing,
        },
      },
      executable,
    };
  } catch (error) {
    return {
      status: { state: "error", message: errorMessage(error), at: ctx.now() },
      executable: null,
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

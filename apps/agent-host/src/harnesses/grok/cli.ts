import { type ModelInfo, Effort, type Quota } from "@suco/protocol";
import { z } from "zod";
import type { ProcessSupervisor, RunResult } from "../../processes/supervisor.ts";
import type { AcpJsonRpcClient } from "../acp/jsonRpcClient.ts";
import type { CliVersionProbe } from "../contract.ts";
import { accountCheckError, type DetectionResult } from "../detection.ts";
import { findExecutable } from "../environment.ts";
import { compareVersions, MINIMUM_VERSIONS, readVersionOutput } from "../versions.ts";

export function grokEnv(path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  delete env.ANTIGRAVITY_CLI_PARENT;
  return env;
}

export async function probeGrokVersion(
  processes: ProcessSupervisor,
  env: NodeJS.ProcessEnv,
  configured?: string | null,
  signal?: AbortSignal,
  argsPrefix: readonly string[] = [],
): Promise<CliVersionProbe> {
  const executable = configured === undefined ? findExecutable("grok", env.PATH ?? "") : configured;
  if (!executable) return { state: "not_installed" };
  try {
    const result = await processes.run({
      command: executable,
      args: [...argsPrefix, "--no-auto-update", "--version"],
      signal,
      cwd: "/",
      env,
      label: "grok --version",
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
    });
    const parsed = readVersionOutput("grok --version", result);
    if ("error" in parsed) return { state: "error", message: parsed.error };
    if (!/\bgrok\s+\d+\.\d+\.\d+/i.test(result.stdout + "\n" + result.stderr)) {
      return { state: "error", message: "Unrecognized Grok CLI" };
    }
    return { state: "ok", version: parsed.version, executable };
  } catch (error) {
    return { state: "error", message: String(error) };
  }
}

const AccountError = z.object({
  status: z.literal("error"),
  message: z.string().optional(),
});

const Account = z.object({
  status: z.enum(["authenticated", "unauthenticated"]).optional(),
  message: z.string().optional(),
  isAuthenticated: z.boolean(),
  userInfo: z.object({ userId: z.union([z.string(), z.number()]).optional(), email: z.string().optional() }).nullish(),
});

export function accountStatus(
  result: RunResult,
  executable: string,
  version: string,
  now = Date.now,
): { status: DetectionResult; identity: string | null; accountKey: string | null } {
  let raw: unknown;
  let hasJson = false;
  try {
    raw = JSON.parse(result.stdout);
    hasJson = true;
  } catch {
    // Fall through so timeouts still classify as timed out and non-timeouts report invalid JSON.
  }
  const topLevelMessage =
    hasJson &&
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    "message" in raw &&
    typeof raw.message === "string"
      ? raw.message
      : undefined;
  const diagnostic = [result.stderr, topLevelMessage].filter(Boolean).join("\n");
  const failure = (message: string, transientEvidence = false) => ({
    identity: null,
    accountKey: null,
    status: accountCheckError(message, now(), diagnostic, transientEvidence),
  });
  if (result.timedOut) return failure("grok whoami timed out", true);
  if (!hasJson) return failure("grok whoami returned an invalid account response");
  const accountError = AccountError.safeParse(raw);
  if (accountError.success) return failure("grok whoami failed");
  const parsed = Account.safeParse(raw);
  if (!parsed.success) return failure("grok whoami returned an invalid account response");
  const account = parsed.data;
  if (
    (account.status === "unauthenticated" && account.isAuthenticated) ||
    (account.status === "authenticated" && !account.isAuthenticated)
  ) {
    return failure("grok whoami returned an invalid account response");
  }
  if (!account.isAuthenticated)
    return {
      identity: null,
      accountKey: null,
      status: { state: "not_logged_in", version, message: "Grok login required" },
    };
  if (result.code !== 0) return failure("grok whoami failed");
  const label = account.userInfo?.email?.trim() || null;
  const userId =
    account.userInfo?.userId !== undefined && String(account.userInfo.userId).trim() !== ""
      ? String(account.userInfo.userId).trim()
      : null;
  const id = userId ?? label;
  if (!id) {
    const userDetailsFetchFailed =
      typeof account.message === "string" && /\bunable to fetch user details\b/i.test(account.message);
    return failure("grok whoami did not identify the signed-in account", userDetailsFetchFailed);
  }
  const accountKey =
    userId !== null
      ? `id:${userId}`
      : label && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label)
        ? `email:${label.toLowerCase()}`
        : null;
  return {
    identity: id,
    accountKey,
    status: { state: "ready", executable, version, account: { label, plan: null, billing: "unknown" } },
  };
}

export async function detectGrok(
  processes: ProcessSupervisor,
  env: NodeJS.ProcessEnv,
  executable?: string | null,
  probedVersion?: string,
  now = Date.now,
): Promise<{ status: DetectionResult; identity: string | null; accountKey: string | null; executable: string | null }> {
  const probe: CliVersionProbe =
    executable && probedVersion
      ? { state: "ok", version: probedVersion, executable }
      : await probeGrokVersion(processes, env, executable);
  if (probe.state === "not_installed")
    return {
      executable: null,
      identity: null,
      accountKey: null,
      status: { state: "not_installed", message: "grok was not found on the shell PATH" },
    };
  if (probe.state === "error")
    return { executable: null, identity: null, accountKey: null, status: { ...probe, at: now() } };
  const minimum = MINIMUM_VERSIONS.grok;
  const { version } = probe;
  if (compareVersions(version, minimum) < 0)
    return {
      executable: probe.executable,
      identity: null,
      accountKey: null,
      status: { state: "version_too_old", version, minimum, executable: probe.executable },
    };
  const who = await processes.run({
    command: probe.executable,
    args: ["--no-auto-update", "whoami", "--format", "json"],
    cwd: "/",
    env,
    label: "grok whoami",
    timeoutMs: 15_000,
    maxOutputBytes: 32_768,
  });
  return { executable: probe.executable, ...accountStatus(who, probe.executable, version, now) };
}

// No session id: this is the account's plan limit, not the token cost of a conversation.
const PlanUsage = z.object({
  status: z.literal("ok"),
  plan: z.string().trim().min(1).max(128).nullish(),
  period: z.string().trim().min(1).max(64),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }).nullish(),
  partialFailure: z.literal(false).nullish(),
});

export function grokQuota(result: RunResult, now: number): Quota {
  const unavailable = (message: string): Quota => ({ state: "unavailable", message, updatedAt: now });
  if (result.timedOut) return unavailable("grok usage timed out");
  if (result.code !== 0) return unavailable("grok usage failed");
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    return unavailable("grok usage returned invalid JSON");
  }
  const parsed = PlanUsage.safeParse(raw);
  if (!parsed.success) return unavailable("grok usage returned an incomplete or invalid plan limit");
  const { plan, period, usedPercent, resetsAt } = parsed.data;
  const reset = resetsAt ? Date.parse(resetsAt) : null;
  if (reset !== null && (!Number.isFinite(reset) || reset < 0)) return unavailable("Invalid Grok reset time");
  // Never approximate calendar months as a fixed number of days. Unknown periods use the CLI label.
  const durationMins = period === "weekly" ? 7 * 1440 : period === "daily" ? 1440 : null;
  return {
    state: "ok",
    plan: plan ?? null,
    windows: [{ id: period, durationMins, usedPercent, resetsAt: reset, scope: null }],
    credits: null, // payAsYouGo.usedCents is spending, not a balance.
    updatedAt: now,
  };
}

const ModelState = z.object({
  currentModelId: z.string(),
  availableModels: z
    .array(
      z.object({
        modelId: z.string().min(1).max(200),
        name: z.string().min(1),
        _meta: z
          .object({
            reasoningEfforts: z.array(z.object({ id: z.string(), default: z.boolean().optional() })).nullish(),
            reasoningEffort: z.string().nullish(),
          })
          .nullish(),
      }),
    )
    .min(1),
});

const isGrokModel = (id: string) => /^grok(?:-|$)/i.test(id);

export function grokModels(state: unknown): ModelInfo[] {
  const data = ModelState.safeParse(state);
  if (!data.success) throw new Error("Invalid Grok model catalog");
  const { currentModelId, availableModels } = data.data;
  if (availableModels.length === 1 && availableModels[0]?.modelId === "default")
    throw new Error("Grok returned only the Auto placeholder");
  // Mixed catalogs can list third-party models which require paid credits even for one title.
  const hasNative = availableModels.some(({ modelId }) => isGrokModel(modelId));
  const ids = new Set<string>();
  return availableModels.map(({ modelId, name, _meta }) => {
    if (ids.has(modelId)) throw new Error("Duplicate model in Grok catalog");
    ids.add(modelId);
    const levels = _meta?.reasoningEfforts ?? [];
    const efforts = levels.flatMap(({ id }) => {
      const result = Effort.safeParse(id);
      return result.success ? [result.data] : [];
    });
    const selected = levels.find((level) => level.default)?.id ?? _meta?.reasoningEffort;
    const defaultEffort = efforts.find((level) => level === selected) ?? null;
    return {
      id: modelId,
      label: name,
      efforts,
      defaultEffort,
      defaultEffortSource: defaultEffort ? "provider_default" : null,
      speeds: [],
      isDefault: modelId === currentModelId,
      automaticTitle: isGrokModel(modelId) || (!hasNative && modelId === "default"),
    };
  });
}

export async function discoverGrokModels(client: AcpJsonRpcClient): Promise<ModelInfo[]> {
  // initialize may still list only Auto while account discovery is in flight.
  // This extension wraps its response a second time inside the JSON-RPC result.
  const response = await client.request<{ result: unknown }>("_x.ai/models/list", {}, 30_000);
  return grokModels(response?.result);
}

import { z } from "zod";
import { Timestamp } from "./ids.ts";

// Providers (harness connections) as the client sees them: status, models, native capabilities and quota.
// Every list distinguishes "not known yet" (null) from "known to be empty" ([]), and failures carry the raw
// error.

export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const ProviderId = z.string().min(1).max(64).regex(PROVIDER_ID_PATTERN);
export type ProviderId = z.infer<typeof ProviderId>;

/** Suco's five permission modes; each adapter maps them to its provider's settings. */
export const PermissionMode = z.enum(["plan", "ask", "auto", "review", "full"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** Union of reasoning efforts across providers; each model lists the ones it supports. */
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type Effort = z.infer<typeof Effort>;

export const ModelSelection = z.object({
  provider: ProviderId,
  model: z.string().min(1).max(200),
  /** `null`: the model's default effort. */
  effort: Effort.nullable(),
  /** `null`: standard speed. Otherwise a tier id the model reports (Claude `fast`; Codex `priority`, `ultrafast`). */
  speed: z.string().min(1).max(64).nullable(),
  /** Provider-specific extended mode; gated by `capabilities.ultracode`. */
  ultracode: z.boolean().default(false),
  /** Optional provider cyber access program (absent / `null` / `"standard"` means standard). */
  cyber: z.string().min(1).max(64).nullable().optional(),
  /** True when `effort` was auto-inherited from another provider rather than explicitly chosen for this provider. */
  effortInherited: z.boolean().optional(),
});
export type ModelSelection = z.infer<typeof ModelSelection>;

/** How requests are paid for: subscription quota, an API key, or a third-party cloud. */
export const Billing = z.enum(["subscription", "api_key", "third_party", "unknown"]);
export type Billing = z.infer<typeof Billing>;

export const ProviderStatus = z.discriminatedUnion("state", [
  z.object({ state: z.literal("checking") }),
  z.object({ state: z.literal("not_installed"), message: z.string() }),
  z.object({ state: z.literal("version_too_old"), version: z.string(), minimum: z.string(), executable: z.string() }),
  z.object({ state: z.literal("not_logged_in"), version: z.string(), message: z.string() }),
  z.object({
    state: z.literal("ready"),
    version: z.string(),
    executable: z.string(),
    account: z.object({ label: z.string().nullable(), plan: z.string().nullable(), billing: Billing }),
  }),
  /** The check itself failed or the CLI crashed; `message` is the raw error. */
  z.object({ state: z.literal("error"), message: z.string(), at: Timestamp }),
]);
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const SpeedTier = z.object({
  id: z.string(),
  label: z.string(),
  /**
   * `false`: supported by the model but not by this account; `disabledReason` says why. `null`: the
   * provider did not say whether the account can use it.
   */
  available: z.boolean().nullable(),
  disabledReason: z.string().nullable(),
  /** Costs beyond the subscription (Claude fast mode draws on usage credits). */
  extraBilling: z.boolean(),
});
export type SpeedTier = z.infer<typeof SpeedTier>;

export const ModelInfo = z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(Effort),
  defaultEffort: Effort.nullable(),
  /** Tiers besides standard; empty when the model has none. */
  speeds: z.array(SpeedTier),
  isDefault: z.boolean(),
  /**
   * The full model id an alias stands for when the provider says (Claude `default` and `opus` both resolve to
   * `claude-opus-5-5`): the same model under several names. Absent or `null`: not said, the id is the model's own.
   */
  resolvedModel: z.string().nullable().optional(),
  /** Optional cyber access programs advertised by the model (e.g. `["standard", "daybreakBlue", "daybreakRed"]`). */
  cyberPrograms: z.array(z.string()).optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

const CommandInfo = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().nullable(),
  /** Where it comes from, as the provider reports it (user, project, plugin name, system…). */
  source: z.string().nullable(),
  /**
   * Host-computed opaque file identity (never a raw machine path) used to verify whether two catalogs
   * refer to the same underlying skill across provider or workspace switches.
   */
  identity: z.string().min(1).max(128).optional(),
});
export const NativeCommand = z.discriminatedUnion("kind", [
  CommandInfo.extend({ kind: z.enum(["command", "skill"]) }),
  // Project-relative file reference, never a native slash command.
  CommandInfo.extend({ kind: z.literal("skillFile"), path: z.string().min(1) }),
]);
export type NativeCommand = z.infer<typeof NativeCommand>;

export const McpServerState = z.enum(["connected", "starting", "failed", "needs_auth", "disabled", "unknown"]);
export const McpServer = z.object({
  name: z.string(),
  state: McpServerState,
  error: z.string().nullable(),
  source: z.string().nullable(),
  toolCount: z.number().int().nonnegative().nullable(),
});
export type McpServer = z.infer<typeof McpServer>;

export const Plugin = z.object({ id: z.string(), name: z.string(), version: z.string().nullable() });
export type Plugin = z.infer<typeof Plugin>;

/** One rate-limit window. The client names it from `durationMins` (5 hours, weekly…), falling back to `id`. */
export const QuotaWindow = z.object({
  id: z.string(),
  durationMins: z.number().int().positive().nullable(),
  /** 0–100. */
  usedPercent: z.number().min(0),
  resetsAt: Timestamp.nullable(),
  /** e.g. a model name for a per-model weekly limit. */
  scope: z.string().nullable(),
});
export type QuotaWindow = z.infer<typeof QuotaWindow>;

export const Quota = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    plan: z.string().nullable(),
    windows: z.array(QuotaWindow),
    credits: z.object({ balance: z.string(), unlimited: z.boolean() }).nullable(),
    updatedAt: Timestamp,
  }),
  /** Could not be read: never shown as 0 %. `message` is the raw reason. */
  z.object({ state: z.literal("unavailable"), message: z.string(), updatedAt: Timestamp }),
]);
export type Quota = z.infer<typeof Quota>;

/** Terminal setup commands an adapter reports for onboarding when its CLI is missing, outdated, or signed out. */
export const ProviderSetup = z.object({
  install: z.string(),
  login: z.string(),
  upgrade: z.string(),
});
export type ProviderSetup = z.infer<typeof ProviderSetup>;

export const McpStatusHintCode = z.enum(["antigravity_acp_unsupported"]);
export type McpStatusHintCode = z.infer<typeof McpStatusHintCode>;

export const NativeModeNoteCode = z.enum(["session_auto_approve"]);
export type NativeModeNoteCode = z.infer<typeof NativeModeNoteCode>;

export const NativeModeDescriptor = z.object({
  mode: z.string(),
  noteCode: NativeModeNoteCode.optional(),
});
export type NativeModeDescriptor = z.infer<typeof NativeModeDescriptor>;

export const ProviderCapabilities = z.object({
  steer: z.boolean(),
  planMode: z.boolean(),
  contextBreakdown: z.boolean(),
  promptSuggestions: z.boolean(),
  ultracode: z.boolean(),
  /** Prefix used when invoking native skills in message text (`/` or `$`). */
  skillPrefix: z.enum(["/", "$"]).default("/"),
  /** Where native skills (`kind: "skill"`) trigger reliably: `"leading"` (leading command chain) or `"anywhere"` (omitted). */
  skillPosition: z.enum(["anywhere", "leading"]).optional(),
  /** Whether the provider supports project-relative `@.agents/skills/<name>/SKILL.md` file references. */
  skillFileReferences: z.boolean().optional(),
  /** Omitted uses the provider snapshot. Project lookups require a project. Session lookups also support scratch and home. */
  commandScope: z.enum(["project", "session"]).optional(),
  /** Provider supports clearing a persisted goal directly via RPC without sending a `/goal clear` message. */
  directGoalClear: z.boolean().default(false),
  /** Brand text accent for mentions and delegation headers. */
  accent: z.enum(["primary", "foreground"]).default("foreground"),
  /** Whether the provider supports live MCP server status queries via RPC. */
  mcpStatus: z.boolean().default(true),
  /** Short hint shown in the overview MCP section when `mcpStatus` is `false`. */
  mcpStatusHint: z.string().optional(),
  /** Structured hint code for the overview MCP section when `mcpStatus` is `false`; clients translate locally. */
  mcpStatusHintCode: McpStatusHintCode.optional(),
  /** Provider-native permission mode labels shown in Settings (`PermissionMode` → native description). */
  nativeModes: z.partialRecord(PermissionMode, z.string()).optional(),
  /** Structured native permission-mode descriptors (`PermissionMode` → raw CLI mode + optional translatable note). */
  nativeModeDescriptors: z.partialRecord(PermissionMode, NativeModeDescriptor).optional(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilities>;

/** How a provider CLI binary is installed on this machine, determining whether Suco can update it safely in place. */
export const ProviderInstallKind = z.enum([
  "standalone",
  "npm-prefix",
  "npm-global",
  "homebrew",
  "managed",
  "external",
]);
export type ProviderInstallKind = z.infer<typeof ProviderInstallKind>;

export const ProviderUpdateReasonCode = z.enum([
  "homebrew",
  "external_or_readonly",
  "not_standalone_binary",
  "not_writable_manual",
  "managed_global",
  "managed_project",
  "managed_env",
  "managed_by",
  "npm_not_found",
  "dir_not_writable_manual",
  "npm_unconfirmed",
  "npm_global_not_writable",
  "external_tool",
  "project_launcher_script",
  "not_writable_tool",
  "unsupported_path",
]);
export type ProviderUpdateReasonCode = z.infer<typeof ProviderUpdateReasonCode>;

export const ProviderUpdateErrorCode = z.enum(["unsupported_platform", "invalid_version_format"]);
export type ProviderUpdateErrorCode = z.infer<typeof ProviderUpdateErrorCode>;

export const StructuredTextParams = z.record(z.string(), z.union([z.string(), z.number()]));
export type StructuredTextParams = z.infer<typeof StructuredTextParams>;

/** Result of checking upstream release channels and local install writability for a provider CLI. */
export const ProviderUpdateInfo = z.object({
  latestVersion: z.string().nullable(),
  hasUpdate: z.boolean(),
  canUpdate: z.boolean(),
  installKind: ProviderInstallKind.optional(),
  /** Exact shell command to update this installation (also shown for copy when `canUpdate` is `false`). */
  updateCommand: z.string().nullable().optional(),
  /** Human-readable explanation when `canUpdate` is `false` (names the actual executable path and install source). */
  reason: z.string().nullable().optional(),
  /** Structured reason code when `canUpdate` is `false`; clients translate locally using `reasonParams`. */
  reasonCode: ProviderUpdateReasonCode.nullable().optional(),
  /** Interpolation parameters paired with `reasonCode` (e.g. `path`, `manager`). */
  reasonParams: StructuredTextParams.nullable().optional(),
  checkedAt: Timestamp,
  /** Raw error from upstream version check when the check failed; never swallowed. */
  error: z.string().nullable().optional(),
  /** Structured error code when upstream version check failed with a known Host-generated error. */
  errorCode: ProviderUpdateErrorCode.nullable().optional(),
  /** Interpolation parameters paired with `errorCode` (e.g. `target`, `url`). */
  errorParams: StructuredTextParams.nullable().optional(),
});
export type ProviderUpdateInfo = z.infer<typeof ProviderUpdateInfo>;

export const ProviderSnapshot = z.object({
  provider: ProviderId,
  /** Human-readable provider name shown across the UI (e.g. `"Codex"`, `"Claude"`). */
  displayName: z.string().default(""),
  /** Setup commands shown during onboarding; absent or `null` when not applicable. */
  setup: ProviderSetup.nullable().optional(),
  status: ProviderStatus,
  /** Resolved executable path reported by the adapter when known (also present when not logged in or outdated). */
  executable: z.string().nullable().optional(),
  /** Latest upstream CLI version check result; absent or `null` until checked. */
  update: ProviderUpdateInfo.nullable().optional(),
  /** `null` until discovered (or when discovery failed: see `discoveryError`). */
  models: z.array(ModelInfo).nullable(),
  commands: z.array(NativeCommand).nullable(),
  plugins: z.array(Plugin).nullable(),
  discoveryError: z.string().nullable(),
  quota: Quota.nullable(),
  /** Static capability flags the client adapts to (steering, context breakdown, prompt suggestions…). */
  capabilities: ProviderCapabilities,
  updatedAt: Timestamp,
});
export type ProviderSnapshot = z.infer<typeof ProviderSnapshot>;

import { z } from "zod";
import { Timestamp } from "./ids.ts";

// Providers (harness connections) as the client sees them: status, models, native capabilities and quota.
// Every list distinguishes "not known yet" (null) from "known to be empty" ([]), and failures carry the raw
// error.

export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
export const ProviderId = z.string().min(1).max(64).regex(PROVIDER_ID_PATTERN);
export type ProviderId = z.infer<typeof ProviderId>;

/** The stored/runtime domain also includes plan for read-only side chats, legacy grants and safe recovery. */
export const PermissionMode = z.enum(["plan", "ask", "auto", "review", "full"]);
export type PermissionMode = z.infer<typeof PermissionMode>;
/** Only execution permissions are selectable. Planning a task is an instruction to the agent. */
export const SelectablePermissionMode = PermissionMode.exclude(["plan"]);

/** Union of reasoning efforts across providers; each model lists the ones it supports. */
export const Effort = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
export type Effort = z.infer<typeof Effort>;

/** Where a model's inherent default effort came from (before any user override). */
export const InherentEffortSource = z.enum(["provider_default", "known_default"]);
export type InherentEffortSource = z.infer<typeof InherentEffortSource>;

/** Where the reasoning effort applied to a turn or default preview came from. */
export const EffortSource = z.enum([
  "explicit",
  "override_model",
  "override_provider",
  "provider_default",
  "known_default",
  "unspecified",
]);
export type EffortSource = z.infer<typeof EffortSource>;

export const ModelSelection = z.object({
  provider: ProviderId,
  model: z.string().min(1).max(200),
  /** `null`: the model's default effort. */
  effort: Effort.nullable(),
  /** `null`: standard speed. Otherwise a tier id the model reports (Codex `priority`, `ultrafast`). */
  speed: z.string().min(1).max(64).nullable(),
  /** Retired flag retained for stored selections and existing wire readers. New selections always use false. */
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
  /** Short names accepted for an explicit request, supplied by the provider adapter. */
  aliases: z.array(z.string()).optional(),
  id: z.string(),
  label: z.string(),
  /**
   * `false`: supported by the model but not by this account; `disabledReason` says why. `null`: the
   * provider did not say whether the account can use it.
   */
  available: z.boolean().nullable(),
  disabledReason: z.string().nullable(),
  /** Costs beyond the subscription. */
  extraBilling: z.boolean(),
});
export type SpeedTier = z.infer<typeof SpeedTier>;

export const ModelInfo = z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(Effort),
  defaultEffort: Effort.nullable(),
  /** Where `defaultEffort` came from (`provider_default`, `known_default`, or `null` when unspecified). */
  defaultEffortSource: InherentEffortSource.nullable().optional(),
  /** Tiers besides standard; empty when the model has none. */
  speeds: z.array(SpeedTier),
  isDefault: z.boolean(),
  /** False keeps this model available for explicit choice only when generating titles. */
  automaticTitle: z.boolean().optional(),
  /**
   * The full model id of an alias, when reported by the provider. Otherwise use the model's own id.
   */
  resolvedModel: z.string().nullable().optional(),
  /** Optional cyber access programs advertised by the model (e.g. `["standard", "daybreakBlue", "daybreakRed"]`). */
  cyberPrograms: z.array(z.string()).optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

export const NativeCommand = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().nullable(),
  kind: z.enum(["command", "skill"]),
  /** Where it comes from, as the provider reports it (user, project, plugin name, system…). */
  source: z.string().nullable(),
  /**
   * Host-computed opaque identity (`file:` / `native:` / `session:`, never a raw machine path) used to verify
   * whether two catalogs refer to the same underlying skill across provider or workspace switches.
   */
  identity: z.string().min(1).max(128).optional(),
});
export type NativeCommand = z.infer<typeof NativeCommand>;

export const WorkspaceTrustState = z.enum(["trusted", "untrusted", "not_applicable"]);
export type WorkspaceTrustState = z.infer<typeof WorkspaceTrustState>;

export const WorkspaceTrustStatus = z.object({
  state: WorkspaceTrustState,
  canGrant: z.boolean(),
  /** Canonical folder path that trusting applies to, when available. */
  targetPath: z.string().nullable().optional(),
  /** Host-computed opaque token binding provider, workspace version, checkout identity, and targetPath. */
  confirmationToken: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
});
export type WorkspaceTrustStatus = z.infer<typeof WorkspaceTrustStatus>;

export const McpServerState = z.enum(["connected", "starting", "failed", "needs_auth", "disabled", "unknown"]);
export const McpServer = z.object({
  name: z.string(),
  /** Runtime connection state. A connected server may still require sign-in or fail to list tools. */
  state: McpServerState,
  /** Provider-reported auth information. Absent before discovery or on older Hosts. */
  auth: z.enum(["oauth", "bearer_token", "not_logged_in", "unsupported", "unknown"]).optional(),
  /** Details for an idle server. Older clients see the compatible "unknown" state. */
  inactiveReason: z.enum(["not_started", "cancelled"]).optional(),
  /** OAuth is in progress, or it succeeded but the subsequent status refresh failed. */
  login: z.enum(["pending", "refresh_failed"]).optional(),
  toolsError: z.string().optional(),
  error: z.string().nullable(),
  source: z.string().nullable(),
  toolCount: z.number().int().nonnegative().nullable(),
});
export type McpServer = z.infer<typeof McpServer>;

/** Global configuration only. Connection and authorization belong to the live session. */
export const ConfiguredMcp = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    servers: z.array(z.object({ name: z.string().min(1), enabled: z.boolean() })),
  }),
  z.object({ state: z.literal("error") }),
]);
export type ConfiguredMcp = z.infer<typeof ConfiguredMcp>;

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

/** Identifies the specific reset shown for confirmation, without exposing a redeemable provider id. */
export const ResetCard = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: Timestamp.nullable(),
});
export type ResetCard = z.infer<typeof ResetCard>;
export const ResetOutcome = z.enum(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]);
export type ResetOutcome = z.infer<typeof ResetOutcome>;

export const RESET_EXPIRING_MS = 48 * 60 * 60_000;

/** Only current Codex windows can benefit from a reset. */
export function currentResetWindows(windows: readonly QuotaWindow[], now: number) {
  return windows.filter((w) => w.id.startsWith("codex:") && (w.resetsAt === null || w.resetsAt > now));
}

/** Manual redemption only. Codex decides the actual outcome, even after a fresh eligibility check. */
export function resetEligibility(card: ResetCard, windows: readonly QuotaWindow[], now: number) {
  if (card.expiresAt !== null && card.expiresAt <= now) return "expired";
  const expiring = card.expiresAt !== null && card.expiresAt - now <= RESET_EXPIRING_MS;
  const current = currentResetWindows(windows, now);
  if (!current.length) return "unavailable";
  if (current.some((w) => w.usedPercent > (expiring ? 0 : 20))) return "eligible";
  return expiring ? "full" : "insufficient";
}

export const Quota = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    plan: z.string().nullable(),
    windows: z.array(QuotaWindow),
    /** Missing on sparse notifications and when unsupported. Count may exceed the detail rows returned. */
    resetCredits: z.object({ availableCount: z.int().nonnegative(), next: ResetCard.nullable() }).optional(),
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
  /** Modes the adapter can actually enforce. An empty list authorizes no turn. */
  permissionModes: z.array(PermissionMode),
  /** When a looser permission mode change takes effect during a running turn; omitted when unknown. */
  permissionActivation: z.enum(["immediate", "next_turn"]).optional(),
  /** Writable scope enforced for restricted execution modes (`ask`/`auto`/`review`); omitted when unknown. */
  writableScope: z.enum(["workspace", "provider_policy"]).optional(),
  /** Set by the registry only when the adapter can safely run a tool-free one-off completion. */
  titleGeneration: z.boolean().optional(),
  contextBreakdown: z.boolean(),
  promptSuggestions: z.boolean(),
  /** Reserved for existing wire readers. All providers report false. */
  ultracode: z.boolean(),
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

export const RuntimeProgress = z.object({
  phase: z.enum(["check", "download", "extract", "verify", "switch", "login", "refresh"]),
  bytes: z.number().optional(),
  total: z.number().optional(),
});
export type RuntimeProgress = z.infer<typeof RuntimeProgress>;
const RuntimeSource = z.enum(["managed", "system", "custom"]);
export const ProviderRuntimeSnapshot = z.object({
  mode: RuntimeSource,
  source: RuntimeSource.nullable(),
  managedSupported: z.boolean(),
  /** Bound to the last local detection, independent of the upstream version cache. */
  updateCommand: z.string().nullable(),
  /** Absent unless the detected external installation supports in-place updates. */
  externalUpdate: z.object({ mode: z.enum(["direct", "checkAndUpdate"]), targetId: z.string().length(64) }).optional(),
  loginSupported: z.boolean(),
  managedVersion: z.string().nullable(),
  previousVersion: z.string().nullable(),
  executable: z.string().nullable(),
  customNames: z.array(z.string()),
  progress: RuntimeProgress.nullable(),
});
export type ProviderRuntimeSnapshot = z.infer<typeof ProviderRuntimeSnapshot>;

export const ProviderUpdateErrorCode = z.enum(["unsupported_platform", "invalid_version_format"]);
export type ProviderUpdateErrorCode = z.infer<typeof ProviderUpdateErrorCode>;

export const StructuredTextParams = z.record(z.string(), z.union([z.string(), z.number()]));
export type StructuredTextParams = z.infer<typeof StructuredTextParams>;

/** Result of checking upstream release channels and runtime ownership for a provider CLI. */
export const ProviderUpdateInfo = z.object({
  latestVersion: z.string().nullable(),
  hasUpdate: z.boolean(),
  canUpdate: z.boolean(),
  checkedAt: Timestamp,
  /** Last confirmed release is still pending, but the post-update query failed. */
  recheckError: z.string().optional(),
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
  /** Version drift permits work on the existing binding. Account/source changes allow only its completion. */
  pendingSwitch: z
    .discriminatedUnion("reason", [
      z.object({ reason: z.literal("version"), detectedVersion: z.string().min(1) }),
      z.object({ reason: z.literal("account") }),
      z.object({ reason: z.literal("source") }),
    ])
    .optional(),
  runtime: ProviderRuntimeSnapshot.optional(),
  /** Human-readable provider name shown across the UI (e.g. `"Codex"`, `"Antigravity"`). */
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
  /** Omitted if the provider has no configuration listing. Null until discovery returns a result. */
  configuredMcp: ConfiguredMcp.nullable().optional(),
  discoveryError: z.string().nullable(),
  quota: Quota.nullable(),
  /** Static capability flags the client adapts to (steering, context breakdown, prompt suggestions…). */
  capabilities: ProviderCapabilities,
  updatedAt: Timestamp,
});
export type ProviderSnapshot = z.infer<typeof ProviderSnapshot>;

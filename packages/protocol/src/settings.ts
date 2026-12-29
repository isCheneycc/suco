import { z } from "zod";
import { SpeedPreferences } from "./speed.ts";
import { EffortOverrides, EffortOverridesPatch, parseEffortOverrideKey } from "./effort.ts";
import { Id } from "./ids.ts";
import { Effort, ModelSelection, PermissionMode, ProviderId } from "./providers.ts";

// Settings (general, permissions, data in v0.1). Kept by the Host, which applies some of them itself
// (delegation permissions, retention); the client applies the rest. Every field has a default, so settings saved
// by an older version still read.

/** Supported UI locales passed to Host operations that generate localized defaults or documents. */
export const UiLocale = z.enum(["zh-CN", "en"]);
export type UiLocale = z.infer<typeof UiLocale>;

/** What the app shows when it starts: a new conversation, or the one open when it was last used. */
export const LaunchView = z.enum(["home", "last"]);
/** The key that sends a message; the other one inserts a line break. */
export const SendKey = z.enum(["enter", "mod+enter"]);
/** How long a conversation idle that long stays out of the archive; `forever`: never archived by age. */
export const Retention = z.enum(["30", "90", "forever"]);
/** Where "open file" opens it: the app macOS opens the file type with, or an editor's URL scheme. */
export const Editor = z.enum(["system", "vscode", "cursor", "zed"]);
export type Editor = z.infer<typeof Editor>;
/** The permission mode a delegated child gets: the requester's, or always ask (or stricter). */
export const DelegationPermission = z.enum(["inherit", "ask"]);
/** Which model writes conversation titles: `null` uses the fixed default lightweight model, `"off"` disables it, or a user-picked model. */
export const TitleModel = z.union([z.null(), z.literal("off"), ModelSelection]);
export type TitleModel = z.infer<typeof TitleModel>;

/** Persisted `Settings.titleModel`: accepts legacy `"auto"` from v19 databases and normalizes it to `null`. */
const StoredTitleModel = z
  .union([TitleModel, z.literal("auto")])
  .transform((value): TitleModel => (value === "auto" ? null : value));

/** Local executable only. A path is passed to the process supervisor as one filename, never a shell command. */
const AntigravityCliPath = z
  .string()
  .max(4096)
  .regex(/^\/(?:[^/\p{Cc}]+\/)*(?:agy|antigravity)$/u);

export const RuntimePath = z
  .string()
  .max(4096)
  .regex(/^\/(?:[^/\p{Cc}]+\/)*[^/\p{Cc}]+$/u);
export const ProviderRuntimePreference = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("managed") }),
  z.strictObject({ mode: z.literal("system") }),
  z.strictObject({ mode: z.literal("custom"), path: RuntimePath }),
]);
export type ProviderRuntimePreference = z.infer<typeof ProviderRuntimePreference>;
const ProviderRuntimes = z.record(ProviderId, ProviderRuntimePreference);
// Only persisted preferences (including the append-only event log) may contain the former PATH alias.
const StoredRuntimePreference = z.union([
  ProviderRuntimePreference,
  z.strictObject({ mode: z.literal("auto") }).transform(() => ({ mode: "system" as const })),
]);
const ProviderPermissionModes = z.record(ProviderId, PermissionMode.nullable());

export const Settings = z.object({
  launchView: LaunchView.default("home"),
  /** `null`: the default model of the first ready provider. */
  defaultModel: ModelSelection.nullable().default(null),
  /** Where a new conversation runs; `null`: no project (Suco's scratch folder). */
  defaultProjectId: Id.nullable().default(null),
  sendKey: SendKey.default("enter"),
  promptSuggestions: z.boolean().default(true),
  /** Closing the window keeps Suco in the menu bar, with its conversations running; off, it quits. */
  stayInMenuBar: z.boolean().default(true),
  defaultPermissionMode: PermissionMode.default("ask"),
  /** A provider's own default mode for new conversations, over `defaultPermissionMode`; `null`: that one. */
  providerPermissionModes: ProviderPermissionModes.default({}),
  delegationPermission: DelegationPermission.default("inherit"),
  retention: Retention.default("forever"),
  editor: Editor.default("system"),
  /** The first-launch guide was finished or skipped. */
  onboarded: z.boolean().default(false),
  /** Providers disabled by the user in Settings › 提供方; their CLIs are not started and models are hidden. */
  disabledProviders: z.array(ProviderId).default([]),
  providerRuntimes: ProviderRuntimes.default({}),
  /** How conversation titles are generated after the first turn: `null` (fixed default lightweight model), `"off"`, or an explicit `ModelSelection`. */
  titleModel: StoredTitleModel.default(null),
  /** User-configured default reasoning effort overrides, keyed by `provider` or `provider/model`. */
  effortOverrides: EffortOverrides.default({}),
  speedPreferences: SpeedPreferences.default({}),
});
export type Settings = z.infer<typeof Settings>;

/** Historical settings and missing rows must never pick up a more permissive new-install default. */
export const DEFAULT_SETTINGS: Settings = Settings.parse({});
export const FRESH_ENVIRONMENT_SETTINGS: Settings = Settings.parse({ defaultPermissionMode: "full" });

/** Schema version written to persisted Host settings rows (`settings.value`). Unversioned valid rows remain readable. */
export const SETTINGS_SCHEMA_VERSION = 1;

/** Built-in provider ids used as the conservative fallback set when `disabledProviders` or `providerPermissionModes` is malformed. */
export const DEFAULT_KNOWN_PROVIDERS: readonly ProviderId[] = ["codex", "antigravity", "grok"];

export type SettingsFieldName = keyof Settings;

export type StoredSettingsInspection =
  | {
      status: "missing";
      settings: Settings;
      raw: null;
      schemaVersion: null;
      invalidFields: readonly SettingsFieldName[];
      invalidProviderModes: readonly ProviderId[];
    }
  | {
      status: "ok" | "partial";
      settings: Settings;
      raw: Readonly<Record<string, unknown>>;
      schemaVersion: number | null;
      invalidFields: readonly SettingsFieldName[];
      invalidProviderModes: readonly ProviderId[];
    }
  | {
      status: "corrupt";
      settings: Settings;
      error: string;
      cause?: unknown;
    }
  | {
      status: "unsupported_version";
      schemaVersion: number;
      settings: Settings;
      error: string;
    };

/**
 * Most conservative settings applied when the persisted `settings` row is wholly unreadable or from a newer version,
 * so the Host can still boot safely for diagnostics and explicit `data.clear` without enabling providers or widening permissions.
 */
export function failSafeSettings(knownProviders: readonly ProviderId[] = DEFAULT_KNOWN_PROVIDERS): Settings {
  const known = [...new Set(knownProviders)];
  return {
    ...DEFAULT_SETTINGS,
    defaultPermissionMode: "plan",
    providerPermissionModes: Object.fromEntries(known.map((provider) => [provider, "plan" as const])),
    delegationPermission: "ask",
    retention: "forever",
    titleModel: "off",
    promptSuggestions: false,
    disabledProviders: [...known],
    effortOverrides: {},
    speedPreferences: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parses a persisted Host settings row with field-level isolation and conservative security fallbacks.
 * Distinguishes `missing`, `ok`, `partial` (field-level invalid values), `corrupt` (unreadable JSON / non-object /
 * invalid `schemaVersion`), and `unsupported_version` (`schemaVersion > SETTINGS_SCHEMA_VERSION`).
 */
export function parseStoredSettings(
  rawText: string | null,
  knownProviders: readonly ProviderId[] = DEFAULT_KNOWN_PROVIDERS,
): StoredSettingsInspection {
  if (rawText === null) {
    return {
      status: "missing",
      settings: {
        ...DEFAULT_SETTINGS,
        providerPermissionModes: { ...DEFAULT_SETTINGS.providerPermissionModes },
        disabledProviders: [...DEFAULT_SETTINGS.disabledProviders],
        effortOverrides: { ...DEFAULT_SETTINGS.effortOverrides },
        speedPreferences: {},
      },
      raw: null,
      schemaVersion: null,
      invalidFields: [],
      invalidProviderModes: [],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (cause) {
    return {
      status: "corrupt",
      settings: failSafeSettings(knownProviders),
      error: `invalid settings JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    };
  }

  if (!isPlainObject(parsedJson)) {
    return {
      status: "corrupt",
      settings: failSafeSettings(knownProviders),
      error: "stored settings must be a JSON object",
    };
  }

  let schemaVersion: number | null = null;
  if (Object.hasOwn(parsedJson, "schemaVersion")) {
    const version = parsedJson.schemaVersion;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
      return {
        status: "corrupt",
        settings: failSafeSettings(knownProviders),
        error: `invalid settings schemaVersion: ${JSON.stringify(version)}`,
      };
    }
    if (version > SETTINGS_SCHEMA_VERSION) {
      return {
        status: "unsupported_version",
        schemaVersion: version,
        settings: failSafeSettings(knownProviders),
        error: `unsupported settings schemaVersion ${version} (supported: ${SETTINGS_SCHEMA_VERSION})`,
      };
    }
    schemaVersion = version;
  }

  const known = [...new Set(knownProviders)];
  const invalidFields: SettingsFieldName[] = [];
  const invalidProviderModes: ProviderId[] = [];

  const readField = <K extends SettingsFieldName>(
    key: K,
    schema: z.ZodType<Settings[K]>,
    missingDefault: Settings[K],
    invalidFallback: Settings[K],
  ): Settings[K] => {
    if (!Object.hasOwn(parsedJson, key)) return missingDefault;
    const result = schema.safeParse(parsedJson[key]);
    if (result.success) return result.data;
    invalidFields.push(key);
    return invalidFallback;
  };

  const launchView = readField("launchView", LaunchView, DEFAULT_SETTINGS.launchView, DEFAULT_SETTINGS.launchView);
  const defaultModel = readField(
    "defaultModel",
    ModelSelection.nullable(),
    DEFAULT_SETTINGS.defaultModel,
    DEFAULT_SETTINGS.defaultModel,
  );
  const defaultProjectId = readField(
    "defaultProjectId",
    Id.nullable(),
    DEFAULT_SETTINGS.defaultProjectId,
    DEFAULT_SETTINGS.defaultProjectId,
  );
  const sendKey = readField("sendKey", SendKey, DEFAULT_SETTINGS.sendKey, DEFAULT_SETTINGS.sendKey);
  const stayInMenuBar = readField(
    "stayInMenuBar",
    z.boolean(),
    DEFAULT_SETTINGS.stayInMenuBar,
    DEFAULT_SETTINGS.stayInMenuBar,
  );
  // Conservative security fallbacks when present but invalid: never widen permissions, retention, or auto-execution.
  const defaultPermissionMode = readField(
    "defaultPermissionMode",
    PermissionMode,
    DEFAULT_SETTINGS.defaultPermissionMode,
    "plan",
  );
  const delegationPermission = readField(
    "delegationPermission",
    DelegationPermission,
    DEFAULT_SETTINGS.delegationPermission,
    "ask",
  );
  const retention = readField("retention", Retention, DEFAULT_SETTINGS.retention, "forever");
  const editor = readField("editor", Editor, DEFAULT_SETTINGS.editor, DEFAULT_SETTINGS.editor);
  const onboarded = readField("onboarded", z.boolean(), DEFAULT_SETTINGS.onboarded, DEFAULT_SETTINGS.onboarded);
  const providerRuntimes: Settings["providerRuntimes"] = {};
  if (isPlainObject(parsedJson.providerRuntimes)) {
    for (const [key, value] of Object.entries(parsedJson.providerRuntimes)) {
      const pref = StoredRuntimePreference.safeParse(value);
      if (ProviderId.safeParse(key).success && pref.success) providerRuntimes[key] = pref.data;
      else if (!invalidFields.includes("providerRuntimes")) invalidFields.push("providerRuntimes");
    }
  } else if (parsedJson.providerRuntimes !== undefined) invalidFields.push("providerRuntimes");
  if (!providerRuntimes.antigravity && parsedJson.antigravityCliPath != null) {
    const old = AntigravityCliPath.safeParse(parsedJson.antigravityCliPath);
    if (old.success) providerRuntimes.antigravity = { mode: "custom", path: old.data };
    else if (!invalidFields.includes("providerRuntimes")) invalidFields.push("providerRuntimes");
  }
  const titleModel = readField("titleModel", StoredTitleModel, DEFAULT_SETTINGS.titleModel, "off");

  let providerPermissionModes: Settings["providerPermissionModes"] = {};
  if (Object.hasOwn(parsedJson, "providerPermissionModes")) {
    const rawModes = parsedJson.providerPermissionModes;
    if (!isPlainObject(rawModes)) {
      invalidFields.push("providerPermissionModes");
      providerPermissionModes = Object.fromEntries(known.map((provider) => [provider, "plan" as const]));
    } else {
      let hasInvalidKey = false;
      for (const [rawKey, rawMode] of Object.entries(rawModes)) {
        const parsedKey = ProviderId.safeParse(rawKey);
        if (!parsedKey.success) {
          hasInvalidKey = true;
          continue;
        }
        const parsedMode = PermissionMode.nullable().safeParse(rawMode);
        if (parsedMode.success) {
          providerPermissionModes[parsedKey.data] = parsedMode.data;
        } else {
          providerPermissionModes[parsedKey.data] = "plan";
          invalidProviderModes.push(parsedKey.data);
        }
      }
      if (hasInvalidKey) invalidFields.push("providerPermissionModes");
    }
  }

  let disabledProviders: ProviderId[] = [];
  if (Object.hasOwn(parsedJson, "disabledProviders")) {
    const rawDisabled = parsedJson.disabledProviders;
    if (!Array.isArray(rawDisabled)) {
      invalidFields.push("disabledProviders");
      disabledProviders = [...known];
    } else {
      const validIds: ProviderId[] = [];
      let hasInvalidItem = false;
      for (const item of rawDisabled) {
        const parsedItem = ProviderId.safeParse(item);
        if (parsedItem.success) validIds.push(parsedItem.data);
        else hasInvalidItem = true;
      }
      if (hasInvalidItem) {
        invalidFields.push("disabledProviders");
        disabledProviders = [...new Set([...validIds, ...known])];
      } else {
        disabledProviders = [...new Set(validIds)];
      }
    }
  }

  let effortOverrides: Settings["effortOverrides"] = {};
  if (Object.hasOwn(parsedJson, "effortOverrides")) {
    const rawOverrides = parsedJson.effortOverrides;
    if (!isPlainObject(rawOverrides)) {
      invalidFields.push("effortOverrides");
    } else {
      let hasInvalidEntry = false;
      for (const [rawKey, rawEffort] of Object.entries(rawOverrides)) {
        const parsedKey = parseEffortOverrideKey(rawKey);
        const parsedEffort = Effort.safeParse(rawEffort);
        if (parsedKey !== null && parsedEffort.success) {
          effortOverrides[rawKey] = parsedEffort.data;
        } else {
          hasInvalidEntry = true;
        }
      }
      if (hasInvalidEntry) invalidFields.push("effortOverrides");
    }
  }

  const settings: Settings = {
    launchView,
    defaultModel,
    defaultProjectId,
    sendKey,
    promptSuggestions: readField("promptSuggestions", z.boolean(), DEFAULT_SETTINGS.promptSuggestions, false),
    stayInMenuBar,
    defaultPermissionMode,
    providerPermissionModes,
    delegationPermission,
    retention,
    editor,
    onboarded,
    disabledProviders,
    providerRuntimes,
    titleModel,
    effortOverrides,
    speedPreferences: readField("speedPreferences", SpeedPreferences, {}, {}),
  };

  return {
    status: invalidFields.length > 0 || invalidProviderModes.length > 0 ? "partial" : "ok",
    settings,
    raw: parsedJson,
    schemaVersion,
    invalidFields,
    invalidProviderModes,
  };
}

/**
 * What `settings.update` changes; fields left out stay. No defaults here (`partial()` of `Settings` would fill
 * every missing field with its default and reset it).
 */
export const SettingsPatch = z
  .object({
    launchView: LaunchView,
    defaultModel: ModelSelection.nullable(),
    defaultProjectId: Id.nullable(),
    sendKey: SendKey,
    promptSuggestions: z.boolean(),
    stayInMenuBar: z.boolean(),
    defaultPermissionMode: PermissionMode,
    /** By provider; one left out stays (two quick changes of different providers both hold). */
    providerPermissionModes: ProviderPermissionModes,
    delegationPermission: DelegationPermission,
    retention: Retention,
    editor: Editor,
    onboarded: z.boolean(),
    disabledProviders: z.array(ProviderId),
    providerRuntimes: ProviderRuntimes,
    titleModel: TitleModel,
    /** By `provider` or `provider/model`; `null` removes the override, omitted keys stay. */
    effortOverrides: EffortOverridesPatch,
    speedPreferences: SpeedPreferences,
  })
  .partial();
export type SettingsPatch = z.infer<typeof SettingsPatch>;

const StoredProviderRuntimes = z.record(ProviderId, StoredRuntimePreference);
export const SettingsChangedPayload = z.object({
  settings: Settings.extend({ providerRuntimes: StoredProviderRuntimes.default({}) }),
  patch: SettingsPatch.extend({ providerRuntimes: StoredProviderRuntimes.optional() }).optional(),
});

import { z } from "zod";
import { Id } from "./ids.ts";
import { ModelSelection, PermissionMode, ProviderId } from "./providers.ts";

// Settings (general, permissions, data in v0.1). Kept by the Host, which applies some of them itself
// (delegation permissions, retention); the client applies the rest. Every field has a default, so settings saved
// by an older version still read.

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

const ProviderPermissionModes = z.record(ProviderId, PermissionMode.nullable());

export const Settings = z.object({
  launchView: LaunchView.default("home"),
  /** `null`: the default model of the first ready provider. */
  defaultModel: ModelSelection.nullable().default(null),
  /** Where a new conversation runs; `null`: no project (Suco's scratch folder). */
  defaultProjectId: Id.nullable().default(null),
  sendKey: SendKey.default("enter"),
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
  /** How conversation titles are generated after the first turn: `null` (fixed default lightweight model), `"off"`, or an explicit `ModelSelection`. */
  titleModel: StoredTitleModel.default(null),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = Settings.parse({});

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
    stayInMenuBar: z.boolean(),
    defaultPermissionMode: PermissionMode,
    /** By provider; one left out stays (two quick changes of different providers both hold). */
    providerPermissionModes: ProviderPermissionModes,
    delegationPermission: DelegationPermission,
    retention: Retention,
    editor: Editor,
    onboarded: z.boolean(),
    disabledProviders: z.array(ProviderId),
    titleModel: TitleModel,
  })
  .partial();
export type SettingsPatch = z.infer<typeof SettingsPatch>;

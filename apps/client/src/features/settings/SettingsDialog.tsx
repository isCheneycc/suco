// Settings. A dialog over the window: its title bar, the sections on the left (with icons), the
// chosen one's settings on the right as rows (a label, what it does under it, the control at the right), in groups
// with a heading where a section has more than one.
import { settingUpAntigravity } from "./antigravitySetup.ts";
import { AntigravityCliSettings } from "./AntigravityCliSettings.tsx";
import { dismissOnNewModal, ModalMark } from "../../platform/modals.ts";
import {
  cleanup,
  Clipboard,
  colorScheme,
  effect,
  keymap,
  Scroll,
  signal,
  type Signal,
  Text,
  untracked,
  View,
  windowSize,
  type JSX,
  type ViewRef,
} from "nsh";
import { Button as BaseButton, Dialog, Input, Select } from "nsh/base";
import { Application } from "nsh/desktop";
import {
  effortOverrideKey,
  PROTOCOL_VERSION,
  type Editor,
  type Effort,
  type ModelInfo,
  type ModelSelection,
  type PermissionMode,
  type ProviderId,
  type ProviderSnapshot,
} from "@suco/protocol";
import { Folders } from "suco-native";
import {
  Button,
  Chevron,
  Choice,
  DotMatrix,
  Icon,
  IconButton,
  type IconName,
  ProviderIcon,
  Toggle,
  TooltipText,
} from "../../components/index.ts";
import { POPUP_FADE_ENDING, POPUP_FADE_STARTING, POPUP_MOTION, PRESS } from "../../components/motion.ts";
import { editorName, openWithSystem } from "../../platform/editor.ts";
import { codeFamily, uiEmphasis, uiFont, uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import {
  notificationPermission,
  notificationPrefs,
  refreshNotificationPermission,
  requestNotificationPermission,
  setNotificationPrefs,
} from "../../platform/notifications.ts";
import { recordingShortcut, setShortcuts, shortcuts, summonState } from "../../platform/shortcuts.ts";
import { LANGUAGE_FIXED_LABELS, type LanguagePreference } from "../../stores/locale.ts";
import {
  checkForUpdatesNow,
  devPreviewRunningTurns,
  devProviderUpdatePreviewMode,
  type DevProviderUpdatePreviewMode,
  devUpdatePreviewMode,
  type DevUpdatePreviewMode,
  isDevUpdatePreviewAllowed,
  setDevProviderUpdatePreview,
  setDevUpdatePreview,
  updateActions,
  updates,
  updatesConfigured,
} from "../../platform/updates.ts";
import { APP_BUILD, APP_ENVIRONMENT, APP_VERSION, NSH_RUNTIME_VERSION } from "../../platform/version.ts";
import { aboutProductTitle, formatDiagnosticVersionInfo } from "../../stores/version.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { resolveHostCommand } from "../../services/hostCommand.ts";
import { orchestration, providers } from "../../stores/host.ts";
import type { NotificationPrefs } from "../../stores/notifications.ts";
import {
  type Bindings,
  clearBinding,
  DEFAULT_BINDINGS,
  FIXED_SHORTCUTS,
  isDefaultBinding,
  isDefaultBindings,
  rebind,
  recordKey,
  resetBinding,
  type ShortcutDef,
  SHORTCUTS,
} from "../../stores/shortcuts.ts";
import {
  commitCustomThemeDraft,
  createCustomThemeDraft,
  createLaunchAtLoginController,
  type CustomThemeDraftState,
  editCustomThemeDraft,
  failCustomThemeDraft,
  formatShortcutNotice,
  type LaunchAtLoginState,
  resetCustomThemeDraft,
  resolveCustomThemeProblem,
  type ShortcutNotice,
  shortcutNoticeReplaceKey,
  syncCustomThemeDraft,
} from "../../stores/settingsDraft.ts";
import { ACCENTS, CUSTOM_THEME_EXAMPLE, extractThemeTypography } from "../../stores/theme.ts";
import { showToast } from "../../stores/toast.ts";
import { textChoices, type TextRole, type TextStyle } from "../../stores/typography.ts";
import {
  accent,
  AccentApplyError,
  accentCustomized,
  appearance,
  appearanceCustomized,
  applyCustomTheme,
  composerSource,
  conversationWidthChoice,
  customTheme,
  ensureThemeFile,
  fontAntialiased,
  languageChoice,
  readThemeFile,
  resetAccent,
  resetAppearancePreference,
  resetCustomTheme,
  resetTypography,
  rowDensity,
  savedThemeError,
  setAccent,
  setAppearance,
  setComposerSource,
  setConversationWidth,
  setFontAntialiased,
  setLanguage,
  setSidebarDensity,
  setTextStyle,
  sidebarDensityChoice,
  themeFilePath,
  typography,
  typographyCustomized,
  typographyOverrides,
  uiStorageError,
} from "../../stores/ui.ts";
import { defaultModel } from "../session/actions.ts";
import {
  EFFORT_LABELS,
  ModelPicker,
  PERMISSION_HINTS,
  PERMISSION_LABELS,
  PERMISSION_ORDER,
} from "../session/Pickers.tsx";
import {
  clearProviderOverridesPatch,
  describeModelInheritedDefault,
  modelOverridesForProvider,
  orphanOverrideProviders,
  savedEffortSummary,
  providerSupportedEfforts,
  unlistedModelOverrides,
} from "../../stores/effortOverrides.ts";
import {
  applyDisabledProviderOverrides,
  enabledProviders,
  formatProviderUpdateError,
  isProviderDisabled,
  isProviderUpToDate,
  providerCurrentVersion,
  providerDisplayName,
  providerInlineUpdateAction,
  providerNativeModeLabel,
  providerPermissionOverride,
} from "../../stores/providerMeta.ts";
import {
  isExplicitTitleModel,
  isTitleGenerationEnabled,
  resolveDisplayedTitleModel,
  resolveTitleModelAvailability,
  resolveTitleModelOnEnable,
  sanitizeTitleModelSelection,
  titleModelDisabledHint,
} from "../../stores/titleModel.ts";
import {
  clearEnvironment,
  exportAll,
  replayOnboarding,
  type SettingsSection,
  settingsSection,
  updateSettings,
} from "./actions.ts";

const SECTIONS: readonly { id: SettingsSection; label: () => string; icon: IconName }[] = [
  { id: "general", label: () => t("settings.sections.general"), icon: "gear" },
  { id: "appearance", label: () => t("settings.sections.appearance"), icon: "palette" },
  { id: "conversation", label: () => t("settings.sections.conversation"), icon: "chat" },
  { id: "providers", label: () => t("settings.sections.providers"), icon: "terminal" },
  { id: "shortcuts", label: () => t("settings.sections.shortcuts"), icon: "keyboard" },
  { id: "permissions", label: () => t("settings.sections.permissions"), icon: "lock" },
  { id: "notifications", label: () => t("settings.sections.notifications"), icon: "bell" },
  { id: "data", label: () => t("settings.sections.data"), icon: "shield" },
  { id: "about", label: () => t("settings.sections.about"), icon: "info" },
];

const settings = () => orchestration().settings;

const launchAtLoginState = signal<LaunchAtLoginState>({ kind: "loading" });
const launchAtLoginError = (s: LaunchAtLoginState): string | null =>
  s.kind === "failed" ? s.error : s.kind === "known" ? s.refreshError : null;
const launchAtLogin = createLaunchAtLoginController({
  get: () => Application.launchAtLogin(),
  set: (checked) => Application.setLaunchAtLogin(checked),
  onChange: (state) => launchAtLoginState.set(state),
  onError: (error) =>
    showToast(
      t("settings.general.launchAtLoginFailed", {
        error: error instanceof Error ? error.message : String(error),
      }),
      { tone: "error" },
    ),
});

const EDITORS: readonly Editor[] = ["system", "vscode", "cursor", "zed"];

// Below this width the two font choices no longer fit beside a readable label and hint.
const narrowSettings = () => windowSize().width < 820;

export function SettingsDialog() {
  return (
    <If when={settingsSection()}>
      {(section) => {
        const rememberedTitleModel: { current: ModelSelection | null } = { current: null };
        const themeDraft = signal<CustomThemeDraftState>(createCustomThemeDraft(untracked(customTheme).text));
        const themeReloadSeq = { current: 0 };
        const shortcutNotice = signal<ShortcutNotice | null>(null);
        const providerCheckError = signal<unknown>(null);
        const providerUpdateErrors = signal<ReadonlyMap<ProviderId, unknown>>(new Map());
        const providersChecking = signal(false);
        const providersRefreshing = signal<ReadonlySet<ProviderId>>(new Set());
        const savingPath = signal(false);
        const providersUpdating = signal<ReadonlySet<ProviderId>>(new Set());
        const dialogAlive = { current: true };
        cleanup(() => {
          dialogAlive.current = false;
          themeReloadSeq.current++;
        });
        let seenGeneral = untracked(section) === "general";
        void launchAtLogin.refresh();
        effect(() => {
          const isGeneral = section() === "general";
          if (isGeneral && !seenGeneral) void launchAtLogin.refresh();
          seenGeneral = isGeneral;
        });
        effect(() => {
          const savedText = customTheme().text;
          const current = untracked(themeDraft);
          const next = syncCustomThemeDraft(current, savedText);
          if (next !== current) themeDraft.set(next);
        });
        return (
          <>
            <ModalMark onClose={() => settingsSection.set(null)} />
            <Dialog
              animation="fade"
              accessibilityLabel={t("settings.title")}
              onOpenChange={({ open }) => {
                if (!open) settingsSection.set(null);
              }}
              backdropClass="bg-black/30"
              class={`h-[640px] max-h-[92%] w-[860px] max-w-[94%] my-auto self-center overflow-hidden rounded-2xl border border-border bg-background shadow-lg ${uiFont()}`}
            >
              <View class="h-12 flex-row items-center justify-between border-b border-border pl-5 pr-3">
                <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 600)} text-foreground`}>
                  {t("settings.title")}
                </Text>
                <IconButton
                  icon="close"
                  size="sm"
                  label={t("settings.closeLabel")}
                  onPress={() => settingsSection.set(null)}
                />
              </View>
              <View class="flex-1 flex-row">
                <Scroll
                  class={`${narrowSettings() ? "w-48" : "w-52"} shrink-0 border-r border-border`}
                  contentClass={narrowSettings() ? "px-2" : "px-2.5"}
                  contentStyle={{ paddingVertical: 12 - rowDensity("list").inset }}
                  role="tablist"
                >
                  <Each of={SECTIONS}>
                    {(s) => (
                      <BaseButton
                        accessibilityLabel={s().label()}
                        role="tab"
                        selected={section() === s().id}
                        onPress={() => settingsSection.set(s().id)}
                        style={rowDensity("list").style}
                        class={`group flex-row items-center rounded-lg hover:bg-accent selected:bg-accent ${narrowSettings() ? "gap-2 px-2" : "gap-2.5 px-2.5"}`}
                      >
                        <Icon
                          name={s().icon}
                          class="text-muted-foreground group-hover:text-foreground group-selected:text-foreground"
                        />
                        <Text
                          class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-muted-foreground group-hover:text-foreground group-selected:text-foreground group-selected:${uiEmphasis()}`}
                        >
                          {s().label()}
                        </Text>
                      </BaseButton>
                    )}
                  </Each>
                </Scroll>
                <Scroll class="min-w-0 flex-1" contentClass={`gap-7 ${narrowSettings() ? "px-3" : "px-7"} pb-8 pt-4`}>
                  <If when={section() === "general"}>
                    <General />
                  </If>
                  <If when={section() === "appearance"}>
                    <Appearance dialogAlive={dialogAlive} themeDraft={themeDraft} themeReloadSeq={themeReloadSeq} />
                  </If>
                  <If when={section() === "conversation"}>
                    <Conversation rememberedTitleModel={rememberedTitleModel} />
                  </If>
                  <If when={section() === "providers"}>
                    <Providers
                      dialogAlive={dialogAlive}
                      checking={providersChecking}
                      checkError={providerCheckError}
                      updating={providersUpdating}
                      refreshing={providersRefreshing}
                      savingPath={savingPath}
                      updateErrors={providerUpdateErrors}
                    />
                  </If>
                  <If when={section() === "shortcuts"}>
                    <Shortcuts notice={shortcutNotice} />
                  </If>
                  <If when={section() === "permissions"}>
                    <Permissions />
                  </If>
                  <If when={section() === "notifications"}>
                    <Notifications />
                  </If>
                  <If when={section() === "data"}>
                    <Data />
                  </If>
                  <If when={section() === "about"}>
                    <About />
                  </If>
                </Scroll>
              </View>
            </Dialog>
          </>
        );
      }}
    </If>
  );
}

/** Settings that go together: a heading (where the section has more than one group), rows with a line between. */
function Group(props: { title?: string; subtitle?: string; children: JSX.Element }) {
  return (
    <View>
      <If when={props.title}>
        {(title) => (
          <View class={props.subtitle ? "gap-0.5 pb-2" : "pb-1"}>
            <Text class={`${uiText("sm", 600)} text-foreground`}>{title()}</Text>
            <If when={props.subtitle}>
              {(sub) => <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{sub()}</Text>}
            </If>
          </View>
        )}
      </If>
      {/* Each row has a line above it; the first one's is cut off. */}
      <View class="overflow-hidden">
        <View class="-mt-px">{props.children}</View>
      </View>
    </View>
  );
}

/** A setting: its label, what it does (or what went wrong, `error`) under it, its control at the right. */
function Row(props: { label: string; hint?: string; mono?: boolean; error?: boolean; children?: JSX.Element }) {
  return (
    <View
      class={`min-h-14 border-t border-border py-3 ${narrowSettings() ? "items-start gap-2" : "flex-row items-center gap-6"}`}
    >
      <View class={`gap-1 ${narrowSettings() ? "self-stretch" : "min-w-0 flex-1"}`}>
        <Text class={`${uiText("sm")} text-foreground`}>{props.label}</Text>
        <If when={props.hint}>
          {(h) => (
            <Text
              class={`${uiText("xs", 400, 18)} ${props.error ? "text-destructive" : "text-muted-foreground"} ${props.mono ? "font-mono" : ""}`}
            >
              {h()}
            </Text>
          )}
        </If>
      </View>
      {props.children}
    </View>
  );
}

/** A failed save, said as such: the change is made, it will not be there next time. */
const unsaved = (error: unknown): void => {
  showToast(t("settings.unsaved", { error: error instanceof Error ? error.message : String(error) }), {
    tone: "error",
  });
};

/** A few choices as icons side by side, one chosen (the theme): each named for screen readers and in its tooltip. */
function IconSegmented<T extends string>(props: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon: IconName }[];
  onChange: (value: T) => void;
}) {
  return (
    <View class="flex-row rounded-lg bg-muted p-0.5" role="radiogroup" accessibilityLabel={props.label}>
      <Each of={props.options}>
        {(o) => (
          <BaseButton
            accessibilityLabel={o().label}
            role="radio"
            selected={props.value === o().value}
            onPress={() => props.onChange(o().value)}
            tooltip={<TooltipText text={o().label} />}
            class="group h-7 w-8 items-center justify-center rounded-md selected:bg-card selected:shadow-sm dark:selected:bg-[#3a3a3a]"
          >
            <Icon
              name={o().icon}
              size={16}
              class="text-muted-foreground group-hover:text-foreground group-selected:text-foreground"
            />
          </BaseButton>
        )}
      </Each>
    </View>
  );
}

/** A few choices side by side, one chosen. */
function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  allowReselect?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <View class="flex-row rounded-lg bg-muted p-0.5" role="radiogroup" accessibilityLabel={props.label}>
      <Each of={props.options}>
        {(o) => (
          <BaseButton
            accessibilityLabel={o().label}
            role="radio"
            selected={props.value === o().value}
            disabled={props.disabled}
            onPress={() => (props.allowReselect || props.value !== o().value) && props.onChange(o().value)}
            class={`min-h-7 justify-center rounded-md ${props.compact ? "items-center min-w-9 px-2" : "px-3"} selected:bg-card selected:shadow-sm dark:selected:bg-[#3a3a3a] disabled:opacity-50`}
          >
            <Text class={`${uiText(12)} ${props.value === o().value ? "text-foreground" : "text-muted-foreground"}`}>
              {o().label}
            </Text>
          </BaseButton>
        )}
      </Each>
    </View>
  );
}

const projects = () => [...orchestration().projects.values()].toSorted((a, b) => a.name.localeCompare(b.name));

const languageItems = () => [
  { value: "system", title: t("common.systemDefault") },
  { value: "zh-CN", title: LANGUAGE_FIXED_LABELS["zh-CN"] },
  { value: "en", title: LANGUAGE_FIXED_LABELS.en },
];

function General() {
  return (
    <>
      <If when={uiStorageError()}>
        {(error) => (
          <View selectable class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2">
            <Text class={`${uiText("xs", 400, 18)} text-destructive`}>
              {t("settings.storageReadError", { error: error() })}
            </Text>
          </View>
        )}
      </If>
      <Group>
        <Row label={t("settings.general.language")} hint={t("settings.general.languageHint")}>
          <Choice
            label={t("settings.general.language")}
            items={languageItems()}
            value={languageChoice()}
            onChange={(value) => void setLanguage(value as LanguagePreference).catch(unsaved)}
          />
        </Row>
        <Row label={t("settings.general.launchView")}>
          <Segmented
            label={t("settings.general.launchView")}
            value={settings().launchView}
            options={[
              { value: "home", label: t("settings.general.launchNewSession") },
              { value: "last", label: t("settings.general.launchLastSession") },
            ]}
            onChange={(launchView) => void updateSettings({ launchView })}
          />
        </Row>
        <Row label={t("settings.general.editor")}>
          <Choice
            label={t("settings.general.editor")}
            items={EDITORS.map((e) => ({ value: e, title: editorName(e) }))}
            value={settings().editor}
            onChange={(value) => void updateSettings({ editor: value as Editor })}
          />
        </Row>
      </Group>
      <Group title={t("settings.general.systemGroup")}>
        <Row
          label={t("settings.general.launchAtLogin")}
          hint={(() => {
            const err = launchAtLoginError(launchAtLoginState());
            return err !== null ? t("settings.notifications.readFailed", { error: err }) : undefined;
          })()}
          error={launchAtLoginError(launchAtLoginState()) !== null}
        >
          <If
            when={launchAtLoginState().kind !== "failed"}
            else={<Button label={t("common.retry")} onPress={() => void launchAtLogin.refresh()} />}
          >
            <View class="flex-row items-center gap-2">
              <If when={launchAtLoginError(launchAtLoginState()) !== null}>
                <Button size="sm" label={t("common.retry")} onPress={() => void launchAtLogin.refresh()} />
              </If>
              <Toggle
                label={t("settings.general.launchAtLogin")}
                checked={(() => {
                  const s = launchAtLoginState();
                  return s.kind === "known" && s.enabled;
                })()}
                disabled={launchAtLoginState().kind !== "known"}
                onChange={(checked) => void launchAtLogin.set(checked)}
              />
            </View>
          </If>
        </Row>
        <Row label={t("settings.general.stayInMenuBar")} hint={t("settings.general.stayInMenuBarHint")}>
          <Toggle
            label={t("settings.general.stayInMenuBar")}
            checked={settings().stayInMenuBar}
            onChange={(checked) => void updateSettings({ stayInMenuBar: checked })}
          />
        </Row>
      </Group>
    </>
  );
}

/** The text roles offered (settings › appearance › 字体): each one's label and what it covers. */
const TEXT_ROLES: readonly { role: TextRole; label: () => string; hint?: () => string }[] = [
  { role: "ui", label: () => t("settings.appearance.roleUi"), hint: () => t("settings.appearance.roleUiHint") },
  {
    role: "reply",
    label: () => t("settings.appearance.roleReply"),
    hint: () => t("settings.appearance.roleReplyHint"),
  },
  { role: "composer", label: () => t("settings.appearance.roleComposer") },
  { role: "code", label: () => t("settings.appearance.roleCode"), hint: () => t("settings.appearance.roleCodeHint") },
];

/** A role's size and weight, side by side; notes when `theme.json` overrides the size. */
function TextStyleControls(props: { role: TextRole; label: string }) {
  const selected = () => typographyOverrides()?.[props.role];
  const fileSize = () => {
    const o = extractThemeTypography(customTheme().theme);
    return o[`${props.role}Size`];
  };
  const change = (field: keyof TextStyle, value: string) =>
    setTextStyle(props.role, field, value === "default" ? null : Number(value)).catch(unsaved);
  return (
    <View class="max-w-full flex-row flex-wrap items-center gap-2">
      <If when={fileSize() !== null}>
        <Text class={`${uiText("xs")} text-muted-foreground`}>
          {t("settings.appearance.themeFileSize", { size: fileSize()! })}
        </Text>
      </If>
      <Choice
        label={t("settings.appearance.fontSizeLabel", { role: props.label })}
        class="min-w-36"
        items={textChoices(props.role, "size")}
        value={String(selected()?.size ?? "default")}
        onChange={(value) => void change("size", value)}
      />
      <Choice
        label={t("settings.appearance.fontWeightLabel", { role: props.label })}
        class="min-w-44"
        items={textChoices(props.role, "weight")}
        value={String(selected()?.weight ?? "default")}
        onChange={(value) => void change("weight", value)}
      />
    </View>
  );
}

/** Accent swatches, one chosen; distinguishes apply failure from save failure so retries work. */
function AccentSwatches() {
  return (
    <View class="flex-row gap-1.5" role="radiogroup" accessibilityLabel={t("settings.appearance.accent")}>
      <Each of={ACCENTS}>
        {(a) => (
          <BaseButton
            accessibilityLabel={a().label}
            role="radio"
            selected={accent() === a().id}
            onPress={() => {
              const result = setAccent(a().id);
              if (!result.ok) {
                showToast(t("settings.appearance.accentApplyFailed", { error: result.error }), { tone: "error" });
                return;
              }
              result.saved.catch(unsaved);
            }}
            class="size-7 items-center justify-center rounded-full border-2 border-transparent selected:border-foreground/50"
          >
            <View
              class="size-5 rounded-full"
              style={{ backgroundColor: colorScheme() === "dark" ? a().dark.color : a().light.color }}
            />
          </BaseButton>
        )}
      </Each>
    </View>
  );
}

function openThemeFile(): void {
  void ensureThemeFile()
    .then((path) => openWithSystem(path))
    .catch((err: unknown) =>
      showToast(
        t("settings.appearance.themeFileOpenFailed", { error: err instanceof Error ? err.message : String(err) }),
        { tone: "error" },
      ),
    );
}

/**
 * The theme variables JSON file (`${dataDir}/theme.json`, in place of custom CSS): supports colors,
 * `radius`, `font-ui`, `font-sans`, `font-mono`, and `font-size-{ui,reply,composer,code}`. Invalid entries keep the current theme.
 */
function CustomThemeEditor(props: {
  dialogAlive: { current: boolean };
  state: Signal<CustomThemeDraftState>;
  reloadSeq: { current: number };
}) {
  const filePath = themeFilePath();
  const draft = () => props.state().draft;
  const draftChanged = () => draft() !== customTheme().text;
  const apply = () => {
    props.reloadSeq.current++;
    const text = untracked(props.state).draft;
    const result = applyCustomTheme(text);
    if (!result.ok) {
      props.state.set(failCustomThemeDraft(untracked(props.state), result.detail));
      return;
    }
    props.state.set(commitCustomThemeDraft(text));
    result.saved.catch(unsaved);
  };
  const reset = () => {
    props.reloadSeq.current++;
    props.state.set(resetCustomThemeDraft());
    resetCustomTheme().catch(unsaved);
  };
  const reload = () => {
    const seq = ++props.reloadSeq.current;
    const beforeState = untracked(props.state);
    void readThemeFile().then((readResult) => {
      if (!props.dialogAlive.current || seq !== props.reloadSeq.current || untracked(props.state) !== beforeState) {
        return;
      }
      if (!readResult.ok) {
        props.state.set(failCustomThemeDraft(beforeState, readResult.detail));
        return;
      }
      const applied = applyCustomTheme(readResult.text, false);
      if (!applied.ok) {
        props.state.set(failCustomThemeDraft(beforeState, applied.detail));
        return;
      }
      props.state.set(commitCustomThemeDraft(readResult.text));
      showToast(t("settings.appearance.themeFileReloaded"));
    });
  };
  const problem = () => resolveCustomThemeProblem(props.state(), customTheme().text, savedThemeError());
  return (
    <View class="gap-2 border-t border-border py-3">
      <View class="gap-1">
        <Text class={`${uiText("sm")} text-foreground`}>{t("settings.appearance.themeFile")}</Text>
        <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{t("settings.appearance.themeFileHint")}</Text>
        <If when={filePath}>{(p) => <Text class={`line-clamp-1 font-mono ${uiText(11)} text-faint`}>{p()}</Text>}</If>
      </View>
      <Input
        accessibilityLabel={t("settings.appearance.themeJsonLabel")}
        placeholder={CUSTOM_THEME_EXAMPLE}
        value={draft()}
        multiline
        onChange={({ value }) => {
          const current = untracked(props.state);
          const next = editCustomThemeDraft(current, value, untracked(customTheme).text);
          if (next !== current) {
            props.reloadSeq.current++;
            props.state.set(next);
          }
        }}
        class="h-36 rounded-lg border border-input bg-card px-3 py-2 text-xs leading-[18px] text-foreground"
        style={{ fontFamily: codeFamily() }}
      />
      <If when={problem()}>{(p) => <Text class={`${uiText("xs", 400, 18)} text-destructive`}>{p()}</Text>}</If>
      <View class="flex-row flex-wrap gap-2">
        <Button label={t("common.apply")} variant="primary" disabled={!draftChanged()} onPress={apply} />
        <If when={filePath !== null}>
          <Button label={t("common.openFile")} onPress={openThemeFile} />
          <Button label={t("common.reload")} onPress={reload} />
        </If>
        <If when={customTheme().text !== "" || draft() !== ""}>
          <Button label={t("common.restoreDefault")} onPress={reset} />
        </If>
      </View>
    </View>
  );
}

function densityOrWidthSaveFailed(error: unknown) {
  showToast(t("settings.switchedUnsaved", { error: error instanceof Error ? error.message : String(error) }), {
    tone: "error",
  });
}

/** Theme, accent, conversation width, sidebar density and typography. */
function Appearance(props: {
  dialogAlive: { current: boolean };
  themeDraft: Signal<CustomThemeDraftState>;
  themeReloadSeq: { current: number };
}) {
  return (
    <>
      <Group>
        <Row label={t("settings.appearance.theme")}>
          <View class="max-w-full flex-row flex-wrap items-center gap-2">
            <IconSegmented
              label={t("settings.appearance.theme")}
              value={appearance()}
              options={[
                { value: "system", label: t("common.systemDefault"), icon: "laptop" },
                { value: "light", label: t("settings.appearance.themeLight"), icon: "sun" },
                { value: "dark", label: t("settings.appearance.themeDark"), icon: "moon" },
              ]}
              onChange={(value) =>
                setAppearance(value).catch((error: unknown) =>
                  showToast(
                    t("settings.appearance.appearanceSwitchedUnsaved", {
                      error: error instanceof Error ? error.message : String(error),
                    }),
                    { tone: "error" },
                  ),
                )
              }
            />
            <If when={appearanceCustomized()}>
              <Button
                label={t("common.restoreDefault")}
                onPress={() => void resetAppearancePreference().catch(unsaved)}
              />
            </If>
          </View>
        </Row>
        <Row label={t("settings.appearance.accent")}>
          <View class="max-w-full flex-row flex-wrap items-center gap-2">
            <AccentSwatches />
            <If when={accentCustomized()}>
              <Button
                label={t("common.restoreDefault")}
                onPress={() =>
                  void resetAccent().catch((error: unknown) => {
                    if (error instanceof AccentApplyError)
                      showToast(t("settings.appearance.accentApplyFailed", { error: error.message }), {
                        tone: "error",
                      });
                    else unsaved(error);
                  })
                }
              />
            </If>
          </View>
        </Row>
        <Row label={t("settings.appearance.conversationWidth")}>
          <Segmented
            label={t("settings.appearance.conversationWidth")}
            value={conversationWidthChoice()}
            options={[
              { value: "default", label: t("common.default") },
              { value: "medium", label: t("settings.appearance.widthMedium") },
              { value: "wide", label: t("settings.appearance.widthWide") },
              { value: "full", label: t("settings.appearance.widthFull") },
            ]}
            onChange={(value) => void setConversationWidth(value).catch(densityOrWidthSaveFailed)}
          />
        </Row>
        <Row label={t("settings.appearance.sidebarDensity")}>
          <Segmented
            label={t("settings.appearance.sidebarDensity")}
            value={sidebarDensityChoice()}
            options={[
              { value: "default", label: t("common.default") },
              { value: "compact", label: t("settings.appearance.densityCompact") },
            ]}
            onChange={(value) => void setSidebarDensity(value).catch(densityOrWidthSaveFailed)}
          />
        </Row>
      </Group>
      <Group title={t("settings.appearance.fontsGroup")}>
        <Each of={TEXT_ROLES}>
          {(r) => (
            <Row label={r().label()} hint={r().hint?.()}>
              <TextStyleControls role={r().role} label={r().label()} />
            </Row>
          )}
        </Each>
        <Row label={t("settings.appearance.fontAntialiased")} hint={t("settings.appearance.fontAntialiasedHint")}>
          <Toggle
            label={t("settings.appearance.fontAntialiased")}
            checked={fontAntialiased()}
            onChange={(value) =>
              void setFontAntialiased(value).catch((error: unknown) =>
                showToast(
                  t("settings.switchedUnsaved", { error: error instanceof Error ? error.message : String(error) }),
                  { tone: "error" },
                ),
              )
            }
          />
        </Row>
        <If when={typographyCustomized()}>
          <View class="flex-row border-t border-border py-3">
            <Button
              label={t("common.restoreDefault")}
              onPress={() =>
                void resetTypography().catch((error: unknown) =>
                  showToast(
                    t("settings.restoredUnsaved", { error: error instanceof Error ? error.message : String(error) }),
                    { tone: "error" },
                  ),
                )
              }
            />
          </View>
        </If>
      </Group>
      <Group title={t("settings.appearance.customThemeGroup")}>
        <CustomThemeEditor dialogAlive={props.dialogAlive} state={props.themeDraft} reloadSeq={props.themeReloadSeq} />
      </Group>
    </>
  );
}

function Conversation(props: { rememberedTitleModel: { current: ModelSelection | null } }) {
  const titleSetting = () => settings().titleModel;
  const titleEnabled = () => isTitleGenerationEnabled(titleSetting());
  const titleAvailability = () => resolveTitleModelAvailability(providers(), settings().disabledProviders);
  const displayedTitleModel = () =>
    resolveDisplayedTitleModel(titleSetting(), providers(), settings().disabledProviders);
  const titleDisabledHint = () => titleModelDisabledHint(titleSetting(), settings().disabledProviders);
  const titleEmptyState = () => {
    const avail = titleAvailability();
    if (avail.kind === "error") return { text: avail.message, error: true };
    if (avail.kind === "loading" || avail.kind === "ready")
      return { text: t("settings.conversation.loadingModels"), error: false };
    if (avail.kind === "all_disabled") return { text: t("settings.conversation.noEnabledProviders"), error: false };
    return { text: t("settings.conversation.noAvailableModels"), error: false };
  };
  const model = () => {
    const chosen = settings().defaultModel;
    const disabled = settings().disabledProviders;
    const list = providers();
    if (
      chosen &&
      !isProviderDisabled(chosen.provider, disabled) &&
      (!list || list.some((p) => p.provider === chosen.provider))
    ) {
      const { effortInherited: _inherited, ...rest } = chosen;
      return { ...rest, effort: null };
    }
    return defaultModel(list, disabled);
  };
  const allDisabled = () => {
    const list = providers();
    return list !== null && list.length > 0 && enabledProviders(list, settings().disabledProviders).length === 0;
  };
  return (
    <>
      <Group title={t("settings.conversation.newSessionGroup")}>
        <Row label={t("settings.conversation.defaultModel")}>
          <If
            when={model()}
            else={
              <Text class={`${uiText("xs")} text-faint`}>
                {allDisabled()
                  ? t("settings.conversation.noEnabledProviders")
                  : t("settings.conversation.noAvailableModels")}
              </Text>
            }
          >
            {(m) => (
              <ModelPicker
                liveOnly
                hideEffort
                selection={m()}
                placement="bottom"
                align="end"
                onChange={(selection) => {
                  const { effortInherited: _inherited, ...rest } = selection;
                  return updateSettings({ defaultModel: { ...rest, effort: null } });
                }}
              />
            )}
          </If>
        </Row>
        <Row label={t("settings.conversation.defaultProject")} hint={t("settings.conversation.defaultProjectHint")}>
          <Choice
            label={t("settings.conversation.defaultProject")}
            items={[
              { value: "", title: t("common.noProject") },
              ...projects().map((p) => ({ value: p.id, title: p.name })),
            ]}
            value={
              settings().defaultProjectId && orchestration().projects.has(settings().defaultProjectId!)
                ? settings().defaultProjectId
                : ""
            }
            onChange={(value) => void updateSettings({ defaultProjectId: value ? value : null })}
          />
        </Row>
      </Group>
      <Group title={t("settings.conversation.titleGroup")}>
        <Row label={t("settings.conversation.autoTitle")} hint={t("settings.conversation.autoTitleHint")}>
          <Toggle
            label={t("settings.conversation.autoTitle")}
            checked={titleEnabled()}
            onChange={(checked) => {
              if (!checked) {
                const current = titleSetting();
                props.rememberedTitleModel.current = isExplicitTitleModel(current) ? current : null;
                void updateSettings({ titleModel: "off" });
                return;
              }
              const next = resolveTitleModelOnEnable(props.rememberedTitleModel.current, titleAvailability());
              void updateSettings({ titleModel: next });
            }}
          />
        </Row>
        <If when={titleEnabled()}>
          <Row label={t("settings.conversation.titleModel")} hint={titleDisabledHint()}>
            <If
              when={displayedTitleModel()}
              else={
                <Text class={`${uiText("xs")} ${titleEmptyState().error ? "text-destructive" : "text-faint"}`}>
                  {titleEmptyState().text}
                </Text>
              }
            >
              {(m) => (
                <ModelPicker
                  liveOnly
                  hideExtendedCapabilities
                  independentEffort
                  selection={m()}
                  placement="top"
                  align="end"
                  onChange={(selection) => {
                    const next = sanitizeTitleModelSelection(selection);
                    props.rememberedTitleModel.current = next;
                    return updateSettings({ titleModel: next });
                  }}
                />
              )}
            </If>
          </Row>
        </If>
      </Group>
      <Group title={t("settings.conversation.composerGroup")}>
        <Row label={t("settings.conversation.sendKey")} hint={t("settings.conversation.sendKeyHint")}>
          <Segmented
            label={t("settings.conversation.sendKey")}
            value={settings().sendKey}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod+enter", label: "⌘ Enter" },
            ]}
            onChange={(sendKey) => void updateSettings({ sendKey })}
          />
        </Row>
        <Row label={t("settings.conversation.markdownDisplay")}>
          <Segmented
            label={t("settings.conversation.markdownLabel")}
            allowReselect
            value={composerSource() ? "source" : "formatted"}
            options={[
              { value: "formatted", label: t("settings.conversation.markdownFormatted") },
              { value: "source", label: t("settings.conversation.markdownSource") },
            ]}
            onChange={(value) =>
              setComposerSource(value === "source").catch((error: unknown) =>
                showToast(
                  t("settings.switchedUnsaved", { error: error instanceof Error ? error.message : String(error) }),
                  { tone: "error" },
                ),
              )
            }
          />
        </Row>
      </Group>
    </>
  );
}

const stackProviderRows = () => windowSize().width < 660;

function providerStatusText(snapshot: ProviderSnapshot, disabled: boolean, refreshing: boolean) {
  if (disabled) return { text: t("settings.providers.statusDisabled"), tone: "text-faint", dot: "bg-faint" };
  switch (refreshing ? "checking" : snapshot.status.state) {
    case "ready":
      return { text: t("settings.providers.statusReady"), tone: "text-success", dot: "bg-success" };
    case "not_logged_in":
      return { text: t("settings.providers.statusNotLoggedIn"), tone: "text-muted-foreground", dot: "bg-warning" };
    case "not_installed":
      return { text: t("settings.providers.statusNotInstalled"), tone: "text-muted-foreground", dot: "bg-warning" };
    case "version_too_old":
      return { text: t("settings.providers.statusVersionTooOld"), tone: "text-muted-foreground", dot: "bg-warning" };
    case "checking":
      return { text: t("settings.providers.statusChecking"), tone: "text-muted-foreground", dot: "bg-faint" };
    case "error":
      return { text: t("settings.providers.statusError"), tone: "text-destructive", dot: "bg-destructive" };
  }
}

const copyUpdateCommand = (command: string) => {
  Clipboard.writeText(command).then(
    () => showToast(t("settings.providers.copiedUpdateCommand")),
    (error: unknown) => showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" }),
  );
};

function Providers(props: {
  dialogAlive: { current: boolean };
  checking: Signal<boolean>;
  checkError: Signal<unknown>;
  updating: Signal<ReadonlySet<ProviderId>>;
  refreshing: Signal<ReadonlySet<ProviderId>>;
  savingPath: Signal<boolean>;
  updateErrors: Signal<ReadonlyMap<ProviderId, unknown>>;
}) {
  const { checking, checkError, updating, refreshing, savingPath, updateErrors, dialogAlive } = props;
  /** Pending toggle intents (`true` = enabled, `false` = disabled) serialized so rapid clicks never clobber each other. */
  const desiredToggles = signal<ReadonlyMap<ProviderId, boolean>>(new Map());
  const toggleQueue = new Map<ProviderId, boolean>();
  let committedDisabled: readonly ProviderId[] | null = null;
  let flushingToggles = false;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  // Once the Host echoes the updated settings (or an external change arrives), drop local optimistic overrides.
  effect(() => {
    const serverDisabled = settings().disabledProviders;
    if (flushingToggles || toggleQueue.size > 0) return;
    committedDisabled = null;
    const desired = untracked(desiredToggles);
    if (desired.size === 0) return;
    const remaining = new Map(desired);
    for (const [provider, enabled] of desired) {
      if (isProviderDisabled(provider, serverDisabled) === !enabled) {
        remaining.delete(provider);
      }
    }
    if (remaining.size !== desired.size) desiredToggles.set(remaining);
  });

  const effectiveDisabled = () =>
    applyDisabledProviderOverrides(committedDisabled ?? settings().disabledProviders, desiredToggles());

  const setUpdating = (provider: ProviderId, on: boolean) => {
    const next = new Set(untracked(updating));
    if (on) next.add(provider);
    else next.delete(provider);
    updating.set(next);
  };

  const setUpdateError = (provider: ProviderId, error: unknown | null) => {
    const next = new Map(untracked(updateErrors));
    if (error === null) next.delete(provider);
    else next.set(provider, error);
    updateErrors.set(next);
  };

  const checkLocked = () =>
    checking() ||
    updating().size > 0 ||
    refreshing().size > 0 ||
    savingPath() ||
    settingUpAntigravity() ||
    desiredToggles().size > 0 ||
    enabledProviders(providers(), effectiveDisabled()).length === 0;

  const checkAll = async () => {
    if (checkLocked()) return;
    checking.set(true);
    checkError.set(null);
    try {
      await connection.request("providers.checkUpdates", {});
    } catch (error) {
      if (dialogAlive.current) checkError.set(error);
    } finally {
      if (dialogAlive.current) checking.set(false);
    }
  };

  const flushToggles = async () => {
    if (flushingToggles) return;
    flushingToggles = true;
    try {
      while (toggleQueue.size > 0) {
        const batch = new Map(toggleQueue);
        toggleQueue.clear();
        const base = committedDisabled ?? untracked(settings).disabledProviders;
        const next = applyDisabledProviderOverrides(base, batch);
        committedDisabled = next;
        const ok = await updateSettings({ disabledProviders: next });
        if (!ok) {
          committedDisabled = null;
          if (alive) {
            const cleaned = new Map(untracked(desiredToggles));
            for (const provider of batch.keys()) {
              if (!toggleQueue.has(provider)) cleaned.delete(provider);
            }
            desiredToggles.set(cleaned);
          }
        }
      }
    } finally {
      flushingToggles = false;
      if (alive && toggleQueue.size === 0) {
        const serverDisabled = untracked(settings).disabledProviders;
        const currentDesired = untracked(desiredToggles);
        const remaining = new Map<ProviderId, boolean>();
        for (const [provider, enabled] of currentDesired) {
          if (isProviderDisabled(provider, serverDisabled) !== !enabled) {
            remaining.set(provider, enabled);
          }
        }
        desiredToggles.set(remaining);
        if (remaining.size === 0) committedDisabled = null;
      }
    }
  };

  const toggleProvider = (provider: ProviderId, enabled: boolean) => {
    setUpdateError(provider, null);
    toggleQueue.set(provider, enabled);
    const nextDesired = new Map(untracked(desiredToggles));
    nextDesired.set(provider, enabled);
    desiredToggles.set(nextDesired);
    void flushToggles();
  };

  const runUpdate = async (snapshot: ProviderSnapshot) => {
    const provider = snapshot.provider;
    if (updating().has(provider)) return;
    setUpdating(provider, true);
    setUpdateError(provider, null);
    try {
      const result = await connection.request("providers.update", { provider });
      const name = providerDisplayName(provider, providers());
      showToast(
        result.currentVersion
          ? t("settings.providers.updatedTo", { name, version: result.currentVersion })
          : t("settings.providers.updateDone", { name }),
      );
    } catch (error) {
      if (dialogAlive.current) setUpdateError(provider, error);
      if (!alive)
        showToast(
          t("settings.providers.updateFailed", {
            name: providerDisplayName(provider, providers()),
            error: describeFailure(error),
          }),
          {
            tone: "error",
          },
        );
    } finally {
      if (dialogAlive.current) setUpdating(provider, false);
    }
  };

  return (
    <View class="gap-3">
      <View class={stackProviderRows() ? "items-start gap-2" : "flex-row items-center justify-between gap-4"}>
        <View class={stackProviderRows() ? "self-stretch gap-0.5" : "flex-1 gap-0.5"}>
          <Text class={`${uiText("sm", 600)} text-foreground`}>{t("settings.providers.title")}</Text>
          <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{t("settings.providers.subtitle")}</Text>
        </View>
        <Button
          label={checking() ? t("settings.providers.checkingUpdates") : t("settings.providers.checkUpdates")}
          busy={checking()}
          disabled={checkLocked()}
          onPress={() => void checkAll()}
        />
      </View>

      <If when={checkError()}>
        {(error) => (
          <View selectable class="py-1">
            <Text class={`${uiText("xs", 400, 18)} text-destructive`}>
              {t("settings.providers.checkUpdatesFailed", { error: describeFailure(error()) })}
            </Text>
          </View>
        )}
      </If>

      <If
        when={providers()}
        else={<Text class={`py-3 ${uiText("sm")} text-muted-foreground`}>{t("common.loading")}</Text>}
      >
        {(list) => (
          <>
            <If when={list().length === 0}>
              <Text class={`py-3 ${uiText("sm")} text-muted-foreground`}>{t("settings.providers.empty")}</Text>
            </If>
            <View>
              <Each of={list()} key={(s) => s.provider}>
                {(snapshot) => {
                  const p = () => snapshot().provider;
                  const name = () => providerDisplayName(p(), [snapshot()]);
                  const disabled = () => isProviderDisabled(p(), effectiveDisabled());
                  const status = () => providerStatusText(snapshot(), disabled(), isRefreshing());
                  const version = () => (disabled() ? null : providerCurrentVersion(snapshot()));
                  const update = () => (disabled() ? null : (snapshot().update ?? null));
                  const isUpdating = () => updating().has(p());
                  const isRefreshing = () => refreshing().has(p());
                  const detecting = () => !disabled() && (isRefreshing() || snapshot().status.state === "checking");
                  const changingCli = () => p() === "antigravity" && (savingPath() || settingUpAntigravity());
                  const locked = () => checking() || detecting() || isUpdating() || changingCli();
                  const actionLocked = () => locked() || desiredToggles().has(p());
                  const refresh = async () => {
                    if (disabled() || actionLocked()) return;
                    const provider = p();
                    refreshing.set(new Set(refreshing()).add(provider));
                    try {
                      await connection.request("providers.refresh", { provider });
                    } catch (error) {
                      showToast(
                        t("settings.providers.refreshFailed", {
                          name: providerDisplayName(provider, providers()),
                          error: describeFailure(error),
                        }),
                        { tone: "error" },
                      );
                    } finally {
                      if (dialogAlive.current) {
                        const next = new Set(refreshing());
                        next.delete(provider);
                        refreshing.set(next);
                      }
                    }
                  };
                  const updateErr = () => updateErrors().get(p()) ?? null;
                  const inlineAction = () =>
                    disabled() || isUpdating() ? null : providerInlineUpdateAction(update(), name());
                  const upToDateVersion = () => {
                    const info = update();
                    return isProviderUpToDate(version(), info) ? info!.latestVersion : null;
                  };
                  const statusDetail = () => {
                    if (disabled() || detecting()) return null;
                    const s = snapshot().status;
                    if (s.state === "error") return { text: s.message, error: true };
                    if (s.state === "version_too_old")
                      return { text: t("settings.providers.minimumVersion", { minimum: s.minimum }), error: false };
                    if (s.state === "not_logged_in" && p() === "antigravity") return null;
                    if (s.state === "not_installed" && p() === "antigravity")
                      return { text: t("settings.providers.agyMissing"), error: false };
                    if (s.state === "not_logged_in" || s.state === "not_installed")
                      return { text: s.message, error: false };
                    return null;
                  };
                  return (
                    <View class="gap-1 border-t border-border py-3.5">
                      <View class={stackProviderRows() ? "gap-1" : "flex-row items-center gap-2"}>
                        <View class={`flex-row items-center gap-3 ${stackProviderRows() ? "" : "min-w-0 flex-1"}`}>
                          <ProviderIcon provider={p()} size={18} dim={disabled()} />
                          <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
                            <Text
                              class={`${uiText("sm", 500)} ${disabled() ? "text-muted-foreground" : "text-foreground"}`}
                            >
                              {name()}
                            </Text>
                            <If when={version()}>
                              {(v) => <Text class={`font-mono ${uiText("xs")} text-faint`}>{`v${v()}`}</Text>}
                            </If>
                            <If when={upToDateVersion()}>
                              {(latest) => (
                                <Text
                                  tooltip={t("settings.providers.upToDateTooltip", { version: latest() })}
                                  class={`${uiText("xs")} text-faint`}
                                >
                                  {t("settings.providers.upToDate")}
                                </Text>
                              )}
                            </If>
                          </View>
                        </View>
                        <View class="flex-row items-center justify-end gap-2">
                          <If when={!disabled() && isUpdating()}>
                            <View
                              tooltip={t("settings.providers.updatingTooltip", { name: name() })}
                              class="h-5 w-5 items-center justify-center"
                            >
                              <DotMatrix size={12} />
                            </View>
                          </If>
                          <If when={inlineAction()}>
                            {(action) => (
                              <BaseButton
                                accessibilityLabel={action().label}
                                disabled={actionLocked()}
                                tooltip={action().tooltip}
                                onPress={() => {
                                  if (actionLocked()) return;
                                  const a = action();
                                  if (a.kind === "update") void runUpdate(snapshot());
                                  else if (a.command) copyUpdateCommand(a.command);
                                  else if (a.reason) showToast(a.reason);
                                }}
                                class="h-5 w-5 items-center justify-center rounded-full bg-primary/10 hover:bg-primary/15"
                              >
                                <Icon name="update" size={12} class="text-primary" />
                              </BaseButton>
                            )}
                          </If>

                          <View class="mr-1 flex-row items-center gap-1.5">
                            <View class={`size-1.5 rounded-full ${status().dot}`} />
                            <Text class={`${uiText("xs")} ${status().tone}`}>{status().text}</Text>
                          </View>
                          <View class="h-6 w-6 shrink-0">
                            <If when={!disabled()}>
                              <If
                                when={detecting()}
                                else={
                                  <IconButton
                                    size="xs"
                                    icon="refresh"
                                    label={t("settings.providers.refreshTooltip", { name: name() })}
                                    tooltip
                                    disabled={actionLocked()}
                                    onPress={() => void refresh()}
                                  />
                                }
                              >
                                <View
                                  class="h-6 w-6 shrink-0 items-center justify-center"
                                  tooltip={t("settings.providers.refreshingTooltip", { name: name() })}
                                  accessibilityLabel={t("settings.providers.refreshingTooltip", { name: name() })}
                                >
                                  <DotMatrix size={12} />
                                </View>
                              </If>
                            </If>
                          </View>
                          <Toggle
                            label={t("settings.providers.enableLabel", { name: name() })}
                            checked={!disabled()}
                            disabled={locked()}
                            onChange={(checked) => toggleProvider(p(), checked)}
                          />
                        </View>
                      </View>
                      <If when={statusDetail()}>
                        {(d) => (
                          <View selectable class="pl-[30px]">
                            <Text
                              class={`${uiText("xs", 400, 18)} ${d().error ? "font-mono" : ""} text-muted-foreground`}
                            >
                              {d().text}
                            </Text>
                          </View>
                        )}
                      </If>
                      <If when={formatProviderUpdateError(update(), name())}>
                        {(err) => (
                          <View selectable class="pl-[30px]">
                            <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>
                              {t("settings.providers.checkUpdatesFailed", { error: err() })}
                            </Text>
                          </View>
                        )}
                      </If>

                      <If when={updateErr()}>
                        {(err) => (
                          <View selectable class="pl-[30px]">
                            <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>
                              {t("settings.providers.updateErrorRow", { error: describeFailure(err()) })}
                            </Text>
                          </View>
                        )}
                      </If>

                      <If when={p() === "antigravity" && !disabled()}>
                        <AntigravityCliSettings
                          snapshot={snapshot()}
                          saving={savingPath}
                          updating={checking() || isUpdating() || detecting() || desiredToggles().has(p())}
                        />
                      </If>
                      <ProviderEffort snapshot={snapshot()} disabled={disabled()} locked={actionLocked()} />
                    </View>
                  );
                }}
              </Each>
              <Each of={readOrphanOverrideProviders()} key={(id) => id}>
                {(orphan) => <SavedEffort provider={orphan()} orphan />}
              </Each>
              <If when={enabledProviders(list(), effectiveDisabled()).some((s) => s.status.state === "ready")}>
                <Text class={`pt-2 ${uiText("xs", 400, 18)} text-muted-foreground`}>
                  {t("settings.providers.defaultEffortSubtitle")}
                </Text>
              </If>
            </View>
          </>
        )}
      </If>
    </View>
  );
}

const readEffortOverrides = () => settings().effortOverrides;
const setEffortOverride = (key: string, value: string) => {
  void updateSettings({ effortOverrides: { [key]: value ? (value as Effort) : null } });
};

const clearProviderEffortOverrides = (provider: ProviderId) => {
  const patch = clearProviderOverridesPatch(untracked(readEffortOverrides), provider);
  if (Object.keys(patch).length > 0) void updateSettings({ effortOverrides: patch });
};

const readOrphanOverrideProviders = () =>
  orphanOverrideProviders(
    readEffortOverrides(),
    (providers() ?? []).map((s) => s.provider),
  );

function SavedEffort(props: { provider: ProviderId; orphan?: boolean; locked?: boolean }) {
  return (
    <If when={savedEffortSummary(readEffortOverrides(), props.provider)}>
      {(summary) => (
        <View
          class={`${props.orphan ? "border-t border-border py-3" : "min-h-8"} pl-[30px] ${stackProviderRows() ? "items-start gap-1" : "flex-row items-center gap-3"}`}
        >
          <View class={`gap-0.5 ${stackProviderRows() ? "self-stretch" : "min-w-0 flex-1"}`}>
            <If when={props.orphan}>
              <Text class={`font-mono ${uiText("sm")} text-foreground`}>{props.provider}</Text>
              <Text class={`${uiText("xs")} text-muted-foreground`}>{t("settings.providers.orphanProviderHint")}</Text>
            </If>
            <Text class={`${uiText("xs")} text-muted-foreground`}>{summary()}</Text>
          </View>
          <Button
            size="sm"
            label={t("settings.providers.clearOverrides")}
            variant="ghost-destructive"
            disabled={props.locked}
            onPress={() => clearProviderEffortOverrides(props.provider)}
          />
        </View>
      )}
    </If>
  );
}

function ProviderEffort(props: { snapshot: ProviderSnapshot; disabled: boolean; locked: boolean }) {
  const expanded = signal(false);
  const provider = () => props.snapshot.provider;
  const name = () => providerDisplayName(provider(), [props.snapshot]);
  const key = () => effortOverrideKey(provider());
  const current = () => readEffortOverrides()[key()] ?? null;
  const count = () => modelOverridesForProvider(readEffortOverrides(), provider()).length;
  const ready = () => !props.disabled && props.snapshot.status.state === "ready";
  const loading = () => ready() && props.snapshot.models === null && props.snapshot.discoveryError === null;
  const loaded = () => ready() && props.snapshot.models !== null && props.snapshot.discoveryError === null;
  const models = () => (props.snapshot.models ?? []).filter((m) => m.efforts.length > 0);
  const efforts = () => providerSupportedEfforts(models(), current());
  const items = () => [
    { value: "", title: t("settings.providers.followModelDefault") },
    ...efforts().map((e) => ({ value: e, title: EFFORT_LABELS[e] })),
  ];
  const label = () => t("settings.providers.effortProviderLabel", { name: name() });
  const change = (value: string) => {
    if (!props.locked) setEffortOverride(key(), value);
  };
  const summary = () =>
    count() > 0
      ? tp("settings.providers.modelOverrideSummary.one", "settings.providers.modelOverrideSummary.other", count())
      : tp("settings.providers.modelCount.one", "settings.providers.modelCount.other", models().length);
  return (
    <>
      <If when={ready() && props.snapshot.discoveryError !== null}>
        <View selectable class="pl-[30px]">
          <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{props.snapshot.discoveryError}</Text>
        </View>
      </If>
      <If when={loading()}>
        <Text class={`pl-[30px] ${uiText("xs")} text-muted-foreground`}>{t("settings.providers.loadingModels")}</Text>
      </If>
      <If
        when={
          !loading() &&
          (props.disabled || props.snapshot.status.state !== "checking") &&
          (!loaded() || (models().length === 0 && current() !== null))
        }
      >
        <SavedEffort provider={provider()} locked={props.locked} />
      </If>
      <If when={loaded() && (models().length > 0 || count() > 0)}>
        <View class="pl-[30px] pt-1">
          <If when={models().length > 0}>
            <View
              class={`min-h-10 gap-2 ${stackProviderRows() ? "items-start" : "flex-row items-center justify-between"}`}
            >
              <Text class={`${uiText("sm")} text-foreground`}>{t("settings.providers.defaultEffortGroup")}</Text>
              <If
                when={!narrowSettings() && efforts().length <= 4 && typography().ui.size <= 14}
                else={
                  <Choice
                    label={label()}
                    listClass="max-h-64"
                    items={items()}
                    value={current() ?? ""}
                    disabled={props.locked}
                    onChange={change}
                  />
                }
              >
                <Segmented
                  compact
                  label={label()}
                  options={items().map(({ value, title }) => ({ value, label: title }))}
                  value={current() ?? ""}
                  disabled={props.locked}
                  onChange={change}
                />
              </If>
            </View>
          </If>
          <BaseButton
            accessibilityLabel={t("settings.providers.toggleModelOverridesA11y", { name: name() })}
            expanded={expanded()}
            class="group -ml-[18px] min-h-9 cursor-pointer flex-row items-center gap-1.5"
            onPress={() => expanded.set(!expanded())}
          >
            <Chevron open={expanded()} size={12} tint="text-faint group-hover:text-foreground" />
            <View
              class={`min-w-0 flex-1 ${stackProviderRows() ? "gap-0.5 py-1" : "flex-row items-center justify-between gap-2"}`}
            >
              <Text class={`${uiText("sm")} text-foreground/80 group-hover:text-foreground`}>
                {t("settings.providers.modelOverridesToggle")}
              </Text>
              <Text
                class={`${uiText("xs", count() ? 500 : 400)} ${count() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}`}
              >
                {summary()}
              </Text>
            </View>
          </BaseButton>
          <If when={expanded()}>
            <View class={stackProviderRows() ? "" : "pl-4"}>
              <Each of={models()} key={(m) => m.id}>
                {(model) => <ModelEffort provider={provider()} model={model()} locked={props.locked} />}
              </Each>
              <Each
                of={unlistedModelOverrides(readEffortOverrides(), provider(), props.snapshot.models)}
                key={(entry) => entry.key}
              >
                {(entry) => (
                  <View
                    class={`min-h-10 border-t border-border/60 py-1.5 ${stackProviderRows() ? "gap-1" : "flex-row items-center gap-2"}`}
                  >
                    <View class={`gap-0.5 ${stackProviderRows() ? "" : "min-w-0 flex-1"}`}>
                      <Text class={`font-mono ${uiText("xs")} text-foreground`}>{entry().model}</Text>
                      <Text class={`${uiText("xs")} text-muted-foreground`}>
                        {t("settings.providers.unlistedModelHint")}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-end gap-2">
                      <Text class={`${uiText("xs")} text-muted-foreground`}>{EFFORT_LABELS[entry().effort]}</Text>
                      <Button
                        size="sm"
                        label={t("settings.providers.clearOverrides")}
                        variant="ghost-destructive"
                        disabled={props.locked}
                        onPress={() => setEffortOverride(entry().key, "")}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </>
  );
}

const effortMenu = () => rowDensity("menu");

function ModelEffort(props: { provider: ProviderId; model: ModelInfo; locked: boolean }) {
  const key = () => effortOverrideKey(props.provider, props.model.id);
  const current = () => readEffortOverrides()[key()] ?? null;
  const open = signal(false);
  dismissOnNewModal(open, () => open.set(false));
  const inherited = () =>
    describeModelInheritedDefault({
      provider: props.provider,
      model: props.model,
      overrides: readEffortOverrides(),
    });
  const defaultTitle = () => {
    const inh = inherited();
    if (inh.kind === "provider" && inh.effort) {
      return t("settings.providers.followProviderEffort", {
        effort: EFFORT_LABELS[inh.effort],
      });
    }
    if (inh.kind === "model" && inh.effort) {
      return t("settings.providers.followDefaultEffort", {
        effort: EFFORT_LABELS[inh.effort],
      });
    }
    return t("settings.providers.followDefault");
  };
  const items = () => [
    { value: "", title: defaultTitle() },
    ...providerSupportedEfforts([props.model], current()).map((e) => ({
      value: e,
      title: EFFORT_LABELS[e],
    })),
  ];

  return (
    <View
      class={`min-h-[42px] border-t border-border/60 py-1 ${stackProviderRows() ? "gap-0.5" : "flex-row items-center gap-2"}`}
    >
      <Text class={`${stackProviderRows() ? "" : "min-w-0 flex-1"} ${uiText("sm")} text-foreground`}>
        {props.model.label}
      </Text>
      <View class="flex-row items-center justify-end gap-1">
        <If when={current()}>
          <IconButton
            icon="undo"
            size="sm"
            disabled={props.locked}
            label={t("settings.providers.resetModelEffortA11y", { name: props.model.label })}
            tooltip={t("settings.providers.resetModelEffortTooltip")}
            onPress={() => setEffortOverride(key(), "")}
          />
        </If>
        <Select
          accessibilityLabel={t("settings.providers.effortModelLabel", { name: props.model.label })}
          open={open()}
          onOpenChange={({ open: next }) => open.set(next)}
          items={items()}
          value={current() ?? ""}
          disabled={props.locked}
          onChange={({ value }) => {
            if (!props.locked && value !== null && value !== (current() ?? "")) setEffortOverride(key(), value);
          }}
          cover={false}
          align="end"
          offset={6}
          margin={8}
          popupClass={`rounded-lg border border-border bg-popover px-1 py-[${4 - effortMenu().inset}px] shadow-lg ${POPUP_MOTION} ${uiFont()}`}
          popupStartingClass={POPUP_FADE_STARTING}
          popupEndingClass={POPUP_FADE_ENDING}
          listClass="max-h-64"
          itemStyle={{ minHeight: effortMenu().choiceHeight, marginVertical: effortMenu().inset }}
          itemClass={`justify-center rounded-md px-2.5 focus:bg-accent ${uiText("sm")} text-popover-foreground selected:${uiEmphasis()}`}
          trigger={
            <View class="group min-h-8 cursor-pointer flex-row items-center justify-end gap-1.5 disabled:cursor-default disabled:opacity-50">
              <Text
                class={`${uiText("xs", current() ? 600 : 400)} ${current() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}`}
              >
                {current() ? EFFORT_LABELS[current()!] : defaultTitle()}
              </Text>
              <Icon name="chevronDown" size={12} class="text-muted-foreground group-hover:text-foreground" />
            </View>
          }
        />
      </View>
    </View>
  );
}

const providerItems = () => [
  { value: "", title: t("settings.permissions.followDefault") },
  ...PERMISSION_ORDER.map((m) => ({ value: m, title: PERMISSION_LABELS[m] })),
];

function Permissions() {
  const providerMode = (p: ProviderId) =>
    providerPermissionOverride(settings().providerPermissionModes, p) ?? settings().defaultPermissionMode;
  return (
    <>
      <Group>
        {/* What the chosen mode allows, under it; the conversation's own mode is switched in its composer. */}
        <Row
          label={t("settings.permissions.defaultPermission")}
          hint={PERMISSION_HINTS[settings().defaultPermissionMode]}
        >
          <Choice
            label={t("settings.permissions.defaultPermission")}
            items={PERMISSION_ORDER.map((m) => ({ value: m, title: PERMISSION_LABELS[m] }))}
            value={settings().defaultPermissionMode}
            onChange={(value) => void updateSettings({ defaultPermissionMode: value as PermissionMode })}
          />
        </Row>
      </Group>
      <Group title={t("settings.permissions.perProviderGroup")}>
        <If
          when={providers()}
          else={<Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>{t("common.loading")}</Text>}
        >
          {(list) => {
            const active = () => enabledProviders(list(), settings().disabledProviders);
            return (
              <If
                when={active().length > 0}
                else={
                  <Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>
                    {t("settings.conversation.noEnabledProviders")}
                  </Text>
                }
              >
                <Each of={active()} key={(s) => s.provider}>
                  {(snapshot) => {
                    const p = () => snapshot().provider;
                    const name = () => providerDisplayName(p(), [snapshot()]);
                    const native = () => providerNativeModeLabel(p(), providerMode(p()), [snapshot()]);
                    return (
                      <Row
                        label={name()}
                        hint={native() ? t("settings.permissions.nativeSetting", { label: native()! }) : undefined}
                        mono
                      >
                        <Choice
                          label={t("settings.permissions.providerDefaultLabel", { name: name() })}
                          items={providerItems()}
                          value={providerPermissionOverride(settings().providerPermissionModes, p()) ?? ""}
                          onChange={(value) =>
                            void updateSettings({
                              // This provider only: the Host merges it into the saved ones.
                              providerPermissionModes: { [p()]: value ? (value as PermissionMode) : null },
                            })
                          }
                        />
                      </Row>
                    );
                  }}
                </Each>
              </If>
            );
          }}
        </If>
      </Group>
      <Group title={t("settings.permissions.delegationGroup")}>
        <Row
          label={t("settings.permissions.delegationPermission")}
          hint={t("settings.permissions.delegationPermissionHint")}
        >
          <Segmented
            label={t("settings.permissions.delegationPermission")}
            value={settings().delegationPermission}
            options={[
              { value: "inherit", label: t("settings.permissions.delegationInherit") },
              { value: "ask", label: t("settings.permissions.delegationAsk") },
            ]}
            onChange={(delegationPermission) => void updateSettings({ delegationPermission })}
          />
        </Row>
      </Group>
    </>
  );
}

function Data() {
  const dataDir = (() => {
    try {
      return resolveHostCommand().dataDir;
    } catch {
      return null;
    }
  })();
  const exporting = signal(false);
  let alive = true;
  cleanup(() => (alive = false));
  const exportTo = async () => {
    let folder: string | null;
    try {
      folder = await Folders.pick(t("settings.data.exportDialogTitle"), t("common.export"));
    } catch (error) {
      showToast(t("settings.data.pickerFailed", { error: error instanceof Error ? error.message : String(error) }), {
        tone: "error",
      });
      return;
    }
    if (!folder) return;
    exporting.set(true);
    await exportAll(folder);
    if (alive) exporting.set(false);
  };
  return (
    <>
      <Group>
        <Row label={t("settings.data.storageLocation")} hint={dataDir ?? t("common.unknown")}>
          <Button
            label={t("common.open")}
            disabled={dataDir === null}
            onPress={() => dataDir && openWithSystem(dataDir)}
          />
        </Row>
        <Row label={t("settings.data.retention")} hint={t("settings.data.retentionHint")}>
          <Segmented
            label={t("settings.data.retention")}
            value={settings().retention}
            options={[
              { value: "30", label: t("settings.data.retention30") },
              { value: "90", label: t("settings.data.retention90") },
              { value: "forever", label: t("settings.data.retentionForever") },
            ]}
            onChange={(retention) => void updateSettings({ retention })}
          />
        </Row>
        <Row label={t("settings.data.exportAll")} hint={t("settings.data.exportAllHint")}>
          <Button label={t("common.exportEllipsis")} busy={exporting()} onPress={() => void exportTo()} />
        </Row>
        <Row label={t("settings.data.clearEnv")} hint={t("settings.data.clearEnvHint")}>
          <Button
            label={t("common.clearEllipsis")}
            variant="destructive-outline"
            onPress={() => void clearEnvironment()}
          />
        </Row>
      </Group>
      <Text class={`-mt-5 ${uiText("xs")} text-faint`}>{t("settings.data.noTelemetry")}</Text>
    </>
  );
}

const previewOptions = (): readonly { value: DevUpdatePreviewMode; label: string }[] => [
  { value: "off", label: t("settings.about.previewOff") },
  { value: "available", label: t("settings.about.previewAvailable") },
  { value: "downloading35", label: "35%" },
  { value: "downloading75", label: "75%" },
  { value: "failed", label: t("settings.about.previewFailed") },
  { value: "downloaded", label: t("settings.about.previewReady") },
];

const providerPreviewOptions = (): readonly { value: DevProviderUpdatePreviewMode; label: string }[] => [
  { value: "off", label: t("settings.about.previewOff") },
  { value: "single", label: t("settings.about.previewSingle") },
  { value: "multiple", label: t("settings.about.previewMultiple") },
];

function copyVersionInfo(): void {
  const text = formatDiagnosticVersionInfo({
    environment: APP_ENVIRONMENT,
    version: APP_VERSION,
    build: APP_BUILD,
    protocolVersion: PROTOCOL_VERSION,
    nshVersion: NSH_RUNTIME_VERSION,
    hostNodeVersion: connection.hostNodeVersion,
  });
  Clipboard.writeText(text).then(
    (result) => {
      if (result === "failed") {
        showToast(t("settings.about.versionCopyFailed", { error: t("common.unknownReason") }), { tone: "error" });
        return;
      }
      showToast(t("settings.about.versionCopied"));
    },
    (error: unknown) => {
      showToast(t("settings.about.versionCopyFailed", { error: describeFailure(error) }), { tone: "error" });
    },
  );
}

function About() {
  const devPreview = isDevUpdatePreviewAllowed();
  return (
    <>
      <Group>
        <Row
          label={aboutProductTitle(APP_ENVIRONMENT)}
          hint={t("settings.about.version", { version: APP_VERSION, build: APP_BUILD })}
        >
          <View class="flex-row flex-wrap items-center gap-2">
            <BaseButton
              accessibilityLabel={t("settings.about.copyVersion")}
              tooltip={<TooltipText text={t("settings.about.copyVersion")} />}
              onPress={copyVersionInfo}
              class={`min-h-7 shrink-0 flex-row items-center justify-center gap-1.5 rounded-[6px] px-2.5 text-muted-foreground hover:bg-accent hover:text-foreground ${PRESS}`}
            >
              <Icon name="copy" size={12} />
              <Text class={uiText(12, 500)}>{t("settings.about.copyShort")}</Text>
            </BaseButton>
            <If when={updatesConfigured()}>
              <Button label={t("settings.about.checkUpdates")} onPress={checkForUpdatesNow} />
            </If>
          </View>
        </Row>
        <If when={updatesConfigured()}>
          <Row label={t("settings.about.autoUpdate")} hint={t("settings.about.autoUpdateHint")}>
            <Toggle
              label={t("settings.about.autoUpdate")}
              checked={updates().prefs.auto}
              onChange={(on) => updateActions.setAuto(on)}
            />
          </Row>
        </If>
        <Row label={t("settings.about.onboarding")} hint={t("settings.about.onboardingHint")}>
          <Button label={t("settings.about.replayOnboarding")} onPress={replayOnboarding} />
        </Row>
      </Group>
      <If when={devPreview}>
        <Group title={t("settings.about.devPreviewGroup")}>
          <Row label={t("settings.about.updateIconState")} hint={t("settings.about.updateIconStateHint")}>
            <Segmented
              label={t("settings.about.updateIconState")}
              value={devUpdatePreviewMode()}
              options={previewOptions()}
              onChange={(mode) => setDevUpdatePreview(mode)}
            />
          </Row>
          <If when={devUpdatePreviewMode() === "downloaded"}>
            <Row label={t("settings.about.simulateRunning")} hint={t("settings.about.simulateRunningHint")}>
              <Toggle
                label={t("settings.about.simulateRunning")}
                checked={devPreviewRunningTurns() > 0}
                onChange={(on) => devPreviewRunningTurns.set(on ? 1 : 0)}
              />
            </Row>
          </If>
          <Row label={t("settings.about.previewProviderUpdate")} hint={t("settings.about.previewProviderUpdateHint")}>
            <Segmented
              label={t("settings.about.previewProviderUpdate")}
              value={devProviderUpdatePreviewMode()}
              options={providerPreviewOptions()}
              onChange={(mode) => setDevProviderUpdatePreview(mode)}
            />
          </Row>
        </Group>
      </If>
    </>
  );
}

const saveShortcuts = (bindings: Bindings) => setShortcuts(bindings).catch(unsaved);

/** The shortcuts: each one's key, pressed to record a new one; Esc's is fixed. */
function Shortcuts(props: { notice: Signal<ShortcutNotice | null> }) {
  const { notice } = props;
  cleanup(() => recordingShortcut.set(null));
  const resetAll = () => {
    notice.set(null);
    void saveShortcuts(DEFAULT_BINDINGS);
  };
  return (
    <>
      <Group>
        <Each of={SHORTCUTS}>{(s) => <ShortcutRow def={s()} notice={notice} save={saveShortcuts} />}</Each>
        <Each of={FIXED_SHORTCUTS}>
          {(f) => (
            <Row label={f().label} hint={t("settings.shortcuts.fixedHint")}>
              <KeyChip text={keymap.label(f().keys)} />
            </Row>
          )}
        </Each>
      </Group>
      <If when={!isDefaultBindings(shortcuts())}>
        <View class="-mt-5 flex-row border-t border-border py-3">
          <Button label={t("common.restoreAllDefaults")} onPress={resetAll} />
        </View>
      </If>
    </>
  );
}

/** A key as a key: quiet, in figures of one width. */
function KeyChip(props: { text: string; faint?: boolean }) {
  return (
    <View class="h-7 min-w-[64px] items-center justify-center rounded-md border border-border bg-card px-2.5">
      <Text class={`${uiText("xs")} tabular-nums ${props.faint ? "text-faint" : "text-foreground"}`}>{props.text}</Text>
    </View>
  );
}

/** What global summon's key does now, under it. */
function summonHint(): { text: string; error: boolean } | undefined {
  const state = summonState();
  if (state.kind === "taken") return { text: t("settings.shortcuts.summonTaken"), error: true };
  if (state.kind === "failed")
    return { text: t("settings.shortcuts.summonFailed", { error: state.error }), error: true };
  if (state.kind === "active") return { text: t("settings.shortcuts.summonActive"), error: false };
  return undefined;
}

function ShortcutRow(props: {
  def: ShortcutDef;
  notice: Signal<ShortcutNotice | null>;
  save: (bindings: Bindings) => Promise<void>;
}) {
  const id = props.def.id;
  const recording = () => recordingShortcut() === id;
  const keys = () => shortcuts()[id];
  const mine = () => {
    const n = props.notice();
    return n?.id === id ? n : null;
  };
  let chip: ViewRef | undefined;
  const stop = () => {
    if (recordingShortcut() === id) recordingShortcut.set(null);
  };
  const start = () => {
    if (recording()) return stop();
    props.notice.set(null);
    recordingShortcut.set(id);
    // A press leaves the focus where it was on macOS: the recorder takes it, so the keys come here.
    setTimeout(() => chip?.focus(), 0);
  };
  // Esc gives up recording (its own key is fixed), over whatever has the focus.
  effect(() => {
    if (!recording()) return;
    cleanup(keymap.bind("escape", stop, { when: "always", overFocused: true }));
  });
  const take = (pressed: string) => {
    stop();
    // Delete or Backspace alone: no key.
    if (pressed === "backspace" || pressed === "delete") return void props.save(clearBinding(shortcuts(), id));
    const result = rebind(shortcuts(), id, pressed);
    if (result.ok) return void props.save(result.bindings);
    props.notice.set({ id, kind: "problem", problem: result.problem, keys: pressed });
  };
  const replace = (pressed: string) => {
    props.notice.set(null);
    const result = rebind(shortcuts(), id, pressed, { replace: true });
    if (result.ok) void props.save(result.bindings);
  };
  const reset = () => {
    props.notice.set(null);
    const result = resetBinding(shortcuts(), id);
    if (result.ok) return void props.save(result.bindings);
    props.notice.set({ id, kind: "problem", problem: result.problem, keys: props.def.defaultKeys });
  };
  const hint = () => {
    const n = mine();
    if (n) return { text: formatShortcutNotice(n, (k) => keymap.label(k)), error: true };
    if (recording()) return { text: t("settings.shortcuts.recordingHint"), error: false };
    if (props.def.global && keys() !== null) return summonHint();
    return undefined;
  };
  const replaceKey = () => shortcutNoticeReplaceKey(mine());
  return (
    <Row label={props.def.label} hint={hint()?.text} error={hint()?.error}>
      <View class="flex-row items-center gap-1.5">
        <If when={replaceKey()}>
          {(pressed) => (
            <>
              <Button label={t("common.replace")} variant="primary" onPress={() => replace(pressed())} />
              <Button label={t("common.cancel")} variant="secondary" onPress={() => props.notice.set(null)} />
            </>
          )}
        </If>
        <If when={!replaceKey() && !isDefaultBinding(shortcuts(), id) && !recording()}>
          <Button label={t("common.restoreDefault")} variant="ghost" onPress={reset} />
        </If>
        <View
          captureKeys={recording() ? "all" : "none"}
          // Clicking elsewhere gives up recording.
          onFocusOut={stop}
          onKeyDown={(e) => {
            if (!recording()) return;
            const r = recordKey(e);
            if (r.kind === "modifier" || (r.kind === "keys" && r.keys === "escape")) return;
            if (r.kind === "unsupported") {
              stop();
              props.notice.set({ id, kind: "unsupported", key: r.key });
              return;
            }
            take(r.keys);
          }}
        >
          <BaseButton
            ref={(node) => (chip = node)}
            accessibilityLabel={t("settings.shortcuts.keyLabel", { label: props.def.label })}
            accessibilityValue={{ text: keys() === null ? t("settings.shortcuts.unset") : keymap.label(keys()!) }}
            selected={recording()}
            onPress={start}
            class="h-7 min-w-[64px] items-center justify-center rounded-md border border-border bg-card px-2.5 hover:bg-accent selected:border-primary"
          >
            <Text
              class={`${uiText("xs")} tabular-nums ${recording() ? "text-primary" : keys() === null ? "text-faint" : "text-foreground"}`}
            >
              {recording()
                ? t("settings.shortcuts.pressKey")
                : keys() === null
                  ? t("settings.shortcuts.unset")
                  : keymap.label(keys()!)}
            </Text>
          </BaseButton>
        </View>
      </View>
    </Row>
  );
}

const permissionState = () => notificationPermission();

/** How the system's permission reads in the notifications section, and what can be done about it. */
function PermissionRow() {
  const asking = signal(false);
  void refreshNotificationPermission();
  const ask = async () => {
    asking.set(true);
    await requestNotificationPermission();
    asking.set(false);
  };
  const hint = (): { text: string; error?: boolean } => {
    const s = permissionState();
    if (s.kind === "loading") return { text: t("settings.notifications.reading") };
    if (s.kind === "failed") return { text: t("settings.notifications.readFailed", { error: s.error }), error: true };
    switch (s.permission) {
      case "granted":
        return { text: t("settings.notifications.granted") };
      case "default":
        return { text: t("settings.notifications.notGranted") };
      case "denied":
        return { text: t("settings.notifications.denied"), error: true };
      case "unavailable":
        return { text: t("settings.notifications.unavailable"), error: true };
    }
  };
  return (
    <Row label={t("settings.notifications.system")} hint={hint().text} error={hint().error}>
      <If
        when={
          permissionState().kind === "known" && (permissionState() as { permission: string }).permission === "default"
        }
      >
        <Button label={t("settings.notifications.allow")} busy={asking()} onPress={() => void ask()} />
      </If>
      <If when={permissionState().kind === "failed"}>
        <Button label={t("common.retry")} onPress={() => void refreshNotificationPermission()} />
      </If>
    </Row>
  );
}

/** A notification setting: on or off, saved at once. */
const prefToggle = (key: keyof NotificationPrefs, label: string, hint?: string) => (
  <Row label={label} hint={hint}>
    <Toggle
      label={label}
      checked={notificationPrefs()[key]}
      onChange={(checked) => void setNotificationPrefs({ [key]: checked }).catch(unsaved)}
    />
  </Row>
);

/** The notifications: the system's permission, what is told, and how. */
function Notifications() {
  return (
    <>
      <Group>
        <PermissionRow />
      </Group>
      <Group title={t("settings.notifications.contentGroup")}>
        {prefToggle("done", t("settings.notifications.done"), t("settings.notifications.doneHint"))}
        {prefToggle("decision", t("settings.notifications.decision"), t("settings.notifications.decisionHint"))}
        {prefToggle("quota", t("settings.notifications.quota"), t("settings.notifications.quotaHint"))}
      </Group>
      <Group title={t("settings.notifications.deliveryGroup")}>
        {prefToggle("onlyInBackground", t("settings.notifications.onlyInBackground"))}
        {prefToggle("sound", t("settings.notifications.sound"))}
      </Group>
    </>
  );
}

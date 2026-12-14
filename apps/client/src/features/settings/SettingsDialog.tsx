// Settings. A dialog over the window: its title bar, the sections on the left (with icons), the
// chosen one's settings on the right as rows (a label, what it does under it, the control at the right), in groups
// with a heading where a section has more than one.
import { ModalMark } from "../../platform/modals.ts";
import {
  cleanup,
  Clipboard,
  colorScheme,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type JSX,
  type ViewRef,
} from "nsh";
import { Button as BaseButton, Dialog, Input } from "nsh/base";
import { Application } from "nsh/desktop";
import type { Editor, ModelSelection, PermissionMode, ProviderId, ProviderSnapshot } from "@suco/protocol";
import { Folders } from "suco-native";
import {
  Button,
  Choice,
  DotMatrix,
  Icon,
  IconButton,
  type IconName,
  ProviderIcon,
  Toggle,
  TooltipText,
} from "../../components/index.ts";
import { EDITOR_NAMES, openWithSystem } from "../../platform/editor.ts";
import { codeFamily, uiEmphasis, uiFont, uiText } from "../../platform/fonts.ts";
import {
  notificationPermission,
  notificationPrefs,
  refreshNotificationPermission,
  requestNotificationPermission,
  setNotificationPrefs,
} from "../../platform/notifications.ts";
import { recordingShortcut, setShortcuts, shortcuts, summonState } from "../../platform/shortcuts.ts";
import { SETTINGS_SECTION_LABELS } from "../../stores/commandPalette.ts";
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
import { APP_VERSION } from "../../platform/version.ts";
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
  type KeyProblem,
  rebind,
  recordKey,
  resetBinding,
  type ShortcutDef,
  shortcutDef,
  SHORTCUTS,
  type ShortcutId,
} from "../../stores/shortcuts.ts";
import { ACCENTS, CUSTOM_THEME_EXAMPLE, extractThemeTypography } from "../../stores/theme.ts";
import { showToast } from "../../stores/toast.ts";
import {
  DEFAULT_TYPOGRAPHY,
  isDefaultTypography,
  TEXT_SIZES,
  TEXT_WEIGHTS,
  type TextRole,
  type TextStyle,
} from "../../stores/typography.ts";
import {
  accent,
  appearance,
  applyCustomTheme,
  composerSource,
  conversationWidth,
  customTheme,
  ensureThemeFile,
  fontAntialiased,
  reloadThemeFile,
  resetCustomTheme,
  resetTypography,
  savedThemeError,
  savedThemeRetryable,
  setAccent,
  setAppearance,
  setComposerSource,
  setConversationWidth,
  setFontAntialiased,
  setTextStyle,
  themeFilePath,
  typography,
} from "../../stores/ui.ts";
import { defaultModel } from "../session/actions.ts";
import { ModelPicker, PERMISSION_HINTS, PERMISSION_LABELS, PERMISSION_ORDER } from "../session/Pickers.tsx";
import {
  applyDisabledProviderOverrides,
  enabledProviders,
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
import { clearEnvironment, exportAll, type SettingsSection, settingsSection, updateSettings } from "./actions.ts";

/** The sections' names are ⌘K's too (`SETTINGS_SECTION_LABELS`). */
const SECTIONS: readonly { id: SettingsSection; label: string; icon: IconName }[] = [
  { id: "general", label: SETTINGS_SECTION_LABELS.general, icon: "gear" },
  { id: "appearance", label: SETTINGS_SECTION_LABELS.appearance, icon: "palette" },
  { id: "conversation", label: SETTINGS_SECTION_LABELS.conversation, icon: "chat" },
  { id: "providers", label: SETTINGS_SECTION_LABELS.providers, icon: "terminal" },
  { id: "shortcuts", label: SETTINGS_SECTION_LABELS.shortcuts, icon: "keyboard" },
  { id: "permissions", label: SETTINGS_SECTION_LABELS.permissions, icon: "lock" },
  { id: "notifications", label: SETTINGS_SECTION_LABELS.notifications, icon: "bell" },
  { id: "data", label: SETTINGS_SECTION_LABELS.data, icon: "shield" },
  { id: "about", label: SETTINGS_SECTION_LABELS.about, icon: "info" },
];

const settings = () => orchestration().settings;

const EDITORS: readonly Editor[] = ["system", "vscode", "cursor", "zed"];

// Below this width the two font choices no longer fit beside a readable label and hint.
const narrowSettings = () => windowSize().width < 820;

export function SettingsDialog() {
  return (
    <If when={settingsSection()}>
      {(section) => {
        const rememberedTitleModel: { current: ModelSelection | null } = { current: null };
        return (
          <>
            <ModalMark onClose={() => settingsSection.set(null)} />
            <Dialog
              animation="fade"
              accessibilityLabel="设置"
              onOpenChange={({ open }) => {
                if (!open) settingsSection.set(null);
              }}
              backdropClass="bg-black/30"
              class={`h-[640px] max-h-[92%] w-[860px] max-w-[94%] my-auto self-center overflow-hidden rounded-2xl border border-border bg-background shadow-lg ${uiFont()}`}
            >
              <View class="h-12 flex-row items-center justify-between border-b border-border pl-5 pr-3">
                <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(15, 600)} text-foreground`}>设置</Text>
                <IconButton icon="close" size="sm" label="关闭设置" onPress={() => settingsSection.set(null)} />
              </View>
              <View class="flex-1 flex-row">
                <Scroll
                  class={`${narrowSettings() ? "w-40" : "w-52"} shrink-0 border-r border-border`}
                  contentClass="gap-0.5 px-2.5 py-3"
                  role="tablist"
                >
                  <Each of={SECTIONS}>
                    {(s) => (
                      <BaseButton
                        accessibilityLabel={s().label}
                        role="tab"
                        selected={section() === s().id}
                        onPress={() => settingsSection.set(s().id)}
                        class="group min-h-9 flex-row items-center gap-2.5 rounded-lg px-2.5 hover:bg-accent selected:bg-accent"
                      >
                        <Icon
                          name={s().icon}
                          class="text-muted-foreground group-hover:text-foreground group-selected:text-foreground"
                        />
                        <Text
                          class={`${uiText("sm")} text-muted-foreground group-hover:text-foreground group-selected:text-foreground group-selected:${uiEmphasis()}`}
                        >
                          {s().label}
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
                    <Appearance />
                  </If>
                  <If when={section() === "conversation"}>
                    <Conversation rememberedTitleModel={rememberedTitleModel} />
                  </If>
                  <If when={section() === "providers"}>
                    <Providers />
                  </If>
                  <If when={section() === "shortcuts"}>
                    <Shortcuts />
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
function Group(props: { title?: string; children: JSX.Element }) {
  return (
    <View>
      <If when={props.title}>{(t) => <Text class={`pb-1 ${uiText("sm", 600)} text-foreground`}>{t()}</Text>}</If>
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
  showToast(`已修改，但没有保存：${error instanceof Error ? error.message : String(error)}`, { tone: "error" });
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
            onPress={() => props.value !== o().value && props.onChange(o().value)}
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
            onPress={() => props.value !== o().value && props.onChange(o().value)}
            class="min-h-7 justify-center rounded-md px-3 selected:bg-card selected:shadow-sm dark:selected:bg-[#3a3a3a]"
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

function General() {
  const login = signal<boolean | null>(null);
  void Application.launchAtLogin().then(
    (on) => login.set(on),
    () => login.set(false),
  );
  return (
    <>
      <Group>
        <Row label="启动时打开">
          <Segmented
            label="启动时打开"
            value={settings().launchView}
            options={[
              { value: "home", label: "新对话" },
              { value: "last", label: "上次的对话" },
            ]}
            onChange={(launchView) => void updateSettings({ launchView })}
          />
        </Row>
        <Row label="文件打开方式">
          <Choice
            label="文件打开方式"
            items={EDITORS.map((e) => ({ value: e, title: EDITOR_NAMES[e] }))}
            value={settings().editor}
            onChange={(value) => void updateSettings({ editor: value as Editor })}
          />
        </Row>
      </Group>
      <Group title="系统">
        <Row label="登录时启动">
          <Toggle
            label="登录时启动"
            checked={login() === true}
            disabled={login() === null}
            onChange={(checked) => {
              Application.setLaunchAtLogin(checked).then(
                () => login.set(checked),
                (error: unknown) =>
                  showToast(`设置登录时启动失败：${error instanceof Error ? error.message : String(error)}`, {
                    tone: "error",
                  }),
              );
            }}
          />
        </Row>
        <Row label="关闭窗口后留在菜单栏" hint="运行中的任务不会中断">
          <Toggle
            label="关闭窗口后留在菜单栏"
            checked={settings().stayInMenuBar}
            onChange={(checked) => void updateSettings({ stayInMenuBar: checked })}
          />
        </Row>
      </Group>
    </>
  );
}

/** The text roles offered (settings › appearance › 字体): each one's label and what it covers. */
const TEXT_ROLES: readonly { role: TextRole; label: string; hint?: string }[] = [
  { role: "ui", label: "界面字体", hint: "侧栏、顶栏、菜单和面板文字" },
  { role: "reply", label: "对话正文", hint: "Agent 的回复和你发出的消息" },
  { role: "composer", label: "输入框" },
  { role: "code", label: "代码", hint: "行内代码、代码块和 Diff" },
];

const WEIGHT_NAMES: Record<number, string> = { 400: "常规", 500: "中等", 600: "半粗", 700: "粗体" };

/** A choice's title, saying when it is the default. */
const marked = (title: string, isDefault: boolean) => (isDefault ? `${title}（默认）` : title);

/** A role's size and weight, side by side; notes when `theme.json` overrides the size. */
function TextStyleControls(props: { role: TextRole; label: string }) {
  const style = () => typography()[props.role];
  const fileSize = () => {
    const o = extractThemeTypography(customTheme().theme);
    return o[`${props.role}Size`];
  };
  const change = (patch: Partial<TextStyle>) =>
    setTextStyle(props.role, patch).catch((error: unknown) =>
      showToast(`已修改，但没有保存：${error instanceof Error ? error.message : String(error)}`, { tone: "error" }),
    );
  return (
    <View class="max-w-full flex-row flex-wrap items-center gap-2">
      <If when={fileSize() !== null}>
        <Text class={`${uiText("xs")} text-muted-foreground`}>{`主题文件 ${fileSize()} pt`}</Text>
      </If>
      <Choice
        label={`${props.label}字号`}
        items={TEXT_SIZES[props.role].map((size) => ({
          value: String(size),
          title: marked(`${size} pt`, size === DEFAULT_TYPOGRAPHY[props.role].size),
        }))}
        value={String(style().size)}
        onChange={(value) => void change({ size: Number(value) })}
      />
      <Choice
        label={`${props.label}字重`}
        items={TEXT_WEIGHTS.map((weight) => ({
          value: String(weight),
          title: marked(WEIGHT_NAMES[weight] ?? String(weight), weight === DEFAULT_TYPOGRAPHY[props.role].weight),
        }))}
        value={String(style().weight)}
        onChange={(value) => void change({ weight: Number(value) })}
      />
    </View>
  );
}

/** The five accents as swatches, one chosen; distinguishes apply failure from save failure so retries work. */
function AccentSwatches() {
  const saveFailed = signal(false);
  return (
    <View class="flex-row gap-1.5" role="radiogroup" accessibilityLabel="强调色">
      <Each of={ACCENTS}>
        {(a) => (
          <BaseButton
            accessibilityLabel={a().label}
            role="radio"
            selected={accent() === a().id}
            onPress={() => {
              if (accent() === a().id && !saveFailed()) return;
              const result = setAccent(a().id);
              if (!result.ok) {
                showToast(`强调色没有切换：${result.error}`, { tone: "error" });
                return;
              }
              saveFailed.set(false);
              result.saved.catch((error: unknown) => {
                saveFailed.set(true);
                unsaved(error);
              });
            }}
            tooltip={<TooltipText text={a().label} />}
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
      showToast(`无法打开主题文件：${err instanceof Error ? err.message : String(err)}`, { tone: "error" }),
    );
}

/**
 * The theme variables JSON file (`${dataDir}/theme.json`, in place of custom CSS): supports colors,
 * `radius`, `font-ui`, `font-sans`, `font-mono`, and `font-size-{ui,reply,composer,code}`. Invalid entries keep the current theme.
 */
function CustomThemeEditor() {
  const draft = signal(untracked(customTheme).text);
  const error = signal<string | null>(null);
  const filePath = themeFilePath();
  const draftChanged = () => draft() !== customTheme().text;
  const canApply = () => draftChanged() || savedThemeRetryable();
  const apply = () => {
    const result = applyCustomTheme(draft());
    if (!result.ok) {
      error.set(result.error);
      return;
    }
    error.set(null);
    result.saved.catch(unsaved);
  };
  const reset = () => {
    error.set(null);
    draft.set("");
    resetCustomTheme().catch(unsaved);
  };
  const reload = () => {
    void reloadThemeFile().then((result) => {
      if (!result.ok) {
        error.set(result.error);
        return;
      }
      error.set(null);
      draft.set(result.text);
      showToast("已重新读取主题文件");
    });
  };
  const problem = () =>
    error() ?? (savedThemeError() && !draftChanged() ? `已保存的主题没有生效：${savedThemeError()}` : null);
  return (
    <View class="gap-2 border-t border-border py-3">
      <View class="gap-1">
        <Text class={`${uiText("sm")} text-foreground`}>主题变量文件</Text>
        <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>
          支持 theme（radius、font-ui、font-sans、font-mono、font-size-ui/reply/composer/code）与 light、dark 颜色变量
        </Text>
        <If when={filePath}>{(p) => <Text class={`line-clamp-1 font-mono ${uiText(11)} text-faint`}>{p()}</Text>}</If>
      </View>
      <Input
        accessibilityLabel="主题变量 JSON"
        placeholder={CUSTOM_THEME_EXAMPLE}
        value={draft()}
        multiline
        onChange={({ value }) => {
          draft.set(value);
          error.set(null);
        }}
        class="h-36 rounded-lg border border-input bg-card px-3 py-2 text-xs leading-[18px] text-foreground"
        style={{ fontFamily: codeFamily() }}
      />
      <If when={problem()}>{(p) => <Text class={`${uiText("xs", 400, 18)} text-destructive`}>{p()}</Text>}</If>
      <View class="flex-row flex-wrap gap-2">
        <Button label="应用" variant="primary" disabled={!canApply()} onPress={apply} />
        <If when={filePath !== null}>
          <Button label="打开文件" onPress={openThemeFile} />
          <Button label="重新读取" onPress={reload} />
        </If>
        <If when={customTheme().text !== "" || draft() !== ""}>
          <Button label="恢复默认" onPress={reset} />
        </If>
      </View>
    </View>
  );
}

/** How Suco looks: the theme, the accent color, the theme variables and the text sizes. */
function Appearance() {
  return (
    <>
      <Group>
        <Row label="主题">
          <IconSegmented
            label="主题"
            value={appearance()}
            options={[
              { value: "system", label: "跟随系统", icon: "laptop" },
              { value: "light", label: "浅色", icon: "sun" },
              { value: "dark", label: "深色", icon: "moon" },
            ]}
            onChange={(value) =>
              setAppearance(value).catch((error: unknown) =>
                showToast(`外观已切换，但没有保存：${error instanceof Error ? error.message : String(error)}`, {
                  tone: "error",
                }),
              )
            }
          />
        </Row>
        <Row label="强调色">
          <AccentSwatches />
        </Row>
        <Row label="对话宽度">
          <Segmented
            label="对话宽度"
            value={conversationWidth()}
            options={[
              { value: "default", label: "默认" },
              { value: "medium", label: "适中" },
              { value: "wide", label: "较宽" },
              { value: "full", label: "全宽" },
            ]}
            onChange={(value) =>
              void setConversationWidth(value).catch((error: unknown) =>
                showToast(`已切换，但没有保存：${error instanceof Error ? error.message : String(error)}`, {
                  tone: "error",
                }),
              )
            }
          />
        </Row>
      </Group>
      <Group title="字体">
        <Each of={TEXT_ROLES}>
          {(r) => (
            <Row label={r().label} hint={r().hint}>
              <TextStyleControls role={r().role} label={r().label} />
            </Row>
          )}
        </Each>
        <Row label="字体抗锯齿" hint="关闭系统笔画加粗，深色模式下更轻盈">
          <Toggle
            label="字体抗锯齿"
            checked={fontAntialiased()}
            onChange={(value) =>
              void setFontAntialiased(value).catch((error: unknown) =>
                showToast(`已切换，但没有保存：${error instanceof Error ? error.message : String(error)}`, {
                  tone: "error",
                }),
              )
            }
          />
        </Row>
        <If when={!isDefaultTypography(typography()) || !fontAntialiased()}>
          <View class="flex-row border-t border-border py-3">
            <Button
              label="恢复默认"
              onPress={() =>
                void resetTypography().catch((error: unknown) =>
                  showToast(`已恢复默认，但没有保存：${error instanceof Error ? error.message : String(error)}`, {
                    tone: "error",
                  }),
                )
              }
            />
          </View>
        </If>
      </Group>
      <Group title="自定义主题">
        <CustomThemeEditor />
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
    if (avail.kind === "loading" || avail.kind === "ready") return { text: "正在读取模型…", error: false };
    if (avail.kind === "all_disabled") return { text: "没有可用的提供方，请到设置 › 提供方开启", error: false };
    return { text: "没有可用模型", error: false };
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
      return chosen;
    }
    return defaultModel(list, disabled);
  };
  const allDisabled = () => {
    const list = providers();
    return list !== null && list.length > 0 && enabledProviders(list, settings().disabledProviders).length === 0;
  };
  return (
    <>
      <Group title="新对话">
        <Row label="默认模型">
          <If
            when={model()}
            else={
              <Text class={`${uiText("xs")} text-faint`}>
                {allDisabled() ? "没有可用的提供方，请到设置 › 提供方开启" : "没有可用模型"}
              </Text>
            }
          >
            {(m) => (
              <ModelPicker
                liveOnly
                selection={m()}
                placement="bottom"
                align="end"
                onChange={(selection) => updateSettings({ defaultModel: selection })}
              />
            )}
          </If>
        </Row>
        <Row label="默认项目" hint="新对话默认在这里运行">
          <Choice
            label="默认项目"
            items={[{ value: "", title: "无项目" }, ...projects().map((p) => ({ value: p.id, title: p.name }))]}
            value={
              settings().defaultProjectId && orchestration().projects.has(settings().defaultProjectId!)
                ? settings().defaultProjectId
                : ""
            }
            onChange={(value) => void updateSettings({ defaultProjectId: value ? value : null })}
          />
        </Row>
      </Group>
      <Group title="标题">
        <Row label="自动生成标题" hint="首轮回复后用指定模型总结，关闭则截取首条消息">
          <Toggle
            label="自动生成标题"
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
          <Row label="标题模型" hint={titleDisabledHint()}>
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
      <Group title="输入框">
        <Row label="发送键" hint="Enter 发送时按 ⇧ Enter 换行">
          <Segmented
            label="发送键"
            value={settings().sendKey}
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod+enter", label: "⌘ Enter" },
            ]}
            onChange={(sendKey) => void updateSettings({ sendKey })}
          />
        </Row>
        <Row label="Markdown 显示">
          <Segmented
            label="输入框 Markdown"
            value={composerSource() ? "source" : "formatted"}
            options={[
              { value: "formatted", label: "实时排版" },
              { value: "source", label: "源码" },
            ]}
            onChange={(value) =>
              setComposerSource(value === "source").catch((error: unknown) =>
                showToast(`已切换，但没有保存：${error instanceof Error ? error.message : String(error)}`, {
                  tone: "error",
                }),
              )
            }
          />
        </Row>
      </Group>
    </>
  );
}

function providerStatusText(snapshot: ProviderSnapshot, disabled: boolean): { text: string; tone: string } {
  if (disabled) return { text: "已停用", tone: "text-faint" };
  switch (snapshot.status.state) {
    case "ready":
      return { text: "已就绪", tone: "text-muted-foreground" };
    case "not_logged_in":
      return { text: "未登录", tone: "text-warning" };
    case "not_installed":
      return { text: "未安装", tone: "text-muted-foreground" };
    case "version_too_old":
      return { text: "版本过旧", tone: "text-warning" };
    case "checking":
      return { text: "检测中…", tone: "text-muted-foreground" };
    case "error":
      return { text: "检测失败", tone: "text-destructive" };
  }
}

const copyUpdateCommand = (command: string) => {
  Clipboard.writeText(command).then(
    () => showToast("已复制更新命令"),
    (error: unknown) => showToast(`复制失败：${describeFailure(error)}`, { tone: "error" }),
  );
};

function Providers() {
  const checking = signal(false);
  const checkError = signal<string | null>(null);
  const updating = signal<ReadonlySet<ProviderId>>(new Set());
  const updateErrors = signal<ReadonlyMap<ProviderId, string>>(new Map());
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
    const next = new Set(updating());
    if (on) next.add(provider);
    else next.delete(provider);
    updating.set(next);
  };

  const setUpdateError = (provider: ProviderId, error: string | null) => {
    const next = new Map(updateErrors());
    if (error === null) next.delete(provider);
    else next.set(provider, error);
    updateErrors.set(next);
  };

  const checkAll = async () => {
    if (checking()) return;
    checking.set(true);
    checkError.set(null);
    try {
      await connection.request("providers.checkUpdates", {});
    } catch (error) {
      if (alive) checkError.set(describeFailure(error));
    } finally {
      if (alive) checking.set(false);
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
      showToast(result.currentVersion ? `${name} 已更新至 ${result.currentVersion}` : `${name} 更新完成`);
    } catch (error) {
      const msg = describeFailure(error);
      if (alive) setUpdateError(provider, msg);
      showToast(`更新 ${providerDisplayName(provider, providers())} 失败：${msg}`, { tone: "error" });
    } finally {
      if (alive) setUpdating(provider, false);
    }
  };

  return (
    <>
      <View class="gap-3">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 gap-0.5">
            <Text class={`${uiText("sm", 600)} text-foreground`}>提供方</Text>
            <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>
              开启或停用已接入的 Agent，并检查 CLI 更新
            </Text>
          </View>
          <Button
            label={checking() ? "正在检查…" : "检查更新"}
            busy={checking()}
            disabled={checking() || enabledProviders(providers(), effectiveDisabled()).length === 0}
            onPress={() => void checkAll()}
          />
        </View>

        <If when={checkError()}>
          {(error) => (
            <View selectable class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2">
              <Text class={`${uiText("xs", 400, 18)} text-destructive`}>{`检查更新失败：${error()}`}</Text>
            </View>
          )}
        </If>

        <If when={providers()} else={<Text class={`py-3 ${uiText("sm")} text-muted-foreground`}>读取中…</Text>}>
          {(list) => (
            <If
              when={list().length > 0}
              else={<Text class={`py-3 ${uiText("sm")} text-muted-foreground`}>暂无已配置的提供方</Text>}
            >
              <View class="overflow-hidden">
                <View class="-mt-px">
                  <Each of={list()} key={(s) => s.provider}>
                    {(snapshot) => {
                      const p = () => snapshot().provider;
                      const name = () => providerDisplayName(p(), [snapshot()]);
                      const disabled = () => isProviderDisabled(p(), effectiveDisabled());
                      const status = () => providerStatusText(snapshot(), disabled());
                      const version = () => (disabled() ? null : providerCurrentVersion(snapshot()));
                      const update = () => (disabled() ? null : (snapshot().update ?? null));
                      const isUpdating = () => updating().has(p());
                      const updateErr = () => updateErrors().get(p()) ?? null;
                      const inlineAction = () =>
                        disabled() || isUpdating() ? null : providerInlineUpdateAction(update(), name());
                      const upToDateVersion = () => {
                        const info = update();
                        return isProviderUpToDate(version(), info) ? info!.latestVersion : null;
                      };
                      const statusDetail = () => {
                        if (disabled()) return null;
                        const s = snapshot().status;
                        if (s.state === "error") return { text: s.message, error: true };
                        if (s.state === "version_too_old") return { text: `最低要求版本 ${s.minimum}`, error: false };
                        if (s.state === "not_logged_in" || s.state === "not_installed")
                          return { text: s.message, error: false };
                        return null;
                      };
                      return (
                        <View class="gap-1.5 border-t border-border py-3.5">
                          <View class="flex-row items-center gap-3">
                            <ProviderIcon provider={p()} size={18} dim={disabled()} />
                            <View class="min-w-0 flex-1 gap-0.5">
                              <View class="flex-row items-center gap-2">
                                <Text
                                  class={`${uiText("sm", 500)} ${disabled() ? "text-muted-foreground" : "text-foreground"}`}
                                >
                                  {name()}
                                </Text>
                                <If when={version()}>
                                  {(v) => <Text class={`font-mono ${uiText("xs")} text-faint`}>{`v${v()}`}</Text>}
                                </If>
                                <If when={!disabled() && isUpdating()}>
                                  <View tooltip={`正在更新 ${name()}…`} class="h-5 w-5 items-center justify-center">
                                    <DotMatrix size={12} />
                                  </View>
                                </If>
                                <If when={inlineAction()}>
                                  {(action) => (
                                    <BaseButton
                                      accessibilityLabel={action().label}
                                      tooltip={action().tooltip}
                                      onPress={() => {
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
                                <Text class={`${uiText("xs")} ${status().tone}`}>{status().text}</Text>
                                <If when={upToDateVersion()}>
                                  {(latest) => (
                                    <Text tooltip={`已是最新版本（${latest()}）`} class={`${uiText("xs")} text-faint`}>
                                      已是最新
                                    </Text>
                                  )}
                                </If>
                              </View>
                              <If when={statusDetail()}>
                                {(d) => (
                                  <View selectable>
                                    <Text
                                      class={`${uiText("xs", 400, 18)} ${d().error ? "text-destructive" : "text-muted-foreground"}`}
                                    >
                                      {d().text}
                                    </Text>
                                  </View>
                                )}
                              </If>
                            </View>
                            <Toggle
                              label={`启用 ${name()}`}
                              checked={!disabled()}
                              disabled={isUpdating()}
                              onChange={(checked) => toggleProvider(p(), checked)}
                            />
                          </View>

                          <If when={update()?.error}>
                            {(err) => (
                              <View selectable class="pl-[30px]">
                                <Text
                                  class={`${uiText("xs", 400, 18)} text-destructive`}
                                >{`检查更新失败：${err()}`}</Text>
                              </View>
                            )}
                          </If>

                          <If when={updateErr()}>
                            {(err) => (
                              <View selectable class="pl-[30px]">
                                <Text class={`${uiText("xs", 400, 18)} text-destructive`}>{`更新失败：${err()}`}</Text>
                              </View>
                            )}
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>
          )}
        </If>
      </View>
    </>
  );
}

function Permissions() {
  const providerItems = [
    { value: "", title: "跟随默认" },
    ...PERMISSION_ORDER.map((m) => ({ value: m, title: PERMISSION_LABELS[m] })),
  ];
  const providerMode = (p: ProviderId) =>
    providerPermissionOverride(settings().providerPermissionModes, p) ?? settings().defaultPermissionMode;
  return (
    <>
      <Group>
        {/* What the chosen mode allows, under it; the conversation's own mode is switched in its composer. */}
        <Row label="默认权限" hint={PERMISSION_HINTS[settings().defaultPermissionMode]}>
          <Choice
            label="默认权限"
            items={PERMISSION_ORDER.map((m) => ({ value: m, title: PERMISSION_LABELS[m] }))}
            value={settings().defaultPermissionMode}
            onChange={(value) => void updateSettings({ defaultPermissionMode: value as PermissionMode })}
          />
        </Row>
      </Group>
      <Group title="各 Provider">
        <If when={providers()} else={<Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>读取中…</Text>}>
          {(list) => {
            const active = () => enabledProviders(list(), settings().disabledProviders);
            return (
              <If
                when={active().length > 0}
                else={
                  <Text class={`px-4 py-3 ${uiText("sm")} text-muted-foreground`}>
                    没有可用的提供方，请到设置 › 提供方开启
                  </Text>
                }
              >
                <Each of={active()} key={(s) => s.provider}>
                  {(snapshot) => {
                    const p = () => snapshot().provider;
                    const name = () => providerDisplayName(p(), [snapshot()]);
                    const native = () => providerNativeModeLabel(p(), providerMode(p()), [snapshot()]);
                    return (
                      <Row label={name()} hint={native() ? `原生设置：${native()}` : undefined} mono>
                        <Choice
                          label={`${name()} 的默认模式`}
                          items={providerItems}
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
      <Group title="委派">
        <Row label="被委派模型的权限" hint="新建子会话的默认权限">
          <Segmented
            label="被委派模型的权限"
            value={settings().delegationPermission}
            options={[
              { value: "inherit", label: "与当前对话相同" },
              { value: "ask", label: "始终审批" },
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
      folder = await Folders.pick("导出到", "导出");
    } catch (error) {
      showToast(`打不开文件夹选择窗口：${error instanceof Error ? error.message : String(error)}`, { tone: "error" });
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
        <Row label="对话保存位置" hint={dataDir ?? "未知"}>
          <Button label="打开" disabled={dataDir === null} onPress={() => dataDir && openWithSystem(dataDir)} />
        </Row>
        <Row label="保留对话" hint="超过期限没有活动的对话自动归档，置顶的除外">
          <Segmented
            label="保留对话"
            value={settings().retention}
            options={[
              { value: "30", label: "30 天" },
              { value: "90", label: "90 天" },
              { value: "forever", label: "一直保留" },
            ]}
            onChange={(retention) => void updateSettings({ retention })}
          />
        </Row>
        <Row label="导出全部对话" hint="包含委派记录，每个对话一个 Markdown 文件">
          <Button label="导出…" busy={exporting()} onPress={() => void exportTo()} />
        </Row>
        <Row label="清除执行环境数据" hint="删除所有设备共享的对话并恢复默认设置，无法恢复">
          <Button label="清除…" variant="destructive-outline" onPress={() => void clearEnvironment()} />
        </Row>
      </Group>
      <Text class={`-mt-5 ${uiText("xs")} text-faint`}>Suco 不收集使用数据。</Text>
    </>
  );
}

function About() {
  const devPreview = isDevUpdatePreviewAllowed();
  const previewOptions: readonly { value: DevUpdatePreviewMode; label: string }[] = [
    { value: "off", label: "关闭" },
    { value: "available", label: "可下载" },
    { value: "downloading35", label: "35%" },
    { value: "downloading75", label: "75%" },
    { value: "failed", label: "失败" },
    { value: "downloaded", label: "已就绪" },
  ];
  const providerPreviewOptions: readonly { value: DevProviderUpdatePreviewMode; label: string }[] = [
    { value: "off", label: "关闭" },
    { value: "single", label: "单个" },
    { value: "multiple", label: "多个" },
  ];
  return (
    <>
      <Group>
        <Row label="Suco" hint={`版本 ${APP_VERSION}`}>
          <If when={updatesConfigured()}>
            <Button label="检查更新…" onPress={checkForUpdatesNow} />
          </If>
        </Row>
        <If when={updatesConfigured()}>
          <Row label="自动更新" hint="发现新版本时在后台下载，退出 Suco 时安装">
            <Toggle label="自动更新" checked={updates().prefs.auto} onChange={(on) => updateActions.setAuto(on)} />
          </Row>
        </If>
      </Group>
      <If when={devPreview}>
        <Group title="开发预览">
          <Row label="更新图标状态" hint="仅开发模式显示，用于验证侧栏果汁杯与重启弹窗">
            <Segmented
              label="更新图标状态"
              value={devUpdatePreviewMode()}
              options={previewOptions}
              onChange={(mode) => setDevUpdatePreview(mode)}
            />
          </Row>
          <If when={devUpdatePreviewMode() === "downloaded"}>
            <Row label="模拟运行中会话" hint="开启后重启确认弹窗会显示中断提醒">
              <Toggle
                label="模拟运行中会话"
                checked={devPreviewRunningTurns() > 0}
                onChange={(on) => devPreviewRunningTurns.set(on ? 1 : 0)}
              />
            </Row>
          </If>
          <Row label="预览提供方更新图标" hint="仅开发模式显示，用于验证侧栏提供方更新图标">
            <Segmented
              label="预览提供方更新图标"
              value={devProviderUpdatePreviewMode()}
              options={providerPreviewOptions}
              onChange={(mode) => setDevProviderUpdatePreview(mode)}
            />
          </Row>
        </Group>
      </If>
    </>
  );
}

/** What stands in the way of a key, said in a line under the shortcut. */
function problemText(problem: KeyProblem, keys: string): string {
  switch (problem.kind) {
    case "needsModifier":
      return "需要搭配 ⌘、⌃ 或 ⌥";
    case "fixed":
      return "Esc 固定用于停止和关闭";
    case "reserved":
      return `${keymap.label(keys)} 用于${problem.use}`;
    case "conflict":
      return `${keymap.label(keys)} 已用于「${shortcutDef(problem.with).label}」`;
    case "invalid":
      return "无法识别这个按键";
  }
}

/** Under a shortcut: why its new key was not taken, and for a key another one has, that key to take it over with. */
type ShortcutNotice = { id: ShortcutId; text: string; replace?: string };

const saveShortcuts = (bindings: Bindings) => setShortcuts(bindings).catch(unsaved);

/** The shortcuts: each one's key, pressed to record a new one; Esc's is fixed. */
function Shortcuts() {
  const notice = signal<ShortcutNotice | null>(null);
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
            <Row label={f().label} hint="固定，也用于关闭菜单和弹窗">
              <KeyChip text={keymap.label(f().keys)} />
            </Row>
          )}
        </Each>
      </Group>
      <If when={!isDefaultBindings(shortcuts())}>
        <View class="-mt-5 flex-row border-t border-border py-3">
          <Button label="全部恢复默认" onPress={resetAll} />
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
  if (state.kind === "taken") return { text: "已被其他应用占用，未生效", error: true };
  if (state.kind === "failed") return { text: `未生效：${state.error}`, error: true };
  if (state.kind === "active") return { text: "在任何应用里按下都会打开 Suco", error: false };
  return undefined;
}

function ShortcutRow(props: {
  def: ShortcutDef;
  notice: ReturnType<typeof signal<ShortcutNotice | null>>;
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
    props.notice.set({
      id,
      text: problemText(result.problem, pressed),
      ...(result.problem.kind === "conflict" ? { replace: pressed } : {}),
    });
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
    const def = props.def.defaultKeys;
    props.notice.set({
      id,
      text: problemText(result.problem, def),
      ...(result.problem.kind === "conflict" ? { replace: def } : {}),
    });
  };
  const hint = () => {
    const n = mine();
    if (n) return { text: n.text, error: true };
    if (recording()) return { text: "按下新的组合键，Esc 取消，Delete 清除", error: false };
    if (props.def.global && keys() !== null) return summonHint();
    return undefined;
  };
  return (
    <Row label={props.def.label} hint={hint()?.text} error={hint()?.error}>
      <View class="flex-row items-center gap-1.5">
        <If when={mine()?.replace}>
          {(pressed) => (
            <>
              <Button label="替换" variant="primary" onPress={() => replace(pressed())} />
              <Button label="取消" variant="secondary" onPress={() => props.notice.set(null)} />
            </>
          )}
        </If>
        <If when={!mine()?.replace && !isDefaultBinding(shortcuts(), id) && !recording()}>
          <Button label="恢复默认" variant="ghost" onPress={reset} />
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
              props.notice.set({ id, text: `不支持这个键：${r.key}` });
              return;
            }
            take(r.keys);
          }}
        >
          <BaseButton
            ref={(node) => (chip = node)}
            accessibilityLabel={`${props.def.label}的快捷键`}
            accessibilityValue={{ text: keys() === null ? "未设置" : keymap.label(keys()!) }}
            selected={recording()}
            onPress={start}
            class="h-7 min-w-[64px] items-center justify-center rounded-md border border-border bg-card px-2.5 hover:bg-accent selected:border-primary"
          >
            <Text
              class={`${uiText("xs")} tabular-nums ${recording() ? "text-primary" : keys() === null ? "text-faint" : "text-foreground"}`}
            >
              {recording() ? "请按键" : keys() === null ? "未设置" : keymap.label(keys()!)}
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
    if (s.kind === "loading") return { text: "正在读取" };
    if (s.kind === "failed") return { text: `读取失败：${s.error}`, error: true };
    switch (s.permission) {
      case "granted":
        return { text: "已允许" };
      case "default":
        return { text: "尚未允许，Suco 还不能发送系统通知" };
      case "denied":
        return { text: "已拒绝，可在系统设置的通知里为 Suco 打开", error: true };
      case "unavailable":
        return { text: "当前版本无法发送系统通知（未签名的开发版只能显示应用内提示）", error: true };
    }
  };
  return (
    <Row label="系统通知" hint={hint().text} error={hint().error}>
      <If
        when={
          permissionState().kind === "known" && (permissionState() as { permission: string }).permission === "default"
        }
      >
        <Button label="允许通知" busy={asking()} onPress={() => void ask()} />
      </If>
      <If when={permissionState().kind === "failed"}>
        <Button label="重试" onPress={() => void refreshNotificationPermission()} />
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
      <Group title="通知内容">
        {prefToggle("done", "任务完成", "运行结束，委派完成或失败")}
        {prefToggle("decision", "需要你决定", "待审批和等你回答的问题")}
        {prefToggle("quota", "额度提醒", "额度用到 80% 和 95% 时")}
      </Group>
      <Group title="方式">
        {prefToggle("onlyInBackground", "只在 Suco 不在前台时通知")}
        {prefToggle("sound", "提示音")}
      </Group>
    </>
  );
}

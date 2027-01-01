import { RuntimePath, type ProviderSnapshot, type ProviderRuntimePreference } from "@suco/protocol/client";
import { Clipboard, cleanup, effect, keymap, openUrl, signal, type Signal, Text, View } from "nsh";
import { Button as BaseButton, Input, Progress } from "nsh/base";
import { homedir } from "os";
import { Button, Chevron, Choice, DotMatrix, Icon, IconButton, RADIUS, TooltipText } from "../../components/index.ts";
import { PRESS } from "../../components/motion.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import {
  canShowExternalUpdateGuide,
  isProviderRebindPending,
  localVersionAction,
  providerDisplayName,
  providerUpdateBanner,
  type ProviderUpdateBanner,
  resolveExternalUpdateInfo,
  runtimeSuccessMessage,
} from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { saveSettings, updateSettings } from "./actions.ts";
import {
  canCancelRuntime,
  clearRuntimeNotice,
  downloadPercent,
  progressText,
  runRuntime,
  runtimeBusy,
  runtimeNotice,
} from "./runtimeSetup.ts";

export type ProviderPanel = "how" | "cli" | null;

const modeLabel = (mode: ProviderRuntimePreference["mode"]) =>
  t(mode === "custom" ? "settings.providers.cliCustom" : `runtime.${mode}`);

function formatHomePath(file: string): string {
  const home = homedir();
  return file.startsWith(home + "/") ? "~" + file.slice(home.length) : file;
}

function copy(text: string | null, kind: "path" | "command") {
  if (!text) return;
  void Clipboard.writeText(text).then(
    () => showToast(t(kind === "path" ? "resources.copiedPath" : "settings.providers.copiedUpdateCommand")),
    (error: unknown) => showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" }),
  );
}

function openOfficialGuide(url: string) {
  void openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(t("settings.providers.guideOpenNoApp"), { tone: "error" });
    },
    (error: unknown) =>
      showToast(t("settings.providers.guideOpenFailed", { error: describeFailure(error) }), { tone: "error" }),
  );
}

type RowProps = { snapshot: ProviderSnapshot; locked: boolean };

export function ProviderStatusAction(props: RowProps) {
  const state = () => props.snapshot.status.state;
  const login = () => state() === "not_logged_in" && props.snapshot.runtime?.loginSupported;
  const install = () => state() === "not_installed" && props.snapshot.runtime?.managedSupported;
  return (
    <If when={login() || install()}>
      <Button
        size="sm"
        variant="secondary"
        label={t(login() ? "runtime.signIn" : "runtime.install")}
        disabled={props.locked || connection.status().phase !== "ready"}
        onPress={() => void runRuntime(props.snapshot.provider, login() ? "login" : "install")}
      />
    </If>
  );
}

function OperationProgress(props: { snapshot: ProviderSnapshot }) {
  const provider = () => props.snapshot.provider;
  const percent = () => downloadPercent(provider());
  return (
    <View class={`min-h-10 flex-row items-center gap-2.5 ${RADIUS.lg} bg-primary/10 px-3 py-2`}>
      <If when={percent() === null}>
        <DotMatrix size={12} />
      </If>
      <Text class={uiText("xs", 500) + " tabular-nums text-action dark:text-primary"}>{progressText(provider())}</Text>
      <View class="min-w-0 flex-1">
        <If when={percent() !== null}>
          <Progress
            accessibilityLabel={progressText(provider())}
            value={percent() ?? 0}
            trackClass="h-1.5 overflow-hidden rounded-full bg-primary/20"
            indicatorClass="h-1.5 rounded-full bg-primary"
          />
        </If>
      </View>
      <If when={canCancelRuntime(props.snapshot)}>
        <Button
          size="sm"
          variant="ghost"
          label={t("common.cancel")}
          onPress={() => void runRuntime(provider(), "cancel")}
        />
      </If>
    </View>
  );
}

function PathBox(props: { path: string; providerName: string }) {
  return (
    <View class={`flex-row items-center gap-2 ${RADIUS.md} border border-border bg-card px-2.5 py-1.5`}>
      <Text
        tooltip={<TooltipText text={props.path} />}
        style={{ textOverflow: "ellipsis-middle" }}
        class={uiText("xs") + " min-w-0 flex-1 line-clamp-1 font-mono text-foreground/85"}
      >
        {formatHomePath(props.path)}
      </Text>
      <IconButton
        icon="copy"
        size="xs"
        label={t("runtime.copyPathLabel", { name: props.providerName })}
        tooltip={t("runtime.copyPath")}
        onPress={() => copy(props.path, "path")}
      />
    </View>
  );
}

type UpdateProps = RowProps & {
  refreshing: boolean;
  refresh: () => Promise<void>;
};

function ExternalUpdateGuide(props: UpdateProps) {
  const id = () => props.snapshot.provider;
  const name = () => providerDisplayName(id(), [props.snapshot]);
  const info = () => resolveExternalUpdateInfo(props.snapshot);
  const showCommand = signal(false);
  effect(() => {
    if (!info().command) showCommand.set(false);
  });

  return (
    <View class="gap-2.5 pb-3">
      <If
        when={info().command}
        else={
          <>
            <Text class={uiText("xs", 400, 18) + " text-muted-foreground"}>
              {t("settings.providers.guideManualHint", { name: name() })}
            </Text>
            <If when={info().executable}>{(file) => <PathBox path={file()} providerName={name()} />}</If>
          </>
        }
      >
        {(command) => (
          <View class="flex-row items-center gap-3">
            <Text class={uiText("xs", 400, 18) + " min-w-0 flex-1 text-muted-foreground"}>
              {t("settings.providers.guideTerminalHint")}
            </Text>
            <Button
              size="sm"
              variant="secondary"
              icon="copy"
              label={t("runtime.copy")}
              onPress={() => copy(command(), "command")}
            />
          </View>
        )}
      </If>

      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="min-w-0 flex-1 items-start">
          <If
            when={info().command}
            else={
              <If when={info().guideUrl}>
                {(url) => (
                  <BaseButton
                    accessibilityLabel={t("settings.providers.guideOfficialDocs")}
                    onPress={() => openOfficialGuide(url())}
                    class={`group min-h-7 flex-row items-center gap-1 ${PRESS}`}
                  >
                    <Text class={uiText("xs", 500) + " text-action group-hover:underline dark:text-primary"}>
                      {t("settings.providers.guideOfficialDocs")}
                    </Text>
                    <Icon name="externalLink" size={12} class="text-action dark:text-primary" />
                  </BaseButton>
                )}
              </If>
            }
          >
            <BaseButton
              accessibilityLabel={t(
                showCommand() ? "settings.providers.guideHideCommand" : "settings.providers.guideShowCommand",
              )}
              expanded={showCommand()}
              onPress={() => showCommand.set(!showCommand())}
              class="group min-h-7 flex-row items-center gap-1"
            >
              <Chevron size={12} open={showCommand()} tint="text-faint group-hover:text-foreground" />
              <Text class={uiText("xs") + " text-muted-foreground group-hover:text-foreground"}>
                {t(showCommand() ? "settings.providers.guideHideCommand" : "settings.providers.guideShowCommand")}
              </Text>
            </BaseButton>
          </If>
        </View>
        <Button
          size="sm"
          variant="secondary"
          label={t("settings.providers.recheck")}
          busy={props.refreshing}
          disabled={props.locked}
          onPress={() => void props.refresh()}
        />
      </View>
      <If when={showCommand() ? info().command : null}>
        {(command) => (
          <View selectable class={`${RADIUS.md} border border-border bg-card px-2.5 py-2`}>
            <Text class={uiText("xs", 400, 18) + " font-mono text-foreground/90"}>{command()}</Text>
          </View>
        )}
      </If>

      <If when={info().managedSupported}>
        <View class="flex-row items-center gap-3 border-t border-border pt-2.5">
          <Text class={uiText("xs", 400, 18) + " min-w-0 flex-1 text-muted-foreground"}>
            {t("settings.providers.guideSwitchManagedHint")}
          </Text>
          <Button
            size="sm"
            variant="ghost"
            label={t("runtime.switchManaged")}
            disabled={props.locked}
            onPress={() => void runRuntime(id(), "install")}
          />
        </View>
      </If>
    </View>
  );
}

function UpdateSummary(props: { banner: ProviderUpdateBanner }) {
  const minimum = () => props.banner.kind === "minimum";
  const label = () =>
    props.banner.kind === "minimum"
      ? t("settings.providers.bannerMinimum", { version: props.banner.minimum })
      : t("settings.providers.bannerNewVersion", { version: props.banner.latestVersion });

  return (
    <View class="min-w-0 flex-1 flex-row items-center gap-2">
      <Icon
        name={minimum() ? "warning" : "providerUpdate"}
        size={16}
        class={minimum() ? "text-destructive" : "text-action dark:text-primary"}
      />
      <Text class={uiText(13, 500) + " min-w-0 flex-1 tabular-nums text-foreground"}>{label()}</Text>
    </View>
  );
}

export function ProviderUpdateRow(
  props: UpdateProps & {
    howOpen: boolean;
    onToggleHow: () => void;
  },
) {
  const id = () => props.snapshot.provider;
  const notice = () => runtimeNotice(id());
  const locked = () => props.locked || connection.status().phase !== "ready";
  const banner = () => providerUpdateBanner(props.snapshot);
  const canShowGuide = () => canShowExternalUpdateGuide(props.snapshot, runtimeBusy(id()));
  const toggleLabel = () => t(props.howOpen ? "settings.providers.collapse" : "settings.providers.howToUpdate");

  return (
    <If when={runtimeBusy(id()) || notice() || banner()}>
      <View class="pt-1.5 pl-[32px]">
        <If
          when={runtimeBusy(id())}
          else={
            <View class={`${RADIUS.lg} bg-muted/50 px-3`}>
              <View class="min-h-11 flex-row flex-wrap items-center gap-2 py-2">
                <If when={notice() ? null : banner()}>{(info) => <UpdateSummary banner={info()} />}</If>
                <If when={notice()}>
                  {(failure) => (
                    <View selectable class="min-w-0 flex-1">
                      <Text class={uiText("xs", 400, 18) + " text-destructive"}>{failure().text}</Text>
                    </View>
                  )}
                </If>
                <If when={canShowGuide()}>
                  <BaseButton
                    accessibilityLabel={toggleLabel()}
                    expanded={props.howOpen}
                    disabled={locked()}
                    onPress={props.onToggleHow}
                    class={`group min-h-7 shrink-0 flex-row items-center gap-1 ${RADIUS.md} px-2 hover:bg-accent disabled:opacity-50 ${PRESS}`}
                  >
                    <Text class={uiText("xs", 500) + " text-foreground/80 group-hover:text-foreground"}>
                      {toggleLabel()}
                    </Text>
                    <Chevron size={12} open={props.howOpen} tint="text-muted-foreground group-hover:text-foreground" />
                  </BaseButton>
                </If>
                <If when={notice()}>
                  {(failure) => (
                    <Button
                      size="sm"
                      variant="secondary"
                      label={t(failure().retry === "refresh" ? "settings.providers.recheck" : "common.retry")}
                      disabled={locked()}
                      onPress={() => {
                        const retry = failure().retry;
                        if (retry === "refresh") void props.refresh();
                        else
                          void runRuntime(
                            id(),
                            retry,
                            retry === "update" ? props.snapshot.runtime?.externalUpdate?.targetId : undefined,
                          );
                      }}
                    />
                  )}
                </If>
                <If
                  when={
                    !notice() &&
                    (props.snapshot.runtime?.source === "managed" || !!props.snapshot.runtime?.externalUpdate)
                  }
                >
                  <Button
                    size="sm"
                    variant="secondary"
                    label={t("runtime.update")}
                    disabled={locked()}
                    onPress={() => void runRuntime(id(), "update", props.snapshot.runtime?.externalUpdate?.targetId)}
                  />
                </If>
              </View>
              <If when={props.howOpen && canShowGuide()}>
                <ExternalUpdateGuide
                  snapshot={props.snapshot}
                  locked={locked()}
                  refreshing={props.refreshing}
                  refresh={props.refresh}
                />
              </If>
            </View>
          }
        >
          <OperationProgress snapshot={props.snapshot} />
        </If>
      </View>
    </If>
  );
}

export function ProviderCliSettings(
  props: RowProps & {
    saving: Signal<boolean>;
    refreshing: boolean;
    refresh: () => Promise<void>;
    open: boolean;
    onToggle: () => void;
  },
) {
  const id = () => props.snapshot.provider;
  const name = () => providerDisplayName(id(), [props.snapshot]);
  const runtime = () => props.snapshot.runtime!;
  const savedPath = () => {
    const pref = orchestration().settings.providerRuntimes[id()];
    return pref?.mode === "custom" ? pref.path : "";
  };
  const draft = signal<string | null>(null);
  const error = signal<string | null>(null);
  const locked = () => props.saving() || props.locked || connection.status().phase !== "ready";
  const path = () => {
    const value = draft()?.trim() ?? "";
    return value.startsWith("~/") ? homedir() + value.slice(1) : value;
  };
  const valid = () =>
    RuntimePath.safeParse(path()).success && runtime().customNames.includes(path().split("/").at(-1) ?? "");
  const canApply = () => !locked() && valid() && path() !== savedPath();
  const source = () => runtime().source;
  const direction = () => localVersionAction(runtime().managedVersion, runtime().previousVersion);
  const sourceTitle = () => t("runtime.sourceLabel", { name: name() });
  const description = () => modeLabel(runtime().mode);
  const modes = () =>
    (["system", "managed", "custom"] as const)
      .filter((mode) => mode !== "managed" || runtime().managedSupported)
      .map((mode) => ({
        value: mode,
        title:
          modeLabel(mode) + (mode === "managed" && runtime().managedVersion ? " · v" + runtime().managedVersion : ""),
      }));
  const edit = (value: string | null) => {
    error.set(null);
    draft.set(value);
  };
  const cancel = () => {
    if (!props.saving()) edit(null);
  };
  effect(() => {
    if (!props.open && draft() !== null) edit(null);
  });
  effect(() => {
    if (props.open && draft() !== null) cleanup(keymap.bind("escape", cancel, { when: "always", overFocused: true }));
  });
  const apply = async (pref: ProviderRuntimePreference) => {
    if (locked()) return;
    props.saving.set(true);
    clearRuntimeNotice(id());
    const version = runtime().managedVersion;
    const patch = { providerRuntimes: { [id()]: pref } };
    try {
      if (pref.mode === "custom") {
        error.set(null);
        const result = await saveSettings(patch);
        if (result.ok) edit(null);
        else error.set(result.error);
      } else if ((await updateSettings(patch)) && pref.mode === "managed") {
        showToast(runtimeSuccessMessage("switch", name(), version));
      }
    } finally {
      props.saving.set(false);
    }
  };
  const submit = () => {
    if (canApply()) void apply({ mode: "custom", path: path() });
  };
  const choose = (value: string) => {
    if (locked()) return;
    const mode = modes().find((m) => m.value === value)?.value;
    if (!mode) return;
    if (mode === "custom") {
      edit(savedPath());
      return;
    }
    edit(null);
    if (mode === runtime().mode) return;
    if (mode === "managed" && !runtime().managedVersion) void runRuntime(id(), "install");
    else void apply({ mode });
  };
  const validation = () =>
    path() && !valid() ? t("runtime.invalid", { names: runtime().customNames.join(" / ") }) : error();

  return (
    <View class="pl-[32px] pt-1">
      <BaseButton
        accessibilityLabel={t("settings.providers.cliSettingsLabel", { name: name() })}
        expanded={props.open}
        class="group min-h-8 w-full flex-row items-center gap-1.5"
        onPress={() => {
          if (props.open) cancel();
          props.onToggle();
        }}
      >
        <Chevron size={12} open={props.open} tint="text-faint group-hover:text-foreground" />
        <Text class={uiText(13) + " text-foreground/80 group-hover:text-foreground"}>
          {t("settings.providers.cliSettings")}
        </Text>
        <Text class={uiText("xs") + " min-w-0 flex-1 text-right text-muted-foreground"}>{description()}</Text>
      </BaseButton>

      <If when={props.open}>
        <View class={`mt-1 gap-3 ${RADIUS.lg} bg-muted/50 p-3`}>
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <Text class={uiText(13) + " text-foreground"}>{t("runtime.title")}</Text>
            <Choice
              label={sourceTitle()}
              value={draft() !== null ? "custom" : runtime().mode}
              items={modes()}
              disabled={locked()}
              onChange={choose}
              class="w-52"
              listClass="max-h-56"
            />
          </View>

          <If
            when={draft() !== null}
            else={
              <>
                <If when={runtime().executable}>
                  {(file) => (
                    <View class="gap-1.5 border-t border-border pt-2.5">
                      <Text class={uiText("xs") + " text-muted-foreground"}>{t("settings.providers.executable")}</Text>
                      <PathBox path={file()} providerName={name()} />
                    </View>
                  )}
                </If>
                <View class="flex-row flex-wrap items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1">
                    <If when={runtime().mode === "custom"}>
                      <Button
                        size="sm"
                        variant="ghost"
                        label={t("settings.providers.editPath")}
                        disabled={locked()}
                        onPress={() => edit(savedPath())}
                      />
                    </If>
                    <If
                      when={
                        runtime().externalUpdate?.mode === "checkAndUpdate" &&
                        !isProviderRebindPending(props.snapshot) &&
                        !providerUpdateBanner(props.snapshot) &&
                        !runtimeNotice(id())
                      }
                    >
                      <Button
                        size="sm"
                        variant="secondary"
                        label={t("runtime.checkAndUpdate")}
                        disabled={locked()}
                        onPress={() =>
                          void runRuntime(id(), "update", props.snapshot.runtime?.externalUpdate?.targetId)
                        }
                      />
                    </If>
                    <If when={source() === "managed" && direction()}>
                      <Button
                        size="sm"
                        variant="ghost"
                        label={t(direction() === "restore" ? "runtime.restore" : "runtime.rollback", {
                          version: runtime().previousVersion ?? "",
                        })}
                        disabled={locked()}
                        onPress={() => void runRuntime(id(), "rollback")}
                      />
                    </If>
                  </View>
                  <Button
                    size="sm"
                    variant="secondary"
                    label={t("settings.providers.recheck")}
                    busy={props.refreshing}
                    disabled={locked()}
                    onPress={() => void props.refresh()}
                  />
                </View>
              </>
            }
          >
            <View class="gap-2 border-t border-border pt-2.5">
              <Text class={uiText("xs") + " text-muted-foreground"}>
                {t("runtime.current", { source: description() })}
              </Text>
              <Input
                accessibilityLabel={t("settings.providers.cliCustom")}
                placeholder={"~/.local/bin/" + runtime().customNames[0]}
                value={draft() ?? ""}
                readonly={locked()}
                autoFocus
                selectTextOnFocus
                spellCheck={false}
                onChange={({ value }) => edit(value)}
                onSubmit={submit}
                class={
                  uiText("xs") +
                  ` h-8 ${RADIUS.md} border bg-card px-2 font-mono ` +
                  (validation() ? "border-destructive" : "border-input")
                }
              />
              <If when={validation()}>
                {(message) => (
                  <View selectable>
                    <Text class={uiText("xs", 400, 18) + " text-destructive"}>{message()}</Text>
                  </View>
                )}
              </If>
              <View class="flex-row justify-end gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  label={t("common.cancel")}
                  disabled={props.saving()}
                  onPress={cancel}
                />
                <Button
                  size="sm"
                  variant={canApply() ? "primary" : "secondary"}
                  label={t("common.apply")}
                  disabled={!canApply()}
                  onPress={submit}
                />
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

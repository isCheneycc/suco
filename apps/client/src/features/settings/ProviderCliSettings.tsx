import { RuntimePath, type ProviderSnapshot, type ProviderRuntimePreference } from "@suco/protocol";
import { Clipboard, cleanup, effect, keymap, signal, type Signal, Text, View } from "nsh";
import { Button as BaseButton, Input, Progress } from "nsh/base";
import { homedir } from "os";
import { Button, Chevron, Choice, DotMatrix, Icon, IconButton, MenuRow, PopupMenu } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { localVersionAction, runtimeSuccessMessage, externalUpdatePlacement } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { saveSettings, updateSettings } from "./actions.ts";
import {
  cancelling,
  clearRuntimeNotice,
  downloadPercent,
  progressText,
  runRuntime,
  runtimeBusy,
  runtimeNotice,
} from "./runtimeSetup.ts";

const modeLabel = (mode: ProviderRuntimePreference["mode"]) =>
  t(mode === "custom" ? "settings.providers.cliCustom" : `runtime.${mode}`);

function copy(text: string | null, kind: "path" | "command") {
  if (!text) return;
  void Clipboard.writeText(text).then(
    () => showToast(t(kind === "path" ? "resources.copiedPath" : "settings.providers.copiedUpdateCommand")),
    (error: unknown) => showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" }),
  );
}

function updateLabel(snapshot: ProviderSnapshot) {
  if (snapshot.status.state === "version_too_old")
    return t("settings.providers.minimumVersion", { minimum: snapshot.status.minimum });
  const info = snapshot.update;
  return info?.hasUpdate && !info.error && info.latestVersion
    ? t("provider.newVersion", { version: info.latestVersion })
    : null;
}

function commandPlacement(snapshot: ProviderSnapshot) {
  return externalUpdatePlacement(
    snapshot.runtime?.source ?? null,
    !!updateLabel(snapshot),
    runtimeBusy(snapshot.provider),
    !!runtimeNotice(snapshot.provider),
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
  const phase = () => props.snapshot.runtime?.progress?.phase;
  const percent = () => downloadPercent(provider());
  return (
    <View class="min-h-7 flex-row items-center gap-2">
      <If when={percent() === null}>
        <DotMatrix size={12} />
      </If>
      <Text class={uiText("xs") + " tabular-nums text-muted-foreground"}>{progressText(provider())}</Text>
      <View class="min-w-0 flex-1">
        <If when={percent() !== null}>
          <Progress
            accessibilityLabel={progressText(provider())}
            value={percent() ?? 0}
            trackClass="h-1.5 overflow-hidden rounded-full bg-muted"
            indicatorClass="h-1.5 rounded-full bg-primary"
          />
        </If>
      </View>
      <If when={phase() !== "switch" && phase() !== "refresh" && !cancelling(provider())}>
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

function UpdateOptions(props: RowProps) {
  const runtime = () => props.snapshot.runtime!;
  const menuOpen = signal(false);
  effect(() => {
    if (props.locked) menuOpen.set(false);
  });
  // PopupMenu owns keyboard activation and return focus. Its trigger must not nest another button.
  return (
    <PopupMenu
      label={t("runtime.view")}
      align="end"
      placement="bottom"
      wide
      trigger={
        <View
          class={
            "min-h-7 flex-row items-center justify-center gap-1.5 rounded-[6px] px-2.5 bg-secondary hover:bg-foreground/10 dark:bg-foreground/10 dark:hover:bg-foreground/20 text-foreground" +
            (props.locked ? " opacity-50" : "")
          }
        >
          <Text class={uiText(12, 500)}>{t("runtime.view")}</Text>
          <Icon name="chevronDown" size={12} />
        </View>
      }
      open={menuOpen() && !props.locked}
      onOpenChange={(open) => menuOpen.set(open && !props.locked)}
    >
      <If when={runtime().managedSupported}>
        <MenuRow
          label={t("runtime.switchManaged")}
          description={t("runtime.external")}
          disabled={props.locked}
          onSelect={() => {
            if (!props.locked) void runRuntime(props.snapshot.provider, "install");
          }}
        />
      </If>
      <If when={runtime().updateCommand}>
        <MenuRow
          label={t("runtime.copy")}
          disabled={props.locked}
          onSelect={() => copy(runtime().updateCommand, "command")}
        />
      </If>
    </PopupMenu>
  );
}

export function ProviderUpdateRow(props: RowProps & { refresh: () => Promise<void> }) {
  const id = () => props.snapshot.provider;
  const notice = () => runtimeNotice(id());
  const locked = () => props.locked || connection.status().phase !== "ready";
  const runtime = () => props.snapshot.runtime;
  const label = () => updateLabel(props.snapshot);
  return (
    <If when={runtimeBusy(id()) || notice() || label()}>
      <View class="pl-[30px]">
        <If when={runtimeBusy(id())}>
          <OperationProgress snapshot={props.snapshot} />
        </If>
        <If when={runtimeBusy(id()) ? null : notice()}>
          {(failure) => (
            <View class="min-h-7 flex-row items-center gap-2">
              <View selectable class="min-w-0 flex-1">
                <Text class={uiText("xs", 400, 18) + " text-destructive"}>{failure().text}</Text>
              </View>
              <If when={commandPlacement(props.snapshot) === "retry" && runtime()?.updateCommand}>
                <UpdateOptions snapshot={props.snapshot} locked={locked()} />
              </If>
              <Button
                size="sm"
                variant="secondary"
                label={t("common.retry")}
                disabled={locked()}
                onPress={() => {
                  const retry = failure().retry;
                  if (retry === "refresh") void props.refresh();
                  else void runRuntime(id(), retry);
                }}
              />
            </View>
          )}
        </If>
        <If when={!runtimeBusy(id()) && !notice() && label()}>
          <View class="min-h-7 flex-row items-center gap-2">
            <Text class={uiText("xs", 400, 18) + " min-w-0 flex-1 text-muted-foreground"}>{label()}</Text>
            <If when={runtime()?.source === "managed"}>
              <Button
                size="sm"
                variant="secondary"
                label={t("runtime.update")}
                disabled={locked()}
                onPress={() => void runRuntime(id(), "update")}
              />
            </If>
            <If
              when={
                commandPlacement(props.snapshot) === "update" &&
                (runtime()?.managedSupported || runtime()?.updateCommand)
              }
            >
              <UpdateOptions snapshot={props.snapshot} locked={locked()} />
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

export function ProviderCliSettings(props: RowProps & { saving: Signal<boolean> }) {
  const id = () => props.snapshot.provider;
  const name = () => props.snapshot.displayName;
  const runtime = () => props.snapshot.runtime!;
  const savedPath = () => {
    const pref = orchestration().settings.providerRuntimes[id()];
    return pref?.mode === "custom" ? pref.path : "";
  };
  const open = signal(false);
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
  const title = () => t("runtime.sourceLabel", { name: name() });
  const description = () =>
    runtime().mode === "auto" && source()
      ? modeLabel("auto") + " · " + modeLabel(source()!)
      : modeLabel(runtime().mode);
  const modes = () =>
    (["auto", "managed", "system", "custom"] as const)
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
    if (open() && draft() !== null) cleanup(keymap.bind("escape", cancel, { when: "always", overFocused: true }));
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
    <View class="pl-[30px] gap-1.5">
      <View class="min-h-9 flex-row items-center gap-2">
        <BaseButton
          accessibilityLabel={title()}
          expanded={open()}
          class="group min-h-9 min-w-0 flex-1 flex-row items-center gap-1.5"
          onPress={() => {
            if (open()) cancel();
            open.set(!open());
          }}
        >
          <Chevron size={12} open={open()} tint="text-faint group-hover:text-foreground" />
          <Text class={uiText("sm") + " text-foreground/80"}>{t("runtime.title")}</Text>
          <If when={!open()}>
            <Text class={uiText("xs") + " min-w-0 flex-1 text-right text-muted-foreground"}>{description()}</Text>
          </If>
        </BaseButton>
        <If when={open()}>
          <Choice
            label={title()}
            value={draft() !== null ? "custom" : runtime().mode}
            items={modes()}
            disabled={locked()}
            onChange={choose}
            class="w-56"
            listClass="max-h-56"
          />
        </If>
      </View>
      <If when={open() && draft() === null}>
        <If when={runtime().executable}>
          {(file) => (
            <View class="min-h-7 flex-row items-center gap-2">
              <Text class={uiText("xs") + " text-muted-foreground"}>
                {runtime().mode === "auto" && source() ? modeLabel(source()!) : t("settings.providers.cliPath")}
              </Text>
              <Text
                tooltip={file()}
                style={{ textOverflow: "ellipsis-middle" }}
                class={uiText("xs") + " min-w-0 flex-1 line-clamp-1 font-mono text-muted-foreground"}
              >
                {file().startsWith(homedir() + "/") ? "~" + file().slice(homedir().length) : file()}
              </Text>
              <IconButton
                icon="copy"
                size="xs"
                label={t("runtime.copyPathLabel", { name: name() })}
                tooltip={t("runtime.copyPath")}
                onPress={() => copy(file(), "path")}
              />
            </View>
          )}
        </If>
        <If
          when={
            runtime().mode === "custom" ||
            (commandPlacement(props.snapshot) === "source" && runtime().updateCommand) ||
            (source() === "managed" && direction())
          }
        >
          <View class="flex-row flex-wrap items-center justify-end gap-1">
            <If when={runtime().mode === "custom"}>
              <Button
                size="sm"
                variant="ghost"
                label={t("common.edit")}
                disabled={locked()}
                onPress={() => edit(savedPath())}
              />
            </If>
            <If when={commandPlacement(props.snapshot) === "source" && runtime().updateCommand}>
              <Button
                size="sm"
                variant="ghost"
                label={t("runtime.copy")}
                disabled={locked()}
                onPress={() => copy(runtime().updateCommand, "command")}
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
        </If>
      </If>
      <If when={open() && draft() !== null}>
        <Text class={uiText("xs") + " text-muted-foreground"}>{t("runtime.current", { source: description() })}</Text>
        <Input
          accessibilityLabel={t("settings.providers.cliCustom")}
          placeholder={"~/.local/bin/" + runtime().customNames[0]}
          value={draft() ?? ""}
          readonly={locked()}
          autoFocus
          selectTextOnFocus
          onChange={({ value }) => edit(value)}
          onSubmit={submit}
          class={
            uiText("xs") +
            " h-8 rounded-md border bg-card px-2 font-mono " +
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
        <View class="flex-row justify-end gap-1">
          <Button size="sm" variant="ghost" label={t("common.cancel")} disabled={props.saving()} onPress={cancel} />
          <Button
            size="sm"
            variant={canApply() ? "primary" : "secondary"}
            label={t("common.apply")}
            disabled={!canApply()}
            onPress={submit}
          />
        </View>
      </If>
    </View>
  );
}

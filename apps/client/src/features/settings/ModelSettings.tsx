// Settings › Models: per-provider default reasoning effort, per-model effort overrides, and
// per-model "Show in Model Picker" visibility toggles (persisted in suco.ui; hiding never disables models).
import {
  preferredSpeed,
  effortOverrideKey,
  type Effort,
  type ModelInfo,
  type ProviderId,
  type ProviderSnapshot,
} from "@suco/protocol/client";
import { signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Button, Chevron, Choice, RADIUS, Toggle } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import {
  clearProviderOverridesPatch,
  describeModelInheritedDefault,
  formatModelSettingsSummary,
  modelOverridesForProvider,
  orphanOverrideProviders,
  providerSupportedEfforts,
  savedEffortSummary,
  unlistedModelOverrides,
} from "../../stores/effortOverrides.ts";
import { countVisibleModels, isModelHidden } from "../../stores/hiddenModels.ts";
import { orchestration, providers } from "../../stores/host.ts";
import {
  enabledProviders,
  isProviderReadyForWork,
  isProviderRebindPending,
  providerDisplayName,
  providerPendingSwitchDetail,
} from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { hiddenModels, setModelVisible } from "../../stores/ui.ts";
import { confirmExtraBilling, rememberSpeed, SpeedChoice } from "../session/SpeedControl.tsx";
import { EFFORT_LABELS } from "../session/Pickers.tsx";
import { ProviderHeading, ProviderPageHeading } from "./ProviderHeadings.tsx";
import { openSettings, updateSettings } from "./actions.ts";

const settings = () => orchestration().settings;
const readEffortOverrides = () => settings().effortOverrides;
const stackModelRows = () => windowSize().width < 820;

const unsaved = (error: unknown): void => {
  showToast(t("settings.unsaved", { error: error instanceof Error ? error.message : String(error) }), {
    tone: "error",
  });
};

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

function nonReadyHint(snapshot: ProviderSnapshot): string | null {
  if (isProviderRebindPending(snapshot)) return providerPendingSwitchDetail(snapshot);
  switch (snapshot.status.state) {
    case "not_logged_in":
      return t("settings.providers.statusNotLoggedIn");
    case "not_installed":
      return t("settings.providers.statusNotInstalled");
    case "version_too_old":
      return t("settings.providers.statusVersionTooOldUnavailable");
    case "error":
      return snapshot.status.message || t("settings.providers.statusError");
    default:
      return null;
  }
}

function SavedEffort(props: { provider: ProviderId; orphan?: boolean }) {
  return (
    <If when={savedEffortSummary(readEffortOverrides(), props.provider)}>
      {(summary) => (
        <View
          class={`${props.orphan ? "border-t border-border py-3" : "min-h-8"} ${
            props.orphan ? "" : "pl-[32px]"
          } ${stackModelRows() ? "items-start gap-1" : "flex-row items-center gap-3"}`}
        >
          <View class={`gap-0.5 ${stackModelRows() ? "self-stretch" : "min-w-0 flex-1"}`}>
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
            onPress={() => clearProviderEffortOverrides(props.provider)}
          />
        </View>
      )}
    </If>
  );
}

function ModelRow(props: { provider: ProviderId; model: ModelInfo; showSpeed: boolean }) {
  const chooseSpeed = async (speed: string | null) => {
    const model = props.model;
    const provider = props.provider;
    const tier = model.speeds.find((option) => option.id === speed);
    if (tier?.extraBilling && !(await confirmExtraBilling(tier))) return;
    if (speed && !props.model.speeds.some((option) => option.id === speed && option.available !== false)) return;
    await rememberSpeed(provider, model.id, speed);
  };
  const key = () => effortOverrideKey(props.provider, props.model.id);
  const current = () => readEffortOverrides()[key()] ?? null;
  const visible = () => !isModelHidden(hiddenModels(), props.provider, props.model.id);
  const inherited = () =>
    describeModelInheritedDefault({
      provider: props.provider,
      model: props.model,
      overrides: readEffortOverrides(),
    });
  const defaultTitle = () => {
    const inh = inherited();
    if (inh.kind === "provider" && inh.effort) {
      return t("settings.providers.followProviderEffort", { effort: EFFORT_LABELS[inh.effort] });
    }
    if (inh.kind === "model" && inh.effort) {
      return t("settings.providers.followDefaultEffort", { effort: EFFORT_LABELS[inh.effort] });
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
      class={`border-t border-border py-2 ${stackModelRows() ? "gap-1.5" : "min-h-10 flex-row items-center gap-2.5"}`}
    >
      <Text
        class={`${stackModelRows() ? "" : "min-w-0 flex-1"} ${uiText(13)} ${
          visible() ? "text-foreground" : "text-muted-foreground"
        }`}
      >
        {props.model.label}
      </Text>
      <View class={stackModelRows() ? "flex-row items-center justify-between gap-2" : "flex-row items-center gap-2.5"}>
        <View class={stackModelRows() ? "min-w-0 flex-1" : "w-40 shrink-0"}>
          <If
            when={props.model.efforts.length > 0}
            else={<Text class={`${uiText("xs")} text-faint`}>{t("settings.models.effortUnsupported")}</Text>}
          >
            <Choice
              label={t("settings.providers.effortModelLabel", { name: props.model.label })}
              items={items()}
              value={current() ?? ""}
              onChange={(value) => setEffortOverride(key(), value)}
              class="w-full"
              listClass="max-h-64"
            />
          </If>
        </View>
        <If when={props.showSpeed}>
          <View class={stackModelRows() ? "min-w-0 flex-1" : "w-36 shrink-0"}>
            <If when={props.model.speeds.length > 0} else={<Text class={`${uiText("xs")} text-faint`}>—</Text>}>
              <SpeedChoice
                model={props.model}
                speed={preferredSpeed(settings(), props.provider, props.model.id)}
                onChoose={(speed) => void chooseSpeed(speed)}
              />
            </If>
          </View>
        </If>
        <View class="w-10 shrink-0 flex-row justify-end">
          <Toggle
            label={t("settings.models.showInPickerA11y", { name: props.model.label })}
            checked={visible()}
            onChange={(checked) => void setModelVisible(props.provider, props.model.id, checked).catch(unsaved)}
          />
        </View>
      </View>
    </View>
  );
}

function ProviderModelsSection(props: { snapshot: ProviderSnapshot }) {
  const expanded = signal(false);
  const provider = () => props.snapshot.provider;
  const name = () => providerDisplayName(provider(), [props.snapshot]);
  const key = () => effortOverrideKey(provider());
  const current = () => readEffortOverrides()[key()] ?? null;
  const overrideCount = () => modelOverridesForProvider(readEffortOverrides(), provider()).length;
  const ready = () => isProviderReadyForWork(props.snapshot);
  const loading = () =>
    !isProviderRebindPending(props.snapshot) &&
    (props.snapshot.status.state === "checking" ||
      (ready() && props.snapshot.models === null && props.snapshot.discoveryError === null));
  const loaded = () => ready() && props.snapshot.models !== null && props.snapshot.discoveryError === null;
  const allModels = () => props.snapshot.models ?? [];
  const showSpeed = () => allModels().some((m) => m.speeds.length > 0);
  const effortModels = () => allModels().filter((m) => m.efforts.length > 0);
  const visibleCount = () => countVisibleModels(allModels(), provider(), hiddenModels());
  const efforts = () => providerSupportedEfforts(effortModels(), current());
  const providerItems = () => [
    { value: "", title: t("settings.providers.followModelDefault") },
    ...efforts().map((e) => ({ value: e, title: EFFORT_LABELS[e] })),
  ];
  const unlisted = () => unlistedModelOverrides(readEffortOverrides(), provider(), props.snapshot.models);
  const summary = () => formatModelSettingsSummary(overrideCount(), visibleCount(), allModels().length);

  return (
    <View class="gap-2.5 border-t border-border py-4">
      <ProviderHeading provider={provider()} name={name()} />

      <If when={loading()}>
        <Text class={`pl-[32px] ${uiText("xs")} text-muted-foreground`}>{t("settings.providers.loadingModels")}</Text>
      </If>

      <If when={ready() && props.snapshot.discoveryError !== null}>
        <View selectable class="pl-[32px]">
          <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{props.snapshot.discoveryError}</Text>
        </View>
      </If>

      <If when={!loading() && !ready() ? nonReadyHint(props.snapshot) : null}>
        {(hint) => (
          <View selectable class="pl-[32px]">
            <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{hint()}</Text>
          </View>
        )}
      </If>

      <If when={loaded() && allModels().length === 0}>
        <Text class={`pl-[32px] ${uiText("xs")} text-muted-foreground`}>{t("picker.noModels")}</Text>
      </If>

      <If when={!loading() && (!loaded() || (allModels().length === 0 && (current() !== null || overrideCount() > 0)))}>
        <SavedEffort provider={provider()} />
      </If>

      <If when={loaded() && (allModels().length > 0 || unlisted().length > 0)}>
        <View class="gap-1.5 pl-[32px]">
          <If when={effortModels().length > 0}>
            <View class={`min-h-9 gap-2 ${stackModelRows() ? "items-start" : "flex-row items-center justify-between"}`}>
              <Text class={`${uiText(13)} text-foreground`}>{t("settings.providers.defaultEffortGroup")}</Text>
              <Choice
                label={t("settings.providers.effortProviderLabel", { name: name() })}
                items={providerItems()}
                value={current() ?? ""}
                onChange={(value) => setEffortOverride(key(), value)}
                class="w-40"
                listClass="max-h-64"
              />
            </View>
          </If>

          <BaseButton
            accessibilityLabel={t("settings.models.perModelToggleA11y", { name: name() })}
            expanded={expanded()}
            class="group min-h-8 w-full flex-row items-center gap-1.5"
            onPress={() => expanded.set(!expanded())}
          >
            <Chevron open={expanded()} size={12} tint="text-faint group-hover:text-foreground" />
            <Text class={`${uiText(13)} text-foreground/80 group-hover:text-foreground`}>
              {t("settings.models.perModelToggle")}
            </Text>
            <Text class={`${uiText("xs")} min-w-0 flex-1 text-right text-muted-foreground`}>{summary()}</Text>
          </BaseButton>

          <If when={expanded()}>
            <View class="gap-2 pt-0.5">
              <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{t("settings.models.hiddenNote")}</Text>
              <View class={`${RADIUS.lg} bg-muted/50 px-3.5 py-2`}>
                <If when={!stackModelRows() && allModels().length > 0}>
                  <View class="flex-row items-center gap-2.5 border-b border-border pb-2">
                    <Text class={`min-w-0 flex-1 ${uiText("xs")} text-muted-foreground`}>
                      {t("settings.models.columnModel")}
                    </Text>
                    <Text class={`w-40 shrink-0 ${uiText("xs")} text-muted-foreground`}>
                      {t("settings.models.columnEffort")}
                    </Text>
                    <If when={showSpeed()}>
                      <Text class={`w-36 shrink-0 ${uiText("xs")} text-muted-foreground`}>{t("picker.speed")}</Text>
                    </If>
                    <Text class={`w-10 shrink-0 text-right ${uiText("xs")} text-muted-foreground`}>
                      {t("settings.models.columnShowInPicker")}
                    </Text>
                  </View>
                </If>
                <View class="overflow-hidden">
                  <View class="-mt-px">
                    <Each of={allModels()} key={(m) => m.id}>
                      {(model) => <ModelRow provider={provider()} model={model()} showSpeed={showSpeed()} />}
                    </Each>
                    <Each of={unlisted()} key={(entry) => entry.key}>
                      {(entry) => (
                        <View
                          class={`min-h-10 border-t border-border py-1.5 ${
                            stackModelRows() ? "gap-1" : "flex-row items-center gap-2"
                          }`}
                        >
                          <View class={`gap-0.5 ${stackModelRows() ? "" : "min-w-0 flex-1"}`}>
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
                              onPress={() => setEffortOverride(entry().key, "")}
                            />
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </View>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

const activeModelProviders = () => enabledProviders(providers(), settings().disabledProviders);

export function ModelsSettings() {
  return (
    <View class="gap-2">
      <ProviderPageHeading title={t("settings.models.title")} />

      <If
        when={providers()}
        else={<Text class={`py-4 ${uiText("sm")} text-muted-foreground`}>{t("common.loading")}</Text>}
      >
        <If
          when={activeModelProviders().length > 0}
          else={
            <View class="items-start gap-3 py-6">
              <Text class={`${uiText("sm")} text-muted-foreground`}>{t("settings.models.noEnabledProviders")}</Text>
              <Button
                size="sm"
                variant="secondary"
                label={t("picker.goToProviderSettings")}
                onPress={() => openSettings("providers")}
              />
            </View>
          }
        >
          <View class="overflow-hidden">
            <View class="-mt-px">
              <Each of={activeModelProviders()} key={(s) => s.provider}>
                {(snapshot) => <ProviderModelsSection snapshot={snapshot()} />}
              </Each>
            </View>
          </View>
          <If when={activeModelProviders().some((s) => isProviderReadyForWork(s))}>
            <Text class={`border-t border-border pt-3 ${uiText("xs", 400, 18)} text-muted-foreground`}>
              {t("settings.models.effortFooterHint")}
            </Text>
          </If>
        </If>
        <Each of={readOrphanOverrideProviders()} key={(id) => id}>
          {(orphan) => <SavedEffort provider={orphan()} orphan />}
        </Each>
      </If>
    </View>
  );
}

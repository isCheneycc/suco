import { AntigravityCliPath, type ProviderSnapshot } from "@suco/protocol";
import { Clipboard, signal, type Signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { homedir } from "os";
import { Button, Chevron } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { describeFailure } from "../../services/host.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { antigravitySetup, runAntigravitySetup, settingUpAntigravity } from "./antigravitySetup.ts";
import { resolveSetupCommand } from "../../stores/onboarding.ts";
import { updateSettings } from "./actions.ts";

const savedPath = () => orchestration().settings.antigravityCliPath;

export function AntigravityCliSettings(props: {
  snapshot: ProviderSnapshot;
  updating: boolean;
  saving: Signal<boolean>;
}) {
  const draft = signal<string | null>(null);
  const busy = props.saving;
  const locked = () => busy() || props.updating || settingUpAntigravity();
  const activePath = () => {
    const status = props.snapshot.status;
    return savedPath() ?? props.snapshot.executable ?? ("executable" in status ? status.executable : null);
  };
  const manual = () => resolveSetupCommand([props.snapshot], "antigravity");
  const copyManual = () => {
    const command = manual();
    if (!command) return;
    void Clipboard.writeText(command).then(
      () => showToast(t("common.copied")),
      (error: unknown) => showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" }),
    );
  };
  const path = () => {
    const input = draft()?.trim() ?? "";
    return input.startsWith("~/") ? homedir() + input.slice(1) : input;
  };
  const valid = () => AntigravityCliPath.safeParse(path()).success;

  const apply = async (value: string | null) => {
    if (locked() || value === savedPath() || (value !== null && !valid())) return;
    busy.set(true);
    try {
      if (await updateSettings({ antigravityCliPath: value })) draft.set(null);
    } finally {
      busy.set(false);
    }
  };

  return (
    <View class="pl-[30px] gap-1.5">
      <If when={draft() === null ? antigravitySetup() : null}>
        {(setup) => (
          <View class="gap-1">
            <If when={setup().message}>
              <Text class={`${uiText("xs")} text-muted-foreground`}>{setup().message}</Text>
            </If>
            <View class="flex-row flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={setup().action === "cancel" ? "ghost" : "primary"}
                disabled={setup().disabled || (setup().action !== "cancel" && locked())}
                label={setup().label}
                onPress={() => void runAntigravitySetup(setup().action)}
              />
              <If when={setup().action !== "cancel" && manual()}>
                <View tooltip={manual() ?? undefined}>
                  <Button size="sm" variant="ghost" label={t("agySetup.copy")} onPress={copyManual} />
                </View>
              </If>
            </View>
          </View>
        )}
      </If>
      <BaseButton
        accessibilityLabel={savedPath() ? t("settings.providers.cliCustom") : t("settings.providers.cliPath")}
        expanded={draft() !== null}
        disabled={locked()}
        onPress={() => draft.set(draft() === null ? (savedPath() ?? "") : null)}
        tooltip={activePath() ?? undefined}
        class="group -ml-[18px] min-h-9 cursor-pointer flex-row items-center gap-1.5 disabled:cursor-default disabled:opacity-50"
      >
        <Chevron size={12} open={draft() !== null} tint="text-faint group-hover:text-foreground" />
        <Text class={`${uiText("sm")} text-foreground/80 group-hover:text-foreground`}>
          {savedPath() ? t("settings.providers.cliCustom") : t("settings.providers.cliPath")}
        </Text>
        <Text
          class={`min-w-0 flex-1 line-clamp-1 text-right font-mono ${uiText("xs")} text-muted-foreground group-hover:text-foreground`}
        >
          {activePath() ?? t("settings.providers.cliAutoLabel")}
        </Text>
      </BaseButton>
      <If when={draft() !== null}>
        <Input
          accessibilityLabel={t("settings.providers.cliPath")}
          placeholder="~/.local/bin/agy"
          value={draft() ?? ""}
          readonly={locked()}
          autoFocus
          selectTextOnFocus
          onChange={({ value }) => draft.set(value)}
          onSubmit={() => void apply(path())}
          class={`h-8 rounded-md border border-input bg-card px-2 font-mono ${uiText("xs")} text-foreground`}
        />
        <If
          when={path() !== "" && !valid()}
          else={<Text class={`${uiText("xs")} text-muted-foreground`}>{t("settings.providers.cliPathHint")}</Text>}
        >
          <Text class={`${uiText("xs")} text-destructive`}>{t("settings.providers.cliPathInvalid")}</Text>
        </If>
        <View class="flex-row flex-wrap items-center gap-1">
          <If when={savedPath()}>
            <Button
              size="sm"
              variant="ghost"
              disabled={locked()}
              label={t("settings.providers.cliAuto")}
              onPress={() => void apply(null)}
            />
          </If>
          <View class="flex-1" />
          <Button
            size="sm"
            variant="ghost"
            disabled={locked()}
            label={t("common.cancel")}
            onPress={() => draft.set(null)}
          />
          <Button
            size="sm"
            variant="primary"
            disabled={locked() || !valid() || path() === savedPath()}
            label={t("common.apply")}
            onPress={() => void apply(path())}
          />
        </View>
      </If>
    </View>
  );
}

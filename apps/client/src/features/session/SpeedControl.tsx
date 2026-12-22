import { preferredSpeed, availablePreference, speedKey, type ModelInfo, type ProviderId } from "@suco/protocol/client";
import { Storage, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { Choice, Icon, type IconName, SURFACE, TooltipText } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";
import { orchestration } from "../../stores/host.ts";
import { confirmExtraBillingWithStorage } from "../../stores/clientStorage.ts";
import { updateSettings } from "../settings/actions.ts";

export function savedSpeed(provider: ProviderId, model: ModelInfo) {
  const saved = preferredSpeed(orchestration().settings, provider, model.id);
  return availablePreference(model.speeds, saved);
}

export function rememberSpeed(provider: ProviderId, model: string, speed: string | null) {
  return updateSettings({ speedPreferences: { [speedKey(provider, model)]: speed } });
}

export function SpeedChoice(props: {
  model: ModelInfo;
  speed: string | null;
  onChoose: (speed: string | null) => void;
}) {
  const items = () => [
    { value: "", title: t("picker.standard") },
    ...props.model.speeds.map((tier) => ({
      value: tier.id,
      disabled: tier.available === false,
      title:
        tier.available === false
          ? t("picker.speedOptionWithReason", {
              label: tier.label,
              reason: speedUnavailableReason(tier.disabledReason),
            })
          : tier.label,
    })),
  ];
  return (
    <Choice
      class="w-full"
      label={t("picker.speedForModel", { name: props.model.label })}
      items={items()}
      value={props.speed ?? ""}
      placeholder={
        props.speed
          ? t("picker.speedOptionWithReason", { label: props.speed, reason: speedUnavailableReason(null) })
          : undefined
      }
      onChange={(value) => props.onChoose(value || null)}
    />
  );
}

/** Why a speed tier is not available, by the code the provider reports; unknown codes show as they are. */
function speedUnavailableReason(code: string | null | undefined): string {
  if (!code) return t("picker.speedUnavailable.fallback");
  switch (code) {
    case "extra_usage_disabled":
      return t("picker.speedUnavailable.extra_usage_disabled");
    case "fast_mode_disabled":
      return t("picker.speedUnavailable.fast_mode_disabled");
    case "ultrafast_mode_disabled":
      return t("picker.speedUnavailable.ultrafast_mode_disabled");
    default:
      return code;
  }
}

/** Speed tiers drawn as an icon before the model's name: Claude's `fast` and Codex's `priority` one bolt, Codex's
 * `ultrafast` two. Other tiers keep their label in the detail. */
export function speedIconFor(speed: string): IconName | null {
  switch (speed) {
    case "fast":
    case "priority":
      return "bolt";
    case "ultrafast":
      return "bolts";
    default:
      return null;
  }
}

/** Speed tiers billed beyond subscription ask once before turning on. */
export async function confirmExtraBilling(provider: ProviderId, tier: { id: string; label: string }): Promise<boolean> {
  const label = tier.label;
  const prompt = async () => {
    const { action } = await AlertDialog.show({
      title: t("picker.enableExtraBillingTitle", { label }),
      description: t("picker.enableExtraBillingDesc", { label }),
      actions: [
        { id: "on", label: t("picker.enable") },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    return action === "on";
  };
  // Existing consent only covers Claude Fast, never another provider or a new paid tier.
  return provider === "claude" && tier.id === "fast" ? confirmExtraBillingWithStorage(Storage, prompt) : prompt();
}

/** Standard and the model's other speed tiers side by side (`Fast Mode`). */
export function SpeedRow(props: { model: ModelInfo; speed: string | null; onChoose: (speed: string | null) => void }) {
  const tiers = () => [
    {
      id: null as string | null,
      label: t("picker.standard"),
      available: true,
      reason: undefined as string | undefined,
    },
    ...props.model.speeds.map((s) => ({
      id: s.id as string | null,
      label: s.label,
      available: s.available !== false,
      reason: s.available === false ? speedUnavailableReason(s.disabledReason) : undefined,
    })),
  ];
  return (
    <View class="flex-row items-center gap-2 px-2.5 py-1">
      <View class="flex-1 flex-row items-center gap-1.5">
        <Icon name="bolt" size={12} class={props.speed ? "text-primary" : "text-muted-foreground"} />
        <Text class="text-[13px] text-popover-foreground">{t("picker.speed")}</Text>
      </View>
      <If
        when={tiers().length <= 3 && tiers().reduce((n, tier) => n + tier.label.length, 0) <= 21}
        else={
          <View class="w-40">
            <SpeedChoice model={props.model} speed={props.speed} onChoose={props.onChoose} />
          </View>
        }
      >
        <View class={SURFACE.segmentTrack}>
          <Each of={tiers()}>
            {(tier) => (
              <Button
                accessibilityLabel={
                  tier().reason
                    ? t("picker.speedOptionWithReason", { label: tier().label, reason: tier().reason! })
                    : tier().label
                }
                role="radio"
                selected={props.speed === tier().id}
                disabled={!tier().available}
                tooltip={tier().reason ? <TooltipText text={tier().reason!} /> : undefined}
                onPress={() => props.onChoose(tier().id)}
                class={`${SURFACE.segmentItem} px-2 py-1 disabled:opacity-40 ${props.speed === tier().id ? "bg-control-active shadow-sm" : "hover:bg-accent"}`}
              >
                <Text
                  class={`text-xs ${props.speed === tier().id ? "font-medium text-foreground" : "text-muted-foreground"}`}
                >
                  {tier().label}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

// A newer version found (`startUpdates`) and not skipped, or one downloading or waiting to install: a juice-cup
// button shown only in the sidebar's top bar, after the sidebar's toggle. Suco means juice:
// - available: empty glass with a pour arrow (click downloads in background right away)
// - downloading: juice rises inside the glass from 0% to 100%
// - downloadFailed: glass with warning mark in destructive tone
// - downloaded / queued / installing: full glass with straw (click opens restart confirmation dialog)
import { reduceMotion, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, TooltipText } from "../../components/index.ts";
import { availableUpdate, pressUpdateButton, updates } from "../../platform/updates.ts";
import { updateButtonMeta } from "../../services/updateFlow.ts";

/** Inner cavity of the 16pt tumbler (`juice-cup.svg` walls sit at x=3.75..12.25, y=5..14 with 1.25pt stroke). */
const CUP_CAVITY_HEIGHT = 7.8;

const meta = () => (availableUpdate() ? updateButtonMeta(updates().stage) : null);

export function UpdateButton(props: { compact?: boolean }) {
  return (
    <If when={meta()}>
      {(info) => (
        <BaseButton
          accessibilityLabel={info().tooltip}
          tooltip={<TooltipText text={info().tooltip} placement="bottom" align="start" />}
          onPress={pressUpdateButton}
          class={`h-8 ${props.compact ? "w-7" : "w-8"} shrink-0 items-center justify-center rounded-lg corner-squircle hover:bg-accent`}
        >
          <If when={info().visual === "available"}>
            <Icon name="juiceAvailable" size={16} class="text-primary" />
          </If>
          <If when={info().visual === "downloading"}>
            <View class="relative h-4 w-4">
              {/* Rising juice clipped cleanly to the tumbler's interior cavity */}
              <View
                class="absolute justify-end overflow-hidden"
                style={{
                  left: 4.4,
                  width: 7.2,
                  bottom: 2.6,
                  height: CUP_CAVITY_HEIGHT,
                  borderBottomLeftRadius: 1.8,
                  borderBottomRightRadius: 1.8,
                }}
              >
                <View
                  class={`w-full bg-primary ${
                    info().percent === null ? (reduceMotion() ? "opacity-65" : "animate-pulse opacity-80") : ""
                  }`}
                  style={{
                    height:
                      info().percent === null
                        ? CUP_CAVITY_HEIGHT * 0.35
                        : Math.max(info().percent! > 0 ? 1.2 : 0, (CUP_CAVITY_HEIGHT * info().percent!) / 100),
                  }}
                />
              </View>
              <View class="absolute inset-0">
                <Icon name="juiceCup" size={16} class="text-primary" />
              </View>
            </View>
          </If>
          <If when={info().visual === "downloadFailed"}>
            <Icon name="juiceFailed" size={16} class="text-destructive" />
          </If>
          <If when={info().visual === "ready"}>
            <Icon name="juiceReady" size={16} class="text-primary" />
          </If>
        </BaseButton>
      )}
    </If>
  );
}

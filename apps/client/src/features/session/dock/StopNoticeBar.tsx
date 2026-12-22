// Alert dock layer (Layer 3): unconfirmed stop / force-stop escalation notice, migrated from Composer.tsx.
import { uiText } from "../../../platform/fonts.ts";
import { signal, Text, View } from "nsh";
import type { LiveSession, Thread } from "@suco/protocol/client";
import { Button, Icon } from "../../../components/index.ts";
import type { ComposerDockAlert } from "../../../stores/composerDock.ts";
import { providers } from "../../../stores/host.ts";
import { providerDisplayName } from "../../../stores/providerMeta.ts";
import { forceStop } from "../actions.ts";
import { t } from "../../../platform/i18n.ts";

function stopText(stop: NonNullable<LiveSession["stop"]>): string {
  const name = stop.provider ? providerDisplayName(stop.provider, providers()) : "Provider";
  if (stop.restartFailed) return t("dock.stop.restartFailed", { name });
  switch (stop.phase) {
    case "forcing":
      return t("dock.stop.forcing");
    case "restart":
      return t("dock.stop.restart", { name });
    case "held":
      return t("dock.stop.held", { name });
    case "failed":
      return t("dock.stop.failed");
  }
}

/** After "stop": the provider's confirmation is pending, or the forced stop needs the user. */
export function StopNoticeBar(props: { thread: Thread; alert: ComposerDockAlert; hasBelow?: boolean }) {
  const busy = signal(false);
  const message = () => {
    const s = props.alert.stop;
    return s ? stopText(s) : t("dock.stop.unconfirmed");
  };
  return (
    <View class={`flex-row items-center gap-2 bg-card px-3 py-2 ${props.hasBelow ? "border-b border-border/70" : ""}`}>
      <Icon name="warning" size={16} class="text-warning" />
      <Text class={`flex-1 ${uiText("sm")} text-foreground`}>{message()}</Text>
      <If when={props.alert.canForce}>
        <Button
          label={t("session.forceStopTitle")}
          variant="destructive"
          busy={busy()}
          onPress={async () => {
            busy.set(true);
            await forceStop(props.thread.id, props.alert.turn.id);
            busy.set(false);
          }}
        />
      </If>
    </View>
  );
}

// Alert dock layer (Layer 3): unconfirmed stop / force-stop escalation notice, migrated from Composer.tsx.
import { uiText } from "../../../platform/fonts.ts";
import { signal, Text, View } from "nsh";
import type { LiveSession, Thread } from "@suco/protocol";
import { Button, Icon } from "../../../components/index.ts";
import type { ComposerDockAlert } from "../../../stores/composerDock.ts";
import { providers } from "../../../stores/host.ts";
import { providerDisplayName } from "../../../stores/providerMeta.ts";
import { forceStop } from "../actions.ts";

function stopText(stop: NonNullable<LiveSession["stop"]>): string {
  const name = stop.provider ? providerDisplayName(stop.provider, providers()) : "Provider";
  if (stop.restartFailed) return `重启 ${name} 失败，会话可能仍在运行`;
  switch (stop.phase) {
    case "forcing":
      return "停止未确认，正在强制停止…";
    case "restart":
      return `停止未确认，强制停止需重启 ${name} 进程`;
    case "held":
      return `另一个会话正在强制停止，等待 ${name} 重启`;
    case "failed":
      return "强制停止失败，会话可能仍在运行";
  }
}

/** After "stop": the provider's confirmation is pending, or the forced stop needs the user. */
export function StopNoticeBar(props: { thread: Thread; alert: ComposerDockAlert }) {
  const busy = signal(false);
  const message = () => {
    const s = props.alert.stop;
    return s ? stopText(s) : "停止未确认，模型可能还在运行";
  };
  return (
    <View class="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
      <Icon name="warning" size={16} class="text-warning" />
      <Text class={`flex-1 ${uiText("sm")} text-foreground`}>{message()}</Text>
      <If when={props.alert.canForce}>
        <Button
          label="强制停止"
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

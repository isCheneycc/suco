// What the main view shows while the Host is not (yet) there (loading and failure kept apart).
import { uiText } from "../../platform/fonts.ts";
import { cleanup, signal, Text, View } from "nsh";
import { Button, ErrorState, Icon, SucoLogo } from "../../components/index.ts";
import { connection } from "../../services/host.ts";
import { orchestrationSync } from "../../stores/host.ts";

const status = () => connection.status();
const failureTitle = () => {
  switch (status().failure) {
    case "session_revoked":
      return "设备授权已失效";
    case "launch":
      return "后台服务启动失败";
    case "environment_mismatch":
      return "执行环境不匹配";
    default:
      return "后台服务版本与应用不匹配";
  }
};

/** Main-area state until the first sync, once the Host failed to start or is incompatible (starting is covered by
 * `StartupSplash`). */
export function StartupState() {
  return (
    <View class="flex-1 items-center justify-center">
      <If
        when={status().phase === "incompatible"}
        else={
          <If when={status().error}>
            {(error) => (
              <ErrorState
                title="后台服务启动失败，正在自动重试"
                error={error()}
                retryLabel="立即重试"
                onRetry={() => connection.retryNow()}
              />
            )}
          </If>
        }
      >
        <ErrorState title={failureTitle()} error={status().error ?? ""} />
      </If>
    </View>
  );
}

/** Starting slower than this shows the logo; a quicker start shows none. */
const SPLASH_AFTER_MS = 600;

/** Covers the whole window until the first sync while the Host starts (not after a failure, which the main area
 * explains): empty at first, the Suco logo once it takes long. Later reconnects keep the loaded state instead. */
export function StartupSplash() {
  const slow = signal(false);
  const timer = setTimeout(() => slow.set(true), SPLASH_AFTER_MS);
  cleanup(() => clearTimeout(timer));
  return (
    <If when={!orchestrationSync().loaded && !status().error && status().phase !== "incompatible"}>
      <View
        desktop={{ windowDrag: true }}
        class="absolute inset-0 z-50 items-center justify-center bg-background"
        accessibilityLabel="正在启动后台服务…"
      >
        <If when={slow()}>
          <SucoLogo height={56} />
        </If>
      </View>
    </If>
  );
}

/** A slim bar while a connection that worked before is coming back; the last loaded state stays visible. */
export function ReconnectBanner() {
  return (
    <If when={orchestrationSync().loaded && status().phase !== "ready"}>
      <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
        <Icon name="warning" size={16} class="text-warning" />
        <View class="flex-1" selectable>
          <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
            {status().phase === "incompatible"
              ? `${failureTitle()}：${status().error ?? ""}`
              : `连接中断，正在重连${status().error ? `：${status().error}` : "…"}`}
          </Text>
        </View>
        <If when={status().phase === "reconnecting"}>
          <Button label="立即重试" variant="ghost" onPress={() => connection.retryNow()} class="min-h-7" />
        </If>
      </View>
    </If>
  );
}

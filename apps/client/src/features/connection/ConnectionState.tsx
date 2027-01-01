// What the main view shows while the Host is not (yet) there (loading and failure kept apart).
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { cleanup, signal, Text, View } from "nsh";
import { Button, ErrorState, Icon, SucoLogo } from "../../components/index.ts";
import { describeConnectionError } from "../../services/connectionErrors.ts";
import { connection } from "../../services/host.ts";
import { orchestrationSync } from "../../stores/host.ts";

const status = () => connection.status();
const statusError = () => describeConnectionError(status().error, status().errorDetail);
const failureTitle = () => {
  switch (status().failure) {
    case "session_revoked":
      return t("connection.sessionRevokedTitle");
    case "launch":
      return t("connection.launchFailedTitle");
    case "environment_mismatch":
      return t("connection.envMismatchTitle");
    default:
      return t("connection.versionMismatchTitle");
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
          <If when={statusError()}>
            {(error) => (
              <ErrorState
                title={t("connection.retryingTitle")}
                error={error()}
                retryLabel={t("common.retryNow")}
                onRetry={() => connection.retryNow()}
              />
            )}
          </If>
        }
      >
        <ErrorState title={failureTitle()} error={statusError() ?? ""} />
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
    <If when={!orchestrationSync().loaded && !statusError() && status().phase !== "incompatible"}>
      <View
        desktop={{ windowDrag: true }}
        class="absolute inset-0 z-50 items-center justify-center bg-background"
        accessibilityLabel={t("connection.startingLabel")}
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
  const isMaintenance = () => status().phase === "maintenance";
  return (
    <If when={orchestrationSync().loaded && status().phase !== "ready"}>
      <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
        <Icon
          name={isMaintenance() ? "refresh" : "warning"}
          size={16}
          class={isMaintenance() ? "text-muted-foreground" : "text-warning"}
        />
        <View class="flex-1" selectable>
          <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
            {isMaintenance()
              ? t("connection.maintenanceBanner")
              : status().phase === "incompatible"
                ? t("connection.incompatibleBanner", { title: failureTitle(), error: statusError() ?? "" })
                : statusError()
                  ? t("connection.reconnectingBannerWithError", { error: statusError()! })
                  : t("connection.reconnectingBanner")}
          </Text>
        </View>
        <If when={status().phase === "reconnecting"}>
          <Button label={t("common.retryNow")} variant="ghost" onPress={() => connection.retryNow()} class="min-h-7" />
        </If>
      </View>
    </If>
  );
}

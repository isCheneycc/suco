import { randomUUID } from "crypto";
import { RESET_EXPIRING_MS, currentResetWindows, resetEligibility, type ProviderSnapshot } from "@suco/protocol/client";
import { computed, Image, signal, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import ticket from "./ticket.svg";
import { RADIUS, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { showToast } from "../../stores/toast.ts";
import { cardTimeLeft, remainingPercent, windowLabel } from "../../stores/quota.ts";
import { isProviderReadyForWork } from "../../stores/providerMeta.ts";
import { exactTime } from "../home/time.ts";

// The popover unmounts before native confirmation. Keep the guard across reopening and
// reuse the same attempt id after an uncertain transport failure for this exact card.
const busy = signal(false);
let attempt: { key: string; requestId: string } | null = null;

export function ResetCardButton(props: { snapshot: ProviderSnapshot; now: number; dismiss: () => void }) {
  const state = computed(() => {
    const { quota } = props.snapshot;
    const windows = quota?.state === "ok" ? quota.windows : [];
    const cards = quota?.state === "ok" ? quota.resetCredits : null;
    const card = cards?.next;
    const count = cards?.availableCount ?? 0;
    const session = connection.resourceSession();
    const local =
      session?.sameMachine &&
      session.scopes.includes("admin") &&
      connection.status().phase === "ready" &&
      isProviderReadyForWork(props.snapshot);
    const eligibility = card ? resetEligibility(card, windows, props.now) : "noDetails";
    const reason = busy() ? "busy" : !local ? "localOnly" : eligibility;
    const expires = card?.expiresAt;
    const expiry =
      expires == null ? t("quota.card.noExpiry") : t("quota.card.expires", { at: exactTime(expires, props.now) });
    const expiring = expires != null && expires > props.now && expires - props.now <= RESET_EXPIRING_MS;
    const time = expires != null && expires > props.now ? expiry + " · " + cardTimeLeft(expires, props.now) : expiry;
    const hint =
      reason === "eligible" ? t("quota.card.useHint") : reason === "insufficient" ? "" : t(`quota.card.${reason}`);
    return {
      count,
      card,
      windows,
      expiry,
      expiring,
      eligible: reason === "eligible",
      tooltip: card ? [time, t("quota.card.conditions"), hint].filter(Boolean).join("\n") : hint,
      label: tp("quota.card.cards.one", "quota.card.cards.other", count),
    };
  });

  async function redeem() {
    const { count, card, windows, expiry, eligible } = state();
    if (!card || !eligible || busy()) return;
    const session = connection.resourceSession();
    const now = Date.now();
    if (resetEligibility(card, windows, now) !== "eligible") {
      showToast(t("quota.card.changed"), { tone: "error" });
      return;
    }
    const changes = currentResetWindows(windows, now)
      .filter((w) => w.usedPercent > 0)
      .map((w) => windowLabel(w) + "  " + Math.round(remainingPercent(w.usedPercent)) + "% → 100%");
    busy.set(true);
    try {
      props.dismiss();
      const { action } = await AlertDialog.show({
        title: t("quota.card.confirmTitle"),
        description: [
          ...changes,
          t("quota.card.confirmDetail", { expiry }),
          tp("quota.card.afterUse.one", "quota.card.afterUse.other", count - 1),
        ].join("\n"),
        actions: [
          { id: "use", label: t("quota.card.confirm"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
        closeOnEscape: true,
      });
      if (action !== "use") return;
      if (!session || session.identity !== connection.resourceSession()?.identity) {
        showToast(t("quota.card.changed"), { tone: "error" });
        return;
      }
      if (attempt?.key !== card.key) attempt = { key: card.key, requestId: randomUUID() };
      const { outcome, refreshed } = await connection.request("providers.redeemCodexReset", attempt, {
        timeoutMs: 150000,
      });
      attempt = null;
      showToast(t(`quota.card.${outcome}`) + (refreshed ? "" : " " + t("quota.card.stale")), {
        tone: outcome === "reset" && refreshed ? "neutral" : "error",
      });
    } catch (error) {
      showToast(t("quota.card.failed", { error: describeFailure(error) }), { tone: "error" });
    } finally {
      busy.set(false);
    }
  }
  return (
    <View tooltip={<TooltipText text={state().tooltip} placement="top" align="end" />}>
      <Button
        accessibilityLabel={state().label + " " + state().tooltip}
        disabled={!state().eligible}
        onPress={() => void redeem()}
        class={`flex-row gap-1.5 items-center px-1 py-0.5 ${RADIUS.md} ${state().eligible ? "hover:bg-link/10 active:bg-link/15" : ""}`}
      >
        <Image
          src={ticket}
          class={`w-4 h-4 tint-current ${state().expiring ? "text-warning" : "text-muted-foreground"}`}
        />
        <Text class={`${uiText(12.5, 500)} ${state().eligible ? "text-link" : "text-muted-foreground"}`}>
          {state().label}
        </Text>
      </Button>
    </View>
  );
}

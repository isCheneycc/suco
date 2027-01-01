// Automatic per-turn deliverable stack anchored in `TurnEnd`: surfaces formal turn deliverables that were not
// already presented as exact non-member entries in the final reply, grouping adjacent supported images through
// `OutputImageGrid` and keeping non-image entries as `StandaloneOutput` rows in original order.
import { computed, Text, View } from "nsh";
import type { ArtifactRef, ResourceRef, Turn, TurnDelivery } from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";
import { RADIUS, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { visibleTurnDeliveries } from "../../stores/turnDeliveries.ts";
import { OutputImageGrid } from "../resources/OutputImageGrid.tsx";
import { StandaloneOutput } from "../resources/StandaloneOutput.tsx";

interface DeliverySegment {
  readonly key: string;
  readonly entry: TurnDelivery;
  readonly images?: { attachment: ArtifactRef }[];
}

function groupTurnDeliveries(items: readonly TurnDelivery[]): readonly DeliverySegment[] {
  const segments: DeliverySegment[] = [];
  for (const entry of items) {
    if (isSupportedImageMime(entry.ref.mime)) {
      const prev = segments.at(-1);
      if (prev?.images) prev.images.push({ attachment: entry.ref });
      else segments.push({ key: `images:${entry.artifactId}`, entry, images: [{ attachment: entry.ref }] });
    } else {
      segments.push({ key: `file:${entry.artifactId}`, entry });
    }
  }
  return segments;
}

export function TurnDeliveriesBar(props: {
  turn: Turn;
  finalReply?: {
    readonly resources?: readonly ResourceRef[];
    readonly presentedAssets?: readonly number[];
  } | null;
}) {
  const items = computed(() => visibleTurnDeliveries(props.turn, props.finalReply));
  const segments = computed(() => groupTurnDeliveries(items()));
  const gallery = computed(() => items().map((entry) => entry.ref));
  const overflowCount = () => {
    const deliveries = props.turn.deliveries;
    return deliveries && deliveries.total > deliveries.items.length ? deliveries.total - deliveries.items.length : 0;
  };
  const overflowLabel = () =>
    tp("message.turnDeliveriesMoreA11y.one", "message.turnDeliveriesMoreA11y.other", overflowCount());
  return (
    <If when={items().length > 0 || overflowCount() > 0}>
      <View
        accessibilityLabel={t("message.turnDeliveriesA11y")}
        class="w-full min-w-0 max-w-full items-start gap-1.5 pt-1"
      >
        <Each of={segments()} key={(segment) => segment.key}>
          {(segment) => (
            <If
              when={segment().images}
              else={
                <StandaloneOutput
                  threadId={props.turn.threadId}
                  imageThreadId={props.turn.threadId}
                  resource={segment().entry.ref}
                />
              }
            >
              {(images) => (
                <OutputImageGrid
                  images={images()}
                  threadId={props.turn.threadId}
                  imageThreadId={props.turn.threadId}
                  gallery={gallery()}
                />
              )}
            </If>
          )}
        </Each>
        <If when={overflowCount() > 0}>
          <View
            accessibilityLabel={overflowLabel()}
            tooltip={<TooltipText text={overflowLabel()} />}
            class={`h-6 self-start items-center justify-center ${RADIUS.md} bg-secondary px-2`}
          >
            <Text class={`${uiText("xs", 500)} tabular-nums text-muted-foreground`}>
              {t("message.turnDeliveriesMore", { count: overflowCount() })}
            </Text>
          </View>
        </If>
      </View>
    </If>
  );
}

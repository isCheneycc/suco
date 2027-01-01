// Automatic per-turn deliverable bar anchored in `TurnEnd`: surfaces formal turn deliverables that were not
// already presented as exact non-member entries in the final reply, reusing Suco's standard `OutputLabel`,
// `ResourceActionMenu`, and Workbench `openAttachment` preview actions.
import { computed, Text, View } from "nsh";
import type { ResourceRef, Turn } from "@suco/protocol/client";
import { PressSurface, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { formatResourceSubtitle, resourceMetaPath } from "../../stores/filePresentation.ts";
import { visibleTurnDeliveries } from "../../stores/turnDeliveries.ts";
import { OutputLabel } from "../resources/OutputLabel.tsx";
import { outputVersion } from "../resources/outputs.ts";
import { openResourceContextMenu, ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { openAttachment } from "../workbench/openFile.ts";

export function TurnDeliveriesBar(props: {
  turn: Turn;
  finalReply?: {
    readonly resources?: readonly ResourceRef[];
    readonly presentedAssets?: readonly number[];
  } | null;
}) {
  const items = computed(() => visibleTurnDeliveries(props.turn, props.finalReply));
  const overflowCount = () => {
    const deliveries = props.turn.deliveries;
    return deliveries && deliveries.total > deliveries.items.length ? deliveries.total - deliveries.items.length : 0;
  };
  return (
    <If when={items().length > 0 || overflowCount() > 0}>
      <View accessibilityLabel={t("message.turnDeliveriesA11y")} class="flex-row flex-wrap items-center gap-1.5 pt-1">
        <Each of={items()} key={(entry) => entry.artifactId}>
          {(entry) => {
            const ref = () => entry().ref;
            const metaPath = () => resourceMetaPath(ref());
            const version = () => {
              const tracked = outputVersion(props.turn.threadId, ref());
              if (tracked !== undefined) return tracked;
              return entry().revisionCount > 1 ? entry().revisionCount : undefined;
            };
            const subtitle = () => formatResourceSubtitle(metaPath(), ref().mime, ref().size);
            return (
              <View
                style={{ userSelect: "none" }}
                onContextMenu={(e) => openResourceContextMenu({ ref: ref(), surface: "message_file" }, e.pagePosition)}
                class="group min-h-8 max-w-full min-w-0 flex-row items-center gap-1 rounded-lg corner-squircle border border-border bg-card pl-2 pr-1 hover:bg-accent/50"
              >
                <PressSurface
                  accessibilityLabel={ref().title}
                  tooltip={<TooltipText text={`${ref().title} · ${subtitle()}`} />}
                  class="h-8 min-w-0 shrink flex-row items-center gap-1.5 hover:bg-transparent"
                  onPress={(e) => openAttachment(props.turn.threadId, ref(), e.modifiers.shift)}
                >
                  <OutputLabel compact title={ref().title} path={metaPath()} mime={ref().mime} version={version()} />
                </PressSurface>
                <ResourceActionMenu resource={ref()} surface="message_file" />
              </View>
            );
          }}
        </Each>
        <If when={overflowCount() > 0}>
          <View
            accessibilityLabel={tp(
              "message.turnDeliveriesMoreA11y.one",
              "message.turnDeliveriesMoreA11y.other",
              overflowCount(),
            )}
            tooltip={
              <TooltipText
                text={tp("message.turnDeliveriesMoreA11y.one", "message.turnDeliveriesMoreA11y.other", overflowCount())}
              />
            }
            class="h-8 shrink-0 items-center justify-center rounded-lg corner-squircle border border-border bg-card px-2.5"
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

import { computed, effect, signal, Text, untracked, View, type MouseEvent, type PressEvent } from "nsh";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import type { ConversationRow } from "../../stores/conversation.ts";
import {
  computeMinimapLayout,
  deriveMinimapTurns,
  formatMinimapPreview,
  hasMinimapSpace,
  minimapMarkIndex,
  minimapTurnIndexFromY,
  type MinimapLayout,
  type TurnMinimapItem,
} from "../../stores/turnMinimap.ts";
import { conversationWidth } from "../../stores/ui.ts";
import { createMinimapReadingTracker, type MinimapViewport } from "./minimapTracking.ts";

const HIT_PAD_Y = 8;
const HIT_WIDTH = 28;
const CARD_OFFSET_X = 32;
const CARD_ANCHOR_OFFSET_Y = 36;
const CARD_MARGIN_Y = 12;
const CARD_BOTTOM_RESERVE = 124;
const EMPTY_TURNS: readonly TurnMinimapItem[] = [];

export interface TurnMinimapProps {
  active: () => boolean;
  rows: () => readonly ConversationRow[];
  viewport: MinimapViewport;
  onSelect: (turn: TurnMinimapItem) => void;
}

function sameTurns(a: readonly TurnMinimapItem[], b: readonly TurnMinimapItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.rowKey !== y.rowKey ||
      x.rowIndex !== y.rowIndex ||
      x.rawUserText !== y.rawUserText ||
      x.rawAssistantText !== y.rawAssistantText
    ) {
      return false;
    }
  }
  return true;
}

function sameLayout(a: MinimapLayout | null, b: MinimapLayout | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.railLeft === b.railLeft && a.railTop === b.railTop && a.railHeight === b.railHeight && a.markCount === b.markCount
  );
}

/** Minimal left-gutter turn scrubber: discrete tick marks, lazy hover preview card, and click-to-jump. */
export function TurnMinimap(props: TurnMinimapProps) {
  const hoveredIndex = signal<number | null>(null);
  const viewport = untracked(() => props.viewport);

  const turns = computed<readonly TurnMinimapItem[]>((prev) => {
    if (!props.active()) return EMPTY_TURNS;
    const { width, height } = viewport.size();
    if (!hasMinimapSpace(width, height, conversationWidth())) return EMPTY_TURNS;
    const next = deriveMinimapTurns(props.rows());
    return prev && sameTurns(prev, next) ? prev : next;
  });

  const turnCount = computed(() => turns().length);

  const layout = computed<MinimapLayout | null>((prev) => {
    const { width, height } = viewport.size();
    const next = computeMinimapLayout({
      turnCount: turnCount(),
      listWidth: width,
      listHeight: height,
      conversationWidth: conversationWidth(),
    });
    return prev !== undefined && sameLayout(prev, next) ? prev : next;
  });

  const markIndices = computed<readonly number[]>((prev) => {
    const count = layout()?.markCount ?? 0;
    if (prev && prev.length === count) return prev;
    return Array.from({ length: count }, (_, i) => i);
  });

  const enabled = computed(() => props.active() && layout() !== null);

  const currentTurnIndex = createMinimapReadingTracker({
    enabled,
    turns,
    turnCount,
    viewport,
  });

  const currentMarkIndex = computed(() => {
    const currentLayout = layout();
    const turnIdx = currentTurnIndex();
    if (!currentLayout || turnIdx === null) return null;
    return minimapMarkIndex(turnIdx, turnCount(), currentLayout.markCount);
  });

  const hoveredMarkIndex = computed(() => {
    const currentLayout = layout();
    const turnIdx = hoveredIndex();
    const count = turnCount();
    if (!currentLayout || turnIdx === null || turnIdx >= count) return null;
    return minimapMarkIndex(turnIdx, count, currentLayout.markCount);
  });

  const hoveredRaw = computed<{ rawUserText: string; rawAssistantText: string | null } | null>((prev) => {
    const idx = hoveredIndex();
    if (idx === null) return null;
    const item = turns()[idx];
    if (!item) return null;
    if (prev && prev.rawUserText === item.rawUserText && prev.rawAssistantText === item.rawAssistantText) {
      return prev;
    }
    return { rawUserText: item.rawUserText, rawAssistantText: item.rawAssistantText };
  });

  const hoveredPreview = computed(() => {
    const raw = hoveredRaw();
    if (!raw) return null;
    return {
      user: formatMinimapPreview(raw.rawUserText),
      assistant: formatMinimapPreview(raw.rawAssistantText),
    };
  });

  const hoveredCard = computed(() => {
    const currentLayout = layout();
    const idx = hoveredIndex();
    const preview = hoveredPreview();
    if (!currentLayout || idx === null || !preview) return null;
    const count = turnCount();
    if (idx >= count) return null;
    const ratio = count <= 1 ? 0 : idx / (count - 1);
    const anchorY = currentLayout.railTop + ratio * currentLayout.railHeight;
    const top = Math.max(
      CARD_MARGIN_Y,
      Math.min(
        Math.round(anchorY - CARD_ANCHOR_OFFSET_Y),
        Math.max(CARD_MARGIN_Y, viewport.size().height - CARD_BOTTOM_RESERVE),
      ),
    );
    return {
      top,
      userPreview: preview.user,
      assistantPreview: preview.assistant,
    };
  });

  const structureKey = computed(() =>
    turns()
      .map((item) => item.rowKey)
      .join("\0"),
  );
  const layoutRailHeight = computed(() => layout()?.railHeight ?? null);
  let lastStructureKey = untracked(structureKey);
  let lastRailHeight = untracked(layoutRailHeight);
  effect(() => {
    const active = props.active();
    const key = structureKey();
    const height = layoutRailHeight();
    const structureChanged = key !== lastStructureKey || height !== lastRailHeight;
    lastStructureKey = key;
    lastRailHeight = height;
    if (untracked(hoveredIndex) !== null && (!active || height === null || structureChanged)) {
      hoveredIndex.set(null);
    }
  });

  const clearHover = () => {
    if (untracked(hoveredIndex) !== null) hoveredIndex.set(null);
  };

  const handlePointer = (e: MouseEvent) => {
    if (e.pressedButton !== null) {
      clearHover();
      return;
    }
    const currentLayout = untracked(layout);
    const count = untracked(turns).length;
    if (!currentLayout || count === 0) return;
    const next = minimapTurnIndexFromY(e.position.y - HIT_PAD_Y, currentLayout.railHeight, count);
    if (next !== untracked(hoveredIndex)) hoveredIndex.set(next);
  };

  const handlePress = (e: PressEvent) => {
    const currentLayout = untracked(layout);
    const all = untracked(turns);
    if (!currentLayout || all.length === 0) return;
    const index =
      e.clickCount === 0
        ? untracked(hoveredIndex)
        : minimapTurnIndexFromY(e.position.y - HIT_PAD_Y, currentLayout.railHeight, all.length);
    if (index === null) return;
    const item = all[index];
    if (item) props.onSelect(item);
  };

  return (
    <If when={layout()}>
      {(l) => (
        <View class="absolute inset-0" style={{ pointerEvents: "box-none" }}>
          <View
            focusable={false}
            accessibilityLabel={t("messageList.turnMinimapA11y")}
            class="absolute cursor-pointer"
            style={{
              left: l().railLeft,
              top: l().railTop - HIT_PAD_Y,
              width: HIT_WIDTH,
              height: l().railHeight + HIT_PAD_Y * 2,
            }}
            onMouseEnter={handlePointer}
            onMouseMove={handlePointer}
            onMouseLeave={clearHover}
            onPress={handlePress}
          >
            <Each of={markIndices()} key={(i) => i}>
              {(markIdx) => {
                const markTop = () => {
                  const { railHeight, markCount } = l();
                  const ratio = markCount <= 1 ? 0 : markIdx() / (markCount - 1);
                  return HIT_PAD_Y + ratio * railHeight - 1;
                };
                const appearance = () => {
                  const idx = markIdx();
                  const isCurrent = currentMarkIndex() === idx;
                  const hover = hoveredMarkIndex();
                  if (hover !== null) {
                    const dist = Math.abs(idx - hover);
                    if (dist === 0) return { scaleX: 1, tone: "bg-primary" };
                    if (dist === 1) return { scaleX: 0.68, tone: "bg-muted-foreground/55" };
                    if (dist === 2) {
                      return {
                        scaleX: isCurrent ? 0.55 : 0.48,
                        tone: isCurrent ? "bg-muted-foreground/55" : "bg-muted-foreground/25",
                      };
                    }
                  }
                  if (isCurrent) return { scaleX: 0.55, tone: "bg-muted-foreground/55" };
                  return { scaleX: 0.36, tone: "bg-muted-foreground/25" };
                };
                return (
                  <View
                    class={`absolute left-0 h-0.5 w-[22px] rounded-full transition-transform duration-150 ease-out-strong motion-reduce:transition-none ${appearance().tone}`}
                    style={{
                      top: markTop(),
                      transform: [{ scaleX: appearance().scaleX }],
                      transformOrigin: "left center",
                      pointerEvents: "none",
                    }}
                  />
                );
              }}
            </Each>
          </View>
          <If when={hoveredCard()}>
            {(card) => (
              <View
                class="absolute w-[300px] rounded-xl corner-squircle border border-border bg-popover px-3 py-2.5 shadow-md"
                style={{
                  pointerEvents: "none",
                  left: l().railLeft + CARD_OFFSET_X,
                  top: card().top,
                }}
              >
                <Text class={`line-clamp-2 ${uiText("sm", 500)} text-foreground`}>
                  {card().userPreview ?? t("messageList.turnMinimapUntitledUser")}
                </Text>
                <If when={card().assistantPreview}>
                  {(reply) => <Text class={`mt-1 line-clamp-2 ${uiText("xs")} text-muted-foreground`}>{reply()}</Text>}
                </If>
              </View>
            )}
          </If>
        </View>
      )}
    </If>
  );
}

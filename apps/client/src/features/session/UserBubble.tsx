import { type AnimatedNode, Canvas, type JSX, Path2D, token, View, type ViewProps, type ViewRef } from "nsh";
import { displayReferences, shownText } from "@suco/protocol/client";
import type { ConversationRow } from "../../stores/conversation.ts";
import { rowIsEmpty } from "../../stores/rowSpecs.ts";
import { messageBubbleStyle } from "../../stores/ui.ts";

export const USER_BUBBLE_PADDING = "px-4 py-[10.5px]";
export const userBubbleContentClass = (waiting?: boolean) => (waiting ? "opacity-60" : "");
const ink = () => messageBubbleStyle() === "ink";
export const userBubbleRadius = () => (ink() ? 27 : 23.3);
// NSH 0.12 resolves theme colors to #rrggbbaa. Apply alpha once to the whole
// silhouette so a translucent custom secondary doesn't darken at the join.
const surfaceColor = () => token("secondary").slice(0, 7);
const surfaceAlpha = () => Number.parseInt(token("secondary").slice(7), 16) / 255;

// Coordinates relative to the body's bottom-right corner, scaled from the 97px reference to 46.6pt.
// The tip stays about 10pt inside the right edge and extends 8pt below the body.
const tailPath = new Path2D(
  "M-56.5 -30 H-12 L-16 -13 C-20.6 -9.1 -25 -6.2 -25 .3 C-25 5.8 -22.8 9.4 -20.6 12.4 " +
    "C-18.8 15 -19.8 17.8 -23.5 16.6 C-32.6 13.5 -41.1 6.7 -48.2 2.4 Q-51.8 0 -56.5 0 Z",
);

// Reserve room inside the opacity group for both silhouettes. Only the body slides during flight.
const below = 12;
const right = 9;
export function UserBubbleSurface(props: { waiting?: boolean; tail?: boolean; slideX?: AnimatedNode }) {
  return (
    <View
      class="pointer-events-none absolute left-0 top-0"
      style={{ right: -right, bottom: -below, opacity: surfaceAlpha() * (props.waiting ? 0.55 : 1) }}
      accessibilityElementsHidden
    >
      <View
        class="absolute left-0 top-0"
        style={{
          right,
          bottom: below,
          borderRadius: userBubbleRadius(),
          overflow: props.slideX ? "hidden" : "visible",
        }}
      >
        <View
          class="absolute inset-0"
          style={{
            backgroundColor: surfaceColor(),
            borderRadius: userBubbleRadius(),
            transform: props.slideX ? [{ translateX: props.slideX }] : undefined,
          }}
        />
      </View>
      <If when={props.tail !== false}>
        <If
          when={ink()}
          else={
            <Canvas
              class="absolute"
              style={{ right, bottom: below - 9, width: 30, height: 25 }}
              draw={(cx) => {
                cx.fillStyle = surfaceColor();
                cx.save();
                cx.translate(30, 16);
                cx.scale(0.48, 0.48);
                cx.fill(tailPath);
                cx.restore();
              }}
            />
          }
        >
          <View
            class="absolute rounded-full"
            style={{ backgroundColor: surfaceColor(), right, bottom: below - 6, width: 10, height: 10 }}
          />
          <View class="absolute bottom-0 right-0 size-1.5 rounded-full" style={{ backgroundColor: surfaceColor() }} />
        </If>
      </If>
    </View>
  );
}

// Keep measurement and selection on the body. Margins clear the tail without enlarging the flight target.
export function UserBubble(props: {
  children?: JSX.Element;
  waiting?: boolean;
  tail?: boolean;
  hidden?: boolean;
  class?: string;
  bubbleRef?: (node: ViewRef) => void;
  onLayout?: ViewProps["onLayout"];
}) {
  return (
    <View
      ref={(node) => props.bubbleRef?.(node)}
      onLayout={props.onLayout}
      style={{
        minWidth: 47,
        marginRight: ink() ? 6 : 0,
        marginBottom: props.tail === false ? 0 : ink() ? below : 9,
        visibility: props.hidden ? "hidden" : "visible",
        pointerEvents: props.hidden ? "none" : "auto",
      }}
      disabled={props.hidden}
      accessibilityElementsHidden={props.hidden}
      class={`relative ${props.tail === false ? "max-w-full" : "max-w-[78%]"} ${props.class ?? `${USER_BUBBLE_PADDING} gap-1`}`}
    >
      <UserBubbleSurface waiting={props.waiting} tail={props.tail} />
      {props.children}
    </View>
  );
}

function plainUserMessage(row: ConversationRow) {
  if (row.kind !== "item" || row.item.kind !== "user_message") return false;
  const item = row.item;
  return (
    item.origin === "user" &&
    item.session?.kind !== "incoming" &&
    !item.questionReply &&
    item.resources.length === 0 &&
    shownText(item.text, displayReferences(item)) !== ""
  );
}

// Read the full list only for candidates. A visible status line or an attachment separates groups.
export function shouldShowUserBubbleTail(
  row: ConversationRow,
  index: number,
  getRows: () => readonly ConversationRow[],
) {
  if (row.kind !== "item" || (row.steered && row.turn) || !plainUserMessage(row)) return true;
  const rows = getRows();
  if (rows[index]?.key !== row.key) return true;
  for (let i = index + 1; i < rows.length; i++) {
    const next = rows[i]!;
    if (!rowIsEmpty(next)) return !plainUserMessage(next);
  }
  return true;
}

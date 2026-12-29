// Generic renderer for structured `assistant_message.blocks` appended below reply Markdown.
// Owns original array order, original `blockIndex` preservation, shared candidate-fence budget accounting
// (via `planAssistantStructuredBlocks` -> `scanNativeUiCandidateFences`), read-only legacy `suco.ui` v1
// dispatch (`LegacyUiBlock`), and unknown type / unsupported version summary degradation.
import { Animated, AnimatedValue, cleanup, computed, Easing, reduceMotion, untracked, View } from "nsh";
import type { ContentBlockEnvelope } from "@suco/protocol/client";
import { planAssistantStructuredBlocks } from "../../../stores/contentBlocks.ts";
import { ContentBlockFallbackCard } from "./ContentBlockFallbackCard.tsx";
import { LegacyUiBlock } from "./LegacyUiBlock.tsx";

const BLOCK_ENTER_EASING = Easing.bezier(0.23, 1, 0.32, 1);

function BlockEntranceWrap(props: { animate: boolean; children: import("nsh").JSX.Element }) {
  const shouldAnimate = props.animate && !untracked(reduceMotion);
  const progress = new AnimatedValue(shouldAnimate ? 0 : 1);
  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] });
  if (shouldAnimate) {
    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: 260,
      easing: BLOCK_ENTER_EASING,
    });
    void anim.start();
    cleanup(() => anim.stop());
  }
  return (
    <View style={shouldAnimate ? { opacity: progress, transform: [{ translateY }] } : undefined}>{props.children}</View>
  );
}

export function AssistantContentBlocks(props: {
  threadId?: string;
  owner?: string;
  /** Raw Markdown body of the owning assistant message, used to count body candidate fences via `scanNativeUiCandidateFences`. */
  sourceText?: string;
  blocks: readonly ContentBlockEnvelope[];
  /** Optional precomputed candidate fence count override (defaults to counting `sourceText`). */
  fencedUiCount?: number;
  /** Optional one-shot entrance check keyed by stable block index for live-born cards. */
  consumeBlockEntrance?: (stableBlockKey: string) => boolean;
}) {
  const planned = computed(() =>
    planAssistantStructuredBlocks(props.blocks, props.fencedUiCount ?? props.sourceText ?? ""),
  );

  return (
    <If when={props.blocks.length > 0}>
      <View class="w-full gap-1.5 pt-1">
        <Each of={planned()}>
          {(entry) => {
            const item = entry();
            const animate = props.consumeBlockEntrance?.(`block:${item.blockIndex}`) ?? false;
            if (item.kind === "legacy_ui_v1" || item.kind === "legacy_ui_v1_over_budget") {
              return (
                <BlockEntranceWrap animate={animate}>
                  <LegacyUiBlock
                    input={item.block}
                    source="block"
                    blockIndex={item.blockIndex}
                    withinBudget={item.kind === "legacy_ui_v1"}
                    owner={props.owner}
                    threadId={props.threadId}
                  />
                </BlockEntranceWrap>
              );
            }
            const detail =
              item.kind === "unsupported_type"
                ? `unsupported_type:${item.block.type}`
                : `unsupported_version:${item.block.version}`;
            return (
              <BlockEntranceWrap animate={animate}>
                <ContentBlockFallbackCard fallbackText={item.block.fallbackText} detail={detail} />
              </BlockEntranceWrap>
            );
          }}
        </Each>
      </View>
    </If>
  );
}

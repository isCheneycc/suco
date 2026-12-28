// Generic renderer for structured `assistant_message.blocks` appended below reply Markdown.
// Owns original array order, original `blockIndex` preservation, shared candidate-fence budget accounting
// (via `planAssistantStructuredBlocks` -> `scanNativeUiCandidateFences`), read-only legacy `suco.ui` v1
// dispatch (`LegacyUiBlock`), and unknown type / unsupported version summary degradation.
import { computed, View } from "nsh";
import type { ContentBlockEnvelope } from "@suco/protocol/client";
import { planAssistantStructuredBlocks } from "../../../stores/contentBlocks.ts";
import { ContentBlockFallbackCard } from "./ContentBlockFallbackCard.tsx";
import { LegacyUiBlock } from "./LegacyUiBlock.tsx";

export function AssistantContentBlocks(props: {
  threadId?: string;
  owner?: string;
  /** Raw Markdown body of the owning assistant message, used to count body candidate fences via `scanNativeUiCandidateFences`. */
  sourceText?: string;
  blocks: readonly ContentBlockEnvelope[];
  /** Optional precomputed candidate fence count override (defaults to counting `sourceText`). */
  fencedUiCount?: number;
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
            if (item.kind === "legacy_ui_v1" || item.kind === "legacy_ui_v1_over_budget") {
              return (
                <LegacyUiBlock
                  input={item.block}
                  source="block"
                  blockIndex={item.blockIndex}
                  withinBudget={item.kind === "legacy_ui_v1"}
                  owner={props.owner}
                  threadId={props.threadId}
                />
              );
            }
            const detail =
              item.kind === "unsupported_type"
                ? `unsupported_type:${item.block.type}`
                : `unsupported_version:${item.block.version}`;
            return <ContentBlockFallbackCard fallbackText={item.block.fallbackText} detail={detail} />;
          }}
        </Each>
      </View>
    </If>
  );
}

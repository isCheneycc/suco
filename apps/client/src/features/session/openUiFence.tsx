import { computed } from "nsh";
import type { MarkdownDocument } from "../../stores/fileLinks.ts";
import {
  normalizeOpenUiDocument,
  type OpenUiFenceSlice,
  resolveOpenUiFence,
  scanOpenUiFences,
} from "../../stores/openUiBlockState.ts";
import {
  BLOCK_OCCURRENCE_ATTR,
  type MarkdownFenceBlockInput,
  type MarkdownFenceExtensionSpec,
  type MarkdownFenceSource,
  type MarkdownNodeContext,
} from "../markdown/nodeRegistry.tsx";
import { openResolvedFile } from "../workbench/openFile.ts";
import { ContentBlockFallbackCard } from "./blocks/ContentBlockFallbackCard.tsx";
import { OPENUI_FENCE_LANGUAGE, OpenUiBlock } from "./blocks/OpenUiBlock.tsx";

// A source object represents one revision of a message. Share its scan across
// slot normalization and every mounted block without retaining previous revisions.
const scans = new WeakMap<MarkdownFenceSource, readonly OpenUiFenceSlice[]>();

function slices(source: MarkdownFenceSource): readonly OpenUiFenceSlice[] {
  const cached = scans.get(source);
  if (cached) return cached;
  const result = scanOpenUiFences(source.text, source.streaming);
  scans.set(source, result);
  return result;
}

export const openUiFenceExtension: MarkdownFenceExtensionSpec = {
  name: OPENUI_FENCE_LANGUAGE,
  language: OPENUI_FENCE_LANGUAGE,
  normalizeDocument(doc, source, previous) {
    const prior = previous as MarkdownDocument | undefined;
    return normalizeOpenUiDocument(doc as MarkdownDocument, BLOCK_OCCURRENCE_ATTR, slices(source), {
      streaming: source.streaming,
      prevBlocks: prior?.blocks,
      prevFootnotes: prior?.footnotes,
    }) as typeof doc;
  },
  render: (block, ctx) => <OpenUiFenceBlock block={block} ctx={ctx} />,
};

/**
 * Reactive wrapper for fenced ```` ```openui ```` blocks: resolves slice metadata, claim activity,
 * shared 4-block budget, format version gating (`v1` / `pending` / `unsupported`), and 64 KiB cap
 * exclusively through `resolveOpenUiFence`, keeping the native SwiftUI view mounted in place across
 * chunks and streaming -> finalized handoff.
 */
function OpenUiFenceBlock(props: { block: MarkdownFenceBlockInput; ctx: MarkdownNodeContext }) {
  const isMessageStreaming = () => props.ctx.streaming?.() === true;
  const isLiveTruncated = () => props.ctx.liveTruncated?.() === true;
  const isRecordedOnly = () => props.ctx.recordedOnly?.() === true || props.ctx.assetContext?.().recordedOnly === true;
  const claimActive = () => props.block.isClaimActive?.() !== false;
  const actionPort = () =>
    isMessageStreaming() || isRecordedOnly() || isLiveTruncated() ? undefined : props.ctx.uiActionPort?.();

  const slice = () => {
    const source = props.ctx.fenceSource?.();
    return source && slices(source).find((entry) => entry.index === props.block.occurrenceIndex);
  };
  const resolved = computed(() =>
    resolveOpenUiFence({
      slice: slice(),
      occurrenceIndex: props.block.occurrenceIndex,
      isMessageStreaming: isMessageStreaming(),
      isClaimActive: claimActive(),
      isLiveTruncated: isLiveTruncated(),
      isRecordedOnly: isRecordedOnly(),
      hasActionPort: actionPort() !== undefined,
    }),
  );

  const readyDescriptor = computed(() => {
    const r = resolved();
    return r.kind === "ready" ? r.descriptor : null;
  });

  const fallbackInfo = computed(() => {
    const r = resolved();
    if (r.kind === "unmatched") return { raw: "", detail: "unmatched_openui_fence" };
    if (r.kind === "unsupported") return { raw: r.raw, detail: r.reason };
    return null;
  });

  const fileSourceThreadId = () => {
    if (isRecordedOnly()) return undefined;
    const tid = props.ctx.threadId()?.trim();
    return tid && tid !== "" ? tid : undefined;
  };

  return (
    <If when={readyDescriptor() !== null || fallbackInfo() !== null}>
      <If
        when={readyDescriptor()}
        else={
          <If when={fallbackInfo()}>
            {(fb) => <ContentBlockFallbackCard fallbackText="" raw={fb().raw} detail={fb().detail} />}
          </If>
        }
      >
        {(desc) => (
          <OpenUiBlock
            source={desc().source}
            threadId={props.ctx.stateThreadId ? props.ctx.stateThreadId() : props.ctx.threadId()}
            owner={desc().allowOwnerStateKey ? props.ctx.owner() : undefined}
            sourceKind="openuiFence"
            blockIndex={desc().occurrenceIndex}
            phase={desc().phase}
            readOnly={desc().readOnly}
            recordedOnly={desc().recordedOnly}
            canSubmit={desc().canSubmit}
            actionPort={desc().canSubmit ? actionPort() : undefined}
            onOpenFile={
              !desc().readOnly && fileSourceThreadId()
                ? (path, line) => {
                    const tid = fileSourceThreadId();
                    if (!tid) return;
                    void openResolvedFile(tid, path, { line });
                  }
                : undefined
            }
          />
        )}
      </If>
    </If>
  );
}

// Unified registry for `<TextView>` custom nodes and fenced-block extensions (DIP).
// Built-in inline/asset/message nodes (`file-ref`, `asset-card`, `asset-chip`, `skill`, `model`, `command`)
// live here with zero imports from `features/session/Message.tsx` or `LegacyUiBlock.tsx`; higher-layer L4 block
// renderers (e.g. `openui`, `mermaid`, read-only `suco-ui`) register at startup from `App.tsx`.
import { cleanup, colorScheme, type JSX, type PressEvent, signal, Text, View } from "nsh";
import type { MarkdownExtension, TextViewCodeBlock, TextViewCustomNode, TextViewDocument } from "nsh/base";
import { type Effort, type MentionMode, modelMentionsIn, type ProviderId } from "@suco/protocol/client";
import { Icon, ProviderIcon, SkillChip, TooltipText } from "../../components/index.ts";
import { openInEditor } from "../../platform/editor.ts";
import { codeFont, codeText, inlineMetrics, inlineTextClass, readingFont, replyStyle } from "../../platform/fonts.ts";
import { isInlineBlockKind, type InlineBlockKind, type InlineHost } from "../../stores/typography.ts";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection } from "../../services/host.ts";
import {
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  FILE_REF_NODE,
  formatFileTargetPath,
  INLINE_BLOCK_ATTR,
  INLINE_GAP_LEFT_ATTR,
  INLINE_GAP_RIGHT_ATTR,
  INLINE_REF_BUBBLE_MAX_WIDTH,
  INLINE_REF_MAX_WIDTH,
  LOCAL_PORT_NODE,
  WEB_ICON_NODE,
} from "../../stores/fileLinks.ts";
import {
  debossMentionBackground,
  debossMentionBoxShadow,
  debossMentionMetrics,
  debossMentionMistGradient,
  debossMentionSeamGradient,
  debossMentionSeamShadow,
  effortTone,
} from "../../stores/effortPalette.ts";
import { fileCategory } from "../../stores/filePresentation.ts";
import type { MarkdownFenceState } from "../../stores/rowSpecs.ts";
import { Button as BaseButton } from "nsh/base";
import { openThread } from "../../stores/ui.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { commandIn, SKILL_NODE, withoutProvider } from "../../stores/mentions.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import type { UiBlockActionPort } from "../../stores/uiActions.ts";
import { isImageUrl, previewable, type PreviewOrigin } from "../session/Images.tsx";
import {
  openLocalImagePreview,
  openMessageUrlImage,
  type OpenMessageImageTarget,
} from "../session/localImagePreview.ts";
import {
  isLocalFileRefImageCandidate,
  isNonImageMediaTarget,
  resolveBoundMessageImageLink,
  type MessageGallerySlot,
} from "../../stores/messageImages.ts";
import { OutputImageGrid } from "../resources/OutputImageGrid.tsx";
import { resolveAssetFileSource } from "../../stores/fileContextMenu.ts";
import { openInlineFileContextMenu, openReadOnlyCopyMenu } from "../workbench/fileMenu.ts";
import { openResolvedFile } from "../workbench/openFile.ts";
import { LocalPortLink } from "../localServices/LocalPortLink.tsx";
import { IMAGE_GROUP_INDEX_ATTR, IMAGE_GROUP_NODE, type MarkdownImageGroupItem } from "./imageGroups.ts";
import { InlineFileLabel, inlineFileClass } from "./InlineFileLabel.tsx";
import { MarkdownAsset, type MarkdownContext } from "./MarkdownAsset.tsx";

/** Internal custom-node attribute stamped by `documentCache` with the 0-based occurrence index per extension. */
export const BLOCK_OCCURRENCE_ATTR = "__sucoBlockIndex";

export interface MarkdownOccurrenceClaim {
  readonly index: number;
  readonly isActive: () => boolean;
  readonly subscribeRevoke: (listener: () => void) => () => void;
  readonly release: () => void;
}

export interface MarkdownNodeContext {
  readonly folder: () => string | null;
  readonly threadId: () => string | undefined;
  /** Host conversation thread owning ephemeral UI block / code-fold state cleanup (defaults to `threadId`). */
  readonly stateThreadId?: () => string | undefined;
  readonly owner: () => string | undefined;
  readonly inCard?: () => boolean;
  /** Compact inline styling used inside user message bubbles. */
  readonly inBubble?: boolean;
  /** Reactive width ceiling (pt) for inline `file-ref` / `asset-chip` attachments. */
  readonly inlineMaxWidth?: (ceiling?: number) => number;
  /** Reactive streaming state of the owning reply (M4). */
  readonly streaming?: () => boolean;
  /** True when the streaming `LiveItem` prefix was truncated at 64 KiB, requiring anonymous read-only UI rendering (M3-R2). */
  readonly liveTruncated?: () => boolean;
  /** Check a live or finalized block against its actual Markdown fence. */
  readonly fenceState?: (block: MarkdownFenceBlockInput) => MarkdownFenceState;
  /** Known plain provider slash/dollar commands for user-message highlighting. */
  readonly commands?: () => ReadonlySet<string>;
  /** Reactive asset resolution context for `asset-card` / `asset-chip` nodes (M5). */
  readonly assetContext?: () => MarkdownContext;
  /** Reactive lookup for derived assistant image groups (`IMAGE_GROUP_NODE`). */
  readonly imageGroup?: (index: number) => readonly MarkdownImageGroupItem[] | undefined;
  /** Queued session links have no read grant until delivery. */
  readonly pendingDelivery?: () => boolean;
  /** True when rendering a recorded-only summary whose original workspace/worktree is unavailable (M2). */
  readonly recordedOnly?: () => boolean;
  /** Reactive DIP port for OpenUI card submit buttons (omitted while streaming / read-only). */
  readonly uiActionPort?: () => UiBlockActionPort | undefined;
  /** Original message, before the live Markdown parser adjusts incomplete syntax. */
  readonly fenceSource?: () => MarkdownFenceSource;
  readonly external?: (url: string) => void;
  /** Lazily collects the owning message's reading-order image gallery (zero render-time work). */
  readonly collectImageGallery?: () => readonly MessageGallerySlot[];
  /** Opens a resolved image inside the owning message's unified reading-order gallery. */
  readonly openMessageImage?: (target: OpenMessageImageTarget, origin?: PreviewOrigin) => void;
  /** Claims a 0-based sequential occurrence index for streaming fenced blocks lacking AST-stamped attributes. */
  readonly claimOccurrenceIndex?: (language: string, code: string, maxOccurrences?: number) => MarkdownOccurrenceClaim;
}

export type MarkdownCustomNodeRenderer = (node: TextViewCustomNode, ctx: MarkdownNodeContext) => JSX.Element | null;

export interface MarkdownFenceBlockInput {
  readonly language: string;
  readonly code: string;
  readonly meta?: string;
  /** 0-based occurrence index among fenced blocks of the same language within the owning message (M2/M4/M5). */
  readonly occurrenceIndex: number;
  /** Reactive streaming claim validity; omitted for authoritative AST-indexed finalized blocks (M2-R2). */
  readonly isClaimActive?: () => boolean;
}

export type MarkdownFenceRenderer = (block: MarkdownFenceBlockInput, ctx: MarkdownNodeContext) => JSX.Element | null;

export interface MarkdownFenceSource {
  readonly text: string;
  readonly streaming: boolean;
}

export interface MarkdownFenceExtensionSpec {
  readonly name: string;
  readonly language: string;
  readonly render: MarkdownFenceRenderer;
  /** Limit live source matching to the occurrences this renderer can display. */
  readonly maxStreamingOccurrences?: number;
  /** Optional source alignment, shared by streaming, final rendering and in-message search. */
  readonly normalizeDocument?: (
    doc: TextViewDocument,
    source: MarkdownFenceSource,
    previous?: TextViewDocument,
  ) => TextViewDocument;
}

const fileNameOf = (url: string) => url.split(/[?#]/)[0]!.split("/").pop() || url;
const commandTagClass = () => `rounded-sm bg-primary/10 px-1 ${codeFont()} ${codeText()} text-primary`;
const MODEL_INLINE_GAP = 3.5;

/** Renders inline file references produced by `transformDocument`, reading live thread/folder context (M5). */
function FileRefNodeView(props: {
  node: TextViewCustomNode;
  folder: () => string | null;
  threadId: () => string | undefined;
  inBubble?: boolean;
  block?: InlineBlockKind;
  maxWidth?: () => number;
  assetContext?: () => MarkdownContext;
  pendingDelivery?: () => boolean;
  collectImageGallery?: () => readonly MessageGallerySlot[];
  openMessageImage?: (target: OpenMessageImageTarget, origin?: PreviewOrigin) => void;
}) {
  const active = contentVisible();
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  const attrs = props.node.attributes ?? {};
  const path = attrs.path ?? props.node.text ?? "";
  const line = attrs.line && attrs.line !== "" ? Number(attrs.line) : undefined;
  const inferred = fileCategory(path);
  const category = attrs.media === "1" && inferred === "file" ? "media" : inferred;
  const rawUrl = attrs.rawUrl;
  const displayLabel = props.node.text ?? path;
  const copyPath = formatFileTargetPath(line !== undefined ? { path, line } : { path });
  const widthCap = () => props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  const isImageCandidate = isLocalFileRefImageCandidate(path, line, attrs.media === "1");
  const isNonImageMedia = isNonImageMediaTarget(path, line, attrs.media === "1");
  const resolveAccess = () => {
    const assetCtx = props.assetContext?.();
    const binding = assetCtx ? resolveAssetFileSource(assetCtx) : null;
    const readOnlySnapshot = assetCtx?.recordedOnly === true || (binding !== null && !binding.resolveThreadId);
    const tid = binding ? binding.resolveThreadId : props.threadId();
    return { assetCtx, binding, readOnlySnapshot, tid };
  };
  const open = (event?: PressEvent, pinned = false) => {
    if (rawUrl && isImageUrl(rawUrl) && previewable(rawUrl)) {
      openMessageUrlImage(props.collectImageGallery, rawUrl, fileNameOf(rawUrl));
      return;
    }
    const { assetCtx, binding, readOnlySnapshot, tid } = resolveAccess();
    if (
      assetCtx &&
      !props.pendingDelivery?.() &&
      props.openMessageImage &&
      line === undefined &&
      !pinned &&
      !event?.modifiers.alt &&
      !event?.modifiers.shift
    ) {
      const bound = resolveBoundMessageImageLink(assetCtx, rawUrl ?? path);
      if (bound) {
        props.openMessageImage({
          attachment: bound.ref,
          rawUrl: rawUrl ?? path,
          filePath: bound.filePath,
          mime: bound.mime,
          threadId: binding?.previewThreadId || props.threadId(),
          tool: true,
        });
        return;
      }
    }
    if (readOnlySnapshot) {
      showToast(t("resources.reasons.workspace_unavailable"), { tone: "error" });
      return;
    }
    if (isNonImageMedia && !pinned && !event?.modifiers.alt && !event?.modifiers.shift) {
      showToast(t("images.unsupportedCannotPreview"), { tone: "error" });
      return;
    }
    if (isImageCandidate && !pinned && !event?.modifiers.alt && !event?.modifiers.shift) {
      void openLocalImagePreview({
        threadId: tid,
        previewThreadId: binding?.previewThreadId || props.threadId(),
        turnId: assetCtx?.turnId,
        rawUrl: rawUrl ?? path,
        rawPath: path,
        name: displayLabel.trim() || fileNameOf(rawUrl ?? path),
        collectGallery: props.collectImageGallery,
      });
      return;
    }
    if (tid) {
      void openResolvedFile(tid, path, { event, line, pinned });
      return;
    }
    if (connection.resourceSession()?.sameMachine) void openInEditor(path, props.folder(), line);
    else showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
  };
  const openContextMenu = (pagePosition: { x: number; y: number }) => {
    const { readOnlySnapshot, tid } = resolveAccess();
    if (readOnlySnapshot) {
      openReadOnlyCopyMenu({ path, line, folder: null, pagePosition });
      return;
    }
    return openInlineFileContextMenu({
      path,
      line,
      folder: props.folder(),
      threadId: tid,
      pagePosition,
      isCurrent: () => mounted && active(),
    });
  };
  return (
    <View
      focusable
      role="link"
      copyText={displayLabel}
      accessibilityLabel={copyPath}
      tooltip={copyPath ? <TooltipText text={copyPath} /> : undefined}
      class={inlineFileClass}
      style={{ maxWidth: widthCap() }}
      onMouseUp={(e) => {
        if (e.button === "left" && e.modifiers.shift) open(undefined, true);
      }}
      onPress={(e) => {
        if (!e.modifiers.shift || !e.clickCount) open(e);
      }}
      onContextMenu={(e) => {
        void openContextMenu({ x: e.pagePosition.x, y: e.pagePosition.y });
      }}
    >
      <InlineFileLabel
        label={displayLabel}
        path={path}
        category={category}
        maxWidth={widthCap()}
        host={props.inBubble ? "message" : "reply"}
        block={props.block}
      />
    </View>
  );
}

/** A picked model in a sent message: recessed deboss well with inlaid mineral light-seam (2B). */
function ModelPiece(props: {
  provider: ProviderId;
  label: string;
  effort?: Effort;
  mode?: MentionMode;
  inBubble?: boolean;
  maxWidth?: () => number;
  host?: InlineHost;
  block?: InlineBlockKind;
  gapLeft?: boolean;
  gapRight?: boolean;
}) {
  const short = () => withoutProvider(props.label, providerDisplayName(props.provider, providers()));
  const inline = () => inlineMetrics(props.host ?? "message", props.block);
  const metrics = () => debossMentionMetrics(inline(), replyStyle().weight);
  const labelStyle = () => metrics().label;
  const totalGap = () => (props.gapLeft ? MODEL_INLINE_GAP : 0) + (props.gapRight ? MODEL_INLINE_GAP : 0);
  const widthCap = () => {
    const baseCap = props.maxWidth?.() ?? (props.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
    return Math.max(48, baseCap - totalGap());
  };
  const lockedMode = (): MentionMode | undefined =>
    props.mode === "reply" || props.mode === "delegate" ? props.mode : undefined;
  const tone = () => (props.effort ? effortTone(props.effort, colorScheme()) : null);
  const effortInfo = () => {
    const resolvedTone = tone();
    return props.effort && resolvedTone ? { effort: props.effort, tone: resolvedTone } : null;
  };
  const tooltipDetail = () =>
    [
      providerDisplayName(props.provider, providers()),
      props.effort ? t(`picker.effort.${props.effort}`) : null,
      lockedMode() ? t(`composerMenu.tagMode.${lockedMode()!}`) : null,
    ]
      .filter(Boolean)
      .join(" · ");
  const accessibilityLabel = () =>
    [
      props.label,
      props.effort ? t(`picker.effort.${props.effort}`) : null,
      lockedMode() ? t(`composerMenu.tagMode.${lockedMode()!}`) : null,
    ]
      .filter(Boolean)
      .join(t("checklist.listJoiner"));
  const chip = (
    <View
      copyText={short()}
      accessibilityLabel={accessibilityLabel()}
      tooltip={<TooltipText text={short()} detail={tooltipDetail()} />}
      class="relative min-w-0 flex-row items-center gap-[5px] rounded-[7px] corner-squircle pl-[6px] pr-[7.5px]"
      style={{
        maxWidth: widthCap(),
        height: metrics().height,
        backgroundImage: debossMentionBackground(colorScheme()),
        boxShadow: debossMentionBoxShadow(colorScheme()),
      }}
    >
      <If when={tone()}>
        {(resolvedTone) => (
          <View
            class="pointer-events-none absolute inset-y-0 right-0 w-[45%] rounded-r-[7px] corner-squircle"
            style={{ backgroundImage: debossMentionMistGradient(resolvedTone(), colorScheme()) }}
          />
        )}
      </If>
      <ProviderIcon provider={props.provider} size={metrics().iconSize} />
      <Text
        class={`line-clamp-1 min-w-0 shrink ${readingFont()} text-foreground`}
        style={{
          userSelect: "none",
          fontSize: labelStyle().size,
          lineHeight: labelStyle().lineHeight,
          fontWeight: labelStyle().weight,
          letterSpacing: -0.15,
        }}
      >
        {short()}
      </Text>
      <If when={lockedMode()}>
        {(mode) => <Icon name={mode()} size={inline().compactIconSize} class="shrink-0 text-action" />}
      </If>
      <If when={effortInfo()}>
        {(info) => (
          <View class="relative ml-[2px] shrink-0 self-stretch justify-center">
            <Text
              class={readingFont()}
              style={{
                userSelect: "none",
                fontSize: metrics().effortSize,
                lineHeight: labelStyle().lineHeight,
                fontWeight: metrics().effortWeight,
                color: info().tone.label,
                translate: [0, -0.5],
              }}
            >
              {t(`picker.effort.${info().effort}`)}
            </Text>
            <If when={metrics().showSeam}>
              <View
                class="pointer-events-none absolute -left-[1.5px] -right-[1.5px] bottom-[0.5px] h-[1.5px] rounded-full"
                style={{
                  backgroundImage: debossMentionSeamGradient(info().tone, colorScheme()),
                  boxShadow: debossMentionSeamShadow(info().tone, colorScheme()),
                }}
              />
            </If>
          </View>
        )}
      </If>
    </View>
  );
  if (props.gapLeft || props.gapRight) {
    return (
      <Text
        style={{
          paddingLeft: props.gapLeft ? MODEL_INLINE_GAP : 0,
          paddingRight: props.gapRight ? MODEL_INLINE_GAP : 0,
        }}
      >
        {chip}
      </Text>
    );
  }
  return chip;
}

/** Renders provider slash/dollar commands reactively against the live command catalog (M5). */
function CommandPiece(props: { raw: string; prefix: string; token: string; commands?: () => ReadonlySet<string> }) {
  const found = () => (props.commands ? commandIn(props.token, props.commands()) : null);
  return (
    <Text copyText={props.raw}>
      <If when={found()} else={props.raw}>
        {(match) => (
          <>
            {props.prefix}
            <Text class={commandTagClass()}>{match().command}</Text>
            {match().rest}
          </>
        )}
      </If>
    </Text>
  );
}

const customNodeRenderers = new Map<string, MarkdownCustomNodeRenderer>();
const fenceRenderers = new Map<string, MarkdownFenceExtensionSpec>();
const fenceExtensions = new Map<string, MarkdownExtension>();
let cachedExtensions: MarkdownExtension[] = [];
let extensionsVersion = 0;

function rebuildExtensions(): void {
  cachedExtensions = [...fenceExtensions.values()];
  extensionsVersion += 1;
}

/** Registers a custom `<TextView>` node renderer by node name; returns an unregister callback. */
export function registerMarkdownCustomNode(name: string, renderer: MarkdownCustomNodeRenderer): () => void {
  customNodeRenderers.set(name, renderer);
  return () => {
    if (customNodeRenderers.get(name) === renderer) customNodeRenderers.delete(name);
  };
}

interface ResolvedBlockOccurrence {
  readonly index: number;
  readonly isClaimActive?: () => boolean;
}

function resolveBlockOccurrence(
  spec: MarkdownFenceExtensionSpec,
  code: string,
  attributes: Record<string, string> | undefined,
  ctx: MarkdownNodeContext,
): ResolvedBlockOccurrence {
  const rawIdx = attributes?.[BLOCK_OCCURRENCE_ATTR];
  if (rawIdx === "-1") {
    return { index: -1, isClaimActive: undefined };
  }
  if (rawIdx !== undefined && /^\d+$/.test(rawIdx)) {
    return { index: Number(rawIdx), isClaimActive: undefined };
  }
  if (ctx.claimOccurrenceIndex) {
    const claimed = ctx.claimOccurrenceIndex(spec.language, code, spec.maxStreamingOccurrences);
    if (claimed.index < 0) return { index: -1, isClaimActive: undefined };
    const active = signal(claimed.isActive());
    const unsubscribe = claimed.subscribeRevoke(() => active.set(false));
    cleanup(() => {
      unsubscribe();
      claimed.release();
    });
    return { index: claimed.index, isClaimActive: active };
  }
  // R2-M5: never fall back to `0` (which would grant native block budget eligibility to an unresolved fence).
  return { index: -1, isClaimActive: undefined };
}

/**
 * Registers a fenced-block Markdown extension (`language`) with both `TextView`'s `extensions` pipeline
 * (`renderCustom`) and a `renderCodeBlock` fallback for streaming/unextended documents.
 */
export function registerMarkdownFenceExtension(spec: MarkdownFenceExtensionSpec): () => void {
  const langKey = spec.language.toLowerCase();
  const ext: MarkdownExtension = { name: spec.name, language: spec.language };
  const customRenderer: MarkdownCustomNodeRenderer = (node, ctx) => {
    const code = node.text ?? "";
    const resolved = resolveBlockOccurrence(spec, code, node.attributes, ctx);
    return spec.render(
      {
        language: spec.language,
        code,
        ...(node.attributes?.meta !== undefined ? { meta: node.attributes.meta } : {}),
        occurrenceIndex: resolved.index,
        ...(resolved.isClaimActive ? { isClaimActive: resolved.isClaimActive } : {}),
      },
      ctx,
    );
  };

  fenceExtensions.set(spec.name, ext);
  fenceRenderers.set(langKey, spec);
  customNodeRenderers.set(spec.name, customRenderer);
  rebuildExtensions();

  return () => {
    let changed = false;
    if (fenceExtensions.get(spec.name) === ext) {
      fenceExtensions.delete(spec.name);
      changed = true;
    }
    if (fenceRenderers.get(langKey) === spec) fenceRenderers.delete(langKey);
    if (customNodeRenderers.get(spec.name) === customRenderer) customNodeRenderers.delete(spec.name);
    if (changed) rebuildExtensions();
  };
}

/** Run only registered adapters. The raw document remains reusable by the incremental parser. */
export function normalizeMarkdownFences(
  raw: TextViewDocument,
  source: MarkdownFenceSource,
  previous?: TextViewDocument,
): TextViewDocument {
  let doc = raw;
  for (const spec of fenceRenderers.values()) {
    if (spec.normalizeDocument) doc = spec.normalizeDocument(doc, source, previous);
  }
  return doc;
}

/** Returns the active list of registered block-level `<TextView>` Markdown extensions. */
export function getMarkdownBlockExtensions(): MarkdownExtension[] {
  return cachedExtensions;
}

/** Monotonic version counter bumped whenever block extensions are added or removed (for cache-key safety). */
export function markdownExtensionsVersion(): number {
  return extensionsVersion;
}

/** Dispatches a `TextViewCustomNode` through the unified node registry. */
export function renderMarkdownCustomNode(node: TextViewCustomNode, ctx: MarkdownNodeContext): JSX.Element {
  const renderer = customNodeRenderers.get(node.name);
  if (renderer) {
    const rendered = renderer(node, ctx);
    if (rendered !== null) return rendered;
  }
  return <Text copyText={node.text ?? ""}>{node.text ?? ""}</Text>;
}

/**
 * Dispatches a fenced `TextViewCodeBlock` to a registered fence renderer ONLY during streaming fallback
 * (matching exact ASCII lowercase language without trimming non-breaking spaces). Finalized documents render
 * registered fence extensions through AST-indexed `renderCustom`, preserving their original source indices.
 */
export function renderMarkdownCodeBlock(block: TextViewCodeBlock, ctx: MarkdownNodeContext): JSX.Element | null {
  if (!ctx.streaming?.()) return null;
  const lang = block.language?.toLowerCase();
  if (!lang) return null;
  const spec = fenceRenderers.get(lang);
  if (!spec) return null;
  const resolved = resolveBlockOccurrence(spec, block.code, undefined, ctx);
  return spec.render(
    {
      language: lang,
      code: block.code,
      ...(block.meta !== undefined ? { meta: block.meta } : {}),
      occurrenceIndex: resolved.index,
      ...(resolved.isClaimActive ? { isClaimActive: resolved.isClaimActive } : {}),
    },
    ctx,
  );
}

const hostOf = (ctx: MarkdownNodeContext): InlineHost => (ctx.inBubble ? "message" : "reply");
const blockOf = (node: TextViewCustomNode): InlineBlockKind => {
  const raw = node.attributes?.[INLINE_BLOCK_ATTR];
  return isInlineBlockKind(raw) ? raw : "body";
};

// Built-in core custom node registrations (all read live accessors so `<TextView>` reuse never leaks stale context).
registerMarkdownCustomNode(LOCAL_PORT_NODE, (node, ctx) => (
  <LocalPortLink
    label={node.text ?? ""}
    url={node.attributes?.rawUrl ?? ""}
    port={Number(node.attributes?.port)}
    threadId={ctx.threadId()}
    maxWidth={ctx.inlineMaxWidth?.(420) ?? INLINE_REF_MAX_WIDTH}
    open={ctx.external}
    host={hostOf(ctx)}
    block={blockOf(node)}
  />
));

registerMarkdownCustomNode(WEB_ICON_NODE, (node, ctx) => {
  const inline = () => inlineMetrics(hostOf(ctx), blockOf(node));
  return (
    <View
      class="pointer-events-none pr-[3px]"
      style={{ verticalAlign: "middle", translate: [0, inline().middleIconOffsetY] }}
      copyText=""
    >
      <Icon name="globe" size={inline().standaloneIconSize} class="text-link" />
    </View>
  );
});

registerMarkdownCustomNode(FILE_REF_NODE, (node, ctx) => (
  <FileRefNodeView
    node={node}
    folder={ctx.folder}
    threadId={ctx.threadId}
    inBubble={ctx.inBubble}
    block={blockOf(node)}
    maxWidth={ctx.inlineMaxWidth}
    assetContext={ctx.assetContext}
    pendingDelivery={ctx.pendingDelivery}
    collectImageGallery={ctx.collectImageGallery}
    openMessageImage={ctx.openMessageImage}
  />
));

registerMarkdownCustomNode(ASSET_CARD_NODE, (node, ctx) => {
  if (!ctx.assetContext || !ctx.external) return null;
  const getContext = ctx.assetContext;
  const openExternal = ctx.external;
  return (
    <View class={readingFont()}>
      <MarkdownAsset
        raw={node.attributes?.rawUrl ?? ""}
        label={node.text}
        context={getContext()}
        external={openExternal}
        collectImageGallery={ctx.collectImageGallery}
        openMessageImage={ctx.openMessageImage}
      />
    </View>
  );
});

registerMarkdownCustomNode(ASSET_CHIP_NODE, (node, ctx) => {
  if (!ctx.assetContext || !ctx.external) return null;
  const getContext = ctx.assetContext;
  const openExternal = ctx.external;
  return (
    <If when={!ctx.pendingDelivery?.()} else={<Text copyText={node.text}>{node.text}</Text>}>
      <MarkdownAsset
        raw={node.attributes?.rawUrl ?? ""}
        label={node.text}
        chip
        inBubble={ctx.inBubble}
        block={blockOf(node)}
        maxWidth={ctx.inlineMaxWidth}
        context={getContext()}
        external={openExternal}
        collectImageGallery={ctx.collectImageGallery}
        openMessageImage={ctx.openMessageImage}
      />
    </If>
  );
});

registerMarkdownCustomNode(IMAGE_GROUP_NODE, (node, ctx) => {
  if (!ctx.imageGroup || !ctx.assetContext) return null;
  const rawIndex = node.attributes?.[IMAGE_GROUP_INDEX_ATTR];
  if (rawIndex === undefined || !/^\d+$/.test(rawIndex)) return null;
  const index = Number(rawIndex);
  const getGroup = ctx.imageGroup;
  const getContext = ctx.assetContext;
  const openMessageImage = ctx.openMessageImage;
  return (
    <If when={getGroup(index)}>
      {(group) => (
        <View class={`w-full min-w-0 ${readingFont()}`}>
          <OutputImageGrid
            images={group()}
            threadId={resolveAssetFileSource(getContext()).previewThreadId}
            imageThreadId={getContext().threadId}
            gallery={getContext().galleryResources ?? getContext().resources}
            onOpenImage={
              openMessageImage
                ? (clicked, origin) =>
                    openMessageImage(
                      {
                        attachment: clicked,
                        threadId: resolveAssetFileSource(getContext()).previewThreadId,
                        tool: true,
                        mime: clicked.mime,
                      },
                      origin,
                    )
                : undefined
            }
          />
        </View>
      )}
    </If>
  );
});

registerMarkdownCustomNode("session-link", (node, ctx) => {
  const id = node.attributes?.id ?? "";
  const target = () => orchestration().threads.get(id);
  const inline = () => inlineMetrics(hostOf(ctx), blockOf(node));
  const widthCap = () => ctx.inlineMaxWidth?.() ?? (ctx.inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH);
  return (
    <BaseButton
      disabled={!target()}
      tooltip={<TooltipText text={[target()?.title, id].filter(Boolean).join("\n")} />}
      onPress={() => openThread(id)}
      style={{ maxWidth: widthCap() }}
      class="min-w-0 flex-row items-center gap-1 rounded bg-primary/10 px-1 hover:bg-primary/20"
    >
      <Icon name="sessionLink" size={inline().compactIconSize} class="shrink-0 text-primary" />
      <Text
        copyText={node.text}
        class={`line-clamp-1 min-w-0 shrink ${readingFont()} ${inlineTextClass(inline().label)} text-primary`}
      >
        {node.attributes?.label}
      </Text>
    </BaseButton>
  );
});

registerMarkdownCustomNode(SKILL_NODE, (node, ctx) => {
  const raw = node.text ?? "";
  const name = node.attributes?.name ?? "";
  if (!name) return <Text copyText={raw}>{raw}</Text>;
  return (
    <SkillChip
      name={name}
      description={node.attributes?.description || undefined}
      copyText={raw}
      inMessage
      host={hostOf(ctx)}
      block={blockOf(node)}
    />
  );
});

registerMarkdownCustomNode("model", (node, ctx) => {
  const attr = (i: string) => node.attributes?.[i] ?? "";
  const provider = attr("2") as ProviderId;
  const mention = modelMentionsIn(node.text ?? "")[0];
  return (
    <ModelPiece
      provider={provider}
      effort={mention?.effort}
      mode={mention?.mode ?? undefined}
      label={attr("1").trim() || attr("3")}
      inBubble={ctx.inBubble}
      maxWidth={ctx.inlineMaxWidth}
      host={hostOf(ctx)}
      block={blockOf(node)}
      gapLeft={node.attributes?.[INLINE_GAP_LEFT_ATTR] === "1"}
      gapRight={node.attributes?.[INLINE_GAP_RIGHT_ATTR] === "1"}
    />
  );
});

registerMarkdownCustomNode("command", (node, ctx) => {
  const raw = node.text ?? "";
  const attr = (i: string) => node.attributes?.[i] ?? "";
  return <CommandPiece raw={raw} prefix={attr("1")} token={attr("2")} commands={ctx.commands} />;
});

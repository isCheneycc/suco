// Shared Markdown renderer, code block view, link handling, and `<TextView>` search highlighting.
// Intentionally zero dependencies on `Composer`, `sideChat`, `ApprovalDock`, `Message`, or `LegacyUiBlock`.
import {
  Animated,
  AnimatedValue,
  cleanup,
  computed,
  Easing,
  effect,
  type JSX,
  openUrl,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import {
  Button as BaseButton,
  TextView,
  type TextViewBlock,
  type TextViewCodeBlock,
  type TextViewDocument,
  type TextViewCustomNode,
  type TextViewContextMenuSelectEvent,
  type TextViewMenuItem,
  type TextViewRange,
} from "nsh/base";
import { ReplyMarkdown } from "suco-native";
import type { ResourceRef } from "@suco/protocol/client";
import { HOVER_REVEAL, IconButton, RADIUS } from "../../components/index.ts";
import { openInEditor } from "../../platform/editor.ts";
import {
  bulletFont,
  codeFont,
  codeText,
  readingFont,
  replyListMarker,
  replyParts,
  replyText,
  uiBodyFont,
  uiText,
} from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { connection } from "../../services/host.ts";
import { CODE_FOLD_LINES } from "../../stores/conversation.ts";
import { conversations } from "../../stores/conversations.ts";
import {
  formatFileTargetPath,
  INLINE_REF_MAX_WIDTH,
  inlineRefMaxWidth,
  linkTarget,
  type MarkdownDocument,
  transformDocument,
} from "../../stores/fileLinks.ts";
import { orchestration } from "../../stores/host.ts";
import { threadWorkspacePath } from "../../stores/orchestrationState.ts";
import {
  createStreamingFenceIndexTracker,
  projectStreamingMarkdown,
  markdownFenceSnapshot,
  markdownFenceState,
} from "../../stores/rowSpecs.ts";
import { findDocumentSearchRanges } from "../../stores/textSearchRanges.ts";
import { showToast } from "../../stores/toast.ts";
import { markdownListFontClasses } from "../../stores/typography.ts";
import type { UiBlockActionPort } from "../../stores/uiActions.ts";
import { codeBlockKey, isToggled, setToggled } from "../session/expanded.ts";
import { copyText } from "../session/messageCopy.ts";
import { type PreviewOrigin } from "../session/Images.tsx";
import {
  openMessageLink,
  openResolvedMessageImage,
  type OpenMessageImageTarget,
} from "../session/localImagePreview.ts";
import { resolveAssetFileSource } from "../../stores/fileContextMenu.ts";
import { collectMessageGallery } from "../../stores/messageImages.ts";
import { copyPathWithToast } from "../workbench/fileMenu.ts";
import { openResolvedFile } from "../workbench/openFile.ts";
import { cachedReplyDocument, documentIdentity } from "./documentCache.ts";
import { type DerivedMarkdownImageGroups, deriveMarkdownImageGroups } from "./imageGroups.ts";
import { MarkdownAsset, peekResolvedMarkdownAsset, type MarkdownContext } from "./MarkdownAsset.tsx";
import {
  type MarkdownFenceSource,
  normalizeMarkdownFences,
  getMarkdownBlockExtensions,
  type MarkdownNodeContext,
  renderMarkdownCodeBlock,
  renderMarkdownCustomNode,
} from "./nodeRegistry.tsx";

interface CodeBlockProps {
  block: TextViewCodeBlock;
  streaming?: boolean;
  inCard?: boolean;
  owner?: string;
  threadId?: string;
  /** Play a single soft entrance animation when this code block appears live during streaming. */
  animateEnter?: boolean;
}

const CODE_ENTER_EASING = Easing.bezier(0.23, 1, 0.32, 1);

export function CodeBlockContent(props: CodeBlockProps) {
  const key = () => codeBlockKey(props.owner ?? "", props.block);
  const expanded = () => isToggled(key());
  const lines = computed(() => props.block.code.split("\n"));
  const folded = () => !expanded() && lines().length > CODE_FOLD_LINES;
  const shown = computed(() => (folded() ? lines().slice(0, CODE_FOLD_LINES).join("\n") : props.block.code));
  // Keep one native code block, including across the old 40-line boundaries.
  // NSH owns syntax state, wrapped layout and selection. Suco owns the chrome.
  const document = computed<TextViewDocument>(() => ({
    blocks: [{ type: "codeBlock", language: props.block.language, code: shown(), wrap: true }],
  }));
  return (
    <View class="gap-1">
      <TextView
        document={document()}
        options={{ streaming: props.streaming === true }}
        selectable
        class="w-full min-w-0 text-foreground"
        classes={{
          codeBlock: "bg-transparent border-0 rounded-none",
          codeBlockCode: `p-0 ${codeFont()} ${codeText()}`,
        }}
      />
      <If when={lines().length > CODE_FOLD_LINES}>
        <BaseButton
          accessibilityLabel={
            folded() ? t("session.expandAllLines", { count: lines().length }) : t("overview.collapse")
          }
          onPress={() => setToggled(key(), !expanded(), props.threadId)}
          class={`self-start ${RADIUS.md} px-1 py-0.5 hover:bg-accent`}
        >
          <Text class={`${uiText("xs")} text-muted-foreground`}>
            {folded() ? t("session.expandAllLines", { count: lines().length }) : t("overview.collapse")}
          </Text>
        </BaseButton>
      </If>
    </View>
  );
}

/** `owner`: the message it is in, so it stays expanded while the list recycles the message's row. */
export function CodeBlock(props: CodeBlockProps) {
  const shouldAnimate = props.animateEnter === true && !untracked(reduceMotion);
  const progress = shouldAnimate ? new AnimatedValue(0) : null;
  const translateY = progress ? progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) : null;
  if (progress) {
    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: 260,
      easing: CODE_ENTER_EASING,
    });
    void anim.start();
    cleanup(() => anim.stop());
  }
  return (
    <View
      class={`group flex-row items-start gap-1 py-2 ${props.inCard ? "border-t border-border/70" : `${RADIUS.lg} border border-border bg-muted pl-3 pr-2`}`}
      style={progress && translateY ? { opacity: progress, transform: [{ translateY }] } : undefined}
    >
      <View class="min-w-0 grow shrink gap-1">
        <If when={props.block.language}>
          {(language) => <Text class={`${uiText("xs")} text-faint`}>{language()}</Text>}
        </If>
        <CodeBlockContent
          block={props.block}
          streaming={props.streaming}
          owner={props.owner}
          threadId={props.threadId}
        />
      </View>
      <View
        class={`sticky top-2 shrink-0 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
        focusWithinStyle={{ opacity: 1 }}
      >
        <IconButton
          icon="copy"
          label={t("message.copyCode")}
          size="xs"
          iconSize={16}
          tooltip
          onPress={() => copyText(props.block.code)}
        />
      </View>
    </View>
  );
}

/** Local links still handled by TextView (e.g. while streaming) use the same press path as a click. */
export function webLinkContextMenu(includeFiles = false): TextViewMenuItem[] {
  const web = ["http", "https"];
  const local = ["path", "file"];
  const items: TextViewMenuItem[] = [
    { id: "openLink", label: t("dock.openLink"), linkSchemes: web },
    { id: "copyLink", label: t("message.copyLink"), linkSchemes: web },
  ];
  if (includeFiles) {
    items.push(
      { id: "openLink", label: t("common.openFile"), linkSchemes: local },
      { id: "copyPath", label: t("message.copyPath"), linkSchemes: local },
    );
  }
  items.push({ id: "copy", label: t("message.copy") });
  return items;
}

export function onLinkMenuSelect({ id, url }: TextViewContextMenuSelectEvent) {
  if (id !== "copyPath" || !url) return;
  const target = linkTarget(url);
  if (target) copyPathWithToast(formatFileTargetPath(target), false);
  else showToast(t("resources.copyFailed"), { tone: "error" });
}

export function threadFolder(threadId: string): string | null {
  return threadWorkspacePath(orchestration(), threadId);
}

/** The file name at the end of a URL's path, to name an image by. */
export const fileNameOf = (url: string) => url.split(/[?#]/)[0]!.split("/").pop() || url;

/**
 * A press on a reply's link: a file (a `file:` URL or a link to a local path) opens in the user's editor, relative paths
 * from `folder` (the project the text was written in); anything else opens as a URL.
 */
export function pressLink(url: string, folder: string | null, threadId?: string): void {
  if (/^suco:/i.test(url)) return;
  const file = linkTarget(url);
  if (file) {
    if (threadId) {
      void openResolvedFile(threadId, file.path, { line: file.line });
      return;
    }
    if (connection.resourceSession()?.sameMachine) void openInEditor(file.path, folder, file.line);
    else showToast(t("message.cannotLocateWorkspace"), { tone: "error" });
    return;
  }
  if (/^file:/i.test(url)) return;
  openUrl(url).then(
    ({ opened }) => {
      if (!opened) showToast(t("message.openLinkNoApp"), { tone: "error" });
    },
    (error: unknown) =>
      showToast(t("dock.openLinkFailed", { error: error instanceof Error ? error.message : String(error) }), {
        tone: "error",
      }),
  );
}

/** Backwards-compatible wrapper rendering inline file/custom nodes through the unified `nodeRegistry`. */
export function MarkdownCustomNode(props: {
  node: TextViewCustomNode;
  folder: string | null;
  threadId?: string;
  /** Compact bordered chip styling used inside user message bubbles. */
  inBubble?: boolean;
}) {
  return renderMarkdownCustomNode(props.node, {
    folder: () => props.folder,
    threadId: () => props.threadId,
    owner: () => undefined,
    inBubble: props.inBubble,
  });
}

/**
 * Body text (in the size and weight picked for replies), inline code as a grey chip, web links in semantic `link`
 * color with `link-hover` and a dotted underline on hover. List markers match the body size and line height, one weight step
 * bolder, with tabular digits (`tabular-nums`, Figtree's `tnum`) so `1.` to `9.` line up; unordered list markers
 * inherit bundled Katagami Mono (`•`, `◦`, `▪`) while ordered lists and prose blocks keep `bodyFont`.
 * Read in a reactive place: it follows the sizes and weights picked.
 */
export function markdownClasses(bodyFont = uiBodyFont()) {
  return {
    ...markdownListFontClasses(bodyFont, bulletFont()),
    paragraph: `${replyText()} ${bodyFont}`,
    listItemContent: replyText(),
    listMarker: replyListMarker(),
    code: `rounded-sm bg-secondary px-[5px] ${codeFont()} ${codeText()}`,
    link: "cursor-pointer text-link no-underline decoration-dotted decoration-1 underline-offset-[3px] decoration-link hover:text-link-hover hover:decoration-link-hover hover:underline focus-visible:underline",
  };
}

const external = (url: string) => pressLink(url, null);
const canReadImages = () => connection.capabilities()?.actions.readImages !== false;
const EMPTY_RESOURCES: readonly ResourceRef[] = Object.freeze([]);

export interface MarkdownProps extends MarkdownContext {
  text: string;
  owner?: string;
  /** Host conversation thread owning ephemeral UI block / code-fold state when distinct from file-resolution `threadId`. */
  stateThreadId?: string;
  inCard?: boolean;
  folder?: string | null;
  /** True when the streaming `LiveItem` prefix was truncated at 64 KiB, enforcing anonymous read-only UI cards (M3-R2). */
  liveTruncated?: boolean;
  /** Optional DIP port for Mode A Generative UI card submit buttons (ignored while streaming or recorded-only). */
  uiActionPort?: UiBlockActionPort;
  /** Active ⌘F query (passed only when find is open AND this row matched, so closed find has zero overhead). */
  searchQuery?: string | null;
  /** True when this row is the currently focused ⌘F match. */
  searchActive?: boolean;
  /** Optional custom-node override hook; return a non-null element to intercept before registry dispatch. */
  renderCustomNode?: (node: TextViewCustomNode) => JSX.Element | null;
  /** True while local presentation pacing is still catching up after `streaming` became false (keeps live parser without polluting finalized cache). */
  presentationStreaming?: boolean;
  /** True only for a brand-new live-born assistant reply (skips existing-block pre-seeding on first mount). */
  freshLiveOwner?: boolean;
  /** Monotonic baseline version incremented on reconnect snapshot reset or retained list reactivation. */
  baselineVersion?: number;
  /** Seeds already-present code block keys on cold-mounted/recycled/reconnected owners so existing streaming blocks never re-animate. */
  seedOwnerBlocks?: (stableBlockKeys: readonly string[]) => void;
  /** Reports TextView selection state so callers can pause pacer while user drags a selection. */
  onSelectionStateChange?: (state: { hasSelection: boolean; dragging: boolean }) => void;
  /** One-shot live entrance check keyed by stable block occurrence (e.g. `code:0`). */
  consumeBlockEntrance?: (stableBlockKey: string) => boolean;
}

// Keep the changing last code block in a stable slot. Extensions can independently
// align their slots in the same document used for rendering and search.
const LIVE_CODE = "suco-streaming-code";

function streamingDocument(
  source: () => string | undefined,
  owner: () => string | undefined,
  fenceSource: () => MarkdownFenceSource,
) {
  let stream: ReplyMarkdown | undefined;
  let currentOwner: string | undefined;
  let rawBlocks: TextViewBlock[] = [];
  let previous: TextViewDocument | undefined;
  const reset = () => {
    stream?.dispose();
    stream = undefined;
    rawBlocks = [];
    previous = undefined;
  };
  cleanup(reset);
  return computed(() => {
    const text = source();
    const id = owner();
    if (text === undefined || id !== currentOwner) reset();
    if (text === undefined) return undefined;
    currentOwner = id;
    stream ??= new ReplyMarkdown(getMarkdownBlockExtensions());
    const { retain, tail } = stream.update(text);
    const transformed = transformDocument(tail, { streamingSource: text });
    // Retained blocks must keep their original source so a partial mismatch can recover on the next frame.
    rawBlocks = rawBlocks.slice(0, retain).concat(transformed.blocks as TextViewBlock[]);
    const normalizedDoc = normalizeMarkdownFences(
      { ...transformed, blocks: rawBlocks } as TextViewDocument,
      fenceSource(),
      previous,
    );
    previous = normalizedDoc;
    const normalizedBlocks = normalizedDoc.blocks;
    const last = normalizedBlocks.at(-1);
    const code = last?.type === "codeBlock" ? last : undefined;
    const renderedBlocks = code
      ? [...normalizedBlocks.slice(0, -1), { type: "custom" as const, name: LIVE_CODE }]
      : normalizedBlocks;
    return {
      document: {
        ...normalizedDoc,
        blocks: renderedBlocks,
      },
      code,
    };
  });
}

/** A reply or rich note in Markdown. */
export function Markdown(props: MarkdownProps) {
  const folder = () =>
    props.folder !== undefined ? props.folder : props.threadId === undefined ? null : threadFolder(props.threadId);
  // Keep unrelated session updates out of the asset contexts of every visible reply.
  const ownerState = () => {
    const load = props.threadId && props.owner ? conversations().get(props.threadId) : null;
    return load?.status === "ready" ? load.state : undefined;
  };
  const ownerMessage = computed(() => {
    const item = props.owner ? ownerState()?.items.get(props.owner) : undefined;
    return item?.kind === "assistant_message" ? item : undefined;
  });
  const workspacePath = computed(() => {
    if (props.workspacePath != null) return props.workspacePath;
    const turnId = props.turnId ?? ownerMessage()?.turnId;
    const workspaceId = turnId ? ownerState()?.turns.get(turnId)?.workspaceId : undefined;
    return workspaceId ? orchestration().workspaces.get(workspaceId)?.path : folder();
  });
  const galleryResources = computed<readonly ResourceRef[] | undefined>(() => {
    const message = ownerMessage();
    const resources = props.resources ?? message?.resources;
    const ownerMatches =
      !props.streaming &&
      message !== undefined &&
      (props.resources === undefined || props.resources === message.resources) &&
      (props.assetTargets === undefined || props.assetTargets === message.assetTargets) &&
      (props.turnId === undefined || message.turnId === undefined || props.turnId === message.turnId);
    const presented = props.presentedAssets ?? (ownerMatches ? message.presentedAssets : undefined);
    if (!resources || presented === undefined) return resources;
    if (presented.length === 0) return EMPTY_RESOURCES;
    const list: ResourceRef[] = [];
    for (const index of presented) {
      const ref = resources[index];
      if (ref) list.push(ref);
    }
    return list.length > 0 ? list : EMPTY_RESOURCES;
  });
  const context = computed<MarkdownContext>((previous) => {
    const message = ownerMessage();
    const next = {
      sourceThreadId: props.threadId,
      threadId: props.threadId ?? props.previewThreadId,
      turnId: props.turnId ?? message?.turnId,
      assetWorkspaceId: props.assetWorkspaceId,
      previewThreadId: props.previewThreadId,
      workspacePath: workspacePath(),
      recordedOnly: props.recordedOnly,
      streaming: props.streaming,
      resources: props.resources ?? message?.resources,
      assetTargets: props.assetTargets ?? message?.assetTargets,
      galleryResources: galleryResources(),
      inlineAssets: props.inlineAssets,
      failedAssets: props.failedAssets ?? message?.failedAssets,
      assetBindingTruncated: props.assetBindingTruncated ?? message?.assetBindingTruncated,
    };
    // A delegation can recompute its workspace binding without changing any
    // Markdown input. The shape above is fixed and resource arrays are immutable.
    if (previous) {
      for (const key of Object.keys(next) as (keyof typeof next)[]) {
        if (previous[key] !== next[key]) return next;
      }
      return previous;
    }
    return next;
  });

  const sourceStreaming = () => props.streaming === true;
  const parserStreaming = () => props.streaming === true || props.presentationStreaming === true;

  const projection = computed(() =>
    parserStreaming() ? projectStreamingMarkdown(props.text) : markdownFenceSnapshot(props.text, false),
  );
  const streamingMarkdown = computed(() => (parserStreaming() ? projection().text : undefined));
  const fenceSource = computed(() => ({ text: props.text, streaming: parserStreaming() }));
  const live = streamingDocument(streamingMarkdown, () => props.owner, fenceSource);
  const finalizedDoc = computed(() => (parserStreaming() ? undefined : cachedReplyDocument(fenceSource())));
  const finalizedView = computed((): DerivedMarkdownImageGroups<TextViewDocument> | undefined => {
    const doc = finalizedDoc();
    if (!doc) return undefined;
    if (!canReadImages()) return { document: doc, groups: [] };
    const derived = deriveMarkdownImageGroups(doc as MarkdownDocument, context());
    return {
      document: derived.document as TextViewDocument,
      groups: derived.groups,
    };
  });
  const finalizedDisplayDoc = () => finalizedView()?.document;
  const sourceDocument = () => (live()?.document ?? finalizedDoc()) as MarkdownDocument | undefined;
  const baseDocument = computed(() => live()?.document ?? finalizedDisplayDoc());
  const collectImageGallery = () => {
    const ctx = untracked(context);
    const { previewThreadId, resolveThreadId } = resolveAssetFileSource(ctx);
    return collectMessageGallery(untracked(sourceDocument), {
      ...ctx,
      previewThreadId,
      resolveThreadId,
      peekResolvedAsset: (raw) => peekResolvedMarkdownAsset(ctx, raw),
    });
  };
  const openMessageImage = (target: OpenMessageImageTarget, origin?: PreviewOrigin) => {
    openResolvedMessageImage(collectImageGallery, target, origin);
  };

  // Seed already-present code block keys on cold mount, owner recycle, reconnect snapshot, or retained reactivation
  // so pre-existing streaming code blocks never replay entrance animations while genuinely new blocks animate once.
  const seedPreExistingCodeBlocks = (doc: TextViewDocument | undefined) => {
    if (!doc || !props.seedOwnerBlocks) return;
    let codeCount = 0;
    let hasLiveCode = false;
    for (const b of doc.blocks) {
      if (b.type === "codeBlock") codeCount++;
      else if (b.type === "custom" && b.name === LIVE_CODE) hasLiveCode = true;
    }
    const total = codeCount + (hasLiveCode ? 1 : 0);
    if (total <= 0) return;
    const keys: string[] = [];
    for (let i = 0; i < total; i++) keys.push(`code:${i}`);
    props.seedOwnerBlocks(keys);
  };

  let draggingSelection = false;
  let lastSeedOwner = untracked(() => props.owner);
  let lastSeedBaseline = untracked(() => props.baselineVersion ?? 0);
  let blockBaselineInitialized = false;
  effect(() => {
    const owner = props.owner;
    const baseline = props.baselineVersion ?? 0;
    const ownerChanged = blockBaselineInitialized && owner !== lastSeedOwner;
    const baselineChanged = blockBaselineInitialized && baseline !== lastSeedBaseline;
    if (!blockBaselineInitialized || ownerChanged || baselineChanged) {
      blockBaselineInitialized = true;
      lastSeedOwner = owner;
      lastSeedBaseline = baseline;
      if (ownerChanged && draggingSelection) {
        draggingSelection = false;
        props.onSelectionStateChange?.({ hasSelection: false, dragging: false });
      }
      if (baselineChanged || props.freshLiveOwner !== true) {
        seedPreExistingCodeBlocks(untracked(baseDocument));
      }
    }
  });

  const searchMatches = computed<TextViewRange[] | undefined>(() => {
    const query = props.searchQuery?.trim();
    if (!query || parserStreaming()) return undefined;
    const doc = finalizedDisplayDoc();
    if (!doc) return undefined;
    // M6: filter to drawable prose spans before allocating the 128-match highlight quota.
    const ranges = findDocumentSearchRanges(TextView.plainText(doc), doc as MarkdownDocument, query);
    return ranges.length > 0 ? ranges : undefined;
  });
  const currentSearchMatch = () => {
    const matches = searchMatches();
    return props.searchActive && matches && matches.length > 0 ? 0 : null;
  };

  // M4/M5/R2-M5: track live mounted fence occurrence slots during streaming so identical fences get distinct indices
  // and unresolved fences return `-1` rather than defaulting to `0`.
  const streamingTracker = createStreamingFenceIndexTracker();
  let lastClaimOwner = untracked(() => props.owner);
  effect(() => {
    const nextOwner = props.owner;
    const isStreaming = parserStreaming();
    if (!isStreaming || nextOwner !== lastClaimOwner) {
      lastClaimOwner = nextOwner;
      streamingTracker.clear();
    }
  });
  const claimOccurrenceIndex = (language: string, code: string, maxOccurrences?: number) =>
    streamingTracker.claim(untracked(projection), language, code, maxOccurrences);

  // M4/M5: single live reactive context object — custom/fence renderers read accessors on demand,
  // preventing stale turn/workspace leakage on `<TextView>` reuse and enabling reactive streaming closure.
  const contentWidth = signal<number | undefined>(undefined);
  const inlineMaxWidth = (ceiling = INLINE_REF_MAX_WIDTH) => inlineRefMaxWidth(contentWidth(), false, ceiling);
  const updateInlineMaxWidth = (width: number) => {
    if (width !== untracked(contentWidth)) contentWidth.set(width);
  };
  const stateThreadId = () => props.stateThreadId ?? props.previewThreadId ?? props.threadId;
  const nodeContext: MarkdownNodeContext = {
    folder,
    threadId: () => props.threadId,
    stateThreadId,
    owner: () => props.owner,
    inCard: () => props.inCard === true,
    inlineMaxWidth,
    streaming: sourceStreaming,
    liveTruncated: () => sourceStreaming() && props.liveTruncated === true,
    fenceState: (block) => markdownFenceState(projection(), block),
    assetContext: context,
    imageGroup: (index) => finalizedView()?.groups[index],
    recordedOnly: () => props.recordedOnly === true,
    uiActionPort: () => (sourceStreaming() || props.recordedOnly === true ? undefined : props.uiActionPort),
    fenceSource,
    external,
    collectImageGallery,
    openMessageImage,
    claimOccurrenceIndex,
  };

  // M6: when search highlighting is active on a finalized document, isolate `<TextView>` by document identity
  // so cell recycling across two documents with identical `[start, end)` match ranges still rebinds highlights;
  // outside active search, the key stays constant `"steady"` for zero rebuild overhead.
  const searchRenderKey = () => {
    const query = props.searchQuery?.trim();
    if (!query || parserStreaming()) return "steady";
    const doc = finalizedDisplayDoc();
    return doc ? `search:${props.owner ?? ""}:${documentIdentity(doc)}` : "steady";
  };

  const stableCodeIndexFor = (block?: TextViewCodeBlock): number => {
    const blocks = untracked(baseDocument)?.blocks ?? [];
    if (!block) {
      // `LIVE_CODE` sits at the end after all preceding `codeBlock` entries.
      let count = 0;
      for (const b of blocks) if (b.type === "codeBlock") count++;
      return count;
    }
    let idx = 0;
    let fallbackIdx = -1;
    for (const b of blocks) {
      if (b.type !== "codeBlock") continue;
      if (b === block) return idx;
      if (fallbackIdx < 0 && b.language === block.language && b.code === block.code) fallbackIdx = idx;
      idx++;
    }
    return fallbackIdx >= 0 ? fallbackIdx : idx;
  };

  const replyClasses = () => {
    const reading = readingFont();
    const parts = replyParts();
    return {
      ...markdownClasses(reading),
      ...parts,
      ...(props.inCard ? { code: `${codeFont()} ${codeText()}` } : {}),
      table: `${parts.table} ${reading}`,
    };
  };
  return (
    <Each of={[searchRenderKey()]} key={(k) => k}>
      {() => (
        <TextView
          document={baseDocument()}
          options={{ streaming: parserStreaming() }}
          searchMatches={searchMatches()}
          currentSearchMatch={currentSearchMatch()}
          selectable
          links="report"
          onLayout={({ bounds }) => updateInlineMaxWidth(bounds.size.width)}
          onSelectionChange={({ text, dragging }) => {
            draggingSelection = dragging;
            props.onSelectionStateChange?.({ hasSelection: text !== "", dragging });
          }}
          contextMenu={webLinkContextMenu(true)}
          onContextMenuSelect={onLinkMenuSelect}
          onLinkPress={({ url }) =>
            openMessageLink({
              url,
              name: fileNameOf(url),
              context: untracked(context),
              collectGallery: collectImageGallery,
              openBoundImage: openMessageImage,
              fallback: (targetUrl, resolveTid) => pressLink(targetUrl, folder(), resolveTid),
            })
          }
          renderImage={(image) => (
            <MarkdownAsset
              image
              raw={image.src}
              label={image.alt}
              context={context()}
              external={external}
              collectImageGallery={collectImageGallery}
              openMessageImage={openMessageImage}
            />
          )}
          renderCustom={(node) => {
            if (node.name === LIVE_CODE) {
              const animateEnter = props.consumeBlockEntrance?.(`code:${stableCodeIndexFor()}`) ?? false;
              return (
                <If when={live()?.code}>
                  {(code) => (
                    <CodeBlock
                      block={code()}
                      streaming
                      owner={props.owner}
                      inCard={props.inCard}
                      threadId={stateThreadId()}
                      animateEnter={animateEnter}
                    />
                  )}
                </If>
              );
            }
            const custom = props.renderCustomNode?.(node);
            if (custom !== null && custom !== undefined) return custom;
            return renderMarkdownCustomNode(node, nodeContext);
          }}
          renderCodeBlock={(block) =>
            renderMarkdownCodeBlock(block, nodeContext) ?? (
              <CodeBlock
                block={block}
                owner={props.owner}
                inCard={props.inCard}
                threadId={stateThreadId()}
                animateEnter={props.consumeBlockEntrance?.(`code:${stableCodeIndexFor(block)}`) ?? false}
              />
            )
          }
          class={`text-foreground ${readingFont()}`}
          classes={replyClasses()}
        />
      )}
    </Each>
  );
}

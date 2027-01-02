import { useRelativeTimeNow } from "../../platform/relativeTimeClock.ts";
// The rows of a conversation: user messages, replies (Markdown), reasoning, tool calls and each turn's end.
import { iconButtonClass } from "../../components/IconButton.tsx";
import { contentVisible } from "../../platform/visibility.ts";
import { onLinkMenuSelect } from "../markdown/Markdown.tsx";
import { WorkspaceActionMenu } from "../resources/ResourceActionMenu.tsx";
import {
  Animated,
  AnimatedValue,
  cleanup,
  computed,
  Easing,
  effect,
  keymap,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import type { FlightRow } from "./SendFlightOverlay.tsx";
import { Button as BaseButton, TextView, type TextViewDocument, type TextViewRange } from "nsh/base";
import {
  type ContentBlockEnvelope,
  type FailedAssetBinding,
  type InlineAssetBinding,
  type ResourceRef,
  canRetryCodex,
  sameEffectiveModel,
  isCodexWriterConflict,
  HOST_STOP_REASONS,
  type Item,
  type LiveItem,
  type MessageSkillMention,
  type ProviderId,
  type RuntimeRequestRecord,
  shownText,
  type ToolCall,
  type Turn,
} from "@suco/protocol/client";
import {
  Button,
  Chevron,
  HOVER_REVEAL,
  Icon,
  type IconName,
  isAppForeground,
  RADIUS,
  ShimmerText,
  ThinkingOrb,
  TooltipText,
} from "../../components/index.ts";
import { formatTurnError, parseNetworkTurnError } from "../../stores/errors.ts";
import { modelDisplayName, modelName, taskModelLabel } from "../../stores/modelNames.ts";
import { childNoticeText } from "../../stores/childNotice.ts";
import {
  compactionLabel,
  displayCommand,
  toolHasExpandableDetails,
  toolIconKind,
  toolIsMono,
  toolLabel,
} from "../../stores/toolDisplay.ts";
import { CODE_FOLD_LINES, toolRunning } from "../../stores/conversation.ts";
import { visibleIncomingAttachments } from "../../stores/turnDeliveries.ts";
import { reasoningPreview } from "../../stores/episodes.ts";
import { conversations } from "../../stores/conversations.ts";
import { exactTime, relativeTime } from "../home/time.ts";
import { orchestration, providers } from "../../stores/host.ts";
import {
  copyContent,
  documentSelectionSegments,
  hydrateSkillNodes,
  legacySkillMentions,
  messageExtensions,
  type MessageSegment,
  messageSegments,
  persistedSkillMentions,
  prepareSkillMarkdown,
  withoutProvider,
} from "../../stores/mentions.ts";
import { findDocumentSearchRanges } from "../../stores/textSearchRanges.ts";
import { commandTargetFor, ensureWorkspaceCommands, getCommandCatalog } from "../../stores/workspaceCommands.ts";
import { displayMarkdown } from "../../stores/composerText.ts";
import { followUpWith } from "../../stores/composerPort.ts";
import { continuableNetworkThread, continueNetworkTurn, retryCodex, turnRecoveryContext } from "./actions.ts";
import { copyText } from "./messageCopy.ts";
import { displayReferences, type QuestionReplyRef, type SessionContext } from "@suco/protocol/client";
import { fontSmoothingClass, mainView, openThread } from "../../stores/ui.ts";
import { resolveSideTarget } from "../../stores/sideChat.ts";
import {
  bulletFont,
  codeFont,
  codeText,
  messageListMarker,
  messageText,
  readingFont,
  replyParts,
  uiBodyFont,
  uiListMarker,
  uiText,
} from "../../platform/fonts.ts";
import { markdownListFontClasses } from "../../stores/typography.ts";
import { nextTurn, resendModel, turnFinished } from "../../stores/rewind.ts";
import { openFork, openRollback } from "./rewindActions.ts";
import { bringBackToMain } from "../side/sideChat.ts";
import {
  INLINE_REF_BUBBLE_MAX_WIDTH,
  inlineRefMaxWidth,
  type MarkdownDocument,
  transformDocument,
} from "../../stores/fileLinks.ts";
import { resolveAssetFileSource } from "../../stores/fileContextMenu.ts";
import { collectMessageGallery } from "../../stores/messageImages.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { toolRowStatus } from "./requests.ts";
import { SentAttachments } from "./ComposerAttachments.tsx";
import { MessageImages, showsAsImage, type PreviewOrigin } from "./Images.tsx";
import { openMessageLink, openResolvedMessageImage, type OpenMessageImageTarget } from "./localImagePreview.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { codeBlockKey, isToggled, setToggled } from "./expanded.ts";
import { t } from "../../platform/i18n.ts";
import {
  cachedDocument,
  CodeBlock,
  documentIdentity,
  fileNameOf,
  Markdown,
  markdownClasses,
  type MarkdownContext,
  type MarkdownNodeContext,
  peekResolvedMarkdownAsset,
  pressLink,
  renderMarkdownCustomNode,
  threadFolder,
  webLinkContextMenu,
} from "../markdown/index.ts";
import { hasMarkdownFence, StreamPacer } from "../../stores/streamPacer.ts";
import { AssistantContentBlocks } from "./blocks/AssistantContentBlocks.tsx";
import type { LivePresentationHooks } from "./rowRegistry.tsx";
import { needsDeferredOutput, ToolOutputBody, toToolOutputTarget, useDeferredOutputs } from "./ToolOutput.tsx";
import { createThreadUiActionPort } from "./uiActionPort.ts";
import { TurnDeliveriesBar } from "./TurnDeliveriesBar.tsx";
import { QuestionReplyBubble } from "./QuestionReplyBubble.tsx";
import { UserBubble, userBubbleContentClass } from "./UserBubble.tsx";
import { MIXED_SPACING_CLASS } from "../../stores/mixedTextSpacing.ts";
import { cachedBubbleSpacingDocument } from "./bubbleSpacing.ts";
import { parseQuestionReplyText } from "@suco/shared";

const MESSAGE_ENTER_EASING = Easing.bezier(0.23, 1, 0.32, 1);

const sideTargetFor = (threadId: string) => {
  const view = mainView();
  return resolveSideTarget(orchestration(), threadId, view.kind === "thread" ? view.threadId : null);
};

const external = (url: string) => pressLink(url, null);

/** Plain non-skill provider commands (`/review`, `/compact`), as a message writes them. */
function plainCommandNames(provider: ProviderId | undefined, threadId: string): ReadonlySet<string> {
  const snapshots = providers();
  const snapshot = snapshots?.find((p) => p.provider === provider);
  if (!snapshot) return new Set();
  const thread = orchestration().threads.get(threadId);
  const target = commandTargetFor(
    provider,
    snapshots,
    { threadId, projectId: thread?.projectId ?? null },
    orchestration().settings.disabledProviders,
  );
  const catalog = getCommandCatalog(provider, target, {
    disabledProviders: orchestration().settings.disabledProviders,
  });
  const list = catalog?.commands ?? snapshot.commands;
  if (!list) return new Set();
  return new Set(list.filter((c) => c.kind === "command").map((c) => `/${c.name}`));
}

/** Known skills for read-only legacy message rendering (only consulted when `message.skills === undefined`). */
function legacyKnownSkills(
  provider: ProviderId | undefined,
  threadId: string,
): { name: string; description?: string }[] {
  const snapshots = providers();
  const snapshot = snapshots?.find((p) => p.provider === provider);
  if (!snapshot) return [];
  const thread = orchestration().threads.get(threadId);
  const target = commandTargetFor(
    provider,
    snapshots,
    { threadId, projectId: thread?.projectId ?? null },
    orchestration().settings.disabledProviders,
  );
  const catalog = getCommandCatalog(provider, target, {
    disabledProviders: orchestration().settings.disabledProviders,
  });
  const list = catalog?.commands ?? snapshot.commands ?? [];
  return list
    .filter((c) => c.kind === "skill")
    .map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) }));
}

/**
 * A sent message, as Markdown: picked models as their mark and name, skills and commands as tags, handwritten
 * Markdown images and local file links as compact inline chips, external HTTP(S) links as written
 * (inline code spans stay untouched so `@model` selection offsets remain exact). Its HTML shows as text and `$`
 * as itself (a skill, a price), not a formula.
 */
export interface MessageTextProps {
  /** The message (or queue entry) it shows: its code blocks keep their state by it. */
  owner: string;
  document: TextViewDocument;
  /** Pre-spacing document used for lazy message image gallery collection (defaults to `document`). */
  sourceDocument?: TextViewDocument;
  commands: ReadonlySet<string>;
  threadId: string;
  context: MarkdownContext;
  pendingDelivery: boolean;
  inlineMaxWidth?: () => number;
  searchQuery?: string | null;
  searchActive?: boolean;
}

export function MessageText(props: MessageTextProps) {
  const folder = () => threadFolder(props.threadId);
  const collectImageGallery = () => {
    const ctx = untracked(() => props.context);
    const { previewThreadId, resolveThreadId } = resolveAssetFileSource(ctx);
    return collectMessageGallery(
      untracked(() => (props.sourceDocument ?? props.document) as MarkdownDocument),
      {
        ...ctx,
        previewThreadId,
        resolveThreadId,
        pendingDelivery: untracked(() => props.pendingDelivery),
        peekResolvedAsset: (raw) => peekResolvedMarkdownAsset(ctx, raw),
      },
    );
  };
  const openMessageImage = (target: OpenMessageImageTarget, origin?: PreviewOrigin) => {
    openResolvedMessageImage(collectImageGallery, target, origin);
  };
  const searchMatches = computed<TextViewRange[] | undefined>(() => {
    const query = props.searchQuery?.trim();
    if (!query) return undefined;
    // M6: filter to drawable prose spans before allocating the 128-match highlight quota.
    const ranges = findDocumentSearchRanges(
      TextView.plainText(props.document),
      props.document as MarkdownDocument,
      query,
    );
    return ranges.length > 0 ? ranges : undefined;
  });
  const currentSearchMatch = () => {
    const matches = searchMatches();
    return props.searchActive && matches && matches.length > 0 ? 0 : null;
  };
  // M5: live reactive context so `<TextView>` reuse never leaks stale thread/workspace/command context.
  const nodeContext: MarkdownNodeContext = {
    folder,
    threadId: () => props.threadId,
    owner: () => props.owner,
    inBubble: true,
    inlineMaxWidth: props.inlineMaxWidth,
    commands: () => props.commands,
    assetContext: () => props.context,
    pendingDelivery: () => props.pendingDelivery,
    external,
    collectImageGallery,
    openMessageImage,
  };
  // M6: isolate `<TextView>` by document identity only during active search; constant key otherwise.
  const searchRenderKey = () => {
    const query = props.searchQuery?.trim();
    if (!query) return "steady";
    return `search:${props.owner}:${documentIdentity(props.document)}`;
  };
  return (
    <Each of={[searchRenderKey()]} key={(k) => k}>
      {() => (
        <TextView
          document={props.document}
          options={{ html: false, math: false, images: true }}
          searchMatches={searchMatches()}
          currentSearchMatch={currentSearchMatch()}
          renderCustom={(node) => renderMarkdownCustomNode(node, nodeContext)}
          links="report"
          contextMenu={webLinkContextMenu(true)}
          onContextMenuSelect={onLinkMenuSelect}
          onLinkPress={({ url }) =>
            openMessageLink({
              url,
              name: fileNameOf(url),
              context: { ...untracked(() => props.context), pendingDelivery: untracked(() => props.pendingDelivery) },
              collectGallery: collectImageGallery,
              openBoundImage: openMessageImage,
              fallback: (targetUrl, resolveTid) => pressLink(targetUrl, folder(), resolveTid),
            })
          }
          renderCodeBlock={(block) => <CodeBlock block={block} owner={props.owner} inCard threadId={props.threadId} />}
          class={`text-foreground ${readingFont()}`}
          classes={(() => {
            const reading = readingFont();
            const parts = replyParts();
            return {
              ...markdownListFontClasses(reading, bulletFont()),
              ...parts,
              paragraph: `${messageText()} ${reading}`,
              listItemContent: messageText(),
              listMarker: messageListMarker(),
              table: `${parts.table} ${reading}`,
              code: `${codeFont()} ${codeText()}`,
              link: markdownClasses().link,
              textStyle: MIXED_SPACING_CLASS,
            };
          })()}
        />
      )}
    </Each>
  );
}

export function UserMessage(props: {
  flightRow?: FlightRow;
  /** The message's id (a queued one's entry id). */
  id: string;
  threadId: string;
  text: string;
  references: readonly string[];
  resources: readonly ResourceRef[];
  /** Closed inline asset bindings extracted from prose (`user_message` / `QueueEntry`). */
  inlineAssets?: readonly InlineAssetBinding[];
  /** Persisted failure reasons for `suco://` candidates rejected at persistence/queue time. */
  failedAssets?: readonly FailedAssetBinding[];
  /** True when inline asset targets exceeded the per-message binding cap. */
  assetBindingTruncated?: boolean;
  /** Explicit persisted skill selections (`undefined` on legacy records written before skill tracking). */
  skills?: readonly MessageSkillMention[];
  provider: ProviderId | undefined;
  /** Queued, not sent yet: dimmed. */
  waiting?: boolean;
  /** Whether to show the bubble tail/dots (`false` on non-final bubbles in a consecutive pure-user run). */
  tail?: boolean;
  fromParent?: boolean;
  session?: SessionContext;
  questionReply?: QuestionReplyRef;
  searchQuery?: string | null;
  searchActive?: boolean;
  livePresentation?: LivePresentationHooks;
}) {
  const active = contentVisible();
  const reply = computed(() => {
    const ref = props.questionReply;
    if (!ref || props.resources.length || props.session) return null;
    // Ambiguous historical replies stay verbatim. Markdown would hide literal '>' in answers.
    return parseQuestionReplyText(props.text, ref.questionIndices.length) ?? [{ question: "", answer: props.text }];
  });
  let bubbleRef: ViewRef | undefined;
  const flight = props.flightRow;
  const flightGen = computed(() => flight?.scope.match(props.threadId, props.id, Boolean(props.waiting)) ?? null);
  const enterProgress = new AnimatedValue(1);
  const enterOpacity = enterProgress.interpolate({ inputRange: [0, 1], outputRange: [0.25, 1] });
  const enterY = enterProgress.interpolate({ inputRange: [0, 1], outputRange: [4, 0] });
  let enterAnim: ReturnType<typeof Animated.timing> | null = null;
  let lastEnterId: string | null = null;
  const stopEnter = () => {
    enterAnim?.stop();
    enterAnim = null;
    enterProgress.set(1);
  };
  const startEnter = () => {
    enterProgress.set(0);
    enterAnim = Animated.timing(enterProgress, {
      toValue: 1,
      duration: 180,
      easing: MESSAGE_ENTER_EASING,
    });
    void enterAnim.start();
  };
  let fallbackId: string | null = null;
  cleanup(stopEnter);
  effect(() => {
    const id = props.id;
    if (reduceMotion() || !active() || !isAppForeground()) {
      stopEnter();
      lastEnterId = id;
      return;
    }
    if (id === lastEnterId) return;
    lastEnterId = id;
    stopEnter();
    fallbackId = null;
    if (props.livePresentation?.consumeUserEntrance(id)) {
      if (untracked(flightGen) !== null) fallbackId = id;
      else startEnter();
    }
  });
  // Only legacy messages (`skills === undefined`) that may contain a legacy skill token consult workspace commands.
  effect(() => {
    if (!active() || reply() || props.skills !== undefined || !props.provider) return;
    if (!props.text.includes("$") && !props.text.includes("/") && !props.text.includes("@.agent")) {
      return;
    }
    const thread = orchestration().threads.get(props.threadId);
    const target = commandTargetFor(
      props.provider,
      providers(),
      { threadId: props.threadId, projectId: thread?.projectId ?? null },
      orchestration().settings.disabledProviders,
    );
    if (target) {
      ensureWorkspaceCommands(target, { disabledProviders: orchestration().settings.disabledProviders });
    }
  });
  const commands = () => plainCommandNames(props.provider, props.threadId);
  const displaySkills = () => {
    if (props.skills !== undefined) return persistedSkillMentions(props.text, props.skills);
    if (!props.provider) return [];
    return legacySkillMentions(props.text, {
      skills: legacyKnownSkills(props.provider, props.threadId),
    });
  };
  const doc = computed<TextViewDocument>(() => {
    if (shownText(props.text, props.references) === "") return { blocks: [] };
    const names = commands();
    const skills = displaySkills();
    const key = JSON.stringify([props.text, props.references, skills, [...names]]);
    return cachedDocument(key, () => {
      const prepared = prepareSkillMarkdown(props.text, props.references, skills);
      const md = displayMarkdown(prepared.markdown);
      const parsed = TextView.parse(
        md,
        { html: false, math: false, images: true },
        messageExtensions(names, prepared.key),
      );
      const hydrated = hydrateSkillNodes(parsed as MarkdownDocument, prepared.items, prepared.key);
      return transformDocument(hydrated, { files: false, inlineFileLinks: true }) as TextViewDocument;
    });
  });
  const displayDoc = computed<TextViewDocument>(
    () => cachedBubbleSpacingDocument(doc() as MarkdownDocument) as TextViewDocument,
  );
  /** What is selected in the bubble, as a copy gives it, and where it starts. */
  const selection = signal<{ text: string; start?: number }>({ text: "" });
  let lastMessageId = untracked(() => props.id);
  effect(() => {
    const nextId = props.id;
    if (nextId === lastMessageId) return;
    lastMessageId = nextId;
    if (untracked(selection).text) selection.set({ text: "" });
  });
  // ⌘C while the bubble has a selection (a text input with the focus keeps its own ⌘C): a selection holding a whole
  // model is copied with what brings it back as a model in the composer, any other as the text it is.
  effect(() => {
    if (!active()) {
      if (untracked(selection).text) selection.set({ text: "" });
      return;
    }
    const selected = selection();
    if (selected.text === "") return;
    const unbind = keymap.bind("mod+c", () => {
      const pieces = documentSelectionSegments(doc() as MarkdownDocument, selected, shortName, {
        isCodeBlockExpanded: (block) => isToggled(codeBlockKey(props.id, block)),
        foldLines: CODE_FOLD_LINES,
      });
      copyText(selected.text, pieces && copyContent(pieces, shortName), true);
    });
    cleanup(unbind);
  });
  // Incoming messages keep explicit shared attachments visible while awaiting release (when inline links are
  // degraded to plain text) and deduct interactive inline equivalents once released (R2-M3).
  const incoming = () => props.session?.kind === "incoming";
  const attachments = () =>
    incoming()
      ? props.waiting
        ? props.resources
        : visibleIncomingAttachments(props.resources, props.inlineAssets)
      : props.resources;
  const workspacePath = computed(() => threadFolder(props.threadId));
  const assetContext = computed<MarkdownContext>(() => ({
    threadId: props.threadId,
    workspacePath: workspacePath(),
    resources: props.resources,
    inlineAssets: props.inlineAssets,
    failedAssets: props.failedAssets,
    assetBindingTruncated: props.assetBindingTruncated,
  }));
  const bubbleInlineMaxWidth = signal(INLINE_REF_BUBBLE_MAX_WIDTH);
  const updateBubbleInlineMaxWidth = (rowWidth: number) => {
    if (!Number.isFinite(rowWidth) || rowWidth <= 0) return;
    // With inline actions the row itself already has the 78% width cap.
    const next = inlineRefMaxWidth(Math.floor(rowWidth * (props.tail === false ? 1 : 0.78)) - 32, true);
    if (next !== untracked(bubbleInlineMaxWidth)) bubbleInlineMaxWidth.set(next);
  };
  const hasText = () => shownText(props.text, props.references) !== "";
  const signedAttachments = () => props.fromParent && !hasText();
  // The native list recycles same-kind cells. A new generation needs a fresh measure even
  // if the new bubble has exactly the old dimensions and emits no new onLayout.
  if (flight)
    effect(() => {
      const gen = flightGen();
      if (gen === null) return;
      stopEnter();
      const id = untracked(() => props.id);
      const fallback = () => {
        if (fallbackId === id && active() && isAppForeground() && !reduceMotion()) startEnter();
      };
      const frame = requestAnimationFrame(() => {
        if (untracked(flightGen) !== gen) return;
        // Attachment-only sends have no text bubble to wait for.
        if (!hasText()) {
          flight.scope.cancel(gen);
          fallback();
          return;
        }
        flight.scope.measure(
          gen,
          flight.row,
          () => bubbleRef,
          () => {
            const inlineWidth = bubbleInlineMaxWidth();
            return {
              owner: id,
              document: displayDoc(),
              commands: commands(),
              threadId: props.threadId,
              context: assetContext(),
              pendingDelivery: incoming() && !!props.waiting,
              inlineMaxWidth: () => inlineWidth,
            };
          },
          fallback,
        );
      });
      cleanup(() => {
        cancelAnimationFrame(frame);
        flight.scope.cancel(gen);
      });
    });
  return (
    <View
      class={`min-w-0 items-end gap-1.5 ${props.tail === false ? "max-w-[78%] flex-1" : "w-full"}`}
      style={{ opacity: enterOpacity, transform: [{ translateY: enterY }] }}
      onLayout={({ bounds }) => updateBubbleInlineMaxWidth(bounds.size.width)}
    >
      <If when={!signedAttachments()}>
        <MessageImages threadId={props.threadId} images={attachments().filter(showsAsImage)} dim={props.waiting} />
      </If>
      <If when={reply()}>
        {(items) => (
          <QuestionReplyBubble
            items={items()}
            waiting={props.waiting}
            searchQuery={props.searchQuery}
            searchActive={props.searchActive}
          />
        )}
      </If>
      <If when={!reply() && (hasText() || props.fromParent)}>
        <UserBubble
          bubbleRef={(node) => {
            bubbleRef = node;
          }}
          onLayout={({ bounds }) => {
            const gen = untracked(flightGen);
            if (gen !== null) flight?.scope.onBubbleLayout(gen, bounds.size);
          }}
          waiting={props.waiting}
          tail={props.tail}
          hidden={flightGen() !== null}
        >
          <If when={props.session?.kind === "incoming" ? props.session : null}>
            {(sender) => (
              <BaseButton
                class="self-start flex-row items-center gap-1 rounded hover:bg-accent"
                disabled={!orchestration().threads.has(sender().fromId)}
                tooltip={<TooltipText text={sender().fromId} />}
                onPress={() => openThread(sender().fromId)}
              >
                <Icon name="sessionLink" size={12} class="text-muted-foreground" />
                <Text class={uiText("xs", 500) + " text-muted-foreground"}>
                  {t(sender().replyTo ? "message.sessionReply" : "message.sessionFrom", {
                    title: sender().fromTitle || untitledSession(),
                  })}
                </Text>
              </BaseButton>
            )}
          </If>
          <If when={props.fromParent}>
            <View
              class="self-start flex-row items-center gap-1"
              style={{ userSelect: "none" }}
              accessibilityLabel={fromParentLabel(props.threadId)}
              tooltip={<TooltipText text={fromParentLabel(props.threadId)} />}
            >
              <Icon name="subThread" size={12} class="text-muted-foreground" />
              <Text class={`${uiText("xs", 500)} text-muted-foreground`}>{t("message.parentAgent")}</Text>
            </View>
          </If>
          <If
            when={hasText()}
            else={
              <>
                <MessageImages
                  threadId={props.threadId}
                  images={attachments().filter(showsAsImage)}
                  dim={props.waiting}
                  align="start"
                />
                <SentAttachments threadId={props.threadId} resources={attachments()} flat />
              </>
            }
          >
            <View
              selectable={flightGen() === null}
              onSelectionChange={({ text, start }) => {
                if (active()) selection.set({ text, start });
              }}
              class={userBubbleContentClass(props.waiting)}
            >
              <MessageText
                owner={props.id}
                document={displayDoc()}
                sourceDocument={doc()}
                commands={commands()}
                threadId={props.threadId}
                context={assetContext()}
                pendingDelivery={incoming() && !!props.waiting}
                inlineMaxWidth={bubbleInlineMaxWidth}
                searchQuery={props.searchQuery}
                searchActive={props.searchActive}
              />
            </View>
          </If>
        </UserBubble>
      </If>
      <If when={!signedAttachments()}>
        <SentAttachments threadId={props.threadId} resources={attachments()} />
      </If>
    </View>
  );
}

// The preview and expanded steps share a 14pt icon slot + 6pt gap. Details align to the label.
export const EPISODE_STEP = { slot: "w-3.5", gap: "gap-1.5", icon: 12, detail: "ml-5" } as const;
const STANDALONE_STEP = { slot: "w-4", gap: "gap-2", icon: 16, detail: "ml-6" } as const;

/**
 * `id`: its item's, so it stays open while the list recycles its row (live or recorded, the same id).
 */
export function Reasoning(props: {
  id: string;
  text: string;
  streaming?: boolean;
  threadId?: string;
  compact?: boolean;
}) {
  const layout = () => (props.compact ? EPISODE_STEP : STANDALONE_STEP);
  const open = () => isToggled(`reasoning:${props.id}`);
  const preview = () => reasoningPreview(props.text, props.streaming === true);
  return (
    <View class="gap-1">
      <BaseButton
        accessibilityLabel={
          open()
            ? t("message.collapseReasoning", { preview: preview() })
            : t("message.expandReasoning", { preview: preview() })
        }
        expanded={open()}
        onPress={() => setToggled(`reasoning:${props.id}`, !open(), props.threadId)}
        class={`group -mx-1.5 max-w-full flex-row items-center ${layout().gap} self-start ${RADIUS.md} px-1.5 py-[3px] hover:bg-accent`}
      >
        <View class={`${layout().slot} shrink-0 items-center justify-center`}>
          <If when={props.streaming} else={<Chevron open={open()} size={12} />}>
            <ThinkingOrb size={layout().icon} />
          </If>
        </View>
        {/* Streaming, the orb and a light sweeping across the live summary say it is at work (plain text with reduced motion). */}
        <If
          when={props.streaming && !reduceMotion()}
          else={
            <Text
              class={`line-clamp-1 min-w-0 shrink ${uiText(13, 400, 20)} text-faint group-hover:text-muted-foreground`}
            >
              {preview()}
            </Text>
          }
        >
          <View class="min-w-0 shrink flex-row">
            <ShimmerText
              text={preview()}
              class={`${uiText(13, 400, 20)} text-faint`}
              lightClass={`${uiText(13, 400, 20)} text-foreground`}
            />
          </View>
        </If>
      </BaseButton>
      <If when={open()}>
        <View class={`${layout().detail} pt-0.5`}>
          <TextView
            markdown={props.text}
            options={{ streaming: props.streaming ?? false }}
            selectable
            class={`text-muted-foreground ${fontSmoothingClass()}`}
            classes={{
              ...markdownListFontClasses(uiBodyFont(), bulletFont()),
              paragraph: `${uiText(13, 400, 20)} ${uiBodyFont()}`,
              listItemContent: uiText(13, 400, 20),
              listMarker: uiListMarker(13, 20),
              code: markdownClasses().code,
              link: markdownClasses().link,
            }}
          />
        </View>
      </If>
    </View>
  );
}

/** A tool call's line: what it did, in plain words (`stores/toolDisplay.ts`), models by their names. */
const toolSummary = (tool: ToolCall): string => toolLabel(tool, { modelName: modelDisplayName });
const toolIcon = (tool: ToolCall): IconName => toolIconKind(tool);

const changeLabel = (change: "add" | "modify" | "delete" | "rename") => t(`tools.change.${change}`);

/** The provider of the turn a message went in with (the conversation's may have switched since). */
function turnProvider(threadId: string, turnId: string): ProviderId | undefined {
  const load = conversations().get(threadId);
  const turn = load?.status === "ready" ? load.state.turns.get(turnId) : undefined;
  return turn?.model.provider ?? orchestration().threads.get(threadId)?.model.provider;
}

/** Non-interactive standalone milestone row for persisted `context_compaction` items. */
export function CompactionRow(props: { item: Extract<Item, { kind: "context_compaction" }>; superseded?: boolean }) {
  const running = () => props.item.status === "running" && props.superseded !== true;
  const failed = () => props.item.status === "failed";
  const label = () => compactionLabel(props.item.status, props.superseded === true);
  return (
    <View class={`-mx-1.5 min-h-7 flex-row items-center ${STANDALONE_STEP.gap} px-1.5 py-1`}>
      <View class={`${STANDALONE_STEP.slot} shrink-0 items-center justify-center`}>
        <Icon
          name={failed() ? "alertCircle" : "contextCompact"}
          size={STANDALONE_STEP.icon}
          class={failed() ? "text-destructive" : "text-faint"}
        />
      </View>
      <If
        when={running() && !reduceMotion()}
        else={
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(13)} ${failed() ? "text-destructive" : "text-faint"}`}>
            {label()}
          </Text>
        }
      >
        <View class="min-w-0 flex-1 flex-row">
          <ShimmerText text={label()} class={`${uiText(13)} text-faint`} lightClass={`${uiText(13)} text-foreground`} />
        </View>
      </If>
    </View>
  );
}

/** `approval`: the tool's approval, answered right after it (`conversationRows`): the row says how it ended. */
export function ToolCallRow(props: {
  item: Extract<Item, { kind: "tool_call" }>;
  liveOutput: string | null;
  approval?: RuntimeRequestRecord;
  compact?: boolean;
}) {
  const layout = () => (props.compact ? EPISODE_STEP : STANDALONE_STEP);
  const expandable = () => toolHasExpandableDetails(props.item, props.liveOutput);
  const open = () => expandable() && isToggled(`tool:${props.item.id}`);
  useDeferredOutputs({
    open,
    targets: () => (needsDeferredOutput(props.item, props.liveOutput) ? [toToolOutputTarget(props.item)] : []),
    stillOpen: () => {
      const key = `tool:${props.item.id}`;
      return () => isToggled(key);
    },
  });
  const running = () => toolRunning(props.item, props.approval);
  const status = computed(() => toolRowStatus(props.item.status, props.approval));
  const ownerTurn = () => {
    const { threadId, turnId } = props.item;
    const load = conversations().get(threadId);
    const turn = load?.status === "ready" ? load.state.turns.get(turnId) : undefined;
    return turn?.threadId === threadId ? turn : undefined;
  };
  const files = () => (props.item.tool.kind === "file_change" ? props.item.tool.changes : []);
  const rawCommand = () => {
    if (props.item.tool.kind !== "command") return null;
    const cmd = displayCommand(props.item.tool);
    return cmd !== "" ? cmd : null;
  };
  const mono = () => (toolIsMono(props.item.tool) ? `${codeFont()} ${uiText(props.compact ? 13 : 12.5)}` : uiText(13));
  const renderRowBody = (interactive: boolean) => (
    <>
      <View class={`${layout().slot} shrink-0 items-center justify-center`}>
        <Icon name={toolIcon(props.item.tool)} size={layout().icon} class="text-faint" />
      </View>
      <If
        when={running() && !reduceMotion()}
        else={
          <Text
            class={`line-clamp-1 min-w-0 flex-1 ${mono()} text-muted-foreground ${
              interactive ? "group-hover:text-foreground" : ""
            }`}
          >
            {toolSummary(props.item.tool)}
          </Text>
        }
      >
        <View class="min-w-0 flex-1 flex-row">
          <ShimmerText
            text={toolSummary(props.item.tool)}
            class={`${mono()} text-faint`}
            lightClass={`${mono()} text-foreground`}
          />
        </View>
      </If>
      <If when={running() && !reduceMotion() ? null : status().primary}>
        {(s) => <Text class={`shrink-0 ${uiText("xs")} ${s().tone}`}>{s().label}</Text>}
      </If>
      <If when={status().delivery}>{(s) => <Text class={`shrink-0 ${uiText("xs")} ${s().tone}`}>{s().label}</Text>}</If>
    </>
  );
  return (
    <View class="gap-1">
      <If
        when={expandable()}
        else={<View class={`-mx-1.5 flex-row items-center ${layout().gap} px-1.5 py-1`}>{renderRowBody(false)}</View>}
      >
        <BaseButton
          accessibilityLabel={[
            t("message.toolCallA11y", { summary: toolSummary(props.item.tool) }),
            status().primary?.label,
            status().delivery?.label,
          ]
            .filter(Boolean)
            .join(t("checklist.listJoiner"))}
          expanded={open()}
          onPress={() => setToggled(`tool:${props.item.id}`, !open(), props.item.threadId)}
          class={`group -mx-1.5 cursor-pointer flex-row items-center ${layout().gap} ${RADIUS.md} px-1.5 py-1 hover:bg-accent`}
        >
          {renderRowBody(true)}
        </BaseButton>
      </If>
      {/* What the tool showed the agent (a screenshot, an image it looked at): the user sees it too. */}
      <MessageImages
        threadId={props.item.threadId}
        tool
        images={props.item.resources ?? []}
        align="start"
        class={layout().detail}
      />
      {/* Opened, what there is to show: command line (when a command), changed files, and output. */}
      <If when={open()}>
        <View class={`${layout().detail} gap-1.5 ${RADIUS.lg} bg-muted px-2.5 py-2`} selectable>
          <If when={rawCommand()}>
            {(cmd) => (
              <Text class="font-mono text-xs leading-[18px] text-foreground">
                <Text class="text-faint">{"$ "}</Text>
                {cmd()}
              </Text>
            )}
          </If>
          <Each of={files()}>
            {(change) => (
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 font-mono text-xs text-muted-foreground">
                  {t("tools.changePath", { action: changeLabel(change().change), path: change().path })}
                </Text>
                <WorkspaceActionMenu
                  source={{ surface: "tool_file", turn: ownerTurn() }}
                  path={change().path}
                  deleted={change().change === "delete"}
                />
              </View>
            )}
          </Each>
          <ToolOutputBody
            item={props.item}
            liveOutput={props.liveOutput}
            divided={rawCommand() !== null || files().length > 0}
          />
        </View>
      </If>
    </View>
  );
}

const asKind = <K extends Item["kind"]>(item: Item, kind: K) =>
  item.kind === kind ? (item as Extract<Item, { kind: K }>) : null;

/** A picked model's name as its bubble shows it after the logo. */
const shortName = (m: Extract<MessageSegment, { kind: "model" }>) =>
  withoutProvider(m.label, providerDisplayName(m.provider, providers()));

/** A side chat ("旁聊"): no rollback or fork in it; its replies go back to the main conversation instead. */
const inSideChat = (threadId: string) => orchestration().threads.get(threadId)?.origin === "side";

/** The icons of the actions under a message (and a queued one). */
export const ACTION_ICON = 16;

// These controls repeat under every turn. Keep real buttons (including keyboard and accessibility
// activation) and let the host present the label without mounting a Tooltip and Text per button.
function MessageButton(props: {
  icon: IconName;
  label: string;
  tooltip?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      tooltip={<TooltipText text={props.tooltip ?? props.label} />}
      disabled={props.disabled}
      onPress={props.onPress}
      class={iconButtonClass({ ...props, size: "xs" })}
    >
      <Icon name={props.icon} size={ACTION_ICON} />
    </BaseButton>
  );
}

/**
 * Under a message, shown on hovering it: copy when it has text. `segments`: a sent message's, so its copy pastes back
 * with its models.
 */
function MessageActions(props: {
  text: string;
  align: "start" | "end";
  segments?: readonly MessageSegment[];
  /** When it was sent, before the actions. */
  at?: number;
  /** More actions, after copy. */
  children?: import("nsh").JSX.Element;
}) {
  const copy = () => copyText(props.text, props.segments && copyContent(props.segments, (m) => `@${m.label}`));
  return (
    <View
      class={`h-7 flex-row items-center gap-1.5 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL} ${props.align === "end" ? "mt-1 justify-end" : "-ml-1.5"}`}
      focusWithinStyle={{ opacity: 1 }}
    >
      <If when={props.at}>{(at) => <Ago at={at()} />}</If>
      <If when={props.text !== ""}>
        <MessageButton icon="copy" label={t("message.copy")} onPress={copy} />
      </If>
      {props.children}
    </View>
  );
}

/**
 * Persistent assistant message row shared across streaming (`live`) and recorded (`item`) states so the native
 * `<Markdown>` (`NSTextView`) never unmounts/remounts when streaming completes.
 * Owns Scheme C local adaptive presentation pacing (`StreamPacer`), one-shot live first-line lift,
 * drag-selection pause, and a stable 36pt (`min-h-9`) action slot for non-commentary replies.
 */
export function AssistantRow(props: {
  id: string;
  turnId: string;
  threadId: string;
  text: string;
  resources?: readonly ResourceRef[];
  presentedAssets?: readonly number[];
  assetTargets?: readonly string[];
  failedAssets?: readonly FailedAssetBinding[];
  assetBindingTruncated?: boolean;
  blocks?: readonly ContentBlockEnvelope[];
  partialSnapshot?: true;
  streaming?: boolean;
  liveTruncated?: boolean;
  commentary?: boolean;
  end?: Turn;
  searchQuery?: string | null;
  searchActive?: boolean;
  livePresentation?: LivePresentationHooks;
}) {
  const active = contentVisible();
  // Gate interactive UI actions until BOTH source streaming AND any local presentation pacing have settled.
  const catchingUp = signal(false);
  const actionPort = createThreadUiActionPort(() =>
    props.streaming || catchingUp() || props.partialSnapshot === true ? undefined : props.threadId,
  );

  // One-shot 260ms gentle lift on the first live assistant row of a turn.
  const liftProgress = new AnimatedValue(1);
  const liftY = liftProgress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] });
  let liftAnim: ReturnType<typeof Animated.timing> | null = null;
  let lastLiftId: string | null = null;
  const freshLiveOwner = signal(false);
  let ownerWasLive = untracked(() => props.streaming === true);
  const stopLift = () => {
    liftAnim?.stop();
    liftAnim = null;
    liftProgress.set(1);
  };
  cleanup(stopLift);

  // Local presentation pacer:
  // - Brand-new live-born replies (`freshLiveOwner`) start from `""` so even a large first delta paces smoothly
  //   from the very first readable slice (0ms wait).
  // - Cold mounts, thread switches, reconnect snapshots, and recycled list cells start with existing text already shown.
  const pacer = new StreamPacer("");
  const pacedText = signal("");
  let lastOwnerId = "";
  let lastBaselineVersion = untracked(() => props.livePresentation?.baselineVersion() ?? 0);
  let ownerInitialized = false;
  let pacerRaf: number | null = null;

  const stopPacerRaf = () => {
    if (pacerRaf !== null) {
      cancelAnimationFrame(pacerRaf);
      pacerRaf = null;
    }
  };
  cleanup(stopPacerRaf);

  const applyPacerStep = (step: ReturnType<StreamPacer["step"]>) => {
    const previous = untracked(pacedText);
    if (step.text !== previous) {
      if (step.text.length > previous.length && ownerWasLive && untracked(canAnimateStream)) {
        untracked(() => props.livePresentation?.onAssistantGrowth(props.id));
      }
      pacedText.set(step.text);
    }
    if (step.catchingUp !== untracked(catchingUp)) catchingUp.set(step.catchingUp);
  };

  const streamingMotionActive = () => props.streaming === true || catchingUp();
  const canAnimateStream = () =>
    props.livePresentation !== undefined &&
    active() &&
    isAppForeground() &&
    !reduceMotion() &&
    props.liveTruncated !== true &&
    props.partialSnapshot !== true &&
    !(props.blocks !== undefined && props.blocks.length > 0) &&
    (streamingMotionActive() ? props.livePresentation.isFollowing() : true);

  const ensurePacerRaf = () => {
    if (pacerRaf !== null) return;
    const tick = () => {
      pacerRaf = null;
      if (!untracked(canAnimateStream)) {
        applyPacerStep(pacer.snap());
        return;
      }
      const step = pacer.step(Date.now());
      applyPacerStep(step);
      if (step.active) pacerRaf = requestAnimationFrame(tick);
    };
    pacerRaf = requestAnimationFrame(tick);
  };

  // Synchronously initialize for the first mounted owner so initial `<Markdown>` render already sees the right
  // `pacedText` and `freshLiveOwner` before `<TextView>` mounts.
  const initializeOwner = (id: string, text: string, isStreaming: boolean, isAbnormalEnd: boolean) => {
    ownerInitialized = true;
    lastOwnerId = id;
    ownerWasLive = isStreaming;
    stopPacerRaf();
    const fresh = props.livePresentation?.claimFreshLiveAssistant(id, isStreaming) ?? false;
    freshLiveOwner.set(fresh);
    const eligible =
      fresh &&
      !isAbnormalEnd &&
      props.liveTruncated !== true &&
      props.partialSnapshot !== true &&
      !(props.blocks !== undefined && props.blocks.length > 0) &&
      untracked(active) &&
      untracked(isAppForeground) &&
      !untracked(reduceMotion);
    if (eligible && text.length > 0) {
      pacer.reset("");
      const first = pacer.setTarget(text, Date.now());
      applyPacerStep(first);
      if (first.active) ensurePacerRaf();
    } else {
      pacer.reset(text);
      if (text !== untracked(pacedText)) pacedText.set(text);
      if (untracked(catchingUp)) catchingUp.set(false);
    }
  };

  untracked(() =>
    initializeOwner(
      props.id,
      props.text,
      props.streaming === true,
      props.end?.status === "failed" || props.end?.status === "interrupted",
    ),
  );

  effect(() => {
    const id = props.id;
    const turnId = props.turnId;
    const hasContent = props.text.trim() !== "";
    if (reduceMotion() || !active() || !isAppForeground() || props.liveTruncated === true) {
      stopLift();
      lastLiftId = id;
      return;
    }
    if (!hasContent) return;
    if (id === lastLiftId) return;
    lastLiftId = id;
    stopLift();
    if (props.livePresentation?.consumeAssistantEntrance(id, turnId, untracked(freshLiveOwner))) {
      ownerWasLive = true;
      liftProgress.set(0);
      liftAnim = Animated.timing(liftProgress, {
        toValue: 1,
        duration: 260,
        easing: MESSAGE_ENTER_EASING,
      });
      void liftAnim.start();
    }
  });

  effect(() => {
    const id = props.id;
    const text = props.text;
    const isStreaming = props.streaming === true;
    const isAbnormalEnd = props.end?.status === "failed" || props.end?.status === "interrupted";
    const nextBaseline = props.livePresentation?.baselineVersion() ?? 0;

    if (!ownerInitialized || id !== lastOwnerId) {
      lastBaselineVersion = nextBaseline;
      initializeOwner(id, text, isStreaming, isAbnormalEnd);
      return;
    }
    // M5: reconnect `live.reset()` or retained hidden-list reactivation bumps `baselineVersion`:
    // snap accumulated text immediately without replaying deltas that arrived while hidden/disconnected.
    if (nextBaseline !== lastBaselineVersion) {
      lastBaselineVersion = nextBaseline;
      freshLiveOwner.set(false);
      stopPacerRaf();
      pacer.reset(text);
      if (text !== untracked(pacedText)) pacedText.set(text);
      if (untracked(catchingUp)) catchingUp.set(false);
      return;
    }
    if (isStreaming) ownerWasLive = true;

    const animAllowed = canAnimateStream();
    const mustSnap = !animAllowed || isAbnormalEnd;

    const now = Date.now();
    const updated = pacer.setTarget(text, now);

    if (mustSnap) {
      stopPacerRaf();
      applyPacerStep(pacer.snap());
      return;
    }

    if (isStreaming) {
      applyPacerStep(updated);
      if (updated.active) ensurePacerRaf();
      else stopPacerRaf();
      return;
    }

    // Source streaming ended: allow bounded 160ms catch-up strictly for plain prose (no fenced code/UI blocks).
    if (pacer.backlog > 0) {
      if (!pacer.paused && hasMarkdownFence(text)) {
        stopPacerRaf();
        applyPacerStep(pacer.snap());
        return;
      }
      const completing = pacer.markCompleting(now);
      applyPacerStep(completing);
      if (completing.active) ensurePacerRaf();
      else stopPacerRaf();
    } else {
      stopPacerRaf();
      applyPacerStep(updated);
    }
  });

  const onSelectionStateChange = (sel: { hasSelection: boolean; dragging: boolean }) => {
    if (sel.dragging === pacer.paused) return;
    const now = Date.now();
    pacer.setPaused(sel.dragging, now);
    if (sel.dragging) {
      stopPacerRaf();
    } else if (pacer.backlog > 0) {
      const streaming = untracked(() => props.streaming === true);
      const text = untracked(() => props.text);
      if (!streaming && (pacer.backlog <= 4 || hasMarkdownFence(text) || !untracked(canAnimateStream))) {
        applyPacerStep(pacer.snap());
      } else {
        ensurePacerRaf();
      }
    }
  };

  const consumeBlockEntrance = (stableBlockKey: string) =>
    props.liveTruncated !== true &&
    (props.livePresentation?.consumeBlockEntrance(
      props.id,
      stableBlockKey,
      props.streaming === true || untracked(catchingUp),
    ) ??
      false);

  const seedOwnerBlocks = (stableBlockKeys: readonly string[]) => {
    props.livePresentation?.seedOwnerBlocks(props.id, stableBlockKeys);
  };

  const finalReply = () =>
    props.resources || props.presentedAssets !== undefined
      ? { resources: props.resources, presentedAssets: props.presentedAssets }
      : null;

  return (
    <View class="group" style={{ transform: [{ translateY: liftY }] }}>
      <Markdown
        text={pacedText()}
        threadId={props.threadId}
        turnId={props.turnId}
        owner={props.id}
        resources={props.resources}
        assetTargets={props.assetTargets}
        failedAssets={props.failedAssets}
        assetBindingTruncated={props.assetBindingTruncated}
        recordedOnly={props.partialSnapshot === true}
        streaming={props.streaming}
        presentationStreaming={!props.streaming && catchingUp()}
        freshLiveOwner={freshLiveOwner()}
        baselineVersion={props.livePresentation?.baselineVersion()}
        seedOwnerBlocks={seedOwnerBlocks}
        onSelectionStateChange={onSelectionStateChange}
        consumeBlockEntrance={consumeBlockEntrance}
        liveTruncated={props.streaming ? props.liveTruncated : undefined}
        uiActionPort={actionPort()}
        searchQuery={props.searchQuery}
        searchActive={props.searchActive}
      />
      <If when={!props.streaming && props.blocks && props.blocks.length > 0 ? props.blocks : null}>
        {(blocks) => (
          <AssistantContentBlocks
            threadId={props.threadId}
            owner={props.id}
            sourceText={props.text}
            blocks={blocks()}
            consumeBlockEntrance={(key) =>
              props.livePresentation?.consumeBlockEntrance(props.id, key, ownerWasLive) ?? false
            }
          />
        )}
      </If>
      {/* Reserve a uniform 36pt (`min-h-9`) action slot for non-commentary replies across streaming -> recorded -> TurnEnd
          so normal replies never jump 0 -> 28 -> 36pt on finish. Empty while streaming (no hit/a11y targets). */}
      <If
        when={props.commentary}
        else={
          <View class="min-h-9">
            <If when={!props.streaming}>
              <If
                when={props.end}
                else={
                  <View class="pb-2">
                    <MessageActions text={props.text} align="start" />
                  </View>
                }
              >
                {(turn) => <TurnEnd turn={turn()} reply={props.text} finalReply={finalReply()} />}
              </If>
            </If>
          </View>
        }
      >
        <If when={!props.streaming ? props.end : null}>{(turn) => <TurnEnd turn={turn()} reply={props.text} />}</If>
      </If>
    </View>
  );
}

/**
 * One recorded item. `steeredInto`: a user message that joined this running turn (a steer), marked as
 * seen by its model.
 */
export function ItemRow(props: {
  flightRow?: FlightRow;
  item: Item;
  liveOutput: string | null;
  end?: Turn;
  commentary?: boolean;
  steeredInto?: Turn;
  approval?: RuntimeRequestRecord;
  /** The turn the item belongs to, when loaded. */
  turn?: Turn;
  /** A user message that joined its turn while it ran, not the one that started it. */
  steered?: boolean;
  /** True when a running `context_compaction` milestone was superseded by later activity or a steer. */
  compactionSuperseded?: boolean;
  /** Whether a user message bubble should display its tail/dots (default `true`). */
  tail?: boolean;
  searchQuery?: string | null;
  searchActive?: boolean;
  livePresentation?: LivePresentationHooks;
}) {
  return (
    <View class="group">
      <If when={asKind(props.item, "user_message")}>
        {(m) => (
          <If
            when={m().origin !== "system"}
            else={
              <WakeNotice
                text={m().text}
                taskId={m().taskId}
                references={displayReferences(m())}
                threadId={m().threadId}
                turnId={m().turnId}
              />
            }
          >
            {/* Keep per-message actions beside a grouped bubble rather than reserving a blank row below it. */}
            <View class={props.tail === false ? "flex-row-reverse items-center gap-1" : ""}>
              <UserMessage
                flightRow={props.flightRow}
                session={m().session}
                questionReply={m().questionReply}
                fromParent={m().origin === "agent" && !m().session}
                id={m().id}
                threadId={m().threadId}
                text={m().text}
                references={displayReferences(m())}
                resources={m().resources}
                inlineAssets={m().inlineAssets}
                failedAssets={m().failedAssets}
                assetBindingTruncated={m().assetBindingTruncated}
                skills={m().skills}
                provider={turnProvider(m().threadId, m().turnId)}
                tail={props.tail}
                searchQuery={props.searchQuery}
                searchActive={props.searchActive}
                livePresentation={props.livePresentation}
              />
              <If when={props.steeredInto}>
                {(turn) => (
                  <View class="mt-1 min-h-[26px] flex-row items-center justify-end gap-1.5 pr-1">
                    <Icon name="check" size={12} class="text-faint" />
                    <Text class={`${uiText(12.5)} text-faint`}>
                      {t("message.modelSawSteer", { model: modelDisplayName(turn().model) })}
                    </Text>
                  </View>
                )}
              </If>
              {/* A message of resources alone still says when it was sent. */}
              <MessageActions
                text={shownText(m().text, displayReferences(m()))}
                align="end"
                at={m().createdAt}
                segments={messageSegments(m().text, displayReferences(m()), new Set())}
              >
                {/* The message that started a finished turn of the user's: edit and resend from before it. */}
                <If
                  when={
                    m().origin === "user" && !props.steered && turnFinished(props.turn) && !inSideChat(m().threadId)
                      ? props.turn
                      : null
                  }
                >
                  {(turn) => (
                    <MessageButton
                      icon="pencil"
                      label={t("message.editAndResend")}
                      onPress={() =>
                        void openRollback(m().threadId, turn().id, {
                          message: m(),
                          modelOverride: resendModel(turn(), m()),
                        })
                      }
                    />
                  )}
                </If>
              </MessageActions>
            </View>
          </If>
        )}
      </If>
      <If when={asKind(props.item, "assistant_message")}>
        {(m) => (
          <AssistantRow
            id={m().id}
            turnId={m().turnId}
            threadId={m().threadId}
            text={m().text}
            resources={m().resources}
            presentedAssets={m().presentedAssets}
            assetTargets={m().assetTargets}
            failedAssets={m().failedAssets}
            assetBindingTruncated={m().assetBindingTruncated}
            blocks={m().blocks}
            partialSnapshot={m().partialSnapshot}
            commentary={props.commentary}
            end={props.end}
            searchQuery={props.searchQuery}
            searchActive={props.searchActive}
            livePresentation={props.livePresentation}
          />
        )}
      </If>
      <If when={asKind(props.item, "reasoning")}>
        {(m) => <Reasoning id={m().id} text={m().text} threadId={m().threadId} />}
      </If>
      <If when={asKind(props.item, "tool_call")}>
        {(m) => <ToolCallRow item={m()} liveOutput={props.liveOutput} approval={props.approval} />}
      </If>
      <If when={asKind(props.item, "context_compaction")}>
        {(m) => <CompactionRow item={m()} superseded={props.compactionSuperseded} />}
      </If>
    </View>
  );
}

/** Who wrote a message a child thread got from the conversation that delegated to it. */
function fromParentLabel(threadId: string): string {
  const state = orchestration();
  const parentId = state.threads.get(threadId)?.parentThreadId;
  const parent = parentId ? state.threads.get(parentId) : undefined;
  return parent
    ? t("message.fromNamedParent", { title: parent.title || untitledSession() })
    : t("message.fromParentGeneric");
}

/**
 * What a message from Suco about a child conversation with no task says: the child it references, by name,
 * reporting (`report_to_parent`) or synced before reports replaced that.
 */
export function childNotice(text: string, references: readonly string[]): string {
  const child = references[0] ? orchestration().threads.get(references[0]) : undefined;
  return childNoticeText(text, child ? child.title || untitledSession() : undefined);
}

/**
 * A wake-up: Suco told this conversation's agent that a delegated task is back. Shown as a
 * line, not as the user's message: "X 已交回，Y 继续".
 */
export function WakeNotice(props: {
  text: string;
  taskId: string | null;
  references: readonly string[];
  threadId: string;
  turnId: string;
}) {
  const text = () => {
    // No task: a child conversation reported here, or the user synced one before reports, the one it references.
    if (props.taskId === null) return childNotice(props.text, props.references);
    const task = orchestration().tasks.get(props.taskId);
    if (!task) return t("childNotice.taskReturnedGeneric");
    if (task.status === "denied") return t("childNotice.taskDeniedNamed", { title: task.title });
    // The model of the turn this wake-up started, not the conversation's model now (it may have switched since).
    const load = conversations().get(props.threadId);
    const turn = load?.status === "ready" ? load.state.turns.get(props.turnId) : undefined;
    return turn
      ? t("message.taskReturnedContinue", {
          model: taskModelLabel(task),
          title: task.title,
          next: modelName(turn.model),
        })
      : t("message.taskReturned", { model: taskModelLabel(task), title: task.title });
  };
  return (
    <View class="flex-row items-start gap-2 py-1">
      {/* On the first line when the text wraps (a narrow window). */}
      <View class="h-4 w-4 shrink-0 items-center justify-center">
        <Icon name="back" size={12} class="text-faint" />
      </View>
      <Text class={`min-w-0 flex-1 ${uiText("xs", 400, 16)} text-faint`}>{text()}</Text>
    </View>
  );
}

/** Text still streaming. */
export function LiveRow(props: { live: LiveItem }) {
  return (
    <If
      when={props.live.kind === "reasoning"}
      else={
        <Markdown
          text={props.live.text}
          threadId={props.live.threadId}
          owner={props.live.itemId}
          streaming
          liveTruncated={props.live.truncated === true}
        />
      }
    >
      <Reasoning id={props.live.itemId} text={props.live.text} streaming threadId={props.live.threadId} />
    </If>
  );
}

/** An interrupted turn's line: the Host's own reasons in the app's words, anything else as it came. */
function stoppedText(turn: Turn): string {
  const name = providerDisplayName(turn.model.provider, providers());
  if (turn.error === HOST_STOP_REASONS.forceStopped) return t("message.stoppedForce", { name });
  if (turn.error === HOST_STOP_REASONS.providerRestarted) return t("message.stoppedRestart", { name });
  return turn.error ? t("message.stoppedWithReason", { reason: turn.error }) : t("message.stopped");
}

function NetworkTurnError(props: { turn: Turn; detail: string }) {
  const continuingTurnId = signal<string | null>(null);
  const continuing = () => continuingTurnId() === props.turn.id;
  const canContinue = computed(() => continuableNetworkThread(props.turn) !== null);
  const hasDetail = () => props.detail !== "";
  const detailKey = () => `turnErrorDetail:${props.turn.id}`;
  const detailOpen = () => hasDetail() && isToggled(detailKey());
  const detailLabel = () => (detailOpen() ? t("message.hideErrorDetails") : t("message.viewErrorDetails"));
  const onContinue = async () => {
    const target = props.turn;
    if (untracked(continuingTurnId) === target.id) return;
    continuingTurnId.set(target.id);
    try {
      await continueNetworkTurn(target);
    } finally {
      if (untracked(continuingTurnId) === target.id) continuingTurnId.set(null);
    }
  };
  return (
    <View class="min-w-0 gap-1.5 py-0.5">
      <View class="min-h-7 min-w-0 flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <View class="min-w-0 max-w-full shrink flex-row items-start gap-2">
          <View class="h-5 w-4 shrink-0 items-center justify-center">
            <Icon name="warning" size={14} class="text-destructive" />
          </View>
          <Text class={`min-w-0 shrink ${uiText("sm", 400, 20)} text-foreground`}>
            {t("message.networkInterrupted")}
          </Text>
        </View>
        <If when={hasDetail() || canContinue()}>
          <View class="ml-auto max-w-full flex-row flex-wrap items-center justify-end gap-2">
            <If when={hasDetail()}>
              <BaseButton
                accessibilityLabel={detailLabel()}
                expanded={detailOpen()}
                onPress={() => setToggled(detailKey(), !detailOpen(), props.turn.threadId)}
                class={`group min-h-7 shrink-0 flex-row items-center gap-1 ${RADIUS.md} px-1.5 hover:bg-accent`}
              >
                <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{detailLabel()}</Text>
                <Chevron open={detailOpen()} size={12} />
              </BaseButton>
            </If>
            <If when={canContinue()}>
              <Button
                size="sm"
                variant="secondary"
                label={t("common.continue")}
                busy={continuing()}
                onPress={() => void onContinue()}
              />
            </If>
          </View>
        </If>
      </View>
      <If when={detailOpen()}>
        <View class={`min-w-0 ${RADIUS.lg} bg-muted px-2.5 py-2`} selectable>
          <Text class={`${codeFont()} ${uiText("xs", 400, 18)} text-muted-foreground`}>{props.detail}</Text>
        </View>
      </If>
    </View>
  );
}

/**
 * A finished turn's end: what went wrong or why it stopped, always; its actions (copy the reply it ends
 * with, fork, rollback) and how long ago it ended, on hovering the reply (`reply`) or this row.
 */
export function TurnEnd(props: {
  turn: Turn;
  reply?: string;
  finalReply?: {
    readonly resources?: readonly ResourceRef[];
    readonly presentedAssets?: readonly number[];
  } | null;
}) {
  const conflict = () => props.turn.model.provider === "codex" && isCodexWriterConflict(props.turn.error);
  const networkError = computed(() =>
    props.turn.status === "failed" ? parseNetworkTurnError(props.turn.error) : null,
  );
  const retrying = signal(false);
  const retry = async (mode: "resume" | "fresh") => {
    if (retrying()) return;
    retrying.set(true);
    try {
      await retryCodex(props.turn.threadId, props.turn.id, mode);
    } finally {
      retrying.set(false);
    }
  };
  // The turn after this one, when loaded: "回滚到此处" keeps this turn and drops it and everything after.
  const after = computed(() => {
    const load = conversations().get(props.turn.threadId);
    return load?.status === "ready" ? nextTurn(load.state.turns, props.turn) : undefined;
  });
  const recovery = computed(() => {
    const turn = props.turn;
    if (!canRetryCodex(turn) || after()) return null;
    const state = orchestration();
    const thread = state.threads.get(turn.threadId);
    if (
      !thread ||
      thread.archivedAt !== null ||
      thread.origin === "side" ||
      thread.contextClearPending ||
      state.activeTurns.has(thread.id)
    )
      return null;
    const load = conversations().get(turn.threadId);
    const { originalPermissionMode, oneTurnBase } = turnRecoveryContext(
      turn,
      load?.status === "ready" ? load.state.items : undefined,
    );
    if (originalPermissionMode === null) return "unknown";
    if (
      (!turn.guest && !sameEffectiveModel(oneTurnBase ?? turn.model, thread.model)) ||
      originalPermissionMode !== thread.permissionMode
    )
      return "changed";
    return "ready";
  });
  return (
    // Its own row hovers by itself; under a reply, the reply's row does.
    <View class={`gap-1 pb-2 ${props.reply === undefined ? "group" : ""}`}>
      <If when={networkError()}>{(error) => <NetworkTurnError turn={props.turn} detail={error().detail} />}</If>
      <If when={props.turn.status === "failed" && networkError() === null}>
        <View
          class={`${RADIUS.lg} gap-2 border border-border px-3 py-2`}
          selectable
          tooltip={conflict() ? <TooltipText text={props.turn.error ?? ""} /> : undefined}
        >
          <Text class={`${uiText("sm")} text-destructive`}>
            {(() => {
              if (recovery() === "unknown") return t("message.codexRetryUnknown");
              if (recovery() === "changed") return t("message.codexRetryChanged");
              if (conflict()) return t("message.codexWriterConflict");
              const formatted = formatTurnError(props.turn.error, props.turn.model.provider);
              return formatted ? t("message.failedWithError", { error: formatted }) : t("message.failed");
            })()}
          </Text>
          <If when={recovery() === "ready"}>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Button size="sm" label={t("common.retry")} disabled={retrying()} onPress={() => void retry("resume")} />
              <Button
                size="sm"
                variant="ghost"
                label={t("message.codexFresh")}
                disabled={retrying()}
                onPress={() => void retry("fresh")}
              />
            </View>
          </If>
        </View>
      </If>
      <If when={props.turn.status === "interrupted"}>
        <Text class={`${uiText("xs")} text-faint`}>{stoppedText(props.turn)}</Text>
      </If>
      <If when={props.turn.undoneAt !== null}>
        <Text class={`${uiText("xs")} text-faint`}>{t("message.turnUndone")}</Text>
      </If>
      <TurnDeliveriesBar turn={props.turn} finalReply={props.finalReply} />
      <View class="-ml-1.5 h-7 flex-row items-center gap-1.5">
        {/* A guest's reply: the next message goes to it too, straight, not through the conversation's
            model. Shown without hovering: it is how the user goes on with that model. */}
        <If when={props.turn.guest}>
          {(guest) => (
            <BaseButton
              accessibilityLabel={t("message.followUpGuest")}
              onPress={() => followUpWith(props.turn.threadId, guest().model)}
              class={`h-7 flex-row items-center gap-1 ${RADIUS.md} px-1.5 hover:bg-accent`}
            >
              <Icon name="reply" size={12} class="text-muted-foreground" />
              <Text class={`${uiText("xs")} text-muted-foreground`}>{t("message.followUpGuest")}</Text>
            </BaseButton>
          )}
        </If>
        <View
          class={`h-7 flex-row items-center gap-1.5 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
          focusWithinStyle={{ opacity: 1 }}
        >
          <If when={props.reply}>
            {(text) => <MessageButton icon="copy" label={t("message.copy")} onPress={() => copyText(text())} />}
          </If>
          <If
            when={inSideChat(props.turn.threadId)}
            else={
              <MessageButton
                icon="branch"
                label={t("message.forkFromHere")}
                onPress={() => openFork(props.turn.threadId, props.turn.id)}
              />
            }
          >
            <If when={props.reply?.trim() ? props.reply : null}>
              {(text) => (
                <MessageButton
                  icon="bringBack"
                  label={(() => {
                    const info = sideTargetFor(props.turn.threadId);
                    return info.isMain ? t("side.bringBack") : t("side.bringBackToTarget", { target: info.label });
                  })()}
                  tooltip={(() => {
                    const info = sideTargetFor(props.turn.threadId);
                    return info.unavailableReason === "archived"
                      ? t("side.bringBackTargetArchived", { target: info.label })
                      : undefined;
                  })()}
                  disabled={!sideTargetFor(props.turn.threadId).canSend}
                  onPress={() => {
                    const info = sideTargetFor(props.turn.threadId);
                    if (info.canSend && info.ownerId !== null) {
                      void bringBackToMain(props.turn.threadId, text(), info.ownerId);
                    }
                  }}
                />
              )}
            </If>
          </If>
          <If when={!inSideChat(props.turn.threadId) ? after() : null}>
            {(next) => (
              <MessageButton
                icon="back"
                label={t("message.rollbackToHere")}
                onPress={() => void openRollback(props.turn.threadId, next().id)}
              />
            )}
          </If>
          {/* The tokens it used are the overview's (the context section), not every reply's. */}
          <If when={props.turn.completedAt}>{(at) => <Ago at={at()} />}</If>
        </View>
      </View>
    </View>
  );
}

/** When something happened, as the lists say it ("3 分钟前"); the date and time on hover and for screen readers. */
function Ago(props: { at: number }) {
  const now = useRelativeTimeNow();
  return (
    <Text
      accessibilityLabel={exactTime(props.at, now())}
      tooltip={<TooltipText text={exactTime(props.at, now())} />}
      class={`px-1 ${uiText("xs")} text-faint`}
    >
      {relativeTime(props.at, now())}
    </Text>
  );
}

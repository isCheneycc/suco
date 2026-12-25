import { displayReferences, threadReference, MESSAGE_REFERENCES_MAX, speedKey } from "@suco/protocol/client";
import { rememberSpeed } from "./SpeedControl.tsx";
// The composer: Enter sends, Shift+Enter breaks the line, Enter while an input method composes
// does nothing. While a turn runs, a message queues behind it (the Host keeps the queue); the queue shows
// above the box with edit, delete and "send now". Esc stops the turn; a stop the provider does not confirm shows a
// notice with "force stop". Also includes the `/` `@` menus, history and resources.
import { cleanup, Clipboard, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  AlertDialog,
  Button as BaseButton,
  command,
  createRichEditor,
  defineExtension,
  first,
  focus as focusAt,
  Input,
  insertText,
  liftListItem,
  markdown,
  RichEditor,
  RichEditorPlugin,
  type RichEditorSession,
  type RichNodeJSON,
  type RichSchema,
  type RichSliceJSON,
  setNodeSelection,
  setTextSelection,
  splitListItem,
  StarterKit,
  starterSchema,
} from "nsh/base";
import {
  ATTACHMENT_MAX_BYTES,
  type ComposerStash,
  type Item,
  MESSAGE_MAX_ATTACHMENTS,
  MESSAGE_MAX_LENGTH,
  MESSAGE_SKILLS_MAX,
  type MessageSkillMention,
  modelMention,
  type ModelSelection,
  type PermissionMode,
  type ProviderId,
  type QueueEntry,
  shownText,
  parseGoalCommand,
  type Thread,
  validateMessageSkillMentions,
} from "@suco/protocol/client";
import { hasOrdinaryQueuedMessages, isQuestionReplyEntry, orderedEntries } from "../../stores/conversation.ts";
import { conversations, conversationEpoch } from "../../stores/conversations.ts";
import { canNameModels, type InsertInComposerOptions, registerComposerPort } from "../../stores/composerPort.ts";
import { effectiveSlotIdleMs, registerManagedCache } from "../../stores/memoryGovernor.ts";
import {
  hasHiddenBusyMainSlot,
  MAIN_EDITOR_SLOTS,
  MAIN_SLOT_IDLE_MS,
  mainLists,
  nextMainSlotExpiryAt,
  type MainLists,
} from "../../stores/threadSwitch.ts";
import {
  HIDDEN_SESSION_RECHECK_MS,
  isSessionBusy,
  notifySessionBusyChanged,
  onSessionBusyChange,
  registerSessionBusyGuard,
} from "../../stores/sessionLifecycle.ts";
import { conversationId } from "../../stores/workbench.ts";
import { workbenchOf } from "../../stores/workbenchState.ts";
import {
  Button,
  Icon,
  IconButton,
  PanelRow,
  PopupPanel,
  ProviderIcon,
  RADIUS,
  SURFACE,
  TooltipText,
} from "../../components/index.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deviceCache, liveSessions, orchestration, providers } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import {
  clearContext,
  endGoal,
  interruptTurn,
  interruptTurnOnly,
  type Outcome,
  readGoal,
  refreshProvider,
  takeQueued,
  searchFiles,
  sendMessage,
  setModel,
  setPermissionMode,
  startConversation,
} from "./actions.ts";
import {
  addBytes,
  addLocalFile,
  addPastedText,
  appendAttachmentsExact,
  attachmentSlotCount,
  ComposerImages,
  AttachmentBar,
  attachmentsOf,
  clearAttachments,
  clearSentAttachments,
  mergeAttachmentsExact,
  moveSentAttachments,
  onAttachmentMutation,
  pasteBecomesAttachment,
  pickAttachments,
  readyAttachments,
  replaceAttachments,
  reserveAttachments,
  restoreAttachments,
  tooLarge,
} from "./ComposerAttachments.tsx";
import { attachMenus, MenuTriggers, tagClipboard, TagExtension } from "./ComposerMenu.tsx";
import {
  browseHistory,
  type ComposerTag,
  countSkillTags,
  type DocNode,
  type DocSlice,
  filterEntries,
  firstUnrecoveredRecalledSkill,
  formattedDoc,
  hasSkillTags,
  hasTags,
  hasVisibleContent,
  holes,
  consumeWorktreeCommand,
  type MarkdownCodec,
  MENU_LIMIT,
  type MenuEntry,
  messageHoles,
  messageText,
  modelEntries,
  modelTagTexts,
  oneTurnModel,
  sendableText,
  serializeMessage,
  skillEntries,
  sliceSkillMentions,
  sourceDoc,
  type SucoAction,
  sucoEntries,
  tagNode,
  threadTags,
  turnOverrideFor,
} from "../../stores/composerText.ts";
import {
  appendComposerDoc,
  type ComposerDoc,
  inView,
  isComposerDoc,
  prepareDocForPop,
  prepareDocForStash,
  textInView,
} from "../../stores/composerDoc.ts";
import { buildStashSource, canPopStashAttachments, shouldWarnCrossWorkspaceFiles } from "../../stores/composerStash.ts";
import { popComposerStash, saveComposerStash } from "./stashActions.ts";
import { inlineSkillPaste, plainTagFallback } from "./composerClipboard.ts";
import { type MessageSegment, pastedSegments, withoutProvider } from "../../stores/mentions.ts";
import {
  type DraftResolutionItem,
  extractDraftSkillQueries,
  reconcileDraftSkills,
  removeSkillTags,
  replaceSkillTag,
  resolveEffectiveTurnTarget,
  skillSessionTarget,
  type SkillDraftIssue,
} from "./skillDraft.ts";
import { sentDoc } from "../../stores/sentDocs.ts";
import { effectiveModelProviders, isProviderRejectedByLive, resolveHomeModel } from "../../stores/providerCache.ts";
import {
  enabledProviders,
  providerCapabilities,
  providerDirectGoalClear,
  providerDisplayName,
  providerPermissionOverride,
} from "../../stores/providerMeta.ts";
import {
  commandTargetFor,
  ensureWorkspaceCommands,
  getCommandCatalog,
  getCommandCatalogRevision,
} from "../../stores/workspaceCommands.ts";
import { visibleModelsForProvider } from "../../stores/hiddenModels.ts";
import {
  composerSource,
  conversationWidthClass,
  favoriteModels,
  hiddenModels,
  mainView,
  openHome,
} from "../../stores/ui.ts";
import { quotaOpen } from "../quota/QuotaButton.tsx";
import { togglePalette } from "../palette/actions.ts";
import { homeIsolationOf, setHomeIsolation, useComposerBranch, WorkspaceContext } from "./WorkspaceContext.tsx";
import { homeProjectId } from "../projects/actions.ts";
import { openFork } from "./rewindActions.ts";
import { openSettings } from "../settings/actions.ts";
import { toggleRightPanel } from "../../layouts/panels.ts";
import {
  bulletFont,
  codeFont,
  codeText,
  composerListMarker,
  composerOrderedListLayout,
  composerText,
  readingFont,
  uiText,
} from "../../platform/fonts.ts";
import type { StoredDraft, StoredDraftDoc } from "../../stores/drafts.ts";
import { draftStore, flushDrafts, threadDraftKey } from "../../platform/drafts.ts";
import {
  activeHomeDraft,
  activeHomeDraftId,
  beginHomeDraftSend,
  finishSentHomeDraft,
  getHomeDraft,
  homeComposerKey,
  homeDraftIdForComposerKey,
  registerHomeDraftRuntime,
  settleHomeDraftSend,
  touchHomeDraftAttachments,
  updateHomeDraftDoc,
  updateHomeDraftMode,
  updateHomeDraftModel,
} from "../../platform/homeDrafts.ts";
import { reconcileHomeModel } from "../../stores/homeDrafts.ts";
import { providerCache } from "../../platform/providerCache.ts";
import { memoryPressure } from "../../platform/memoryMonitor.ts";
import { modalOpen } from "../../platform/modals.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { bindShortcuts, composerFocusRequest, recordingShortcut, shortcuts } from "../../platform/shortcuts.ts";
import { ComposerSend, createDraftRevision } from "../../stores/composerSend.ts";
import {
  createPromoteTransferDeduper,
  mergeDraftDocs,
  parseSideCommandParts,
  planComposerDraftTransfer,
  resolvePromoteDraftConflictAction,
} from "../../stores/sideChat.ts";
import { openSideChat } from "../side/sideChat.ts";
import {
  currentPane,
  dispatchPaneKey,
  type Pane,
  paneFindOpen,
  registerPaneComposer,
  scrollPaneToEnd,
} from "./panes.ts";
import { ComposerDock } from "./dock/ComposerDock.tsx";
import { blockingPromptComposerHint, hasBlockingPromptForThread } from "./dock/PromptDockHost.tsx";
import {
  type ModelMenuRequest,
  modelLabelParts,
  ModelPicker,
  ModelPickerSkeleton,
  nextPermissionMode,
  PermissionPicker,
  withPreferredSpeed,
  withModel,
  withSpeed,
} from "./Pickers.tsx";
import { t } from "../../platform/i18n.ts";

/** The permission key the editor's own plugin takes (with its input method guard), as the binding writes it. */
const PERMISSION_EDITOR_KEY = "shift+tab";

/** The send / stop button: its fill fades to the other in 150 ms, and a pointer press shrinks it a little. */
const ACTION_MOTION = "transition duration-150 ease-out-strong motion-safe:active:scale-[0.97]";
/** Its two marks (send, stop) crossfade in place, the one going shrinking as it fades. */
const ACTION_MARK = "transition duration-150 ease-out-strong";
const ACTION_MARK_HIDDEN = "opacity-0 motion-safe:scale-50";

interface EditorKeys {
  send: () => void;
  /** ⌘Enter (⌘⇧Enter when ⌘Enter is the send key): while a turn runs, steers it. */
  modSend: (shift: boolean) => void;
  escape: () => void;
  cycleMode: () => void;
  /** ↑ / ↓ while the history is offered (an empty composer, or one showing a message from it). */
  browse: (key: "up" | "down") => void;
  /** Tab / → while a reply suggestion shows. */
  accept: () => void;
  /** Pasted text long enough to go as a text file. */
  pasteAsFile: (text: string) => void;
  /** Pasted content Suco copied from a sent message, with its models back as tags; `null` for any other. */
  /** `"text"` when it is marked as such but the marks do not hold: the text alone goes in. */
  pastedMentions: (text: string, html: string) => DocNode[] | "text" | null;
}

/**
 * What the formatting composer formats: Markdown as it is typed or pasted, written back as Markdown when
 * sent (`messageText`). Left out: what Markdown cannot say (underline, alignment) and images (resources are for those).
 */
const FORMATTED = {
  underline: false,
  image: false,
  textAlign: false,
  typography: false,
  trailingNode: false,
};
/** The source composer formats nothing: Markdown stays the text typed. */
const SOURCE = {
  ...FORMATTED,
  bold: false,
  italic: false,
  code: false,
  strike: false,
  link: false,
  heading: false,
  blockquote: false,
  bulletList: false,
  orderedList: false,
  listItem: false,
  taskList: false,
  taskItem: false,
  codeBlock: false,
  horizontalRule: false,
};

/**
 * Shift+Enter (Enter, when it sends) starts a new line as the block the caret is in: the list's next item (out of the
 * list from an empty one), a line of code, else a new paragraph, where Markdown typed at its start applies.
 */
const formattedLines = defineExtension({
  name: "composerLines",
  priority: 200,
  addKeyboardShortcuts: () => ({
    "Shift-Enter": first([
      splitListItem("listItem"),
      splitListItem("taskItem"),
      liftListItem("listItem"),
      liftListItem("taskItem"),
      command("newlineInCode"),
      command("liftEmptyBlock"),
      command("splitBlock"),
    ]),
  }),
});
/** In the source composer a line is a paragraph, as a source line of Markdown is. */
const sourceLines = defineExtension({
  name: "composerLines",
  priority: 200,
  addKeyboardShortcuts: () => ({ "Shift-Enter": command("splitBlock") }),
});
/** Pasted text that looks like Markdown comes in formatted (typed Markdown is the starter kit's rules). */
const markdownPaste = defineExtension({
  name: "composerMarkdownPaste",
  addProseMirrorPlugins: () => [markdown({ blockRules: false, inlineRules: false, copyAsMarkdown: false })],
});

/**
 * The editor's look: formatted Markdown drawn as the reply's (`Message.tsx`), smaller to fit the box: list numbers
 * of one width, code in the code font.
 */
const editorCell = { gridColumn: 1, gridRow: 1 };
const editorTypography = () => `${composerText()} tabular-nums ${readingFont()}`;
const editorClasses = () => {
  const marker = composerListMarker();
  return {
    content: "px-1 py-1",
    placeholder: "text-faint",
    bulletMarker: `${marker} ${bulletFont()} text-muted-foreground`,
    orderedMarker: `${marker} ${readingFont()} text-muted-foreground`,
    nodes: {
      bulletList: "pl-4",
      orderedList: `pl-[${composerOrderedListLayout().indent}px]`,
      taskList: "pl-1",
      blockquote: "border-l-2 border-border pl-3",
      codeBlock: `my-1 ${RADIUS.lg} border border-border bg-muted px-3 py-2 ${codeFont()} ${codeText()}`,
      "heading[level=1]": "text-xl font-semibold",
      "heading[level=2]": "text-lg font-semibold",
      "heading[level=3]": "text-base font-semibold",
      horizontalRule: "my-2 h-px bg-border",
    },
    marks: {
      bold: "font-semibold",
      italic: "italic",
      strike: "line-through",
      code: `rounded-sm bg-secondary px-[5px] ${codeFont()} ${codeText()}`,
      link: "underline",
    },
  };
};

let starter: RichSchema | null = null;

/**
 * NSH's Markdown for `editor`'s documents: written with the starter schema (the formatting composer's nodes are
 * among its), read by the editor itself (what it cannot hold goes as its parser sees fit; `paragraphsFromLines`
 * keeps that to text).
 */
function markdownCodec(editor: RichEditorSession): MarkdownCodec {
  return {
    serialize: (doc) => (starter ??= starterSchema()).serialize(doc as RichNodeJSON, "markdown"),
    parse: (text) => {
      editor.setContent(text, "markdown");
      return editor.getJSON() as DocNode;
    },
  };
}

/**
 * NSH's Markdown read apart from any editor (a paste going in at the caret): the starter schema's nodes, which the
 * formatting composer holds; one it does not makes the paste go in as text.
 */
const pasteCodec: MarkdownCodec = {
  serialize: (doc) => (starter ??= starterSchema()).serialize(doc as RichNodeJSON, "markdown"),
  parse: (text) => (starter ??= starterSchema()).parseMarkdown(text) as DocNode,
};

/** The editor and the key plugins whose `capturing` the composer turns on and off. */
function prepareEditor(source: boolean) {
  // An unmounted editor receives no input. Bind its keys exactly once, before mounting.
  let on: EditorKeys;
  // The send key: Enter, or ⌘Enter with Enter left to the editor (a new line). ⌘Enter always sends.
  const send = new RichEditorPlugin("send").captureKeys(["Enter"], () => {
    if (editor.composing) return; // the input method's Enter commits its text
    on.send();
  });
  send.capturing = true;
  const modSend = new RichEditorPlugin("modSend").captureKeys(["Mod-Enter", "Mod-Shift-Enter"], (key) => {
    if (!editor.composing) on.modSend(key === "Mod-Shift-Enter");
  });
  modSend.capturing = true;
  // The editor keeps keys it has focus for: Esc stops the turn from here too (the window's binding covers the rest).
  const escape = new RichEditorPlugin("stop").captureKeys(["Escape"], () => {
    if (!editor.composing) on.escape();
  });
  escape.capturing = true;
  // ⇧Tab while it is the permission key (settings may set another, or none: the composer follows).
  const cycle = new RichEditorPlugin("cycleMode").captureKeys(["Shift-Tab"], () => {
    if (!editor.composing) on.cycleMode();
  });
  const history = new RichEditorPlugin("history").captureKeys(["ArrowUp", "ArrowDown"], (key) => {
    if (!editor.composing) on.browse(key === "ArrowUp" ? "up" : "down");
  });
  const accept = new RichEditorPlugin("acceptSuggestion").captureKeys(["Tab", "ArrowRight"], () => {
    if (!editor.composing) on.accept();
  });
  const sanitizePaste = new RichEditorPlugin("sanitizePaste").transformPasted(
    (slice) => tagClipboard.restore(slice as DocSlice) as RichSliceJSON,
  );
  const paste = new RichEditorPlugin("bigPaste").handlePaste((slice, clipboard) => {
    if (pasteBecomesAttachment(clipboard.text)) {
      on.pasteAsFile(clipboard.text);
      return true;
    }
    const plain = plainTagFallback(slice as DocSlice, clipboard);
    if (plain !== null) {
      editor.pasteText(plain);
      return true;
    }
    const nodes = on.pastedMentions(clipboard.text, clipboard.html);
    if (nodes === null) {
      const inline = inlineSkillPaste(slice as DocSlice);
      return inline !== null && editor.insertContent(inline);
    }
    // Marks that do not hold, or tags that did not fit there: the clipboard's text alone, not its HTML.
    if (nodes === "text" || !editor.insertContent(nodes)) editor.pasteText(clipboard.text);
    return true;
  });
  // ⌘⇧V pastes the text as it is, however long.
  const pastePlain = new RichEditorPlugin("pastePlain").captureKeys(["Mod-Shift-v"], () => {
    Clipboard.readText().then(
      (text) => {
        if (text) editor.run(insertText(text));
      },
      () => {},
    );
  });
  pastePlain.capturing = true;
  const keys = defineExtension({
    name: "composerKeys",
    priority: 900,
    addProseMirrorPlugins: () => [send, modSend, escape, cycle, history, accept, sanitizePaste, paste, pastePlain],
  });
  const editor = createRichEditor({
    extensions: [
      StarterKit.configure(source ? SOURCE : FORMATTED),
      source ? sourceLines : formattedLines,
      ...(source ? [] : [markdownPaste]),
      TagExtension,
      MenuTriggers,
      keys,
    ],
  });
  return (handlers: EditorKeys) => {
    on = handlers;
    return { editor, history, accept, send, cycle, codec: markdownCodec(editor) };
  };
}

/**
 * Restored pieces as the editor's content: models as tags, lines as paragraphs; for the formatting composer
 * (`codec`), the text read as the Markdown it is.
 */
function mentionNodes(segments: readonly MessageSegment[], codec: MarkdownCodec | null): DocNode[] {
  const lines: DocNode[][] = [[]];
  for (const s of segments) {
    if (s.kind === "model") {
      const name = providerDisplayName(s.provider, providers());
      const tag = {
        kind: "model" as const,
        text: `@${s.label}${modelMention(s.provider, s.model, s.mode ?? null)}`,
        label: withoutProvider(s.label, name),
        detail: name,
        // Pasted, not picked here: its lock never sends the message straight to the model by itself.
        restored: true,
      };
      lines.at(-1)!.push(tagClipboard.bind(tagNode(tag)));
      continue;
    }
    s.text.split("\n").forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part !== "") lines.at(-1)!.push({ type: "text", text: part });
    });
  }
  const paragraphs = lines.map((content) => ({ type: "paragraph", content }));
  if (codec) {
    const blocks = formattedDoc(holes({ type: "doc", content: paragraphs }), codec).content ?? [];
    return blocks.length === 1 && blocks[0]!.type === "paragraph" ? (blocks[0]!.content ?? []) : blocks;
  }
  return lines.length === 1 ? lines[0]! : paragraphs;
}

/** Thread composers are keyed by `threadId` (`string`); Home drafts by per-draft `symbol` (`homeComposerKey`). */
type ComposerKey = string | symbol;
const activeHomeComposerKey = () => homeComposerKey(untracked(activeHomeDraftId));

/**
 * The message ↑ brought back while the draft is still unchanged (`Recalled`); session-local only.
 * The draft document itself lives in `draftStore` (persisted across quits in `suco.drafts`, `schemaVersion: 1`).
 */
const recalledDrafts = new Map<ComposerKey, Recalled>();
/** The editor showing each conversation's draft, while one does, and the message it says now. */
const editors = new Map<
  ComposerKey,
  {
    editor: RichEditorSession;
    visible: () => boolean;
    syncStored: () => void;
    captureEdit: () => void;
    recordEdit: () => void;
    saveDraft: () => void;
    applyDraft: (entry: StoredDraft, force?: boolean) => void;
    clearDraft: () => void;
  }
>();

const dedupePromoteTransfer = createPromoteTransferDeduper();

/** Side-chat IDs whose promote draft conflict was dismissed without choosing (protected from `pruneDrafts`, R2-1). */
export function pendingPromoteConflictIds(): ReadonlySet<string> {
  return dedupePromoteTransfer.pendingSourceIds();
}

/**
 * Safely and atomically migrates unsent text draft and pending attachments from `fromThreadId` to `toThreadId`
 * when a side chat is promoted to a child session (R1-5, R1-6, R2-1). Idempotent across real-time `thread.sidePromoted`
 * events, RPC completion, and snapshot recovery; never mixes, truncates, or drops source drafts on dismiss.
 */
export function transferComposerDraft(fromThreadId: string, toThreadId: string): Promise<void> {
  if (fromThreadId === toThreadId) return Promise.resolve();
  return dedupePromoteTransfer(fromThreadId, toThreadId, async () => {
    const fromKey = threadDraftKey(fromThreadId);
    const toKey = threadDraftKey(toThreadId);
    editors.get(fromThreadId)?.saveDraft();
    editors.get(toThreadId)?.saveDraft();

    const fromDraft = draftStore.get(fromKey);
    const toDraft = draftStore.get(toKey);
    const fromAttachments = attachmentsOf(fromThreadId);
    const toAttachments = attachmentsOf(toThreadId);
    const plan = planComposerDraftTransfer({
      fromHasText: fromDraft !== undefined,
      fromAttachmentCount: fromAttachments.length,
      toHasText: toDraft !== undefined,
      toAttachmentCount: toAttachments.length,
      maxAttachments: MESSAGE_MAX_ATTACHMENTS,
    });

    if (plan.kind === "noop") {
      recalledDrafts.delete(fromThreadId);
      return "settled";
    }

    if (plan.kind === "move") {
      if (fromDraft) await draftStore.move(fromKey, toKey, { overwrite: false });
      if (fromAttachments.length > 0) replaceAttachments(fromThreadId, toThreadId);
      recalledDrafts.delete(fromThreadId);
      const migrated = draftStore.get(toKey);
      if (migrated) editors.get(toThreadId)?.applyDraft(migrated, false);
      return "settled";
    }

    // Conflict: target already has text or attachments. Never overwrite, mix, or truncate without user choice.
    const actions: { id: string; label: string; role?: "cancel" }[] = [
      { id: "keep_new", label: t("side.promoteDraftConflictKeepNew"), role: "cancel" },
      { id: "use_side", label: t("side.promoteDraftConflictUseSide") },
    ];
    if (plan.canMerge) {
      actions.push({ id: "merge", label: t("side.promoteDraftConflictMerge") });
    }
    const { action } = await AlertDialog.show({
      title: t("side.promoteDraftConflictTitle"),
      description: t("side.promoteDraftConflictDesc"),
      actions,
      closeOnEscape: true,
    });
    const resolution = resolvePromoteDraftConflictAction(action, plan.canMerge);

    if (resolution === "defer") {
      // Dismissed without choosing (e.g. Escape): keep both drafts & attachments intact and defer for retry (R2-1).
      return "deferred";
    }

    if (resolution === "use_side") {
      if (fromDraft) {
        await draftStore.move(fromKey, toKey, { overwrite: true });
      } else {
        await draftStore.delete(toKey, { immediate: true });
      }
      replaceAttachments(fromThreadId, toThreadId);
      recalledDrafts.delete(fromThreadId);
      const migrated = draftStore.get(toKey);
      if (migrated) editors.get(toThreadId)?.applyDraft(migrated, true);
      else editors.get(toThreadId)?.clearDraft();
      return "settled";
    }

    if (resolution === "merge") {
      if (fromDraft && toDraft) {
        const merged = mergeDraftDocs(toDraft, fromDraft);
        await draftStore.set(toKey, merged.doc, merged.text, { immediate: true });
        await draftStore.delete(fromKey, { immediate: true });
      } else if (fromDraft) {
        await draftStore.move(fromKey, toKey, { overwrite: true });
      }
      mergeAttachmentsExact(fromThreadId, toThreadId);
      recalledDrafts.delete(fromThreadId);
      const mergedDraft = draftStore.get(toKey);
      if (mergedDraft) editors.get(toThreadId)?.applyDraft(mergedDraft, true);
      return "settled";
    }

    // Explicit "keep_new": preserve target text & attachments untouched, discard promoted side draft cleanly.
    await draftStore.delete(fromKey, { immediate: true });
    clearAttachments(fromThreadId);
    recalledDrafts.delete(fromThreadId);
    return "settled";
  });
}
/**
 * Conversations with a send under way. Kept here rather than in a composer: the home page's first send moves on
 * to the new conversation's composer, which must not send the same draft again meanwhile.
 */
const pendingSends = signal<ReadonlyMap<ComposerKey, ComposerSend>>(new Map());

// Keep only the latest dismissed turn per thread, including while its editor is unmounted.
const dismissedSuggestions = signal<ReadonlyMap<string, string>>(new Map());

function dismissSuggestion(threadId: string, turnId: string) {
  const current = untracked(dismissedSuggestions);
  if (current.get(threadId) !== turnId) dismissedSuggestions.set(new Map(current).set(threadId, turnId));
}

/**
 * The model each conversation's next message goes to instead of its own ("本轮 → X"), until it is sent
 * or cancelled: kept while the user looks elsewhere, not across launches. Each setting is a record of its own, so a
 * send takes away only the one it went with, never one set again meanwhile (even to the same model).
 */
interface TurnOverride {
  model: ModelSelection;
}
const turnOverrides = signal<ReadonlyMap<string, TurnOverride>>(new Map());

function setTurnOverride(threadId: string, model: ModelSelection | null) {
  const next = new Map(turnOverrides());
  if (model) next.set(threadId, { model });
  else next.delete(threadId);
  turnOverrides.set(next);
}

/** Takes away `record` when it is still what `threadId` has set (a send of it went through). */
function consumeTurnOverride(threadId: string, record: TurnOverride | null) {
  if (record && turnOverrides().get(threadId) === record) setTurnOverride(threadId, null);
}

/** The model set for `thread`'s next message alone, when it is another than the conversation's own. */
const turnOverrideOf = (thread: Thread): ModelSelection | null =>
  turnOverrideFor(thread.model, turnOverrides().get(thread.id)?.model ?? null);

/** What the catalog says of a model, when it lists it. */
const catalogEntry = (provider: ProviderId, model: string) =>
  effectiveModelProviders(providers(), providerCache(), orchestration().settings.disabledProviders)
    .find((p) => p.provider === provider)
    ?.models?.find((m) => m.id === model) ??
  providers()
    ?.find((p) => p.provider === provider)
    ?.models?.find((m) => m.id === model);

/** The providers whose visible (non-hidden) models the `@` list, ⌘K "交给模型", and `/model` menu offer. */
export const mentionableProviders = () =>
  effectiveModelProviders(providers(), providerCache(), orchestration().settings.disabledProviders)
    .filter((p) => p.status.state === "ready" && (p.models?.length ?? 0) > 0)
    .map((p) => ({
      provider: p.provider,
      name: providerDisplayName(p.provider, [p]),
      models: visibleModelsForProvider(p.models, p.provider, hiddenModels()),
    }))
    .filter((p) => p.models.length > 0);

/** Naming a model is for delegating: not at the nesting limit, nor in a side chat (it delegates nothing). */
export { canNameModels };

/**
 * ⌘K "交给模型": the model's tag (an `@` list entry's, `modelEntries`) where the caret is in the composer of
 * `threadId` (`null`: the home page's), which takes the focus. `false` when that composer is not shown.
 */
export function insertModelTag(threadId: string | null, tag: ComposerTag): boolean {
  const shown = editors.get(threadId ?? activeHomeComposerKey());
  if (!shown || !untracked(shown.visible)) return false;
  shown.editor.focus();
  const inserted = shown.editor.insertContent([tagClipboard.bind(tagNode(tag)), { type: "text", text: " " }]);
  if (inserted) shown.recordEdit();
  return inserted;
}

/** Gives the composer of `threadId` (`null`: the home page's) the focus, when it is shown. */
export function focusComposer(threadId: string | null): void {
  const shown = editors.get(threadId ?? activeHomeComposerKey());
  if (shown && untracked(shown.visible)) shown.editor.focus();
}

registerHomeDraftRuntime({
  captureEditor: (draftId) => editors.get(homeComposerKey(draftId))?.captureEdit(),
  focusHomeEditor: () => focusComposer(null),
  isSending: (draftId) => untracked(pendingSends).has(homeComposerKey(draftId)),
  hasAttachments: (draftId) => attachmentsOf(homeComposerKey(draftId)).length > 0,
  clearAttachments: (draftId) => clearAttachments(homeComposerKey(draftId)),
});

onAttachmentMutation((key) => {
  const draftId = homeDraftIdForComposerKey(key);
  if (draftId) touchHomeDraftAttachments(draftId);
});

/**
 * "追问它" under a guest's reply: its model answers the conversation's next message too, and the
 * composer takes the focus.
 */
export function followUpWith(threadId: string, model: ModelSelection): void {
  setTurnOverride(threadId, model);
  const shown = editors.get(threadId);
  if (shown && untracked(shown.visible)) shown.editor.focus();
}

/** In-flight submit preparation (e.g. skill resolution before `startSend`) and stash RPCs, keyed by thread/home key so ownership survives slot unmounts. */
const preparingSends = new Map<ComposerKey, ComposerSend>();
const activeStashGuards = new Map<ComposerKey, ComposerSend>();

function flushDeferredInsert(key: ComposerKey, token: ComposerSend) {
  const deferred = token.drainDeferredInserts();
  if (!deferred || typeof key !== "string") return;
  const thread = untracked(orchestration).threads.get(key);
  if (!thread || thread.archivedAt !== null) return;
  insertInComposer(key, deferred, { focus: false });
}

function startPrepare(key: ComposerKey, rev: number | null) {
  const token = new ComposerSend(rev);
  preparingSends.set(key, token);
  notifySessionBusyChanged();
  return token;
}

function finishPrepare(key: ComposerKey, token: ComposerSend) {
  if (preparingSends.get(key) !== token) return;
  preparingSends.delete(key);
  notifySessionBusyChanged();
  flushDeferredInsert(key, token);
}

function startStashGuard(key: ComposerKey, rev: number | null) {
  const token = new ComposerSend(rev);
  activeStashGuards.set(key, token);
  notifySessionBusyChanged();
  return token;
}

function finishStashGuard(key: ComposerKey, token: ComposerSend) {
  if (activeStashGuards.get(key) !== token) return;
  activeStashGuards.delete(key);
  notifySessionBusyChanged();
}

function startSend(key: ComposerKey, rev: number | null) {
  const token = new ComposerSend(rev);
  pendingSends.set(new Map(untracked(pendingSends)).set(key, token));
  notifySessionBusyChanged();
  return token;
}

function finishSend(key: ComposerKey, token: ComposerSend) {
  const pending = untracked(pendingSends);
  if (pending.get(key) !== token) return;
  const next = new Map(pending);
  next.delete(key);
  pendingSends.set(next);
  notifySessionBusyChanged();
  flushDeferredInsert(key, token);
}

function clearSent(key: string, token: ComposerSend) {
  const storageKey = threadDraftKey(key);
  if (untracked(pendingSends).get(key) !== token) return;
  const shown = editors.get(key);
  shown?.captureEdit();
  const current = draftStore.get(storageKey);
  if (!token.canClear(current?.rev ?? null)) return;
  if (current) void draftStore.delete(storageKey, { immediate: true, expectedRev: current.rev });
  recalledDrafts.delete(key);
  if (shown) {
    shown.editor.setContent("");
    shown.syncStored();
  }
}

const resolvedHomeModel = (homeChoice: ModelSelection | null) => {
  const settings = orchestration().settings;
  const initial = resolveHomeModel({
    homeChoice,
    settingsDefault: settings.defaultModel,
    live: providers(),
    cache: providerCache(),
    disabledProviders: settings.disabledProviders,
    hiddenModels: hiddenModels(),
  });
  // Drafts from before per-model preferences retain their prior selection.
  if (
    initial &&
    initial === homeChoice &&
    !Object.hasOwn(settings.speedPreferences, speedKey(initial.provider, initial.model))
  )
    return initial;
  return withPreferredSpeed(initial);
};

/** Whether provider detection or model discovery is still in flight while no model can be chosen yet. */
const modelCatalogLoading = () => {
  const live = providers();
  if (live === null) return true;
  const enabled = enabledProviders(live, orchestration().settings.disabledProviders);
  return enabled.some(
    (p) =>
      p.status.state === "checking" || (p.status.state === "ready" && p.models === null && p.discoveryError === null),
  );
};

/**
 * `thread`: the conversation it sends to; `null` on the home page, where the first message creates the thread
 * with the model and mode chosen here. One composer per conversation (the caller keys it by thread id): its
 * editor and draft are that conversation's.
 */
/** A message the user sent in this conversation, for ↑ / ↓. */
interface SentBefore {
  id: string;
  text: string;
  references: readonly string[];
  skills?: readonly MessageSkillMention[];
  originProvider?: ProviderId;
  /** The model it went to for one turn, when the user sent it to another one. */
  sentTo: ModelSelection | null;
}

/**
 * Where ↑ / ↓ have got to in the messages sent before, the message brought back and the document it showed as
 * (stringified): any change to the document, even one that says the same text, ends it.
 */
interface Recalled {
  position: number;
  message: SentBefore;
  doc: string;
}

/**
 * A queued message as the composer showing `source` holds it: as it was written when remembered, else from its text
 * with the models and conversations it picked as tags again, so that sent unchanged it says what it said.
 */
function queuedDoc(entry: QueueEntry, source: boolean, codec: MarkdownCodec): DocNode {
  const remembered = sentDoc(entry.id, entry.text, displayReferences(entry), entry.skills);
  if (isComposerDoc(remembered)) return inView(remembered, source, codec);
  const from = messageHoles(
    entry.text,
    displayReferences(entry),
    (p) => providerDisplayName(p, providers()),
    (id) => orchestration().threads.get(id)?.title,
    entry.skills,
  );
  return source ? sourceDoc(from) : formattedDoc(from, codec);
}

/** The composer of each conversation shown now, for "edit" on its queued messages (`editQueuedInComposer`). */
const queueTakers = new Map<string, (entry: QueueEntry) => void>();
/** The composer of each conversation shown now, for Markdown put in from elsewhere (`insertInComposer`). */
const textTakers = new Map<string, (text: string, options?: InsertInComposerOptions) => void>();

/**
 * Markdown text (diff notes or recovered question drafts) after what is typed in the composer of `threadId`,
 * focusing at the end unless `options.focus === false`; into the conversation's draft when its composer is not shown.
 * Nothing is sent.
 */
export function insertInComposer(threadId: string, text: string, options?: InsertInComposerOptions): void {
  if (options?.deferWhileSubmitting) {
    const activeSubmit = preparingSends.get(threadId) ?? untracked(pendingSends).get(threadId);
    if (activeSubmit) {
      activeSubmit.deferInsert(text);
      return;
    }
  }
  const take = textTakers.get(threadId);
  if (take) return take(text, options);
  const storageKey = threadDraftKey(threadId);
  const draft = draftStore.get(storageKey);
  const source = draft?.doc.source ?? composerSource();
  const added = textInView(text, source, pasteCodec);
  const json: DocNode = { type: "doc", content: [...(draft?.doc.json.content ?? []), ...(added.content ?? [])] };
  recalledDrafts.delete(threadId);
  void draftStore.set(storageKey, { source, json }, messageText(json, source ? undefined : pasteCodec), {
    immediate: true,
  });
}

/**
 * "Edit" on a queued message: it leaves the queue for its conversation's composer, before what is typed
 * there, its resources too; into the conversation's draft when its composer no longer shows by then. It stays
 * queued when the composer has no room for its resources.
 */
export async function editQueuedInComposer(entry: QueueEntry): Promise<void> {
  if (entry.uiAction || isQuestionReplyEntry(entry)) return;
  const key = entry.threadId;
  const current = deviceCache.capture();
  const release = reserveAttachments(key, entry.resources.length);
  if (!release) return;
  let outcome: Outcome;
  try {
    outcome = await takeQueued(key, entry.id);
  } finally {
    release();
  }
  // Not known to have left (no answer after resending): it comes back all the same, rather than maybe being lost;
  // if it is still queued, it still shows there.
  if (!current() || outcome === "refused") return;
  putBack(entry, entry.guest?.invitedBy === "user" ? entry.guest.model : null);
}

/**
 * A message back in its conversation's composer to be edited, before what is typed there: its resources, its tags,
 * and the model it went to for one turn ("本轮 → X" again); into the conversation's draft when its composer is not
 * shown.
 */
function putBack(entry: QueueEntry, sentTo: ModelSelection | null): void {
  const key = entry.threadId;
  restoreAttachments(key, entry.resources);
  if (sentTo) setTurnOverride(key, sentTo);
  const take = queueTakers.get(key);
  if (take) return take(entry);
  // Read apart from any editor, in the view the draft was left in.
  const storageKey = threadDraftKey(key);
  const draft = draftStore.get(storageKey);
  const source = draft?.doc.source ?? composerSource();
  const queued = queuedDoc(entry, source, pasteCodec);
  const json: DocNode = { type: "doc", content: [...(queued.content ?? []), ...(draft?.doc.json.content ?? [])] };
  recalledDrafts.delete(key);
  void draftStore.set(storageKey, { source, json }, messageText(json, source ? undefined : pasteCodec), {
    immediate: true,
  });
}

/** Puts a rolled-back sent user message back into its thread's composer (used by `applyCommittedEditOnce`). */
export function putBackSentInComposer(
  message: Extract<Item, { kind: "user_message" }>,
  sentTo: ModelSelection | null,
): void {
  putBack(
    {
      id: message.id,
      threadId: message.threadId,
      text: message.text,
      resources: message.resources,
      references: message.references,
      session: message.session,
      ...(message.skills !== undefined ? { skills: message.skills } : {}),
      position: 0,
      steering: false,
      preparing: false,
      pausedAt: null,
      pauseReason: null,
      origin: "user",
      taskId: null,
      generation: null,
      guest: null,
      createdAt: message.createdAt,
    },
    sentTo,
  );
}

/**
 * "编辑并重发": `rollBack` rolls the conversation back to before a sent message, then the message goes back
 * in the composer as a queued one being edited does (`editQueuedInComposer`), to be changed and sent again. Nothing
 * happens when the composer has no room for its resources (said so) or the rollback did not go through.
 */
export async function editSentInComposer(
  message: Extract<Item, { kind: "user_message" }>,
  sentTo: ModelSelection | null,
  rollBack: () => Promise<boolean>,
  restoreOnDone = true,
): Promise<void> {
  const current = deviceCache.capture();
  const release = reserveAttachments(message.threadId, message.resources.length);
  if (!release) return;
  let done: boolean;
  try {
    done = await rollBack();
  } finally {
    release();
  }
  if (!current() || !done || !restoreOnDone) return;
  putBackSentInComposer(message, sentTo);
}

/** "本轮 → X": the model the next message goes to instead of the conversation's, and a way back. */
function TurnModelTag(props: { model: ModelSelection; onCancel: () => void }) {
  const parts = () => modelLabelParts(props.model);
  return (
    <View class="flex-row">
      <View class="min-h-6 flex-row items-center gap-1.5 rounded-full bg-primary/10 pl-2 pr-0.5">
        <ProviderIcon provider={props.model.provider} size={13} />
        <Text class={`${uiText(13)} text-primary`}>
          {t("queued.thisTurnModel", { model: parts().name || props.model.model })}
        </Text>
        <If when={parts().detail}>{(detail) => <Text class={`${uiText(13)} text-primary/60`}>{detail()}</Text>}</If>
        <BaseButton
          accessibilityLabel={t("composer.cancelTurnOverride")}
          tooltip={<TooltipText text={t("composer.cancelTurnOverride")} />}
          onPress={props.onCancel}
          class="group h-5 w-5 items-center justify-center rounded-full hover:bg-primary/15"
        >
          <Icon name="close" size={12} class="text-primary" />
        </BaseButton>
      </View>
    </View>
  );
}

interface ComposerSessionHandle {
  submit: (steer?: boolean) => Promise<void>;
  stash: () => Promise<void>;
  appendStashed: (stash: ComposerStash) => boolean;
  typeAt: () => void;
  focus: () => void;
  blur: () => void;
  empty: () => boolean;
  hasText: () => boolean;
}

const isMainEditorBusy = (threadId: string) =>
  untracked(pendingSends).has(threadId) ||
  preparingSends.has(threadId) ||
  activeStashGuards.has(threadId) ||
  isSessionBusy("main", threadId);

/** `pane`: where it shows (the main view, the home page's, or the side panel); its keys act on its own conversation. */
export function Composer(props: { thread: Thread | null; pane?: Pane }) {
  const pane = untracked(() => props.pane ?? "main");
  const visible = contentVisible();
  cleanup(() => {
    void flushDrafts();
  });

  const homeDraft = () => (props.thread ? null : activeHomeDraft());
  const key = (): ComposerKey => (props.thread ? props.thread.id : homeComposerKey(activeHomeDraftId()));
  const scopeKey = () => (visible() ? (props.thread ? props.thread.id : `home:${activeHomeDraftId()}`) : "__hidden__");
  const activeSession = signal<ComposerSessionHandle | null>(null);
  const empty = () => activeSession()?.empty() ?? true;
  /** Whether the editor holds sendable text or tags (same source of truth as `submit()`). */
  const hasText = () => activeSession()?.hasText() ?? false;
  const editorFocused = signal(false);
  let lastFocusKey = untracked(key);
  effect(() => {
    const next = key();
    if (next !== lastFocusKey) {
      lastFocusKey = next;
      untracked(() => editorFocused.set(false));
    }
  });

  const running = () => (props.thread ? orchestration().activeTurns.has(props.thread.id) : false);
  /** The default model, while its provider is ready; else the first ready provider's default. */
  const selection = () => {
    if (props.thread) return props.thread.model;
    const chosen = reconcileHomeModel(
      homeDraft()?.model ?? null,
      providers(),
      orchestration().settings.disabledProviders,
    );
    return resolvedHomeModel(chosen);
  };
  const mode = (): PermissionMode => {
    if (props.thread) return props.thread.permissionMode;
    const { providerPermissionModes, defaultPermissionMode } = orchestration().settings;
    const provider = selection()?.provider;
    return (
      homeDraft()?.permissionMode ??
      providerPermissionOverride(providerPermissionModes, provider) ??
      defaultPermissionMode
    );
  };
  const sending = () => pendingSends().has(key());
  const branch = useComposerBranch(() => props.thread, sending);

  // Reply suggestion: grey text with a Tab hint in an empty composer once the turn is over. Typing
  // dismisses it for good; Tab or → fills it in without sending. A turn undone takes its suggestion with it.
  const suggestion = () => {
    if (!props.thread || running() || sending() || !orchestration().settings.promptSuggestions) return null;
    if (hasOrdinaryQueuedMessages(orchestration().queues.get(props.thread.id))) return null;
    const s = liveSessions().get(props.thread.id)?.suggestion;
    if (!s || dismissedSuggestions().get(props.thread.id) === s.turnId) return null;
    const loaded = conversations().get(props.thread.id);
    if (loaded?.status === "ready" && (loaded.state.turns.get(s.turnId)?.undoneAt ?? null) !== null) return null;
    return s;
  };
  const shownSuggestion = () => (empty() ? (suggestion()?.text ?? null) : null);

  /** Tasks this conversation delegated that still run: stopping it stops them too. */
  const tasksRunning = () =>
    props.thread !== null &&
    [...orchestration().tasks.values()].some(
      (task) =>
        task.requesterThreadId === props.thread?.id &&
        (task.status === "running" || task.status === "pending_approval"),
    );
  const stop = () => {
    const thread = untracked(() => props.thread);
    if (!thread) return;
    if (
      untracked(running) ? !orchestration().activeTurns.get(thread.id)?.interruptRequestedAt : untracked(tasksRunning)
    ) {
      void interruptTurn(thread.id);
    }
  };
  /**
   * Esc: in the side panel it stops that conversation's own turn alone, never the tasks it delegated (its stop
   * button still stops them all); in the main view as the stop button does.
   */
  const escapeStop = () => {
    if (pane !== "side") return stop();
    const thread = untracked(() => props.thread);
    if (thread && untracked(running) && !orchestration().activeTurns.get(thread.id)?.interruptRequestedAt) {
      void interruptTurnOnly(thread.id);
    }
  };

  const changeModel = (next: ModelSelection): void | Promise<boolean> => {
    const thread = untracked(() => props.thread);
    if (thread) {
      // The model set for the next message alone, once the conversation's own: nothing left to set. Only once the
      // switch went through: a failed one keeps it.
      const threadId = thread.id;
      const record = turnOverrides().get(threadId) ?? null;
      const becomesOwn = record !== null && turnOverrideFor(next, record.model) === null;
      return setModel(threadId, next).then((ok) => {
        if (ok && becomesOwn) consumeTurnOverride(threadId, record);
        return ok;
      });
    }
    updateHomeDraftModel(untracked(activeHomeDraftId), next);
  };
  /** From the menu and ⇧Tab alike: full access always comes with its warning. */
  const changeMode = (next: PermissionMode) => {
    if (next === "full") showToast(t("composer.fullAccessToast"));
    const thread = untracked(() => props.thread);
    if (thread) void setPermissionMode(thread.id, next);
    else updateHomeDraftMode(untracked(activeHomeDraftId), next);
  };

  const hasDraft = () => hasText() || attachmentsOf(key()).length > 0;
  const showStop = () => !hasDraft() && (running() || tasksRunning());
  const sendDisabled = () => !hasDraft() || sending();
  const actionLabel = () =>
    showStop()
      ? running()
        ? t("composer.stop")
        : t("composer.stopAllTasks")
      : running()
        ? t("composer.enqueue")
        : t("composer.send");

  /** ⌘/ opens the model menu. */
  const menuRequest = signal<ModelMenuRequest | null>(null);
  const openModelMenu = () => {
    menuRequest.set({ seq: (untracked(menuRequest)?.seq ?? 0) + 1 });
  };
  const menuKeys = {
    modelMenu: openModelMenu,
  };
  effect(() => {
    void scopeKey();
    untracked(() => menuRequest.set(null));
  });
  // Esc (stop: its key is fixed, it closes menus and dialogs too), the permission key, ⌘L and the model menu reach
  // the composer of the pane with the focus through the pane router (`panes.ts`), as the user set them.
  effect(() => {
    if (!visible()) {
      untracked(() => {
        editorFocused.set(false);
        activeSession()?.blur();
      });
      return;
    }
    registerPaneComposer(pane, {
      editorFocused,
      stop: escapeStop,
      cycleMode: () => changeMode(nextPermissionMode(untracked(mode))),
      focus: () => untracked(activeSession)?.focus(),
      ...menuKeys,
    });
  });
  // Global summon and the like ask for the focus: the composer of the pane with the keys takes it.
  let focusSeen = untracked(composerFocusRequest);
  effect(() => {
    const request = composerFocusRequest();
    if (request === focusSeen) return;
    focusSeen = request;
    untracked(() => {
      if (visible() && currentPane() === pane) activeSession()?.focus();
    });
  });
  // The editor keeps window shortcuts while focused (⌘B stays the editor's bold); take app-level keys here.
  bindShortcuts(
    {
      newChat: openHome,
      settings: () => openSettings(),
      palette: togglePalette,
      rightPanel: toggleRightPanel,
    },
    { when: "always", overFocused: true },
    () => visible() && editorFocused(),
  );
  bindShortcuts(
    {
      quota: () => quotaOpen.set(!quotaOpen()),
      stashComposer: () => void untracked(activeSession)?.stash(),
      ...menuKeys,
    },
    { when: "always", overFocused: true },
    () => visible() && editorFocused() && currentPane() === pane && !modalOpen(),
  );
  // Another permission key than ⇧Tab (it needs ⌘, ⌃ or ⌥, so no input method composes with it) reaches this
  // conversation from the editor too.
  bindShortcuts(
    { permission: () => dispatchPaneKey(pane, "permission") },
    { when: "always", overFocused: true },
    () => visible() && editorFocused() && shortcuts().permission !== PERMISSION_EDITOR_KEY,
  );

  const blockingHint = () => (running() ? blockingPromptComposerHint(props.thread?.id ?? null, pane) : null);
  const softYield = () => blockingHint() !== null && shownSuggestion() === null && !editorFocused();

  // Retain up to 2 main-pane RichEditor slots (active + 1 warm background slot, decoupled from MainMessages)
  // using native `display: none` to preserve per-thread undo history and IME state across quick switches,
  // expiring the hidden slot after `MAIN_SLOT_IDLE_MS` unless guarded by an in-flight send, stash, skill check, or IME.
  // Temporary busy overflow guarantees an in-flight editor is never evicted when all steady-state slots are busy.
  const editorBusyTick = signal(0);
  const editorExpiryTick = signal(0);
  cleanup(onSessionBusyChange(() => editorBusyTick.set(untracked(editorBusyTick) + 1)));

  const mainSlots = computed<MainLists | null>((previous) => {
    editorExpiryTick();
    editorBusyTick();
    // Subscribe to `pendingSends` so a hidden editor slot pinned by an in-flight send expires once sending ends.
    pendingSends();
    const idleMs = effectiveSlotIdleMs(MAIN_SLOT_IDLE_MS, memoryPressure());
    const current = props.thread;
    if (pane !== "main" || !current) return null;
    const ownerStack = workbenchOf(current.id);
    return mainLists(
      previous ?? undefined,
      visible() ? current : null,
      conversationEpoch(),
      // Structural residency: never evict an editor merely because history messages dropped,
      // but enforce single editor ownership per thread when the same thread is open in the right workbench
      // (in-flight submit preparation, sends, and stashes survive unmount cleanly via module-level tokens).
      (id, createdAt) => {
        if (orchestration().threads.get(id)?.createdAt !== createdAt) return false;
        if (ownerStack?.open && ownerStack.tabs.some((tab) => conversationId(tab) === id)) return false;
        return true;
      },
      {
        capacity: MAIN_EDITOR_SLOTS,
        idleMs,
        now: Date.now(),
        isBusy: (id) => isMainEditorBusy(id),
        allowBusyOverflow: true,
      },
    );
  });

  const editorSlotIndices = computed(() =>
    Array.from({ length: Math.max(MAIN_EDITOR_SLOTS, mainSlots()?.slots.length ?? MAIN_EDITOR_SLOTS) }, (_, i) => i),
  );

  effect(() => {
    editorBusyTick();
    editorExpiryTick();
    pendingSends();
    const idleMs = effectiveSlotIdleMs(MAIN_SLOT_IDLE_MS, memoryPressure());
    const currentSlots = mainSlots();
    const deadline = nextMainSlotExpiryAt(currentSlots, {
      idleMs,
      isBusy: (id) => isMainEditorBusy(id),
    });
    if (deadline !== null) {
      const delay = Math.max(16, deadline - Date.now() + 16);
      const timer = setTimeout(() => editorExpiryTick.set(untracked(editorExpiryTick) + 1), delay);
      cleanup(() => clearTimeout(timer));
      return;
    }
    if (hasHiddenBusyMainSlot(currentSlots, (id) => isMainEditorBusy(id))) {
      const timer = setTimeout(() => editorExpiryTick.set(untracked(editorExpiryTick) + 1), HIDDEN_SESSION_RECHECK_MS);
      cleanup(() => clearTimeout(timer));
    }
  });

  const bindSession = (handle: ComposerSessionHandle) => {
    activeSession.set(handle);
    return () => {
      if (untracked(activeSession) === handle) {
        activeSession.set(null);
        editorFocused.set(false);
      }
    };
  };

  const renderSlot = (
    slot: () => { thread: Thread | null; homeDraftId: string | null; source: boolean },
    selected: () => boolean,
    slotVisible: () => boolean,
  ) => (
    <ComposerEditorSlot
      thread={slot().thread}
      homeDraftId={slot().homeDraftId}
      pane={pane}
      source={slot().source}
      selected={selected}
      visible={slotVisible}
      branch={branch}
      selection={selection}
      mode={mode}
      changeModel={changeModel}
      suggestion={suggestion}
      shownSuggestion={shownSuggestion}
      softYield={softYield}
      blockingHint={blockingHint}
      onFocus={() => {
        if (untracked(slotVisible)) editorFocused.set(true);
      }}
      onBlur={() => {
        if (untracked(selected)) editorFocused.set(false);
      }}
      onSession={bindSession}
    />
  );

  const handlePopStash = (stash: ComposerStash) => {
    const targetKey = untracked(key);
    const targetThread = untracked(() => props.thread);
    const orch = untracked(orchestration);
    const targetProjectId = targetThread
      ? targetThread.projectId
      : untracked(() => homeProjectId(untracked(activeHomeDraftId)));
    const targetWorkspaceId = targetThread
      ? targetThread.workspaceId
      : targetProjectId
        ? (orch.projects.get(targetProjectId)?.defaultWorkspaceId ?? null)
        : null;
    void popComposerStash(stash, {
      composerKey: targetKey,
      applyToActiveComposer: (popped) => {
        const liveSession = untracked(activeSession);
        if (!liveSession || untracked(key) !== targetKey) return false;
        return liveSession.appendStashed(popped);
      },
      shouldWarnCrossWorkspaceFiles: (popped) =>
        shouldWarnCrossWorkspaceFiles(
          popped.source,
          { projectId: targetProjectId, workspaceId: targetWorkspaceId },
          popped.doc.json as DocNode,
          { threads: orch.threads, projects: orch.projects },
        ),
    });
  };

  return (
    <View class={`mx-auto w-full ${conversationWidthClass()} px-6 pb-4`}>
      <ComposerDock thread={props.thread} pane={pane} onPopStash={handlePopStash} />
      <View class="gap-1.5">
        <View
          class={`relative gap-1 ${SURFACE.composer} px-3 pb-2 pt-2.5 ${
            softYield() ? "border-border/60 shadow-composer-soft" : "border-border shadow-composer"
          }`}
          onFileDrop={(e) => {
            const targetKey = key();
            for (const uri of e.uris) addLocalFile(targetKey, uri);
          }}
        >
          <If when={props.thread ? turnOverrideOf(props.thread) : null}>
            {(model) => (
              <TurnModelTag model={model()} onCancel={() => props.thread && setTurnOverride(props.thread.id, null)} />
            )}
          </If>
          <ComposerImages composerKey={key()} />
          <AttachmentBar composerKey={key()} />
          <If
            when={pane === "main" && props.thread !== null}
            else={
              <Each
                of={[
                  {
                    thread: props.thread,
                    homeDraftId: props.thread ? null : activeHomeDraftId(),
                    source: composerSource(),
                  },
                ]}
                key={({ thread, homeDraftId, source }) =>
                  `${thread?.id ?? `home:${homeDraftId}`}\0${source ? "1" : "0"}`
                }
              >
                {(slot) => renderSlot(slot, () => true, visible)}
              </Each>
            }
          >
            <Each of={editorSlotIndices()} key={(index) => index}>
              {(index) => {
                const slotEntry = () => {
                  const lists = mainSlots();
                  const entry = lists?.slots[index()] ?? null;
                  if (!entry) return null;
                  const thread = orchestration().threads.get(entry.id);
                  if (!thread || thread.createdAt !== entry.createdAt) return null;
                  return { thread, homeDraftId: null as string | null, source: composerSource(), epoch: entry.epoch };
                };
                const selected = computed(() => mainSlots()?.active === index());
                const slotVisible = computed(() => visible() && selected());
                return (
                  <View
                    class="min-w-0 gap-1"
                    accessibilityElementsHidden={!selected()}
                    // Explicit `display: "flex"` defaults to row in NSH (unlike omitted display -> column); keep column
                    // so the editor stretches full width, wraps text inside the card, and stacks banners above it.
                    style={{ display: selected() ? "flex" : "none", flexDirection: "column" }}
                  >
                    <Each
                      of={slotEntry() ? [slotEntry()!] : []}
                      key={(s) => `${s.thread.id}\0${s.thread.createdAt}\0${s.source ? "1" : "0"}\0${s.epoch}`}
                    >
                      {(slot) => renderSlot(slot, selected, slotVisible)}
                    </Each>
                  </View>
                );
              }}
            </Each>
          </If>
          <View class="flex-row items-center gap-1">
            <IconButton
              icon="attach"
              label={t("composer.addAttachment")}
              size="sm"
              onPress={() => void pickAttachments(key())}
            />
            <IconButton
              icon="at"
              label={props.thread?.origin === "side" ? t("composer.mentionFile") : t("composer.mentionModelOrFile")}
              size="sm"
              onPress={() => untracked(activeSession)?.typeAt()}
            />
            <View class="flex-1" />
            {/* The model next to send: what the message goes to. */}
            <View class="mr-1 min-w-0 shrink">
              <If
                when={selection()}
                else={
                  <If when={modelCatalogLoading()}>
                    <ModelPickerSkeleton />
                  </If>
                }
              >
                {(s) => (
                  <ModelPicker
                    selection={s()}
                    scopeKey={scopeKey()}
                    placement={props.thread ? "top" : "bottom"}
                    align="end"
                    onChange={changeModel}
                    request={menuRequest()}
                  />
                )}
              </If>
            </View>
            {/* Single adaptive action button: Stop while running (or delegated tasks running) with an empty draft; Send /
              Queue as soon as there is text or resources. Esc still stops at any time. One button, so switching
              crossfades its fill and mark in place instead of swapping buttons. */}
            <BaseButton
              accessibilityLabel={actionLabel()}
              tooltip={showStop() || running() ? <TooltipText text={actionLabel()} /> : undefined}
              disabled={!showStop() && sendDisabled()}
              onPress={() => {
                if (!showStop()) void untracked(activeSession)?.submit();
                else if (!running()) stop();
                else if (props.thread) void interruptTurn(props.thread.id);
              }}
              class={`h-7 w-7 items-center justify-center rounded-full ${ACTION_MOTION} ${showStop() ? "bg-foreground hover:bg-foreground/85" : sendDisabled() ? "bg-foreground/10" : "bg-action hover:bg-action-hover"}`}
            >
              <View
                class={`absolute inset-0 items-center justify-center ${ACTION_MARK} ${showStop() ? ACTION_MARK_HIDDEN : ""}`}
              >
                <Icon
                  name="send"
                  size={16}
                  class={sendDisabled() ? "text-muted-foreground" : "text-action-foreground"}
                />
              </View>
              <View
                class={`absolute inset-0 items-center justify-center ${ACTION_MARK} ${showStop() ? "" : ACTION_MARK_HIDDEN}`}
              >
                <View class="h-[9px] w-[9px] rounded-xs bg-background" />
              </View>
            </BaseButton>
          </View>
        </View>
        <View class="min-w-0 flex-row items-center gap-1 px-1">
          <WorkspaceContext control={branch} />
          <PermissionPicker
            mode={mode()}
            scopeKey={scopeKey()}
            placement={props.thread ? "top" : "bottom"}
            onChange={changeMode}
          />
        </View>
      </View>
    </View>
  );
}

function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEquals(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !jsonEquals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) {
      return false;
    }
  }
  return true;
}

/** The editor slot bound to one draft/mode: owns the RichEditor session, menus, draft persistence and skill status banner. */
function ComposerEditorSlot(props: {
  thread: Thread | null;
  homeDraftId: string | null;
  pane: Pane;
  source: boolean;
  selected: () => boolean;
  visible: () => boolean;
  branch: ReturnType<typeof useComposerBranch>;
  selection: () => ModelSelection | null;
  mode: () => PermissionMode;
  changeModel: (next: ModelSelection) => void | Promise<boolean>;
  suggestion: () => { turnId: string; text: string } | null;
  shownSuggestion: () => string | null;
  softYield: () => boolean;
  blockingHint: () => string | null;
  onFocus: () => void;
  onBlur: () => void;
  onSession: (handle: ComposerSessionHandle) => () => void;
}) {
  const homeDraftId = untracked(() => props.homeDraftId);
  const key: ComposerKey = untracked(() => (props.thread ? props.thread.id : homeComposerKey(homeDraftId!)));
  const currentDraftRev = (): number | null =>
    homeDraftId !== null
      ? (getHomeDraft(homeDraftId)?.docRev ?? 0)
      : (draftStore.get(threadDraftKey(key as string))?.rev ?? null);
  const pane = untracked(() => props.pane);
  const source = untracked(() => props.source);
  const { branch, changeModel } = props;
  const running = () => (props.thread ? orchestration().activeTurns.has(props.thread.id) : false);
  const selection = () => (props.thread ? props.thread.model : props.selection());
  const mode = () => (props.thread ? props.thread.permissionMode : props.mode());
  const sending = () => pendingSends().has(key);
  const suggestion = () => (props.selected() ? props.suggestion() : null);
  const composingText = signal(false);
  const activeSuggestion = () => (props.selected() ? props.shownSuggestion() : null);
  const shownSuggestion = () => (composingText() ? null : activeSuggestion());
  const softYield = () => props.selected() && props.softYield();
  const empty = signal(true);
  const hasText = signal(false);
  /** Monotonic revision counter bumped whenever the editor document changes. */
  const docVersion = signal(0);
  /** Whether the current composer draft contains any inline skill tags. */
  const draftHasSkills = signal(false);

  /** The message ↑ brought back while the editor still shows it unchanged; carried over in the draft. */
  let browsing: Recalled | null = recalledDrafts.get(key) ?? null;
  const browsingVersion = signal(0);
  const setBrowsing = (next: Recalled | null) => {
    if (browsing === next) return;
    browsing = next;
    browsingVersion.set(untracked(browsingVersion) + 1);
  };

  let disposed = false;

  /** `steer`: into the running turn; ignored when no turn runs here. */
  const submit = async (steer = false) => {
    if (disposed || sending() || preparingSends.has(key)) return;
    captureEdit();
    let doc = editor.getJSON() as DocNode;
    const submittedRev = currentDraftRev();
    // Freeze the complete submission context before any `await` so switching to another parked home draft
    // or mutating target project/model/permission mid-check can never cross-contaminate or bypass validation.
    const initialModel = untracked(selection);
    const initialMode = untracked(mode);
    const initialHomeDraft = homeDraftId !== null ? getHomeDraft(homeDraftId) : null;
    const initialProjectId =
      homeDraftId !== null ? untracked(() => homeProjectId(homeDraftId)) : (props.thread?.projectId ?? null);
    const initialIsolation = homeDraftId !== null ? untracked(() => homeIsolationOf(homeDraftId)) : null;
    const initialModelRev = initialHomeDraft?.modelRev ?? 0;
    const initialModeRev = initialHomeDraft?.modeRev ?? 0;
    const initialProvider = untracked(effectiveProvider);
    const initialTarget = untracked(effectiveCommandTarget);
    const initialWorkspaceKey = untracked(skillWorkspaceKey);
    const initialSameWorkspace = draftWorkspaceKey === untracked(effectiveWorkspaceKey);
    const initialTurnOverride = props.thread ? (untracked(turnOverrides).get(props.thread.id) ?? null) : null;
    const initialSideChat = props.thread ? untracked(activeSideChat) : null;
    const initialSideId = initialSideChat?.id ?? null;
    const initialSideProvider = initialSideChat?.model.provider ?? null;
    const initialSideWorkspaceId = initialSideChat?.workspaceId ?? null;

    const prep = startPrepare(key, submittedRev);
    const isSubmitContextValid = (): boolean => {
      if (!prep.canClear(currentDraftRev())) return false;
      if (homeDraftId !== null) {
        const liveDraft = getHomeDraft(homeDraftId);
        if (!liveDraft) return false;
        if (liveDraft.modelRev !== initialModelRev || liveDraft.modeRev !== initialModeRev) return false;
        if (untracked(() => homeProjectId(homeDraftId)) !== initialProjectId) return false;
        if (untracked(() => homeIsolationOf(homeDraftId)) !== initialIsolation) return false;
        return true;
      }
      const thread = props.thread;
      if (!thread) return false;
      const liveThread = untracked(orchestration).threads.get(thread.id);
      if (!liveThread || liveThread.createdAt !== thread.createdAt) return false;
      if (liveThread.workspaceId !== thread.workspaceId) return false;
      if (liveThread.model.provider !== initialModel?.provider) return false;
      if ((untracked(turnOverrides).get(thread.id) ?? null) !== initialTurnOverride) return false;
      const liveSide = untracked(activeSideChat);
      if (
        (liveSide?.id ?? null) !== initialSideId ||
        (liveSide?.model.provider ?? null) !== initialSideProvider ||
        (liveSide?.workspaceId ?? null) !== initialSideWorkspaceId
      ) {
        return false;
      }
      return true;
    };
    try {
      if (hasSkillTags(doc)) {
        const skillCount = countSkillTags(doc);
        if (skillCount > MESSAGE_SKILLS_MAX) {
          showToast(t("composer.skillTooMany", { count: skillCount, max: MESSAGE_SKILLS_MAX }), { tone: "error" });
          return;
        }
        let submitResolution: { key: string; state: DraftResolutionState } | null | undefined;
        if (initialTarget) {
          await ensureWorkspaceCommands(initialTarget, {
            refresh: true,
            disabledProviders: orchestration().settings.disabledProviders,
          });
          if (!disposed) captureEdit();
          if (!isSubmitContextValid()) return;
          if (!disposed) doc = editor.getJSON() as DocNode;
          submitResolution = await resolveDraftNow(doc, initialTarget, initialWorkspaceKey);
          if (!disposed) captureEdit();
          if (!isSubmitContextValid()) return;
          if (!disposed) doc = editor.getJSON() as DocNode;
        }
        const status = untracked(() =>
          evaluateSkillStatus({
            doc,
            provider: initialProvider,
            target: initialTarget,
            workspaceKey: initialWorkspaceKey,
            sameWorkspace: initialSameWorkspace,
            resolution: submitResolution,
          }),
        );
        if (status && (status.kind !== "checked" || status.result.issues.length > 0)) {
          const currentCount = countSkillTags(doc);
          showToast(
            currentCount > MESSAGE_SKILLS_MAX
              ? t("composer.skillTooMany", { count: currentCount, max: MESSAGE_SKILLS_MAX })
              : t("composer.skillSendBlocked"),
            { tone: "error" },
          );
          return;
        }
        if (status?.kind === "checked" && status.result.updatedDoc) {
          doc = status.result.updatedDoc;
        }
      }
      /** What the editor says: the draft and the editor are cleared once a send of it was accepted. */
      const serialized = hasVisibleContent(doc)
        ? serializeMessage(doc, source ? undefined : codec)
        : { text: "", skills: [] as MessageSkillMention[], skillTagCount: 0 };
      if (serialized.skillTagCount > MESSAGE_SKILLS_MAX) {
        showToast(t("composer.skillTooMany", { count: serialized.skillTagCount, max: MESSAGE_SKILLS_MAX }), {
          tone: "error",
        });
        return;
      }
      const shown = serialized.text;
      // A message brought back with ↑ and sent unchanged goes as it went the first time: its text, references, and
      // skills — provided it already satisfies v38 canonical `$name` syntax and targets the same provider.
      // Legacy v37 `/name` or `@.../SKILL.md` messages re-send using normalized canonical `$name` (`serialized`).
      // If an unchanged recalled message carried explicit skills that could not be recovered into valid tags, block
      // sending with an actionable error instead of dropping explicit skill semantics or sending invalid legacy syntax.
      const recalled = browsing;
      const targetInfo = untracked(() => resolveTargetFor(doc, shown, initialModel));
      const recalledSkills = recalled?.message?.skills;
      const recalledHasSkills = (recalledSkills?.length ?? 0) > 0;
      const recalledSameProvider = recalled?.message?.originProvider === targetInfo.model?.provider;
      const recalledValidV38 =
        !recalledHasSkills || validateMessageSkillMentions(recalled!.message!.text, recalledSkills!) === null;
      const again =
        recalled?.message && recalledValidV38 && (!recalledHasSkills || recalledSameProvider)
          ? recalled.message
          : undefined;
      if (recalledHasSkills && !again) {
        const missingSkill = firstUnrecoveredRecalledSkill(recalledSkills!, serialized.skills, {
          sameProvider: recalledSameProvider,
        });
        if (missingSkill !== null) {
          showToast(t("composer.skillAmbiguous", { name: missingSkill }), { tone: "error" });
          return;
        }
      }
      const references = again ? [...again.references] : threadTags(doc);
      if (references.length > MESSAGE_REFERENCES_MAX) {
        showToast(t("composer.sessionLimit", { max: MESSAGE_REFERENCES_MAX }), { tone: "error" });
        return;
      }
      // Remembered for ↑ only when it has tags: plain text comes back from the text itself.
      const tagged: ComposerDoc | undefined = hasTags(doc) ? { source, json: doc } : undefined;
      const text = again ? again.text : shown;
      const skills: MessageSkillMention[] = again ? [...(again.skills ?? [])] : serialized.skills;
      if ((!text && attachmentsOf(key).length === 0) || sending()) return;
      if (!props.thread) {
        const rest = consumeWorktreeCommand(doc);
        if (rest) {
          if (!disposed) {
            editor.setContent(rest as RichNodeJSON);
            saveDraft();
            editor.focus();
          }
          branch.toggle();
          return;
        }
      }
      // `/side 问题` or `/btw 问题`: the side chat opens and takes the question with its resources; nothing
      // goes to this one. The draft stays until the question went.
      const sideParts = props.thread && props.thread.origin !== "side" ? parseSideCommandParts(text) : null;
      if (props.thread && sideParts !== null) {
        const ready = readyAttachments(key);
        if ("problem" in ready) {
          showToast(ready.problem, { tone: "error" });
          return;
        }
        const { resources } = ready;
        const sideSkills = sliceSkillMentions(sideParts.question, skills, sideParts.offset);
        const token = startSend(key, submittedRev);
        try {
          const { opened, sent } = await openSideChat(props.thread.id, {
            question: sideParts.question,
            resources,
            skills: sideSkills,
          });
          if (opened && sent && browsing === recalled) {
            setBrowsing(null);
            clearSent(props.thread.id, token);
            clearSentAttachments(key, resources);
          }
        } finally {
          finishSend(key, token);
        }
        return;
      }
      // `/goal` reads the same for both providers: alone it says how to write it (the line above the box
      // shows a goal there is); ending one stops a run that would otherwise go on before a queued message.
      const goalCommand = attachmentsOf(key).length === 0 ? parseGoalCommand(text) : null;
      if (goalCommand?.kind === "status") {
        if (!props.thread) {
          showToast(t("composer.goalUsageHint"));
          return;
        }
        const token = startSend(key, submittedRev);
        try {
          const res = await readGoal(props.thread.id);
          if (res.ok) {
            setBrowsing(null);
            clearSent(props.thread.id, token);
            showToast(
              res.goal ? t("composer.currentGoalToast", { condition: res.goal.condition }) : t("composer.noGoalToast"),
            );
          }
        } finally {
          finishSend(key, token);
        }
        return;
      }
      const goal = props.thread ? liveSessions().get(props.thread.id)?.goal : null;
      if (
        goalCommand?.kind === "clear" &&
        props.thread &&
        (providerDirectGoalClear(props.thread.model.provider, providers()) ||
          (goal && goal.provider === props.thread.model.provider))
      ) {
        const token = startSend(key, submittedRev);
        try {
          if (await endGoal(props.thread.id, props.thread.model.provider, running())) {
            setBrowsing(null);
            clearSent(props.thread.id, token);
          }
        } finally {
          finishSend(key, token);
        }
        return;
      }
      if (text.length > MESSAGE_MAX_LENGTH) {
        showToast(t("composer.messageTooLong", { max: MESSAGE_MAX_LENGTH }), { tone: "error" });
        return;
      }
      const ready = readyAttachments(key);
      if ("problem" in ready) {
        showToast(ready.problem, { tone: "error" });
        return;
      }
      const { resources } = ready;
      if (props.thread) {
        if (!isSubmitContextValid()) return;
        const thread = props.thread;
        // "本轮 → X", or a single `@` tag locked to reply in place: that model answers it, the conversation's stays.
        const record = initialTurnOverride;
        const override = targetInfo.override;
        const token = startSend(key, submittedRev);
        try {
          if (
            await sendMessage(
              thread.id,
              text,
              resources,
              references,
              tagged,
              steer && running(),
              override,
              undefined,
              skills,
            )
          ) {
            // Read further up, the user sees where the message went (and the conversation follows again).
            scrollPaneToEnd(pane, thread.id);
            // Only what this send was: a recall made while it was on its way stays, draft and all.
            if (browsing === recalled) {
              setBrowsing(null);
              clearSent(thread.id, token);
            }
            clearSentAttachments(key, resources);
            // Sent: back to the conversation's model, unless another was set meanwhile. Also one that was the
            // conversation's own model by then: it must not come back once the conversation's model changes again.
            consumeTurnOverride(thread.id, record);
          }
        } finally {
          finishSend(key, token);
        }
      } else {
        if (!isSubmitContextValid()) return;
        const model = initialModel;
        if (!model) {
          const active = enabledProviders(providers(), orchestration().settings.disabledProviders);
          if ((providers()?.length ?? 0) > 0 && active.length === 0) {
            showToast(t("picker.noAvailableProviders"), { tone: "error" });
            return;
          }
          const names = active.map((p) => providerDisplayName(p.provider, providers()));
          showToast(
            names.length > 0
              ? t("composer.noModelInstallNames", { names: names.join(t("composer.orJoiner")) })
              : t("composer.noModelInstallGeneric"),
            { tone: "error" },
          );
          return;
        }
        // A single `@` tag locked to reply in place: the new conversation's first message goes to that model. (No ↑ on
        // the home page: nothing is brought back here.)
        const { model: override } = oneTurnModel(
          model,
          null,
          text,
          modelTagTexts(doc),
          catalogEntry,
          (p) => providerCapabilities(p, providers()).ultracode,
        );
        const draftId = homeDraftId!;
        const draftKeySym = key;
        const submittedDoc: StoredDraftDoc | null = hasVisibleContent(doc) ? { source, json: doc } : null;
        const submittedText = text;
        const submittedModelRev = initialModelRev;
        const submittedModeRev = initialModeRev;
        const projectId = initialProjectId;
        const isolation = initialIsolation;
        const token = startSend(draftKeySym, submittedRev);
        const sendHandle = beginHomeDraftSend(draftId);
        let created: string | null = null;
        let threadSend: ComposerSend | null = null;
        let draftMoved = false;
        let threadDraftSeeded = false;
        try {
          // The draft and the pending send go with the new conversation: if sending fails there, the draft is
          // still there to edit. If the user edited Home (even a trailing newline on an attachment-only send) while
          // `thread.create` was in flight, keep their new Home edit intact instead of wiping it (R1-5), while
          // seeding the newly created thread with the originally submitted copy so a failed first send can retry (P2-03).
          const threadId = await startConversation(
            text,
            resources,
            model,
            initialMode,
            (id) => {
              if (
                isolation &&
                (homeIsolationOf(draftId) !== isolation ||
                  homeProjectId(draftId) !== isolation.projectId ||
                  pendingSends().has(id) ||
                  draftStore.get(threadDraftKey(id)) ||
                  attachmentsOf(id).length > 0 ||
                  editors.has(id))
              )
                return false;
              const homeEditor = editors.get(draftKeySym);
              homeEditor?.captureEdit();
              const latestDraft = getHomeDraft(draftId);
              const latestDocRev = latestDraft?.docRev ?? 0;
              let movedThreadRev: number | null = null;
              if (token.canClear(latestDocRev)) {
                if (latestDraft?.doc) {
                  if (draftStore.get(threadDraftKey(id))) return false;
                  void draftStore.set(threadDraftKey(id), latestDraft.doc, latestDraft.text, { immediate: true });
                  movedThreadRev = draftStore.get(threadDraftKey(id))?.rev ?? null;
                  threadDraftSeeded = true;
                }
                draftMoved = true;
                recalledDrafts.delete(draftKeySym);
                homeEditor?.editor.setContent("");
                homeEditor?.syncStored();
              } else if (submittedDoc) {
                if (draftStore.get(threadDraftKey(id))) return false;
                void draftStore.set(threadDraftKey(id), submittedDoc, submittedText, { immediate: true });
                movedThreadRev = draftStore.get(threadDraftKey(id))?.rev ?? null;
                threadDraftSeeded = true;
              }
              if (homeIsolationOf(draftId) === isolation) setHomeIsolation(draftId, null);
              moveSentAttachments(draftKeySym, id, resources);
              const hasRemainingAttachments = attachmentsOf(draftKeySym).length > 0;
              finishSentHomeDraft(sendHandle, {
                textMoved: draftMoved,
                hasRemainingAttachments,
                modelRev: submittedModelRev,
                modeRev: submittedModeRev,
              });
              // Creation is committed; clear the Home sending flag and settle `sendHandle` right here before
              // `openThread` runs `onLeaveHome()`, so residual edits/attachments park cleanly AND this send's
              // later `finally` cannot touch a newer overlapping send of the same draft (P1-02).
              finishSend(draftKeySym, token);
              settleHomeDraftSend(sendHandle);
              created = id;
              threadSend = startSend(id, movedThreadRev);
              return true;
            },
            references,
            projectId,
            tagged,
            override,
            isolation,
            skills,
            () => untracked(mainView).kind === "home" && untracked(activeHomeDraftId) === draftId,
          );
          if (threadId) {
            if (threadDraftSeeded && threadSend) clearSent(threadId, threadSend);
            clearSentAttachments(threadId, resources);
          }
        } finally {
          finishSend(draftKeySym, token);
          settleHomeDraftSend(sendHandle);
          if (created !== null && threadSend) finishSend(created, threadSend);
        }
      }
      if (!disposed && editors.get(key)?.editor === editor && untracked(props.visible) && currentPane() === pane) {
        editor.focus();
      }
    } finally {
      finishPrepare(key, prep);
    }
  };
  /** The messages sent here before, oldest first, for ↑ / ↓ (the loaded part of the conversation), as sent. */
  const sentBefore = (): SentBefore[] => {
    const load = props.thread ? conversations().get(props.thread.id) : undefined;
    if (load?.status !== "ready") return [];
    return orderedEntries(load.state).flatMap((e) =>
      "item" in e && e.item.kind === "user_message" && e.item.origin === "user"
        ? [
            {
              id: e.item.id,
              text: e.item.text,
              references: displayReferences(e.item),
              ...(e.item.skills !== undefined ? { skills: e.item.skills } : {}),
              originProvider: load.state.turns.get(e.item.turnId)?.model.provider ?? props.thread?.model.provider,
              sentTo: e.item.guest?.invitedBy === "user" ? e.item.guest.model : null,
            },
          ]
        : [],
    );
  };
  const browse = (direction: "up" | "down") => {
    const sent = untracked(sentBefore);
    const step = browseHistory(
      sent.map((m) => m.text),
      browsing?.position ?? null,
      direction,
    );
    if (!step) return;
    const message = step.position === null ? undefined : sent[sent.length - 1 - step.position];
    // As it was written, tags and all, when remembered (`stores/sentDocs.ts`); else rebuild tags from persisted
    // mentions/skills or show plain text.
    const doc = message ? sentDoc(message.id, message.text, message.references, message.skills) : null;
    if (isComposerDoc(doc)) setTaggedContent(inView(doc, source, codec));
    else if (message && (message.references.length > 0 || message.skills?.length)) {
      const from = messageHoles(
        message.text,
        message.references,
        (p) => providerDisplayName(p, providers()),
        (id) => orchestration().threads.get(id)?.title,
        message.skills,
      );
      setTaggedContent(source ? sourceDoc(from) : formattedDoc(from, codec));
    }
    // A message of nothing but markers shows as written rather than as an empty editor that still sends.
    else {
      const shown = message ? shownText(message.text, message.references) : "";
      editor.setContent(
        textInView(message && shown.trim() === "" ? message.text : shown, source, codec) as RichNodeJSON,
      );
    }
    setBrowsing(
      message && step.position !== null
        ? { position: step.position, message, doc: JSON.stringify(editor.getJSON()) }
        : null,
    );
    saveDraft();
    editor.focus();
  };

  const accept = () => {
    const text = untracked(shownSuggestion);
    if (!text) return;
    editor.setContent(textInView(text, source, codec) as RichNodeJSON);
    saveDraft();
    editor.run(focusAt("end"));
  };

  const {
    editor,
    history,
    accept: acceptKeys,
    send: sendKey,
    cycle: cycleKey,
    codec,
  } = prepareEditor(source)({
    send: () => void submit(),
    // While a turn runs, the send key with ⌘ (with ⇧ when ⌘Enter sends) steers it.
    modSend: (shift) => {
      const enterSends = orchestration().settings.sendKey === "enter";
      void submit(running() && (enterSends || shift));
    },
    // Through the pane router: its find bar first, then this conversation's turn (never the other pane's).
    // While a blocking prompt (approval / form / question) is docked above the composer, Esc blurs the editor
    // instead of interrupting the turn and withdrawing the pending request.
    escape: () => {
      if (menus.active()) return;
      if (
        !untracked(modalOpen) &&
        !paneFindOpen(pane) &&
        props.thread &&
        hasBlockingPromptForThread(props.thread.id, pane)
      ) {
        editor.blur();
        return;
      }
      dispatchPaneKey(pane, "escape");
    },
    cycleMode: () => dispatchPaneKey(pane, "permission"),
    // ↑ in an empty composer takes the last queued message back to edit, before the messages sent.
    browse: (direction) => {
      if (direction === "up" && browsing === null && props.thread && empty()) {
        const mine = (orchestration().queues.get(props.thread.id) ?? []).filter(
          (e) => e.origin === "user" && !e.steering && !e.uiAction && !isQuestionReplyEntry(e),
        );
        const last = mine.at(-1);
        if (last) return void editQueuedInComposer(last);
      }
      browse(direction);
    },
    accept,
    pasteAsFile: (text) => addPastedText(key, text),
    pastedMentions: (text, html) => {
      const id = text.trim();
      const state = orchestration();
      const linked = state.threads.get(id);
      if (linked && linked.id !== props.thread?.id && linked.origin !== "side" && props.thread?.origin !== "side") {
        const title = linked.title || t("session.untitled");
        const project = linked.projectId ? state.projects.get(linked.projectId)?.name : undefined;
        const duplicate = Array.from(state.threads.values()).some(
          (other) => other.id !== id && other.title === linked.title,
        );
        const label = duplicate ? title + " · " + id.slice(-6) : title;
        const detail = [project, title, id].filter(Boolean).join("\n");
        return [
          tagClipboard.bind(
            tagNode({ kind: "thread", label, detail, threadId: id, text: "「" + label + "」" + threadReference(id) }),
          ),
        ];
      }
      // Each marked name must be a model Suco knows, written as a copy writes it (its name, or `@` and the provider's
      // name before it, as the `@` menu names it); the tag takes the catalog's name, not the mark's.
      const segments = pastedSegments(text, html, ({ provider, model, shown }) => {
        const info = providers()
          ?.find((p) => p.provider === provider)
          ?.models?.find((m) => m.id === model);
        if (!info) return null;
        const full = `${providerDisplayName(provider, providers())} ${info.label}`;
        return shown === info.label || shown === `@${full}` ? full : null;
      });
      return segments === null || segments === "text" ? segments : mentionNodes(segments, source ? null : pasteCodec);
    },
  });
  /** The message a document of this composer says. */
  const textOf = (doc: DocNode) => messageText(doc, source ? undefined : codec);

  // Cache `(doc, text)` per `editor.revision` so one keystroke does not repeatedly serialize the whole
  // ProseMirror document across `revision.changed()`, `recordEdit`, `saveDraft`, `syncStored`, `effectiveTarget`,
  // and `rawSkillStatus`.
  let docSnapshotCache: { rev: number; doc: DocNode; text: string | null } | null = null;
  const currentDoc = (): DocNode => {
    const rev = editor.revision;
    if (docSnapshotCache && docSnapshotCache.rev === rev) return docSnapshotCache.doc;
    const doc = editor.getJSON() as DocNode;
    docSnapshotCache = { rev, doc, text: null };
    return doc;
  };
  const currentDraftText = (): string => {
    const doc = currentDoc();
    if (docSnapshotCache && docSnapshotCache.rev === editor.revision) {
      if (docSnapshotCache.text === null) docSnapshotCache.text = textOf(doc);
      return docSnapshotCache.text;
    }
    return textOf(doc);
  };

  const activeSideChat = (): Thread | undefined => {
    const thread = props.thread;
    if (!thread || thread.origin === "side") return undefined;
    for (const candidate of orchestration().threads.values()) {
      if (candidate.origin === "side" && candidate.parentThreadId === thread.id && candidate.archivedAt === null) {
        return candidate;
      }
    }
    return undefined;
  };

  const resolveTargetFor = (doc: DocNode, currentText: string, ownOverride?: ModelSelection | null) => {
    const own = ownOverride !== undefined ? ownOverride : selection();
    const thread = props.thread;
    const set = thread ? turnOverrideOf(thread) : null;
    const recalled = browsing;
    return resolveEffectiveTurnTarget({
      own,
      inMainThread: thread !== null && thread.origin !== "side",
      existingSideModel: activeSideChat()?.model ?? null,
      explicitOverride: set,
      recalledSentTo: recalled?.message.sentTo ?? null,
      isRecalledUnchanged: recalled !== null,
      text: currentText,
      modelTags: modelTagTexts(doc),
      catalogEntry,
      supportsUltracode: (p) => providerCapabilities(p, providers()).ultracode,
    });
  };

  /** Effective target model for the next turn (`/side` > explicit override > unchanged `↑` recall > `@model;reply` > default). */
  const effectiveTarget = computed(() => {
    docVersion();
    browsingVersion();
    const doc = currentDoc();
    return resolveTargetFor(doc, currentDraftText());
  });
  const effectiveTargetModel = (): ModelSelection | null => effectiveTarget().model;
  const effectiveProvider = (): ProviderId | null => effectiveTargetModel()?.provider ?? null;
  const skillContext = (routedToSide: boolean) =>
    props.thread
      ? skillSessionTarget(props.thread, routedToSide, routedToSide ? activeSideChat() : undefined)
      : {
          threadId: null,
          projectId: homeProjectId(homeDraftId!),
          workspaceKey: `home:${homeDraftId}:${homeProjectId(homeDraftId!) ?? ""}:${homeIsolationOf(homeDraftId!)?.projectId ?? ""}`,
        };
  // The draft belongs to its composer even when /side or /btw sends the next turn elsewhere.
  const effectiveWorkspaceKey = () => skillContext(false).workspaceKey;
  let draftWorkspaceKey = untracked(effectiveWorkspaceKey);
  const skillWorkspaceKey = () => skillContext(effectiveTarget().routedToSide).workspaceKey;
  const setTaggedContent = (doc: DocNode) => {
    // A restored draft can have a different /side prefix from the outgoing editor contents.
    const workspace = untracked(() => skillContext(resolveTargetFor(doc, textOf(doc)).routedToSide).workspaceKey);
    docSnapshotCache = null;
    editor.setContent(tagClipboard.bind(doc, workspace) as RichNodeJSON);
  };
  const effectiveCommandTarget = () => {
    const targetInfo = effectiveTarget();
    return commandTargetFor(
      targetInfo.model?.provider ?? null,
      providers(),
      skillContext(targetInfo.routedToSide),
      orchestration().settings.disabledProviders,
    );
  };

  type DraftResolutionState =
    | { kind: "loading" }
    | { kind: "ready"; results: DraftResolutionItem[]; error: string | null }
    | { kind: "fallback" }
    | { kind: "error"; error: string };
  const draftResolution = signal<{ key: string; state: DraftResolutionState } | null>(null);
  let draftResolveSeq = 0;

  const draftResolutionKeyFor = (
    doc: DocNode,
    target: ReturnType<typeof effectiveCommandTarget>,
    catalogRevision: string,
    workspaceKey = skillWorkspaceKey(),
  ): string => {
    const queries = extractDraftSkillQueries(doc);
    const targetStr = target
      ? "threadId" in target
        ? `${target.provider}:t:${target.threadId}`
        : `${target.provider}:p:${target.projectId ?? ""}`
      : "none";
    return `${targetStr}|${workspaceKey}|${catalogRevision}|${JSON.stringify(queries)}`;
  };

  const resolveDraftNow = async (
    doc: DocNode,
    target: NonNullable<ReturnType<typeof effectiveCommandTarget>>,
    workspaceKey?: string,
  ): Promise<{ key: string; state: DraftResolutionState } | null> => {
    const queries = extractDraftSkillQueries(doc);
    if (queries.length === 0) {
      draftResolveSeq++;
      draftResolution.set(null);
      return null;
    }
    const disabled = untracked(() => orchestration().settings.disabledProviders);
    const catRev = untracked(() => getCommandCatalogRevision(target.provider, target, { disabledProviders: disabled }));
    const resKey = untracked(() => draftResolutionKeyFor(doc, target, catRev, workspaceKey));
    const seq = ++draftResolveSeq;
    const epoch = deviceCache.capture();
    draftResolution.set({ key: resKey, state: { kind: "loading" } });
    try {
      const result = await connection.request("skills.resolveDraft", {
        ...target,
        mentions: queries,
      });
      const resolved: DraftResolutionState = { kind: "ready", results: result.results, error: result.error };
      if (seq === draftResolveSeq && epoch()) {
        draftResolution.set({ key: resKey, state: resolved });
      }
      return epoch() ? { key: resKey, state: resolved } : null;
    } catch (error: unknown) {
      if (error instanceof RequestError && error.reason === "project_required") {
        const fallback: DraftResolutionState = { kind: "fallback" };
        if (seq === draftResolveSeq && epoch()) draftResolution.set({ key: resKey, state: fallback });
        return epoch() ? { key: resKey, state: fallback } : null;
      }
      const failed: DraftResolutionState = { kind: "error", error: describeFailure(error) };
      if (seq === draftResolveSeq && epoch()) draftResolution.set({ key: resKey, state: failed });
      return epoch() ? { key: resKey, state: failed } : null;
    }
  };

  type DraftSkillStatus =
    | { kind: "loading" }
    | { kind: "unauthorized"; error: string }
    | { kind: "unavailable"; error: string }
    | { kind: "error"; error: string }
    | { kind: "checked"; result: ReturnType<typeof reconcileDraftSkills>; catalogError: string | null };

  const evaluateSkillStatus = (override?: {
    doc: DocNode;
    provider: ProviderId | null;
    target: ReturnType<typeof effectiveCommandTarget>;
    workspaceKey: string;
    sameWorkspace: boolean;
    resolution?: { key: string; state: DraftResolutionState } | null;
  }): DraftSkillStatus | null => {
    if (!override) {
      docVersion();
      browsingVersion();
      if (!draftHasSkills()) return null;
    } else if (!hasSkillTags(override.doc)) {
      return null;
    }
    const provider = override ? override.provider : effectiveProvider();
    if (!provider) return { kind: "unavailable", error: t("picker.noAvailableProviders") };
    const disabled = orchestration().settings.disabledProviders;
    const target = override ? override.target : effectiveCommandTarget();
    const workspaceKey = override ? override.workspaceKey : skillWorkspaceKey();
    const sameWorkspace = override ? override.sameWorkspace : draftWorkspaceKey === effectiveWorkspaceKey();
    const catalog = getCommandCatalog(provider, target, {
      disabledProviders: disabled,
    });
    if (!catalog || catalog.status === "loading") return { kind: "loading" };
    if (catalog.status === "unauthorized") return { kind: "unauthorized", error: catalog.error };
    if (catalog.status === "unavailable") return { kind: "unavailable", error: catalog.error };
    if (catalog.status === "error") return { kind: "error", error: catalog.error };
    const doc = override ? override.doc : currentDoc();
    if (target) {
      const catRev = getCommandCatalogRevision(provider, target, { disabledProviders: disabled });
      const expectedKey = draftResolutionKeyFor(doc, target, catRev, workspaceKey);
      const res = override && override.resolution !== undefined ? override.resolution : draftResolution();
      const state = res && res.key === expectedKey ? res.state : null;
      if (!state || state.kind === "loading") {
        return { kind: "loading" };
      }
      if (state.kind === "error") {
        return { kind: "error", error: state.error };
      }
      const result = reconcileDraftSkills(doc, {
        provider,
        sameWorkspace,
        workspaceKey,
        resolutions: state.kind === "ready" ? state.results : null,
        commands: catalog.commands,
      });
      return { kind: "checked", result, catalogError: state.kind === "ready" ? state.error : catalog.error };
    }
    const result = reconcileDraftSkills(doc, {
      provider,
      sameWorkspace,
      workspaceKey,
      commands: catalog.commands,
    });
    return { kind: "checked", result, catalogError: catalog.error };
  };
  const rawSkillStatus = computed<DraftSkillStatus | null>(() => (props.visible() ? evaluateSkillStatus() : null));

  effect(() => {
    if (!props.visible()) return;
    acceptKeys.capturing = shownSuggestion() !== null;
  });
  effect(() => {
    sendKey.capturing = orchestration().settings.sendKey === "enter";
  });
  effect(() => {
    cycleKey.capturing = shortcuts().permission === PERMISSION_EDITOR_KEY && recordingShortcut() === null;
  });

  const act = async (action: SucoAction) => {
    if (action.type === "worktree") return branch.toggle();
    if (action.type === "fork") {
      if (props.thread) openFork(props.thread.id);
      return;
    }
    if (action.type === "side") {
      if (props.thread && props.thread.origin !== "side") void openSideChat(props.thread.id);
      return;
    }
    if (action.type === "goal") return; // the menu leaves `/goal ` in the composer
    if (action.type === "endGoal") {
      const thread = props.thread;
      const goal = thread ? liveSessions().get(thread.id)?.goal : null;
      if (thread && goal) void endGoal(thread.id, goal.provider, running());
      return;
    }
    if (action.type === "compact" || action.type === "clear") {
      const thread = props.thread;
      if (!thread) return;
      if (action.type === "clear") void clearContext(thread.id);
      else void sendMessage(thread.id, "/compact");
      return;
    }
    const current = untracked(selection);
    if (!current) return;
    const next =
      action.type === "model"
        ? withModel(current, current.provider, action.model)
        : await withSpeed(() => untracked(selection), action.speed);
    if (!disposed && next && (await changeModel(next)) !== false && action.type === "speed") {
      void rememberSpeed(next.provider, next.model, next.speed);
    }
  };
  const menus = attachMenus(editor, {
    workspaceKey: skillWorkspaceKey,
    provider: effectiveProvider,
    commandTarget: effectiveCommandTarget,
    disabledProviders: () => orchestration().settings.disabledProviders,
    suco: () => {
      const current = selection();
      // Local actions work while discovery is pending. Use the same model catalog as the picker.
      if (
        !current ||
        isProviderRejectedByLive(current.provider, providers(), orchestration().settings.disabledProviders)
      )
        return [];
      const models = mentionableProviders().find((p) => p.provider === current.provider)?.models ?? [];
      const goal = props.thread ? (liveSessions().get(props.thread.id)?.goal ?? null) : null;
      return sucoEntries(models, current, {
        inConversation: props.thread !== null,
        goal: goal !== null,
        side: props.thread?.origin === "side",
        worktree: branch.intent() ? "cancel" : branch.enabled() ? "enable" : undefined,
        currentModel: catalogEntry(current.provider, current.model),
      });
    },
    searchFiles: (query) =>
      searchFiles(
        props.thread?.id ?? null,
        untracked(() => (homeDraftId ? homeProjectId(homeDraftId) : null)),
        query,
        MENU_LIMIT,
      ),
    // Naming a model is for delegating: not in a conversation at the nesting limit.
    models: () => (canNameModels(props.thread) ? modelEntries(mentionableProviders()) : []),
    favorites: () => favoriteModels(),
    retryCommands: () => {
      const provider = effectiveProvider();
      if (provider) void refreshProvider(provider);
    },
    act: (action) => void act(action),
  });

  let savedDoc: DocNode | null = null;
  const revision = createDraftRevision(
    () => editor.revision,
    () => currentDraftRev() ?? undefined,
    () => (editor.isEmpty ? savedDoc !== null : savedDoc === null || !jsonEquals(currentDoc(), savedDoc)),
  );
  // Only after restoring from storage or writing the current document to it.
  const syncStored = (doc?: DocNode, precomputedText?: string) => {
    const isEmpty = editor.isEmpty;
    if (isEmpty) {
      docSnapshotCache = null;
      savedDoc = null;
      revision.markSaved();
      history.capturing = true;
      empty.set(true);
      docVersion.set(untracked(docVersion) + 1);
      hasText.set(false);
      draftHasSkills.set(false);
      draftWorkspaceKey = untracked(effectiveWorkspaceKey);
      branch.draft.set("");
      return;
    }
    const json = doc ?? currentDoc();
    savedDoc = json;
    revision.markSaved();
    history.capturing = browsing !== null;
    empty.set(false);
    docVersion.set(untracked(docVersion) + 1);
    const text = precomputedText ?? (doc ? textOf(doc) : currentDraftText());
    const skillsPresent = hasSkillTags(json);
    draftHasSkills.set(skillsPresent);
    if (!skillsPresent) draftWorkspaceKey = untracked(effectiveWorkspaceKey);
    hasText.set(hasVisibleContent(json) && sendableText(text) !== "");
    if (!props.thread) branch.draft.set(text);
  };

  function saveDraft() {
    if (editor.isEmpty) {
      docSnapshotCache = null;
      if (homeDraftId !== null) void updateHomeDraftDoc(homeDraftId, null, "");
      else void draftStore.delete(threadDraftKey(key as string));
      recalledDrafts.delete(key);
      syncStored();
    } else {
      const json = currentDoc();
      const text = currentDraftText();
      if (homeDraftId !== null) void updateHomeDraftDoc(homeDraftId, { source, json }, text);
      else void draftStore.set(threadDraftKey(key as string), { source, json }, text);
      if (browsing) recalledDrafts.set(key, browsing);
      else recalledDrafts.delete(key);
      syncStored(json, text);
    }
  }
  // A queued message taken back to edit (`editQueuedInComposer`), before what is typed: that is read first, as the
  // editor reads Markdown by holding it.
  if (typeof key === "string") {
    const take = (entry: QueueEntry) => {
      const typed = editor.isEmpty ? [] : ((editor.getJSON() as DocNode).content ?? []);
      const queued = queuedDoc(entry, source, codec);
      setTaggedContent({ type: "doc", content: [...(queued.content ?? []), ...typed] });
      setBrowsing(null);
      saveDraft();
      if (untracked(props.visible)) editor.focus();
    };
    queueTakers.set(key, take);
    const takeText = (text: string, options?: InsertInComposerOptions) => {
      const wasEmpty = editor.isEmpty;
      const prevSelection = !wasEmpty && options?.focus === false ? editor.selection : null;
      const typed = wasEmpty ? [] : ((editor.getJSON() as DocNode).content ?? []);
      const added = textInView(text, source, codec);
      editor.setContent({ type: "doc", content: [...typed, ...(added.content ?? [])] } as RichNodeJSON);
      if (prevSelection?.type === "text" && typeof prevSelection.anchor === "number") {
        editor.run(setTextSelection(prevSelection.anchor, prevSelection.head ?? null));
      } else if (prevSelection?.type === "node" && typeof prevSelection.anchor === "number") {
        editor.run(setNodeSelection(prevSelection.anchor));
      }
      setBrowsing(null);
      saveDraft();
      if (options?.focus !== false && untracked(props.visible)) editor.run(focusAt("end"));
    };
    textTakers.set(key, takeText);
    cleanup(() => {
      if (queueTakers.get(key) === take) queueTakers.delete(key);
      if (textTakers.get(key) === takeText) textTakers.delete(key);
    });
  }
  const savedDocEntry =
    homeDraftId !== null ? getHomeDraft(homeDraftId)?.doc : draftStore.get(threadDraftKey(key as string))?.doc;
  if (savedDocEntry) setTaggedContent(inView(savedDocEntry, source, codec));
  // The draft was saved as the recalled message, unchanged: what the editor shows now is that message.
  if (browsing) setBrowsing({ ...browsing, doc: JSON.stringify(editor.getJSON()) });
  syncStored();
  // Wait for the visible editor to restore its draft. A hidden slot or a background turn costs nothing.
  let requestedPrediction: string | undefined;
  effect(() => {
    if (!props.visible() || !props.selected() || !props.thread || running() || sending()) return;
    const threadId = props.thread.id;
    const turnId = liveSessions().get(threadId)?.predictionTurnId;
    if (
      !turnId ||
      !orchestration().settings.promptSuggestions ||
      hasOrdinaryQueuedMessages(orchestration().queues.get(threadId))
    )
      return;
    if (!empty()) {
      requestedPrediction = turnId;
      dismissSuggestion(threadId, turnId);
      return;
    }
    if (requestedPrediction === turnId || dismissedSuggestions().get(threadId) === turnId) return;
    requestedPrediction = turnId;
    void connection.request("thread.predictPrompt", { threadId, turnId }).catch((error: unknown) => {
      console.warn("Requesting a prompt prediction failed", error);
    });
  });
  const recordEdit = () => {
    untracked(pendingSends).get(key)?.onEdit();
    preparingSends.get(key)?.onEdit();
    activeStashGuards.get(key)?.onEdit();
    if (browsing && JSON.stringify(currentDoc()) !== browsing.doc) setBrowsing(null);
    if (!editor.isEmpty) {
      const s = untracked(suggestion);
      if (s && props.thread) dismissSuggestion(props.thread.id, s.turnId);
    }
    saveDraft();
  };
  const captureEdit = () => revision.capture(recordEdit);
  editor.on("update", () => {
    // Subscribe to `update` (doc changes only), not `revision` (which also fires on caret/selection moves).
    // An explicit edit still saves if the previous draft aged out of storage.
    if (revision.changed()) recordEdit();
  });

  // Load the effective target's workspace commands and batch-resolve draft skills whenever the draft holds skill tags.
  effect(() => {
    if (!props.visible()) return;
    docVersion();
    browsingVersion();
    if (!draftHasSkills()) {
      draftResolveSeq++;
      if (untracked(draftResolution) !== null) draftResolution.set(null);
      return;
    }
    const target = effectiveCommandTarget();
    if (!target) {
      draftResolveSeq++;
      if (untracked(draftResolution) !== null) draftResolution.set(null);
      return;
    }
    const disabled = orchestration().settings.disabledProviders;
    void ensureWorkspaceCommands(target, { disabledProviders: disabled });
    const catalog = getCommandCatalog(target.provider, target, { disabledProviders: disabled });
    if (!catalog || catalog.status !== "ready") return;
    const catRev = getCommandCatalogRevision(target.provider, target, { disabledProviders: disabled });
    const doc = currentDoc();
    const resKey = draftResolutionKeyFor(doc, target, catRev);
    if (untracked(draftResolution)?.key !== resKey) {
      void resolveDraftNow(doc, target);
    }
  });

  // Automatically convert confirmed identical skills when the effective turn target or workspace changes.
  let applyingReconcile = false;
  effect(() => {
    if (!props.visible() || reselectOpen()) return;
    const status = rawSkillStatus();
    if (!status || status.kind !== "checked") return;
    if (status.result.updatedDoc && !applyingReconcile) {
      applyingReconcile = true;
      try {
        untracked(() => {
          const prevText = textOf(editor.getJSON() as DocNode);
          const nextText = textOf(status.result.updatedDoc!);
          const prevRecalled = browsing;
          setTaggedContent(status.result.updatedDoc!);
          // Keep unchanged `↑` recall intact whenever automatic reconciliation only refreshed tag metadata
          // (same text, including across provider switches) so pre-send recalled-skill integrity checks stay active
          // until the user actually edits the text, removes a skill, or re-selects a skill.
          if (prevRecalled && prevText === nextText) {
            setBrowsing({ ...prevRecalled, doc: JSON.stringify(editor.getJSON()) });
          } else {
            setBrowsing(null);
          }
          if (status.result.issues.length === 0) draftWorkspaceKey = effectiveWorkspaceKey();
          saveDraft();
        });
      } finally {
        applyingReconcile = false;
      }
    } else if (status.result.issues.length === 0) {
      draftWorkspaceKey = untracked(effectiveWorkspaceKey);
    }
  });

  const retrySkillCatalog = () => {
    draftResolveSeq++;
    draftResolution.set(null);
    const target = untracked(effectiveCommandTarget);
    if (target) {
      void ensureWorkspaceCommands(target, {
        force: true,
        disabledProviders: orchestration().settings.disabledProviders,
      });
    } else {
      const provider = untracked(effectiveProvider);
      if (provider) void refreshProvider(provider);
    }
    if (!untracked(reselectOpen)) editor.focus();
  };

  const removeProblemSkills = (issues: readonly SkillDraftIssue[]) => {
    const indices = new Set(issues.map((i) => i.index));
    const cleaned = removeSkillTags(editor.getJSON() as DocNode, indices);
    reselectTarget.set(null);
    reselectQuery.set("");
    setBrowsing(null);
    editor.setContent(cleaned as RichNodeJSON);
    saveDraft();
    editor.focus();
  };

  /**
   * In-place skill replacement picker state decoupled from live `firstIssue()` so background catalog refresh
   * (`status: "loading"`) never unmounts or closes the open picker. Closes only on explicit cancel/pick,
   * external draft edit, or confirmed resolution (`status === "checked"` with the target issue gone).
   */
  const reselectTarget = signal<{ index: number; name: string; docVersion: number } | null>(null);
  const reselectOpen = () => reselectTarget() !== null;
  const reselectQuery = signal("");

  effect(() => {
    const target = reselectTarget();
    if (!target) return;
    // Track document edits synchronously so external text changes close a stale replacement picker.
    if (docVersion() !== target.docVersion) {
      reselectTarget.set(null);
      reselectQuery.set("");
      return;
    }
    const s = rawSkillStatus();
    if (!s) {
      reselectTarget.set(null);
      reselectQuery.set("");
      return;
    }
    if (
      s.kind === "checked" &&
      !s.result.issues.some(
        (i) =>
          i.index === target.index && i.name === target.name && (i.kind === "missing" || i.kind === "ambiguous_source"),
      )
    ) {
      reselectTarget.set(null);
      reselectQuery.set("");
    }
  });

  const openReselectPicker = () => {
    reselectQuery.set("");
    const target = untracked(effectiveCommandTarget);
    if (target) {
      void ensureWorkspaceCommands(target, {
        refresh: true,
        disabledProviders: orchestration().settings.disabledProviders,
      });
    }
  };

  const replaceProblemSkill = (target: { index: number; name: string }, nextTag: ComposerTag) => {
    const replaced = replaceSkillTag(editor.getJSON() as DocNode, target.index, nextTag, target.name);
    reselectTarget.set(null);
    reselectQuery.set("");
    if (!replaced) {
      editor.focus();
      return;
    }
    setBrowsing(null);
    setTaggedContent(replaced);
    saveDraft();
    editor.focus();
  };

  const reselectCatalog = () =>
    getCommandCatalog(effectiveProvider(), effectiveCommandTarget(), {
      disabledProviders: orchestration().settings.disabledProviders,
    });

  const reselectError = () => {
    const cat = reselectCatalog();
    return cat?.status === "error" || cat?.status === "unavailable" ? cat.error : null;
  };

  const reselectEntries = (): Extract<MenuEntry, { kind: "tag" }>[] => {
    const provider = effectiveProvider();
    if (!provider) return [];
    const list = reselectCatalog()?.commands ?? null;
    return filterEntries(skillEntries(list), reselectQuery()).filter(
      (entry): entry is Extract<MenuEntry, { kind: "tag" }> => entry.kind === "tag",
    );
  };
  effect(() => {
    if (!props.visible()) {
      untracked(() => {
        editor.blur();
        menus.dismiss();
        reselectTarget.set(null);
        reselectQuery.set("");
      });
    }
  });

  const stash = async () => {
    if (disposed || sending() || preparingSends.has(key) || activeStashGuards.has(key) || editor.composing) return;
    captureEdit();
    const doc = currentDoc();
    const text = hasVisibleContent(doc) ? sendableText(currentDraftText()) : "";
    const existingAttachments = attachmentsOf(key);
    if (!text && existingAttachments.length === 0) return;
    const ready = readyAttachments(key);
    if ("problem" in ready) {
      showToast(ready.problem, { tone: "error" });
      return;
    }
    const stashedRev = currentDraftRev();
    const stashedBrowsing = browsing;
    const guard = startStashGuard(key, stashedRev);
    const workspaceKey = untracked(skillWorkspaceKey);
    const preparedDoc = prepareDocForStash(doc, workspaceKey);
    const orch = untracked(orchestration);
    const thread = props.thread;
    const ownerThread = thread?.parentThreadId ? (orch.threads.get(thread.parentThreadId) ?? null) : null;
    const projectId = thread
      ? thread.projectId
      : homeDraftId !== null
        ? untracked(() => homeProjectId(homeDraftId))
        : null;
    const project = projectId ? (orch.projects.get(projectId) ?? null) : null;
    const sourceMeta = buildStashSource({ thread, ownerThread, project, workspaceKey });
    try {
      const result = await saveComposerStash({
        doc: { source, json: preparedDoc },
        text,
        resources: ready.resources,
        source: sourceMeta,
      });
      if (!result.ok) return;
      const liveOwner = editors.get(key);
      if (liveOwner) liveOwner.captureEdit();
      else if (!disposed) captureEdit();
      if (guard.canClear(currentDraftRev())) {
        if (homeDraftId !== null) {
          void updateHomeDraftDoc(homeDraftId, null, "", { immediate: true });
        } else {
          const storageKey = threadDraftKey(key as string);
          const current = draftStore.get(storageKey);
          if (current) void draftStore.delete(storageKey, { immediate: true, expectedRev: current.rev });
        }
        recalledDrafts.delete(key);
        if (browsing === stashedBrowsing) setBrowsing(null);
        if (liveOwner && !liveOwner.editor.isEmpty) {
          if (liveOwner.editor === editor) docSnapshotCache = null;
          liveOwner.editor.setContent("");
          liveOwner.syncStored();
        }
      }
      clearSentAttachments(key, ready.resources);
      if (!disposed && editors.get(key)?.editor === editor && untracked(props.visible) && currentPane() === pane) {
        editor.focus();
      }
    } finally {
      finishStashGuard(key, guard);
    }
  };

  const appendStashed = (stashed: ComposerStash): boolean => {
    if (disposed || !untracked(props.visible)) return false;
    if (!canPopStashAttachments(attachmentSlotCount(key), stashed.resources.length)) return false;
    captureEdit();
    const prepared = prepareDocForPop(stashed.doc.json as DocNode, stashed.source.workspaceKey ?? null);
    if (hasVisibleContent(prepared)) {
      const current = editor.isEmpty ? null : currentDoc();
      const merged = appendComposerDoc(current, { source: stashed.doc.source, json: prepared }, source, codec);
      setTaggedContent(merged);
      setBrowsing(null);
      saveDraft();
    }
    if (!appendAttachmentsExact(key, stashed.resources)) return false;
    editor.run(focusAt("end"));
    return true;
  };

  editors.set(key, {
    editor,
    visible: props.visible,
    syncStored,
    captureEdit,
    recordEdit,
    saveDraft: () => saveDraft(),
    applyDraft: (entry, force = false) => {
      if (!force && !editor.isEmpty) return;
      setTaggedContent(inView(entry.doc, source, codec));
      setBrowsing(null);
      syncStored();
    },
    clearDraft: () => {
      setBrowsing(null);
      if (!editor.isEmpty) {
        docSnapshotCache = null;
        editor.setContent("");
        syncStored();
      }
    },
  });
  const isSlotBusy = () =>
    untracked(pendingSends).has(key) || preparingSends.has(key) || activeStashGuards.has(key) || editor.composing;
  if (props.thread) {
    cleanup(registerSessionBusyGuard(props.pane, props.thread.id, isSlotBusy));
  }
  cleanup(() => {
    disposed = true;
    draftResolveSeq++;
    if (editors.get(key)?.editor !== editor) return;
    captureEdit();
    editors.delete(key);
  });

  /** The `@` button: types `@` where the caret is (it opens after any character), so its menu opens as if typed. */
  const typeAt = () => {
    editor.focus();
    editor.run(insertText("@"));
  };
  const sessionHandle: ComposerSessionHandle = {
    submit,
    stash,
    appendStashed,
    typeAt,
    focus: () => editor.focus(),
    blur: () => editor.blur(),
    empty,
    hasText,
  };
  effect(() => {
    if (!props.selected()) return;
    cleanup(props.onSession(sessionHandle));
  });

  const skillLoading = computed(() => rawSkillStatus()?.kind === "loading");
  // Defer showing the "verifying skills…" banner briefly when no banner is currently open so fast local
  // `skills.resolveDraft` checks after picking a skill do not flash and bounce composer height.
  const showSkillLoading = signal(false);
  const skillBannerStatus = computed<DraftSkillStatus | null>((previous) => {
    const s = rawSkillStatus();
    if (reselectOpen()) return s ?? ({ kind: "loading" } as const);
    if (!s) return null;
    if (s.kind === "loading") return Boolean(previous) || showSkillLoading() ? s : null;
    if (s.kind === "checked" && s.result.issues.length === 0) return null;
    return s;
  });
  effect(() => {
    if (!skillLoading()) {
      untracked(() => showSkillLoading.set(false));
      return;
    }
    const timer = setTimeout(() => showSkillLoading.set(true), 250);
    cleanup(() => clearTimeout(timer));
  });

  return (
    <>
      <If when={skillBannerStatus()}>
        {(status) => {
          const allIssues = () => {
            const s = status();
            return s.kind === "checked" ? s.result.issues : [];
          };
          // While the re-select picker is open, keep banner text and actions pinned to that exact target (R2-5).
          const firstIssue = () => {
            const issues = allIssues();
            const pinned = reselectTarget();
            if (pinned) {
              return issues.find((i) => i.index === pinned.index && i.name === pinned.name) ?? null;
            }
            return issues[0] ?? null;
          };
          const activeReselectTarget = () => {
            const pinned = reselectTarget();
            if (pinned) return pinned;
            const issue = firstIssue();
            return issue && (issue.kind === "missing" || issue.kind === "ambiguous_source")
              ? { index: issue.index, name: issue.name }
              : null;
          };
          const message = () => {
            const s = status();
            if (s.kind === "loading") return t("composer.skillLoading");
            if (s.kind === "unauthorized") return t("composer.skillUnauthorized", { error: s.error });
            if (s.kind === "unavailable") return t("composer.skillUnavailable", { error: s.error });
            if (s.kind === "error") return t("composer.skillLoadFailed", { error: s.error });
            const issue = firstIssue();
            if (!issue) return "";
            if (issue.kind === "too_many") {
              const count = countSkillTags(editor.getJSON() as DocNode);
              return t("composer.skillTooMany", { count, max: MESSAGE_SKILLS_MAX });
            }
            const base =
              issue.kind === "missing"
                ? t("composer.skillMissing", { name: issue.name })
                : t("composer.skillAmbiguous", { name: issue.name });
            const total = allIssues().length;
            return total > 1 ? `${base}${t("composer.skillIssueCount", { count: total })}` : base;
          };
          const isLoading = () => status().kind === "loading";
          const isCatalogError = () => {
            const k = status().kind;
            return k === "unauthorized" || k === "unavailable" || k === "error";
          };
          return (
            <View class={`flex-row flex-wrap items-center gap-1.5 ${RADIUS.lg} bg-muted/70 px-2.5 py-1.5`}>
              <Text
                class={`min-w-0 flex-1 ${uiText("xs")} ${isLoading() ? "text-muted-foreground" : "text-destructive"}`}
              >
                {message()}
              </Text>
              <If when={isCatalogError()}>
                <Button label={t("common.retry")} variant="ghost" class="min-h-6" onPress={retrySkillCatalog} />
              </If>
              <If when={firstIssue() || reselectOpen()}>
                <View class="flex-row items-center gap-1">
                  <If when={activeReselectTarget()}>
                    {(target) => (
                      <PopupPanel
                        label={t("composer.skillReselect")}
                        placement="top"
                        align="end"
                        wide
                        preferredHeight={320}
                        open={reselectOpen()}
                        onOpenChange={(next) => {
                          if (next) {
                            const current = untracked(firstIssue);
                            if (current && (current.kind === "missing" || current.kind === "ambiguous_source")) {
                              reselectTarget.set({
                                index: current.index,
                                name: current.name,
                                docVersion: untracked(docVersion),
                              });
                            }
                          } else {
                            reselectTarget.set(null);
                            reselectQuery.set("");
                            editor.focus();
                          }
                        }}
                        onBeforeOpen={openReselectPicker}
                        trigger={(bind) => (
                          <View
                            ref={(node) => bind(node)}
                            class={`min-h-6 flex-row items-center justify-center ${RADIUS.lg} px-3 hover:bg-accent ${
                              reselectOpen() ? "bg-accent" : ""
                            }`}
                          >
                            <Text class={`${uiText("sm", 500)} text-foreground`}>{t("composer.skillReselect")}</Text>
                          </View>
                        )}
                      >
                        <View class="gap-1 p-1">
                          <Input
                            accessibilityLabel={t("composer.skillReselectFilter")}
                            placeholder={t("composer.skillReselectFilter")}
                            autoFocus
                            value={reselectQuery()}
                            onChange={({ value }) => reselectQuery.set(value)}
                            onSubmit={() => {
                              const firstMatch = reselectEntries()[0];
                              if (firstMatch) replaceProblemSkill(target(), firstMatch.tag);
                            }}
                            class={`h-7 ${RADIUS.md} border border-border bg-background px-2 ${uiText("xs")} text-foreground`}
                          />
                          <Scroll class="max-h-[240px]">
                            <If when={reselectEntries().length > 0}>
                              <Each of={reselectEntries()} key={(e) => e.key}>
                                {(entry) => (
                                  <PanelRow
                                    label={entry().label}
                                    description={entry().detail || undefined}
                                    onSelect={() => replaceProblemSkill(target(), entry().tag)}
                                  />
                                )}
                              </Each>
                            </If>
                            <If when={!reselectCatalog() || reselectCatalog()?.status === "loading"}>
                              <Text class={`px-2 py-1.5 ${uiText("xs")} text-faint`}>
                                {t("composerMenu.loadingSkills")}
                              </Text>
                            </If>
                            <If when={reselectCatalog()?.status === "ready" && reselectEntries().length === 0}>
                              <Text class={`px-2 py-1.5 ${uiText("xs")} text-faint`}>
                                {t("composerMenu.emptySkills")}
                              </Text>
                            </If>
                            <If when={reselectCatalog()?.status === "unauthorized" ? reselectCatalog()?.error : null}>
                              {(err) => (
                                <Text class={`px-2 py-1.5 ${uiText("xs")} text-destructive`}>
                                  {t("composerMenu.commandsUnauthorized", { error: err() })}
                                </Text>
                              )}
                            </If>
                            <If when={reselectError()}>
                              {(err) => (
                                <View class="flex-row items-center gap-2 px-2 py-1">
                                  <Text class={`line-clamp-2 flex-1 ${uiText("xs")} text-destructive`}>
                                    {t("composerMenu.commandsLoadFailed", { error: err() })}
                                  </Text>
                                  <Button
                                    label={t("common.retry")}
                                    variant="ghost"
                                    class="min-h-6"
                                    onPress={retrySkillCatalog}
                                  />
                                </View>
                              )}
                            </If>
                          </Scroll>
                        </View>
                      </PopupPanel>
                    )}
                  </If>
                  <If when={firstIssue()}>
                    {(issue) => (
                      <Button
                        label={t("composer.skillRemove")}
                        variant="ghost"
                        class="min-h-6"
                        onPress={() => removeProblemSkills([issue()])}
                      />
                    )}
                  </If>
                </View>
              </If>
            </View>
          );
        }}
      </If>
      {/* Share one grid cell so a wrapped suggestion sizes the editor without entering its document. */}
      <View class="w-full min-w-0" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)" }}>
        <If when={shownSuggestion()}>
          {(text) => (
            <Text
              style={editorCell}
              class={`pointer-events-none max-h-48 min-w-0 overflow-hidden p-1 ${editorTypography()} text-muted-foreground`}
            >
              {text()}
              <View class="pointer-events-none pl-1.5" style={{ verticalAlign: "middle" }} copyText="">
                <Text
                  class={`${RADIUS.sm} border border-border bg-muted px-[5px] ${uiText(11, 500, 16)} text-muted-foreground`}
                >
                  {t("composer.suggestionKey")}
                </Text>
              </View>
            </Text>
          )}
        </If>
        <RichEditor
          editor={editor}
          style={editorCell}
          accessibilityLabel={t("composer.inputA11y")}
          placeholder={
            activeSuggestion() !== null
              ? null
              : softYield()
                ? props.blockingHint()!
                : running()
                  ? t("composer.placeholderRunning")
                  : t("composer.placeholderIdle")
          }
          pasteMaxSize={ATTACHMENT_MAX_BYTES}
          onPasteFiles={({ paste }) => {
            for (const file of paste.files) addBytes(key, file.name, file.mime, file.data);
            for (const file of paste.tooLarge) tooLarge(file.name);
            for (const uri of paste.uris) addLocalFile(key, uri);
          }}
          // Digits of one width throughout, so a list typed as source (`1.` to `9.`) lines up too.
          class={`max-h-48 min-h-[56px] w-full min-w-0 ${editorTypography()} text-foreground`}
          classes={editorClasses()}
          // The content handles clicks. Fill the viewport even when a wrapped suggestion sets its height.
          styles={{
            content: { boxSizing: "border-box", minHeight: "100%" },
            // Center Katagami's bullet on the first line of text without moving the editing baseline.
            bulletMarker: { top: -2 },
            orderedMarker: { width: composerOrderedListLayout().markerWidth },
          }}
          bubbleMenu={props.visible() ? menus.bubble() : undefined}
          bubbleMenuPlacement="top"
          bubbleMenuOffset={8}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          onCompositionChange={({ composing }) => {
            // The native commit can precede the editor's JS update. Read it before revealing a suggestion again.
            if (!composing) captureEdit();
            composingText.set(composing);
            notifySessionBusyChanged();
          }}
        />
      </View>
    </>
  );
}

registerComposerPort({
  insertInComposer,
  focusComposer,
  insertModelTag,
  followUpWith,
  transferComposerDraft,
  pendingPromoteConflictIds,
  editQueuedInComposer,
  editSentInComposer,
  putBackSentInComposer,
  mentionableProviders,
});

registerManagedCache({
  name: "session.composer",
  estimatedBytes: () => recalledDrafts.size * 512 + untracked(turnOverrides).size * 128,
  onThreadDeleted(threadId) {
    recalledDrafts.delete(threadId);
    if (untracked(dismissedSuggestions).has(threadId)) {
      const next = new Map(untracked(dismissedSuggestions));
      next.delete(threadId);
      dismissedSuggestions.set(next);
    }
    if (untracked(turnOverrides).has(threadId)) setTurnOverride(threadId, null);
  },
  onReset(liveThreadIds) {
    dismissedSuggestions.set(new Map([...untracked(dismissedSuggestions)].filter(([id]) => liveThreadIds?.has(id))));
    if (!liveThreadIds) {
      recalledDrafts.clear();
      turnOverrides.set(new Map());
      return;
    }
    for (const k of recalledDrafts.keys()) {
      if (typeof k === "string" && !liveThreadIds.has(k)) {
        recalledDrafts.delete(k);
      }
    }
    const currentOverrides = untracked(turnOverrides);
    if (currentOverrides.size === 0) return;
    let changed = false;
    const next = new Map(currentOverrides);
    for (const id of currentOverrides.keys()) {
      if (!liveThreadIds.has(id)) {
        next.delete(id);
        changed = true;
      }
    }
    if (changed) turnOverrides.set(next);
  },
  onClear() {
    tagClipboard.clear();
    dismissedSuggestions.set(new Map());
    pendingSends.set(new Map());
    preparingSends.clear();
    activeStashGuards.clear();
    recalledDrafts.clear();
    turnOverrides.set(new Map());
  },
});

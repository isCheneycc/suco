// The composer: Enter sends, Shift+Enter breaks the line, Enter while an input method composes
// does nothing. While a turn runs, a message queues behind it (the Host keeps the queue); the queue shows
// above the box with edit, delete and "send now". Esc stops the turn; a stop the provider does not confirm shows a
// notice with "force stop". Also includes the `/` `@` menus, history and resources.
import { cleanup, Clipboard, effect, type Signal, signal, Text, untracked, View } from "nsh";
import {
  AlertDialog,
  Button as BaseButton,
  command,
  createRichEditor,
  defineExtension,
  first,
  focus as focusAt,
  insertText,
  liftListItem,
  markdown,
  RichEditor,
  RichEditorPlugin,
  type RichEditorSession,
  type RichNodeJSON,
  type RichSchema,
  splitListItem,
  StarterKit,
  starterSchema,
} from "nsh/base";
import {
  ATTACHMENT_MAX_BYTES,
  type Item,
  MAX_DELEGATION_DEPTH,
  MESSAGE_MAX_ATTACHMENTS,
  MESSAGE_MAX_LENGTH,
  modelMention,
  type ModelSelection,
  type PermissionMode,
  type ProviderId,
  type QueueEntry,
  shownText,
  parseGoalCommand,
  type Thread,
} from "@suco/protocol";
import { orderedEntries } from "../../stores/conversation.ts";
import { conversations } from "../../stores/conversations.ts";
import { Icon, IconButton, ProviderIcon } from "../../components/index.ts";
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
  ComposerImages,
  AttachmentBar,
  attachmentsOf,
  clearAttachments,
  clearSentAttachments,
  mergeAttachmentsExact,
  moveAttachments,
  pasteBecomesAttachment,
  pickAttachments,
  readyAttachments,
  replaceAttachments,
  reserveAttachments,
  restoreAttachments,
  tooLarge,
} from "./ComposerAttachments.tsx";
import { attachMenus, MenuTriggers, TagExtension } from "./ComposerMenu.tsx";
import {
  browseHistory,
  type ComposerTag,
  formattedDoc,
  hasTags,
  hasVisibleContent,
  holes,
  consumeWorktreeCommand,
  isSlashCommand,
  type MarkdownCodec,
  MENU_LIMIT,
  type DocNode,
  messageHoles,
  messageText,
  modelEntries,
  modelTagTexts,
  oneTurnModel,
  sendableText,
  sourceDoc,
  type SucoAction,
  sucoEntries,
  tagNode,
  textHoles,
  threadTags,
  turnOverrideFor,
} from "./composerText.ts";
import { type MessageSegment, pastedSegments, withoutProvider } from "./mentions.ts";
import { sentDoc } from "../../stores/sentDocs.ts";
import { effectiveModelProviders, isProviderRejectedByLive, resolveHomeModel } from "../../stores/providerCache.ts";
import {
  enabledProviders,
  providerCapabilities,
  providerDirectGoalClear,
  providerDisplayName,
  providerPermissionOverride,
  providerSkillPrefix,
} from "../../stores/providerMeta.ts";
import { composerSource, conversationWidthClass, openHome } from "../../stores/ui.ts";
import { quotaOpen } from "../quota/QuotaButton.tsx";
import { togglePalette } from "../palette/actions.ts";
import { homeIsolation, useComposerBranch, WorkspaceContext } from "./WorkspaceContext.tsx";
import { homeProjectId } from "../projects/actions.ts";
import { openFork } from "./rewindActions.ts";
import { openSettings } from "../settings/actions.ts";
import { toggleRightPanel } from "../../layouts/panels.ts";
import { codeFont, codeText, composerText, readingFont, uiText } from "../../platform/fonts.ts";
import type { StoredDraft } from "../../stores/drafts.ts";
import { draftStore, flushDrafts, HOME_DRAFT_KEY, onDraftsCleared, threadDraftKey } from "../../platform/drafts.ts";
import { providerCache } from "../../platform/providerCache.ts";
import { modalOpen } from "../../platform/modals.ts";
import { bindShortcuts, composerFocusRequest, recordingShortcut, shortcuts } from "../../platform/shortcuts.ts";
import { ComposerSend } from "../../stores/composerSend.ts";
import {
  createPromoteTransferDeduper,
  mergeDraftDocs,
  parseSideCommand,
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
const editorClasses = () => ({
  content: "px-1 py-1",
  placeholder: "text-faint",
  bulletMarker: "text-muted-foreground",
  orderedMarker: "text-muted-foreground tabular-nums",
  nodes: {
    bulletList: "pl-5",
    orderedList: "pl-5",
    taskList: "pl-1",
    blockquote: "border-l-2 border-border pl-3",
    codeBlock: `my-1 rounded-lg border border-border bg-muted px-3 py-2 ${codeFont()} ${codeText()}`,
    "heading[level=1]": "text-xl font-semibold",
    "heading[level=2]": "text-lg font-semibold",
    "heading[level=3]": "text-base font-semibold",
    horizontalRule: "my-2 h-px bg-border",
  },
  marks: {
    bold: "font-semibold",
    italic: "italic",
    strike: "line-through",
    code: `rounded-[5px] bg-secondary px-[5px] ${codeFont()} ${codeText()}`,
    link: "underline",
  },
});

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

/** A composer's document and which composer wrote it (`source`): the other one converts it to show it. */
interface ComposerDoc {
  source: boolean;
  json: DocNode;
}

const isComposerDoc = (value: unknown): value is ComposerDoc =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as ComposerDoc).source === "boolean" &&
  typeof (value as ComposerDoc).json === "object";

/** `doc` as the composer showing `source` holds it. */
function inView(doc: ComposerDoc, source: boolean, codec: MarkdownCodec): DocNode {
  if (doc.source === source) return doc.json;
  return source ? sourceDoc(holes(doc.json, codec)) : formattedDoc(holes(doc.json), codec);
}

/** Markdown text (a message brought back, a suggestion) as the composer showing `source` holds it. */
function textInView(text: string, source: boolean, codec: MarkdownCodec): DocNode {
  return source ? sourceDoc(textHoles(text)) : formattedDoc(textHoles(text), codec);
}

/** The editor and the key plugins whose `capturing` the composer turns on and off. */
function makeEditor(on: EditorKeys, source: boolean) {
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
  const paste = new RichEditorPlugin("bigPaste").handlePaste((_slice, clipboard) => {
    if (pasteBecomesAttachment(clipboard.text)) {
      on.pasteAsFile(clipboard.text);
      return true;
    }
    const nodes = on.pastedMentions(clipboard.text, clipboard.html);
    if (nodes === null) return false;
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
    addProseMirrorPlugins: () => [send, modSend, escape, cycle, history, accept, paste, pastePlain],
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
  return { editor, history, accept, send, cycle, codec: markdownCodec(editor) };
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
      lines.at(-1)!.push(tagNode(tag));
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

/** The home page's key: a symbol, so no thread id can take its draft. */
const HOME = Symbol("home");
type ComposerKey = string | typeof HOME;
const draftKey = (key: ComposerKey): string => (key === HOME ? HOME_DRAFT_KEY : threadDraftKey(key));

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
    sync: () => void;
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

/** The providers whose models the `@` list (and ⌘K "交给模型") names: enabled, ready (or cached while loading), with models. */
export const mentionableProviders = () =>
  effectiveModelProviders(providers(), providerCache(), orchestration().settings.disabledProviders)
    .filter((p) => p.status.state === "ready" && (p.models?.length ?? 0) > 0)
    .map((p) => ({ provider: p.provider, name: providerDisplayName(p.provider, [p]), models: p.models ?? [] }));

/** Naming a model is for delegating: not in a conversation at the nesting limit; the home page always can. */
/** Naming a model is for delegating: not at the nesting limit, nor in a side chat (it delegates nothing). */
export const canNameModels = (thread: Thread | null) =>
  (thread?.depth ?? 0) < MAX_DELEGATION_DEPTH && thread?.origin !== "side";

/**
 * ⌘K "交给模型": the model's tag (an `@` list entry's, `modelEntries`) where the caret is in the composer of
 * `threadId` (`null`: the home page's), which takes the focus. `false` when that composer is not shown.
 */
export function insertModelTag(threadId: string | null, tag: ComposerTag): boolean {
  const shown = editors.get(threadId ?? HOME);
  if (!shown) return false;
  shown.editor.focus();
  const inserted = shown.editor.insertContent([tagNode(tag), { type: "text", text: " " }]);
  if (inserted) shown.sync();
  return inserted;
}

/** Gives the composer of `threadId` (`null`: the home page's) the focus, when it is shown. */
export function focusComposer(threadId: string | null): void {
  editors.get(threadId ?? HOME)?.editor.focus();
}

/**
 * "追问它" under a guest's reply: its model answers the conversation's next message too, and the
 * composer takes the focus.
 */
export function followUpWith(threadId: string, model: ModelSelection): void {
  setTurnOverride(threadId, model);
  editors.get(threadId)?.editor.focus();
}

function startSend(key: ComposerKey, rev: number | null) {
  const token = new ComposerSend(rev);
  pendingSends.set(new Map(untracked(pendingSends)).set(key, token));
  return token;
}

function finishSend(key: ComposerKey, token: ComposerSend) {
  const pending = untracked(pendingSends);
  if (pending.get(key) !== token) return;
  const next = new Map(pending);
  next.delete(key);
  pendingSends.set(next);
}

function clearSent(key: ComposerKey, token: ComposerSend) {
  const storageKey = draftKey(key);
  const current = draftStore.get(storageKey);
  if (untracked(pendingSends).get(key) !== token || !token.canClear(current?.rev ?? null)) return;
  const shown = editors.get(key);
  if (current) void draftStore.delete(storageKey, { immediate: true, expectedRev: current.rev });
  recalledDrafts.delete(key);
  if (shown) {
    shown.editor.setContent("");
    shown.sync();
  }
}

const resolvedHomeModel = (homeChoice: ModelSelection | null) => {
  const settings = orchestration().settings;
  return resolveHomeModel({
    homeChoice,
    settingsDefault: settings.defaultModel,
    live: providers(),
    cache: providerCache(),
    disabledProviders: settings.disabledProviders,
  });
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

/** The home page's choices, until made (falling back to settings defaults): kept while the composer switches views. */
interface HomeChoices {
  model: Signal<ModelSelection | null>;
  mode: Signal<PermissionMode | null>;
}

/**
 * A queued message as the composer showing `source` holds it: as it was written when remembered, else from its text
 * with the models and conversations it picked as tags again, so that sent unchanged it says what it said.
 */
function queuedDoc(entry: QueueEntry, source: boolean, codec: MarkdownCodec): DocNode {
  const remembered = sentDoc(entry.id, entry.text, entry.references);
  if (isComposerDoc(remembered)) return inView(remembered, source, codec);
  const from = messageHoles(
    entry.text,
    entry.references,
    (p) => providerDisplayName(p, providers()),
    (id) => orchestration().threads.get(id)?.title,
  );
  return source ? sourceDoc(from) : formattedDoc(from, codec);
}

/** The composer of each conversation shown now, for "edit" on its queued messages (`editQueuedInComposer`). */
const queueTakers = new Map<string, (entry: QueueEntry) => void>();
/** The composer of each conversation shown now, for Markdown put in from elsewhere (`insertInComposer`). */
const textTakers = new Map<string, (text: string) => void>();

/**
 * Markdown text (diff notes) after what is typed in the composer of `threadId`, which takes the focus with
 * the caret at the end; into the conversation's draft when its composer is not shown. Nothing is sent.
 */
export function insertInComposer(threadId: string, text: string): void {
  const take = textTakers.get(threadId);
  if (take) return take(text);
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
      position: 0,
      steering: false,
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
          tooltip={t("composer.cancelTurnOverride")}
          onPress={props.onCancel}
          class="group h-5 w-5 items-center justify-center rounded-full hover:bg-primary/15"
        >
          <Icon name="close" size={12} class="text-primary" />
        </BaseButton>
      </View>
    </View>
  );
}

/** `pane`: where it shows (the main view, the home page's, or the side panel); its keys act on its own conversation. */
export function Composer(props: { thread: Thread | null; pane?: Pane }) {
  const home: HomeChoices = { model: signal(null), mode: signal(null) };
  // A change of view (settings › general) makes the box anew, the draft converted (`inView`); the notice above stays.
  // What waits to run shows at the end of the conversation (`Queued.tsx`).
  return (
    <View class={`mx-auto w-full ${conversationWidthClass()} gap-1.5 px-6 pb-4`}>
      <ComposerDock thread={props.thread} pane={props.pane ?? "main"} />
      <If
        when={composerSource()}
        else={<ComposerBox thread={props.thread} pane={props.pane ?? "main"} source={false} home={home} />}
      >
        <ComposerBox thread={props.thread} pane={props.pane ?? "main"} source home={home} />
      </If>
    </View>
  );
}

/** The composer's box in one view: formatted Markdown, or its source (`source`). */
function ComposerBox(props: { thread: Thread | null; pane: Pane; source: boolean; home: HomeChoices }) {
  const key: ComposerKey = props.thread?.id ?? HOME;
  const pane = untracked(() => props.pane);
  const source = untracked(() => props.source);
  const empty = signal(true);
  /** Whether the editor holds sendable text or tags (same source of truth as `submit()`). */
  const hasText = signal(false);
  /** What is typed is a slash command: it waits for the turn to end, never steers it. */
  const slash = signal(false);
  const homeModel = props.home.model;
  const homeMode = props.home.mode;
  const running = () => (props.thread ? orchestration().activeTurns.has(props.thread.id) : false);
  // Withdraw a cached manual home choice as soon as live detection rejects or settings disables its provider (R2-2).
  effect(() => {
    if (props.thread) return;
    const chosen = homeModel();
    if (!chosen) return;
    if (isProviderRejectedByLive(chosen.provider, providers(), orchestration().settings.disabledProviders)) {
      homeModel.set(null);
    }
  });
  /** The default model, while its provider is ready; else the first ready provider's default. */
  const selection = () => props.thread?.model ?? resolvedHomeModel(homeModel());
  const mode = (): PermissionMode => {
    if (props.thread) return props.thread.permissionMode;
    const { providerPermissionModes, defaultPermissionMode } = orchestration().settings;
    const provider = selection()?.provider;
    return homeMode() ?? providerPermissionOverride(providerPermissionModes, provider) ?? defaultPermissionMode;
  };
  const applied = () => (props.thread ? (liveSessions().get(props.thread.id)?.appliedPermissionMode ?? null) : null);
  const sending = () => pendingSends().has(key);
  const branch = useComposerBranch(props.thread, sending);

  /** The message ↑ brought back while the editor still shows it unchanged; carried over in the draft. */
  let browsing: Recalled | null = recalledDrafts.get(key) ?? null;

  /** `steer`: into the running turn; ignored when no turn runs here. */
  const submit = async (steer = false) => {
    const doc = editor.getJSON() as DocNode;
    /** What the editor says: the draft and the editor are cleared once a send of it was accepted. */
    const shown = hasVisibleContent(doc) ? sendableText(textOf(doc)) : "";
    const submittedRev = draftStore.get(draftKey(key))?.rev ?? null;
    // A message brought back with ↑ and sent unchanged goes as it went the first time: its text and references,
    // also where the editor could only show it without its tags (`stores/sentDocs.ts`).
    const recalled = browsing;
    const again = recalled?.message;
    const references = again ? [...again.references] : threadTags(doc);
    // Remembered for ↑ only when it has tags: plain text comes back from the text itself.
    const tagged: ComposerDoc | undefined = hasTags(doc) ? { source, json: doc } : undefined;
    const text = again ? again.text : shown;
    if ((!text && attachmentsOf(key).length === 0) || sending()) return;
    if (!props.thread) {
      const rest = consumeWorktreeCommand(doc);
      if (rest) {
        editor.setContent(rest as RichNodeJSON);
        saveDraft();
        branch.toggle();
        editor.focus();
        return;
      }
    }
    // `/side 问题` or `/btw 问题`: the side chat opens and takes the question with its resources; nothing
    // goes to this one. The draft stays until the question went.
    const sideQuestion = props.thread && props.thread.origin !== "side" ? parseSideCommand(text) : null;
    if (props.thread && sideQuestion !== null) {
      const ready = readyAttachments(key);
      if ("problem" in ready) {
        showToast(ready.problem, { tone: "error" });
        return;
      }
      const { resources } = ready;
      const token = startSend(key, submittedRev);
      try {
        const { opened, sent } = await openSideChat(props.thread.id, { question: sideQuestion, resources });
        if (opened && sent && browsing === recalled) {
          browsing = null;
          clearSent(key, token);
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
          browsing = null;
          clearSent(key, token);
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
          browsing = null;
          clearSent(key, token);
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
      const thread = props.thread;
      // "本轮 → X", or a single `@` tag locked to reply in place: that model answers it, the conversation's stays.
      const record = turnOverrides().get(thread.id) ?? null;
      const set = record ? turnOverrideFor(thread.model, record.model) : null;
      // A message brought back with ↑ and sent unchanged goes where it went the first time, unless a model is set
      // for this turn; anything else as its tags say.
      const override = again
        ? (set ?? turnOverrideFor(thread.model, again.sentTo))
        : oneTurnModel(
            thread.model,
            set,
            text,
            modelTagTexts(doc),
            catalogEntry,
            (p) => providerCapabilities(p, providers()).ultracode,
          ).model;
      const token = startSend(key, submittedRev);
      try {
        if (await sendMessage(thread.id, text, resources, references, tagged, steer && running(), override)) {
          // Read further up, the user sees where the message went (and the conversation follows again).
          scrollPaneToEnd(pane, thread.id);
          // Only what this send was: a recall made while it was on its way stays, draft and all.
          if (browsing === recalled) {
            browsing = null;
            clearSent(key, token);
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
      const model = selection();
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
      const isolation = homeIsolation();
      const token = startSend(HOME, submittedRev);
      let created: string | null = null;
      let threadSend: ComposerSend | null = null;
      let draftMoved = false;
      try {
        // The draft and the pending send go with the new conversation: if sending fails there, the draft is
        // still there to edit. If the user edited Home (even a trailing newline on an attachment-only send) while
        // `thread.create` was in flight, keep their new Home edit intact instead of wiping it (R1-5).
        const threadId = await startConversation(
          text,
          resources,
          model,
          mode(),
          (id) => {
            if (
              isolation &&
              (homeIsolation() !== isolation ||
                homeProjectId() !== isolation.projectId ||
                pendingSends().has(id) ||
                draftStore.get(threadDraftKey(id)) ||
                attachmentsOf(id).length > 0 ||
                editors.has(id))
            )
              return false;
            if (token.canClear(draftStore.get(HOME_DRAFT_KEY)?.rev ?? null)) {
              // move() updates the cache synchronously, before its asynchronous persistence flush.
              void draftStore.move(HOME_DRAFT_KEY, threadDraftKey(id), { overwrite: false });
              if (draftStore.get(HOME_DRAFT_KEY)) return false;
              draftMoved = true;
              recalledDrafts.delete(HOME);
              const home = editors.get(HOME);
              home?.editor.setContent("");
              home?.sync();
            }
            if (homeIsolation() === isolation) homeIsolation.set(null);
            created = id;
            threadSend = startSend(id, submittedRev);
            moveAttachments(HOME, id);
            return true;
          },
          references,
          homeProjectId(),
          tagged,
          override,
          isolation,
        );
        if (threadId) {
          if (draftMoved && threadSend) clearSent(threadId, threadSend);
          clearSentAttachments(threadId, resources);
        }
      } finally {
        finishSend(HOME, token);
        if (created !== null && threadSend) finishSend(created, threadSend);
      }
    }
    if (editors.get(key)?.editor === editor && currentPane() === pane) editor.focus();
  };
  /** Tasks this conversation delegated that still run: stopping it stops them too. */
  const tasksRunning = () =>
    props.thread !== null &&
    [...orchestration().tasks.values()].some(
      (task) =>
        task.requesterThreadId === props.thread?.id &&
        (task.status === "running" || task.status === "pending_approval"),
    );
  const stop = () => {
    if (!props.thread) return;
    if (running() ? !orchestration().activeTurns.get(props.thread.id)?.interruptRequestedAt : tasksRunning()) {
      void interruptTurn(props.thread.id);
    }
  };
  /**
   * Esc: in the side panel it stops that conversation's own turn alone, never the tasks it delegated (its stop
   * button still stops them all); in the main view as the stop button does.
   */
  const escapeStop = () => {
    if (pane !== "side") return stop();
    if (props.thread && running() && !orchestration().activeTurns.get(props.thread.id)?.interruptRequestedAt) {
      void interruptTurnOnly(props.thread.id);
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
              references: e.item.references,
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
    // As it was written, tags and all, when remembered (`stores/sentDocs.ts`); else its text as the user saw it.
    const doc = message ? sentDoc(message.id, message.text, message.references) : null;
    if (isComposerDoc(doc)) editor.setContent(inView(doc, source, codec) as RichNodeJSON);
    // A message of nothing but markers shows as written rather than as an empty editor that still sends.
    else {
      const shown = message ? shownText(message.text, message.references) : "";
      editor.setContent(
        textInView(message && shown.trim() === "" ? message.text : shown, source, codec) as RichNodeJSON,
      );
    }
    browsing =
      message && step.position !== null
        ? { position: step.position, message, doc: JSON.stringify(editor.getJSON()) }
        : null;
    saveDraft();
    editor.focus();
  };

  // Reply suggestion: grey placeholder text in an empty composer once the turn is over. Typing
  // dismisses it for good; Tab or → fills it in without sending. A turn undone takes its suggestion with it.
  const dismissed = signal<string | null>(null);
  const suggestion = () => {
    if (!props.thread || running()) return null;
    const s = liveSessions().get(props.thread.id)?.suggestion;
    if (!s || dismissed() === s.turnId) return null;
    const loaded = conversations().get(props.thread.id);
    if (loaded?.status === "ready" && (loaded.state.turns.get(s.turnId)?.undoneAt ?? null) !== null) return null;
    return s;
  };
  const shownSuggestion = () => (empty() ? (suggestion()?.text ?? null) : null);
  const accept = () => {
    const text = untracked(shownSuggestion);
    if (!text) return;
    editor.setContent(textInView(text, source, codec) as RichNodeJSON);
    saveDraft();
    editor.focus();
  };

  const {
    editor,
    history,
    accept: acceptKeys,
    send: sendKey,
    cycle: cycleKey,
    codec,
  } = makeEditor(
    {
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
            (e) => e.origin === "user" && !e.steering,
          );
          const last = mine.at(-1);
          if (last) return void editQueuedInComposer(last);
        }
        browse(direction);
      },
      accept,
      pasteAsFile: (text) => addPastedText(key, text),
      pastedMentions: (text, html) => {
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
    },
    source,
  );
  /** The message a document of this composer says. */
  const textOf = (doc: DocNode) => messageText(doc, source ? undefined : codec);
  effect(() => {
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
    if (next) void changeModel(next);
  };
  const menus = attachMenus(editor, {
    provider: () => selection()?.provider ?? null,
    skillPrefix: () => providerSkillPrefix(selection()?.provider, providers()),
    commands: () => providers()?.find((p) => p.provider === selection()?.provider)?.commands ?? null,
    commandTarget: () => {
      const provider = selection()?.provider;
      const snapshot = providers()?.find((p) => p.provider === provider);
      const scope = snapshot?.capabilities.commandScope;
      if (!provider || !scope || snapshot?.status.state !== "ready") return null;
      const thread = props.thread;
      const projectId = thread ? thread.projectId : homeProjectId();
      if (!projectId && scope === "project") return null;
      return thread ? { provider, threadId: thread.id } : { provider, projectId };
    },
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
      });
    },
    searchFiles: (query) => searchFiles(props.thread?.id ?? null, untracked(homeProjectId), query, MENU_LIMIT),
    // Naming a model is for delegating: not in a conversation at the nesting limit.
    models: () => (canNameModels(props.thread) ? modelEntries(mentionableProviders()) : []),
    commandsError: () => {
      const snapshot = providers()?.find((p) => p.provider === selection()?.provider);
      if (!snapshot) return null;
      if (snapshot.discoveryError) return snapshot.discoveryError;
      const status = snapshot.status;
      if (status.state === "ready" || status.state === "checking") return null;
      return "message" in status ? status.message : `${status.version} < ${status.minimum}`;
    },
    retryCommands: () => {
      const provider = selection()?.provider;
      if (provider) void refreshProvider(provider);
    },
    act: (action) => void act(action),
  });

  const syncEditorState = (doc?: DocNode) => {
    const isEmpty = editor.isEmpty;
    empty.set(isEmpty);
    if (isEmpty) {
      hasText.set(false);
      branch.draft.set("");
      slash.set(false);
      return;
    }
    const json = doc ?? (editor.getJSON() as DocNode);
    const text = textOf(json);
    hasText.set(hasVisibleContent(json) && sendableText(text) !== "");
    if (!props.thread) branch.draft.set(text);
    slash.set(isSlashCommand(text));
  };

  function saveDraft() {
    if (editor.isEmpty) {
      void draftStore.delete(draftKey(key));
      recalledDrafts.delete(key);
      syncEditorState();
    } else {
      const json = editor.getJSON() as DocNode;
      const text = textOf(json);
      void draftStore.set(draftKey(key), { source, json }, text);
      if (browsing) recalledDrafts.set(key, browsing);
      else recalledDrafts.delete(key);
      syncEditorState(json);
    }
  }
  // A queued message taken back to edit (`editQueuedInComposer`), before what is typed: that is read first, as the
  // editor reads Markdown by holding it.
  if (typeof key === "string") {
    const take = (entry: QueueEntry) => {
      const typed = editor.isEmpty ? [] : ((editor.getJSON() as DocNode).content ?? []);
      const queued = queuedDoc(entry, source, codec);
      editor.setContent({ type: "doc", content: [...(queued.content ?? []), ...typed] } as RichNodeJSON);
      browsing = null;
      saveDraft();
      editor.focus();
    };
    queueTakers.set(key, take);
    const takeText = (text: string) => {
      const typed = editor.isEmpty ? [] : ((editor.getJSON() as DocNode).content ?? []);
      const added = textInView(text, source, codec);
      editor.setContent({ type: "doc", content: [...typed, ...(added.content ?? [])] } as RichNodeJSON);
      browsing = null;
      saveDraft();
      editor.run(focusAt("end"));
    };
    textTakers.set(key, takeText);
    cleanup(() => {
      if (queueTakers.get(key) === take) queueTakers.delete(key);
      if (textTakers.get(key) === takeText) textTakers.delete(key);
    });
  }
  const saved = draftStore.get(draftKey(key));
  if (saved) editor.setContent(inView(saved.doc, source, codec) as RichNodeJSON);
  // The draft was saved as the recalled message, unchanged: what the editor shows now is that message.
  if (browsing) browsing = { ...browsing, doc: JSON.stringify(editor.getJSON()) };
  syncEditorState();
  history.capturing = editor.isEmpty || browsing !== null;
  editor.on("revision", () => {
    untracked(pendingSends).get(key)?.onEdit();
    if (browsing && JSON.stringify(editor.getJSON()) !== browsing.doc) browsing = null;
    history.capturing = editor.isEmpty || browsing !== null;
    if (!editor.isEmpty) {
      const s = untracked(suggestion);
      if (s) dismissed.set(s.turnId);
    }
    saveDraft();
  });
  editors.set(key, {
    editor,
    sync: () => syncEditorState(),
    saveDraft: () => saveDraft(),
    applyDraft: (entry, force = false) => {
      if (!force && !editor.isEmpty) return;
      editor.setContent(inView(entry.doc, source, codec) as RichNodeJSON);
      browsing = null;
      syncEditorState(entry.doc.json);
    },
    clearDraft: () => {
      browsing = null;
      if (!editor.isEmpty) {
        editor.setContent("");
        syncEditorState();
      }
    },
  });
  const unsubClear = onDraftsCleared(() => {
    recalledDrafts.delete(key);
    browsing = null;
    if (!editor.isEmpty) {
      editor.setContent("");
      syncEditorState();
    }
  });
  cleanup(() => {
    unsubClear();
    void flushDrafts();
    if (editors.get(key)?.editor === editor) editors.delete(key);
  });

  const changeModel = (next: ModelSelection): void | Promise<boolean> => {
    if (props.thread) {
      // The model set for the next message alone, once the conversation's own: nothing left to set. Only once the
      // switch went through: a failed one keeps it.
      const threadId = props.thread.id;
      const record = turnOverrides().get(threadId) ?? null;
      const becomesOwn = record !== null && turnOverrideFor(next, record.model) === null;
      return setModel(threadId, next).then((ok) => {
        if (ok && becomesOwn) consumeTurnOverride(threadId, record);
        return ok;
      });
    }
    homeModel.set(next);
  };
  /** From the menu and ⇧Tab alike: full access always comes with its warning. */
  const changeMode = (next: PermissionMode) => {
    if (next === "full") showToast(t("composer.fullAccessToast"));
    if (props.thread) void setPermissionMode(props.thread.id, next);
    else homeMode.set(next);
  };

  const hasDraft = () => hasText() || attachmentsOf(key).length > 0;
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
  /** The `@` button: types `@` where the caret is (it opens after any character), so its menu opens as if typed. */
  const typeAt = () => {
    editor.focus();
    editor.run(insertText("@"));
  };

  /** ⌘/ opens the model menu. */
  const menuRequest = signal<ModelMenuRequest | null>(null);
  const openModelMenu = () => {
    menuRequest.set({ seq: (untracked(menuRequest)?.seq ?? 0) + 1 });
  };
  const menuKeys = {
    modelMenu: openModelMenu,
  };
  // Esc (stop: its key is fixed, it closes menus and dialogs too), the permission key, ⌘L and the model menu reach
  // the composer of the pane with the focus through the pane router (`panes.ts`), as the user set them.
  const editorFocused = signal(false);
  registerPaneComposer(pane, {
    editorFocused,
    stop: escapeStop,
    cycleMode: () => changeMode(nextPermissionMode(untracked(mode))),
    focus: () => editor.focus(),
    ...menuKeys,
  });
  // Global summon and the like ask for the focus: the composer of the pane with the keys takes it.
  let focusSeen = untracked(composerFocusRequest);
  effect(() => {
    const request = composerFocusRequest();
    if (request === focusSeen) return;
    focusSeen = request;
    untracked(() => {
      if (currentPane() === pane) editor.focus();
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
    editorFocused,
  );
  bindShortcuts(
    {
      quota: () => quotaOpen.set(!quotaOpen()),
      ...menuKeys,
    },
    { when: "always", overFocused: true },
    () => editorFocused() && currentPane() === pane && !modalOpen(),
  );
  // Another permission key than ⇧Tab (it needs ⌘, ⌃ or ⌥, so no input method composes with it) reaches this
  // conversation from the editor too.
  bindShortcuts(
    { permission: () => dispatchPaneKey(pane, "permission") },
    { when: "always", overFocused: true },
    () => editorFocused() && shortcuts().permission !== PERMISSION_EDITOR_KEY,
  );
  const takeAppKeys = () => editorFocused.set(true);
  const releaseAppKeys = () => editorFocused.set(false);
  const blockingHint = () => (running() ? blockingPromptComposerHint(props.thread?.id ?? null, pane) : null);
  const softYield = () => blockingHint() !== null && shownSuggestion() === null && !editorFocused();

  return (
    <View class="gap-1.5">
      <View
        class={`relative gap-1 rounded-[18px] border bg-card px-3 pb-2 pt-2.5 ${
          softYield() ? "border-border/60" : "border-border"
        }`}
        style={{ boxShadow: softYield() ? "0 1px 4px rgba(0, 0, 0, 0.02)" : "0 2px 10px rgba(0, 0, 0, 0.04)" }}
        onFileDrop={(e) => {
          for (const uri of e.uris) addLocalFile(key, uri);
        }}
      >
        <If when={props.thread ? turnOverrideOf(props.thread) : null}>
          {(model) => (
            <TurnModelTag model={model()} onCancel={() => props.thread && setTurnOverride(props.thread.id, null)} />
          )}
        </If>
        <ComposerImages composerKey={key} />
        <AttachmentBar composerKey={key} />
        <RichEditor
          editor={editor}
          accessibilityLabel={t("composer.inputA11y")}
          placeholder={
            shownSuggestion() ??
            (softYield()
              ? blockingHint()!
              : running()
                ? t("composer.placeholderRunning")
                : t("composer.placeholderIdle"))
          }
          pasteMaxSize={ATTACHMENT_MAX_BYTES}
          onPasteFiles={({ paste }) => {
            for (const file of paste.files) addBytes(key, file.name, file.mime, file.data);
            for (const file of paste.tooLarge) tooLarge(file.name);
            for (const uri of paste.uris) addLocalFile(key, uri);
          }}
          // Digits of one width throughout, so a list typed as source (`1.` to `9.`) lines up too.
          class={`max-h-48 min-h-[56px] ${composerText()} text-foreground tabular-nums ${readingFont()}`}
          classes={editorClasses()}
          bubbleMenu={menus.bubble()}
          bubbleMenuPlacement="top"
          bubbleMenuOffset={8}
          onFocus={takeAppKeys}
          onBlur={releaseAppKeys}
        />
        <View class="flex-row items-center gap-1">
          <IconButton
            icon="attach"
            label={t("composer.addAttachment")}
            size="sm"
            onPress={() => void pickAttachments(key)}
          />
          <IconButton
            icon="at"
            label={props.thread?.origin === "side" ? t("composer.mentionFile") : t("composer.mentionModelOrFile")}
            size="sm"
            onPress={typeAt}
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
            tooltip={showStop() || running() ? actionLabel() : undefined}
            disabled={!showStop() && sendDisabled()}
            onPress={() => {
              if (!showStop()) void submit();
              else if (!running()) stop();
              else if (props.thread) void interruptTurn(props.thread.id);
            }}
            class={`h-7 w-7 items-center justify-center rounded-full ${ACTION_MOTION} ${showStop() ? "bg-foreground hover:bg-foreground/85" : sendDisabled() ? "bg-foreground/10" : "bg-action hover:bg-action-hover"}`}
          >
            <View
              class={`absolute inset-0 items-center justify-center ${ACTION_MARK} ${showStop() ? ACTION_MARK_HIDDEN : ""}`}
            >
              <Icon name="send" size={16} class={sendDisabled() ? "text-muted-foreground" : "text-action-foreground"} />
            </View>
            <View
              class={`absolute inset-0 items-center justify-center ${ACTION_MARK} ${showStop() ? "" : ACTION_MARK_HIDDEN}`}
            >
              <View class="h-[9px] w-[9px] rounded-[2px] bg-background" />
            </View>
          </BaseButton>
        </View>
      </View>
      <View class="min-w-0 flex-row items-center gap-1 px-1">
        <WorkspaceContext control={branch} />
        <PermissionPicker
          mode={mode()}
          applied={applied()}
          placement={props.thread ? "top" : "bottom"}
          onChange={changeMode}
        />
      </View>
    </View>
  );
}

deviceCache.onClear(() => {
  pendingSends.set(new Map());
  recalledDrafts.clear();
  turnOverrides.set(new Map());
});

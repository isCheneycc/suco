// Reactive device-local store for unsent new-session drafts (up to 3 parked in the sidebar + 1 active scratch
// + detached in-flight sending drafts). Persists non-empty text drafts (`drafts` + optional `scratch`) together
// with model, reasoning effort, permission mode, and project in `suco.homeDrafts` (`schemaVersion: 1`).
import { randomUUID } from "crypto";
import { computed, effect, signal, Storage, untracked } from "nsh";
import type { ModelSelection, PermissionMode } from "@suco/protocol/client";
import type { StoredDraft, StoredDraftDoc } from "../stores/drafts.ts";
import {
  activeHomeDraftOf,
  clearVolatileHomeDrafts,
  completeSentHomeDraft,
  createHomeDraftPersistence,
  discardParkedHomeDraft,
  findHomeDraft,
  hasHomeDraftContent,
  hasHomeDraftText,
  HOME_DRAFTS_MAX,
  type HomeDraft,
  type HomeDraftsState,
  isParkedHomeDraft,
  openBlankHomeDraft,
  openParkedHomeDraft,
  parkOrCleanActiveDraft,
  reconcileStateModels,
  restoreDiscardedHomeDraft,
  setDraftDoc,
  setDraftMode,
  setDraftModel,
  setDraftProject,
  settleInFlightHomeDraft,
  touchDraft,
  undoHomeDraftEviction,
} from "../stores/homeDrafts.ts";
import { deviceCache, orchestration, providers } from "../stores/host.ts";
import { dismissToast, showToast, toast } from "../stores/toast.ts";
import { mainView, registerHomeNavigation, showHomeView } from "../stores/ui.ts";
import { t } from "./i18n.ts";

const ERROR_TOAST_COOLDOWN_MS = 15_000;
let lastSaveToastAt = 0;

function errorDetail(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return t("drafts.storageFallbackError");
}

/** Unique non-string symbol keys per home draftId so no home draft can collide with thread IDs in maps. */
const composerKeys = new Map<string, symbol>();

export function homeComposerKey(draftId: string): symbol {
  let key = composerKeys.get(draftId);
  if (!key) {
    key = Symbol(`home:${draftId}`);
    composerKeys.set(draftId, key);
  }
  return key;
}

export function homeDraftIdForComposerKey(key: unknown): string | null {
  if (typeof key !== "symbol") return null;
  for (const [id, sym] of composerKeys) {
    if (sym === key) return id;
  }
  return null;
}

/** Runtime hooks registered by Composer & WorkspaceContext so `platform/homeDrafts.ts` stays free of UI imports. */
export interface HomeDraftRuntimeHooks {
  captureEditor?: (draftId: string) => void;
  focusHomeEditor?: () => void;
  isSending?: (draftId: string) => boolean;
  hasAttachments?: (draftId: string) => boolean;
  clearAttachments?: (draftId: string) => void;
  detachIsolation?: (draftId: string) => unknown;
  reattachIsolation?: (draftId: string, snapshot: unknown) => void;
  clearIsolation?: (draftId: string) => void;
}

const runtime: HomeDraftRuntimeHooks = {};

export function registerHomeDraftRuntime(hooks: HomeDraftRuntimeHooks): void {
  Object.assign(runtime, hooks);
}

export interface HomeDraftSendHandle {
  readonly draftId: string;
  readonly sendId: number;
  readonly isCurrent: () => boolean;
  settled: boolean;
}

let sendSeq = 0;
const activeSendIds = new Map<string, number>();

export function beginHomeDraftSend(draftId: string): HomeDraftSendHandle {
  const sendId = ++sendSeq;
  const isCurrent = deviceCache.capture();
  activeSendIds.set(draftId, sendId);
  return { draftId, sendId, isCurrent, settled: false };
}

const hasAttachments = (draftId: string): boolean => runtime.hasAttachments?.(draftId) ?? false;
const isSending = (draftId: string): boolean => (runtime.isSending?.(draftId) ?? false) || activeSendIds.has(draftId);
const sendTokenOf = (draftId: string): number | undefined => activeSendIds.get(draftId);

function scheduleFocusHomeEditor(): void {
  setTimeout(() => {
    if (untracked(mainView).kind === "home") runtime.focusHomeEditor?.();
  }, 0);
}

/** Remembers the last project explicitly picked for new sessions during this app run (matching prior `homeProject` UX). */
export const lastHomeProject = signal<string | null | undefined>(undefined);

function resolvedDefaultProjectForNewDraft(): string | null {
  const state = untracked(orchestration);
  const last = untracked(lastHomeProject);
  const id = last !== undefined ? last : state.settings.defaultProjectId;
  return id && state.projects.has(id) ? id : null;
}

function scratchDefaultProjectId(): string | null {
  const scratch = untracked(homeDraftsState).scratch;
  return scratch ? untracked(() => homeDraftProjectId(scratch.id)) : resolvedDefaultProjectForNewDraft();
}

export const homeDraftsState = signal<HomeDraftsState>({
  activeId: "",
  scratch: null,
  parked: [],
  inFlight: [],
});

const persistence = createHomeDraftPersistence({
  storage: Storage,
  newId: () => randomUUID(),
  onChange: (next) => homeDraftsState.set(next),
  onError: (what, error) => {
    console.warn(`[client] homeDrafts ${what} failed:`, error);
    if (what === "save") {
      const now = Date.now();
      if (now - lastSaveToastAt >= ERROR_TOAST_COOLDOWN_MS) {
        lastSaveToastAt = now;
        showToast(t("drafts.saveFailed", { error: errorDetail(error) }), { tone: "error" });
      }
    }
  },
});

homeDraftsState.set(persistence.getState());

export const parkedHomeDrafts = computed(() => homeDraftsState().parked);
export const activeHomeDraft = computed(() => activeHomeDraftOf(homeDraftsState()));
export const activeHomeDraftId = computed(() => activeHomeDraft().id);

export function getHomeDraft(draftId: string): HomeDraft | undefined {
  return findHomeDraft(untracked(homeDraftsState), draftId);
}

/** Reactive resolved project ID for a given draft (defaults to the active Home draft). */
export function homeDraftProjectId(draftId?: string): string | null {
  const state = homeDraftsState();
  const draft = draftId !== undefined ? findHomeDraft(state, draftId) : activeHomeDraftOf(state);
  const orch = orchestration();
  let raw: string | null | undefined;
  if (draft && draft.projectId !== undefined) {
    raw = draft.projectId;
  } else if (draft && isParkedHomeDraft(state, draft.id)) {
    raw = orch.settings.defaultProjectId;
  } else {
    const last = lastHomeProject();
    raw = last !== undefined ? last : orch.settings.defaultProjectId;
  }
  return raw && orch.projects.has(raw) ? raw : null;
}

// ---------- Undo snapshot bound to Toast lifetime (P1-03, P1-04, P1-06, P2-05) ----------
// Attachments stay alive in `ComposerAttachments`'s `pending` map under `homeComposerKey(draftId)` while the Undo
// window is open so in-flight uploads settle normally (P1-06), and are released immediately when the Toast expires,
// is dismissed, is replaced, or is invalidated by conflicting new content (P2-05).

type UndoEntry =
  | {
      kind: "discard";
      token: number;
      toastId: number;
      draft: HomeDraft;
      isolation: unknown;
    }
  | {
      kind: "evict";
      token: number;
      toastId: number;
      evicted: HomeDraft;
      isolation: unknown;
      parkedInsteadId: string;
    };

let undoSeq = 0;
let pendingUndo: UndoEntry | null = null;

function undoDraftId(entry: UndoEntry | null): string | null {
  if (!entry) return null;
  return entry.kind === "discard" ? entry.draft.id : entry.evicted.id;
}

function cleanupDraftVolatile(draftId: string): void {
  if (isSending(draftId)) return;
  runtime.clearAttachments?.(draftId);
  runtime.clearIsolation?.(draftId);
  composerKeys.delete(draftId);
}

/** Releases composer symbol keys for any draft IDs no longer referenced by state, undo, or in-flight sends (P2-05). */
function pruneReleasedComposerKeys(): void {
  const state = untracked(homeDraftsState);
  const protectedId = undoDraftId(pendingUndo);
  for (const id of composerKeys.keys()) {
    if (id === protectedId || isSending(id) || findHomeDraft(state, id)) continue;
    runtime.clearAttachments?.(id);
    runtime.clearIsolation?.(id);
    composerKeys.delete(id);
  }
}

function disposePendingUndo(opts: { dismiss?: boolean } = {}): void {
  if (!pendingUndo) return;
  const old = pendingUndo;
  pendingUndo = null;
  if (opts.dismiss) dismissToast(old.toastId);
  const id = undoDraftId(old)!;
  if (!findHomeDraft(untracked(homeDraftsState), id)) cleanupDraftVolatile(id);
}

/**
 * Invalidates an active Undo toast whenever new content in `scratch` would conflict with restoring the undone draft
 * (prevents P1-03 overwriting new scratch `E` and P1-04 silent eviction when 3 parked + non-empty scratch exist).
 */
function invalidateConflictingUndo(): void {
  if (!pendingUndo) return;
  const state = untracked(homeDraftsState);
  const scratchHasContent =
    state.scratch !== null && hasHomeDraftContent(state.scratch, hasAttachments(state.scratch.id));
  if (!scratchHasContent) return;
  if (pendingUndo.kind === "evict" || state.parked.length >= HOME_DRAFTS_MAX) {
    disposePendingUndo({ dismiss: true });
  }
}

function handleEvictedDraft(evicted: HomeDraft, parkedInsteadId: string): void {
  disposePendingUndo();
  const state = untracked(homeDraftsState);
  const scratchHasContent =
    state.scratch !== null && hasHomeDraftContent(state.scratch, hasAttachments(state.scratch.id));
  if (scratchHasContent) {
    // Do not show a doomed Undo button when 3 parked + 1 non-empty scratch already occupy all slots (P1-03).
    cleanupDraftVolatile(evicted.id);
    showToast(t("sidebar.draftLimitEvicted", { max: HOME_DRAFTS_MAX }));
    return;
  }
  const token = ++undoSeq;
  const isolation = runtime.detachIsolation?.(evicted.id);
  // Keep `evicted`'s attachments alive in `pending` until Undo expires or is superseded (P1-06).
  const toastId = showToast(t("sidebar.draftLimitEvicted", { max: HOME_DRAFTS_MAX }), {
    action: {
      label: t("threads.undo"),
      run: () => undoPendingHomeDraft(token),
    },
  });
  pendingUndo = { kind: "evict", token, toastId, evicted, isolation, parkedInsteadId };
}

function undoPendingHomeDraft(token: number): void {
  if (!pendingUndo || pendingUndo.token !== token) return;
  captureActiveHomeEditor();
  if (!pendingUndo || pendingUndo.token !== token) return;
  const entry = pendingUndo;
  const state = untracked(homeDraftsState);
  const scratchHasContent =
    state.scratch !== null && hasHomeDraftContent(state.scratch, hasAttachments(state.scratch.id));
  const now = Date.now();

  if (entry.kind === "discard") {
    let ok = false;
    let shouldOpenHome = false;
    void persistence.updateState(
      (current) => {
        const res = restoreDiscardedHomeDraft(current, entry.draft, {
          scratchHasContent,
          now,
          max: HOME_DRAFTS_MAX,
        });
        ok = res.ok;
        shouldOpenHome = res.openHome;
        return res.state;
      },
      { persist: (before, after) => (before === after ? "none" : "immediate"), userEdit: true },
    );
    if (!ok) {
      disposePendingUndo({ dismiss: true });
      return;
    }
    pendingUndo = null;
    if (entry.isolation !== undefined) runtime.reattachIsolation?.(entry.draft.id, entry.isolation);
    if (shouldOpenHome) {
      showHomeView();
      scheduleFocusHomeEditor();
    }
    pruneReleasedComposerKeys();
    return;
  }

  let ok = false;
  let shouldOpenHome = false;
  void persistence.updateState(
    (current) => {
      const res = undoHomeDraftEviction(current, entry.evicted, entry.parkedInsteadId, {
        scratchHasContent,
        now,
        max: HOME_DRAFTS_MAX,
      });
      ok = res.ok;
      shouldOpenHome = res.openHome;
      return res.state;
    },
    { persist: (before, after) => (before === after ? "none" : "immediate"), userEdit: true },
  );
  if (!ok) {
    disposePendingUndo({ dismiss: true });
    return;
  }
  pendingUndo = null;
  if (entry.isolation !== undefined) runtime.reattachIsolation?.(entry.evicted.id, entry.isolation);
  if (shouldOpenHome) {
    showHomeView();
    scheduleFocusHomeEditor();
  }
  pruneReleasedComposerKeys();
}

// ---------- Mutations ----------

export function updateHomeDraftDoc(
  draftId: string,
  doc: StoredDraftDoc | null,
  text: string,
  opts: { immediate?: boolean } = {},
): Promise<void> {
  const work = persistence.updateState((current) => setDraftDoc(current, draftId, doc, text, Date.now()).state, {
    persist: (before, after) => {
      if (before === after) return "none";
      const prev = findHomeDraft(before, draftId);
      const next = findHomeDraft(after, draftId);
      const hadText = prev ? hasHomeDraftText(prev) : false;
      const hasTextNow = next ? hasHomeDraftText(next) : false;
      if (!hadText && !hasTextNow && !isParkedHomeDraft(after, draftId)) return "none";
      return opts.immediate ? "immediate" : "debounced";
    },
    userEdit: true,
  });
  invalidateConflictingUndo();
  return work;
}

/** Updates `lastUsedAt` (persisted debounced for text-bearing drafts, P2-04) and checks Undo conflict on attachment edits. */
export function touchHomeDraftAttachments(draftId: string): void {
  void persistence.updateState((current) => touchDraft(current, draftId, Date.now()), {
    persist: (before, after) => {
      if (before === after) return "none";
      const next = findHomeDraft(after, draftId);
      return next && hasHomeDraftText(next) ? "debounced" : "none";
    },
    userEdit: false,
  });
  invalidateConflictingUndo();
}

export function updateHomeDraftModel(draftId: string, model: ModelSelection | null): void {
  void persistence.updateState((current) => setDraftModel(current, draftId, model, Date.now()).state, {
    persist: (before, after) => {
      if (before === after) return "none";
      const next = findHomeDraft(after, draftId);
      return next && (hasHomeDraftText(next) || isParkedHomeDraft(after, draftId)) ? "immediate" : "none";
    },
    userEdit: true,
  });
}

export function updateHomeDraftMode(draftId: string, mode: PermissionMode | null): void {
  void persistence.updateState((current) => setDraftMode(current, draftId, mode, Date.now()).state, {
    persist: (before, after) => {
      if (before === after) return "none";
      const next = findHomeDraft(after, draftId);
      return next && (hasHomeDraftText(next) || isParkedHomeDraft(after, draftId)) ? "immediate" : "none";
    },
    userEdit: true,
  });
}

/** Updates a draft's project (defaults to the active Home draft) and remembers it for future blank sessions. */
export function updateHomeDraftProject(projectId: string | null, draftId?: string): void {
  const id = draftId ?? untracked(activeHomeDraftId);
  lastHomeProject.set(projectId);
  void persistence.updateState((current) => setDraftProject(current, id, projectId, Date.now()).state, {
    persist: (before, after) => {
      if (before === after) return "none";
      const next = findHomeDraft(after, id);
      return next && (hasHomeDraftText(next) || isParkedHomeDraft(after, id)) ? "immediate" : "none";
    },
    userEdit: true,
  });
}

/** Called from `startConversation`'s `onCreated` commit point once the thread has been created on the Host. */
export function finishSentHomeDraft(
  handle: HomeDraftSendHandle,
  opts: { textMoved: boolean; hasRemainingAttachments: boolean; modelRev: number; modeRev: number },
): void {
  if (handle.settled || !handle.isCurrent()) return;
  const defaultScratchProject = scratchDefaultProjectId();
  void persistence.updateState(
    (current) =>
      completeSentHomeDraft(current, handle.draftId, {
        textMoved: opts.textMoved,
        hasRemainingAttachments: opts.hasRemainingAttachments,
        modelRev: opts.modelRev,
        modeRev: opts.modeRev,
        hasAttachments,
        isSending,
        sendToken: sendTokenOf,
        scratchDefaultProjectId: defaultScratchProject,
        newId: () => randomUUID(),
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      }).state,
    {
      persist: (before, after) => (before === after ? "none" : "immediate"),
      userEdit: true,
    },
  );
  pruneReleasedComposerKeys();
}

/**
 * Settles a Home send handle once `onCreated` commits or `startConversation` finishes/fails in `finally` (P1-02, P1-03):
 * - Idempotent per `HomeDraftSendHandle`: once settled in `onCreated`, a later `finally` cannot touch a newer send.
 * - Generation-checked via `deviceCache.capture()`: stale sends settling after `deviceCache.onClear` never evict or write.
 * - Token-matched via `expectedSendToken`: only evacuates an `inFlight` draft owned by this exact send instance.
 */
export function settleHomeDraftSend(handle: HomeDraftSendHandle): void {
  if (handle.settled) return;
  handle.settled = true;
  if (!handle.isCurrent()) return;
  if (activeSendIds.get(handle.draftId) === handle.sendId) {
    activeSendIds.delete(handle.draftId);
  }
  let parkedDraft: HomeDraft | null = null;
  let evicted: HomeDraft | null = null;
  void persistence.updateState(
    (current) => {
      const res = settleInFlightHomeDraft(current, handle.draftId, {
        hasAttachments,
        expectedSendToken: handle.sendId,
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      });
      parkedDraft = res.parkedDraft;
      evicted = res.evicted;
      return res.state;
    },
    {
      persist: (before, after) => (before === after ? "none" : "immediate"),
      userEdit: true,
    },
  );
  if (evicted && parkedDraft) handleEvictedDraft(evicted, (parkedDraft as HomeDraft).id);
  pruneReleasedComposerKeys();
}

/** Manually discards a parked draft from the sidebar with a one-click Undo toast. */
export function discardHomeDraft(draftId: string): void {
  if (isSending(draftId)) return;
  runtime.captureEditor?.(draftId);
  let discarded: HomeDraft | null = null;
  void persistence.updateState(
    (current) => {
      const res = discardParkedHomeDraft(current, draftId, {
        newId: () => randomUUID(),
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      });
      discarded = res.discarded;
      return res.state;
    },
    {
      persist: (before, after) => (before === after ? "none" : "immediate"),
      userEdit: true,
    },
  );
  if (!discarded) return;
  const target: HomeDraft = discarded;
  disposePendingUndo();
  const postState = untracked(homeDraftsState);
  const scratchHasContent =
    postState.scratch !== null && hasHomeDraftContent(postState.scratch, hasAttachments(postState.scratch.id));
  if (postState.parked.length >= HOME_DRAFTS_MAX && scratchHasContent) {
    // An orphaned overflow draft filled the freed slot while scratch is non-empty; omit doomed Undo (P2-01).
    cleanupDraftVolatile(target.id);
    showToast(t("sidebar.draftDiscarded"));
    pruneReleasedComposerKeys();
    return;
  }
  const token = ++undoSeq;
  const isolation = runtime.detachIsolation?.(target.id);
  // Keep `target`'s attachments alive in `pending` until Undo expires or is superseded (P1-06).
  const toastId = showToast(t("sidebar.draftDiscarded"), {
    action: {
      label: t("threads.undo"),
      run: () => undoPendingHomeDraft(token),
    },
  });
  pendingUndo = { kind: "discard", token, toastId, draft: target, isolation };
  pruneReleasedComposerKeys();
}

// ---------- Navigation hooks registered with `stores/ui.ts` ----------

function captureActiveHomeEditor(): void {
  const activeId = untracked(activeHomeDraftId);
  if (activeId) runtime.captureEditor?.(activeId);
}

function persistedChanged(before: HomeDraftsState, after: HomeDraftsState): boolean {
  if (before.parked.length !== after.parked.length) return true;
  for (let i = 0; i < before.parked.length; i++) {
    if (before.parked[i] !== after.parked[i]) return true;
  }
  if (before.inFlight.length !== after.inFlight.length) return true;
  for (let i = 0; i < before.inFlight.length; i++) {
    if (before.inFlight[i] !== after.inFlight[i]) return true;
  }
  const prevScratchText = before.scratch ? hasHomeDraftText(before.scratch) : false;
  const nextScratchText = after.scratch ? hasHomeDraftText(after.scratch) : false;
  if (prevScratchText !== nextScratchText) return true;
  if (prevScratchText && before.scratch !== after.scratch) return true;
  return false;
}

function handleLeaveHome(): void {
  captureActiveHomeEditor();
  const parkingDefaultProjectId = scratchDefaultProjectId();
  let parkedDraft: HomeDraft | null = null;
  let evicted: HomeDraft | null = null;
  let removedEmpty: HomeDraft | null = null;
  void persistence.updateState(
    (current) => {
      const res = parkOrCleanActiveDraft(current, {
        hasAttachments,
        isSending,
        sendToken: sendTokenOf,
        parkingDefaultProjectId,
        newId: () => randomUUID(),
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      });
      parkedDraft = res.parkedDraft;
      evicted = res.evicted;
      removedEmpty = res.removedEmpty;
      return res.state;
    },
    {
      persist: (before, after) =>
        parkedDraft !== null || evicted !== null || removedEmpty !== null || persistedChanged(before, after)
          ? "immediate"
          : "none",
      userEdit: true,
    },
  );
  if (removedEmpty) cleanupDraftVolatile((removedEmpty as HomeDraft).id);
  if (evicted && parkedDraft) handleEvictedDraft(evicted, (parkedDraft as HomeDraft).id);
  pruneReleasedComposerKeys();
}

function handleOpenBlankHome(onHome: boolean, projectId?: string | null): void {
  if (onHome) captureActiveHomeEditor();
  // Capture `scratch`'s resolved project BEFORE mutating `lastHomeProject` (P1-01 Path A, P1-02).
  const parkingDefaultProjectId = scratchDefaultProjectId();
  if (projectId !== undefined) lastHomeProject.set(projectId);
  const fallbackProjectId = untracked(lastHomeProject);
  let parkedDraft: HomeDraft | null = null;
  let evicted: HomeDraft | null = null;
  let removedEmpty: HomeDraft | null = null;
  void persistence.updateState(
    (current) => {
      const res = openBlankHomeDraft(current, {
        onHome,
        hasAttachments,
        isSending,
        sendToken: sendTokenOf,
        parkingDefaultProjectId,
        newDraftProjectId: projectId,
        fallbackProjectId,
        newId: () => randomUUID(),
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      });
      parkedDraft = res.parkedDraft;
      evicted = res.evicted;
      removedEmpty = res.removedEmpty;
      return res.state;
    },
    {
      persist: (before, after) =>
        parkedDraft !== null || evicted !== null || removedEmpty !== null || persistedChanged(before, after)
          ? "immediate"
          : "none",
      userEdit: true,
    },
  );
  if (removedEmpty) cleanupDraftVolatile((removedEmpty as HomeDraft).id);
  if (evicted && parkedDraft) handleEvictedDraft(evicted, (parkedDraft as HomeDraft).id);
  pruneReleasedComposerKeys();
  if (onHome) scheduleFocusHomeEditor();
}

function handleOpenParkedDraft(onHome: boolean, draftId: string): boolean {
  if (onHome) captureActiveHomeEditor();
  const parkingDefaultProjectId = scratchDefaultProjectId();
  let found = false;
  let parkedDraft: HomeDraft | null = null;
  let evicted: HomeDraft | null = null;
  let removedEmpty: HomeDraft | null = null;
  void persistence.updateState(
    (current) => {
      const res = openParkedHomeDraft(current, draftId, {
        onHome,
        hasAttachments,
        isSending,
        sendToken: sendTokenOf,
        parkingDefaultProjectId,
        newId: () => randomUUID(),
        now: Date.now(),
        max: HOME_DRAFTS_MAX,
      });
      found = res.found;
      parkedDraft = res.parkedDraft;
      evicted = res.evicted;
      removedEmpty = res.removedEmpty;
      return res.state;
    },
    {
      persist: (before, after) =>
        parkedDraft !== null || evicted !== null || removedEmpty !== null || persistedChanged(before, after)
          ? "immediate"
          : "none",
      userEdit: true,
    },
  );
  if (removedEmpty) cleanupDraftVolatile((removedEmpty as HomeDraft).id);
  if (evicted && parkedDraft) handleEvictedDraft(evicted, (parkedDraft as HomeDraft).id);
  pruneReleasedComposerKeys();
  if (found && onHome) scheduleFocusHomeEditor();
  return found;
}

registerHomeNavigation({
  onLeaveHome: handleLeaveHome,
  onOpenBlankHome: handleOpenBlankHome,
  onOpenParkedDraft: handleOpenParkedDraft,
});

// ---------- Startup load, legacy migration, live reconciliation, toast sync & flush ----------

let syncStarted = false;

export async function loadHomeDrafts(): Promise<void> {
  await persistence.load();
  if (!syncStarted) {
    syncStarted = true;
    // Live catalog / disabled-provider reconciliation across all Home drafts.
    effect(() => {
      const live = providers();
      const disabled = orchestration().settings.disabledProviders;
      untracked(() => {
        const current = homeDraftsState();
        const next = reconcileStateModels(current, live, disabled);
        if (next !== current) {
          const changedOnDisk =
            next.parked.some((d, i) => d !== current.parked[i] && hasHomeDraftText(d)) ||
            (next.scratch !== current.scratch && next.scratch !== null && hasHomeDraftText(next.scratch));
          void persistence.updateState(() => next, {
            persist: changedOnDisk ? "debounced" : "none",
            userEdit: false,
          });
        }
      });
    });
    // Bind Undo snapshot cleanup strictly to its Toast's lifetime (expiry, manual dismiss, replacement, P2-05).
    effect(() => {
      const currentToast = toast();
      if (!pendingUndo) return;
      if (currentToast === null || currentToast.id !== pendingUndo.toastId) {
        untracked(() => disposePendingUndo());
      }
    });
  }
}

export function migrateLegacyHomeDraft(legacy: StoredDraft | undefined): Promise<boolean> {
  return persistence.migrateLegacyHomeDraft(legacy);
}

export function clearLegacyHomeMigrationMarker(): Promise<void> {
  return persistence.clearLegacyHomeMigrationMarker();
}

export function flushHomeDrafts(): Promise<void> {
  captureActiveHomeEditor();
  return persistence.flush();
}

deviceCache.onClear(() => {
  // Invalidate active send handles and cancel any pending write first so environment mismatch/revocation
  // never lets stale sends evict drafts or clobber disk (P1-02, P1-06, P1-07).
  activeSendIds.clear();
  persistence.cancelPendingWrite();
  disposePendingUndo();
  lastHomeProject.set(undefined);
  void persistence.updateState(
    (current) => clearVolatileHomeDrafts(current, { newId: () => randomUUID(), now: Date.now(), max: HOME_DRAFTS_MAX }),
    { persist: "none" },
  );
  pruneReleasedComposerKeys();
});

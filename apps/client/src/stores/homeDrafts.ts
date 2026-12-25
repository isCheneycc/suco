// Multi-draft unsent new-session store (up to 3 parked drafts in the sidebar + 1 active scratch composer
// + detached in-flight sending drafts that must not trigger spurious LRU eviction while `thread.create` runs).
// Persists non-empty text drafts (`drafts` up to 3 parked + optional `scratch` + optional `inFlight` crash guard)
// together with their model, reasoning effort, permission mode, and project in `suco.homeDrafts` (`schemaVersion: 1`).
// Pure (no NSH imports) so node:test covers every transition, LRU eviction, lossless undo, CAS send reset,
// live catalog reconciliation, and storage write-protection rule.
import {
  ModelSelection,
  PermissionMode,
  type ProviderId,
  type ProviderSnapshot,
  shownText,
} from "@suco/protocol/client";
import { visibleCyberPrograms } from "./effortPalette.ts";
import {
  CLIENT_STORAGE,
  formatStorageBlockedReason,
  isPlainObject,
  isQuotaStorageError,
  parseStorageEnvelope,
  readStorageEnvelope,
  serializeVersionedPayload,
  type StorageBlockedReason,
  type StorageInvalidReason,
} from "./clientStorage.ts";
import {
  DRAFT_DEBOUNCE_MS,
  DRAFT_MAX_BYTES,
  type DraftStorage,
  fitDraftToLimit,
  isEmptyDraft,
  isValidDraftDoc,
  type StoredDraft,
  type StoredDraftDoc,
} from "./drafts.ts";
import { isProviderRejectedByLive } from "./providerCache.ts";
import { nearestSupportedEffort } from "./providerEfforts.ts";

export { isQuotaStorageError };

export const HOME_DRAFTS_STORAGE_KEY = CLIENT_STORAGE.homeDrafts.key;
/** Maximum number of unsent new-session drafts parked in the sidebar (most recently used win). */
export const HOME_DRAFTS_MAX = 3;
/**
 * Maximum serialized UTF-8 byte length of a single persisted home draft.
 * Reserves 2 KiB headroom over `DRAFT_MAX_BYTES` (64 KiB) so any valid legacy `HOME_DRAFT_KEY` draft
 * migrates losslessly together with model, permission mode, project, and timestamps (P2-03).
 */
export const HOME_DRAFT_MAX_BYTES = DRAFT_MAX_BYTES + 2048;
/** Maximum serialized UTF-8 byte length of the entire persisted `suco.homeDrafts` payload. */
export const HOME_DRAFTS_MAX_TOTAL_BYTES = 384 * 1024;
/** Debounce delay before writing typing changes to Storage. */
export const HOME_DRAFT_DEBOUNCE_MS = DRAFT_DEBOUNCE_MS;

export interface StoredHomeDraft {
  id: string;
  doc: StoredDraftDoc;
  text: string;
  model: ModelSelection | null;
  permissionMode: PermissionMode | null;
  /** `undefined`: follow `settings.defaultProjectId`; `null`: explicit "no project"; `string`: explicit project ID. */
  projectId?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Most recent open/edit/attachment timestamp for true LRU ordering; defaults to `updatedAt`. */
  lastUsedAt?: number;
}

/** In-memory unsent new-session draft with per-field monotonic revisions for concurrent send CAS guards. */
export interface HomeDraft {
  id: string;
  doc: StoredDraftDoc | null;
  text: string;
  model: ModelSelection | null;
  permissionMode: PermissionMode | null;
  projectId: string | null | undefined;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number;
  docRev: number;
  modelRev: number;
  modeRev: number;
  /**
   * Runtime-only send-instance owner stamped when a sending draft detaches into `inFlight` (never persisted, P1-02):
   * - `number`: owned by an active `startConversation` request (`0` fallback if caller omits a token).
   * - `undefined`: recovered from disk or orphaned by `deviceCache.onClear` (no active send; eligible for promotion
   *   back into `parked` as soon as a slot opens, P2-01).
   */
  sendToken?: number;
}

export interface HomeDraftsState {
  /** ID of the draft currently shown in `HomeView` (always resolves to a draft in `parked` or `scratch`). */
  activeId: string;
  /**
   * Unparked new-session composer (not listed in the sidebar yet), or `null`.
   * May coexist with `activeId` pointing at a parked draft so blank scratch model/mode choices (P2-01)
   * or a startup-restored scratch draft under `launchView === "last"` (P1-01) are never dropped.
   */
  scratch: HomeDraft | null;
  /** Up to `HOME_DRAFTS_MAX` (3) parked unsent sessions displayed at the top of the sidebar, newest created first. */
  parked: readonly HomeDraft[];
  /**
   * Detached drafts whose `startConversation` is still in flight after the user navigated away (P1-03, P1-05):
   * excluded from LRU eviction until creation settles (discarded on success, parked on failure/residual edits),
   * and persisted as a crash-safety copy until confirmed (P1-04).
   */
  inFlight: readonly HomeDraft[];
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

export function createBlankHomeDraft(
  id: string,
  now: number,
  projectId: string | null | undefined = undefined,
): HomeDraft {
  return {
    id,
    doc: null,
    text: "",
    model: null,
    permissionMode: null,
    projectId,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: now,
    docRev: 0,
    modelRev: 0,
    modeRev: 0,
  };
}

export function createInitialHomeDraftsState(
  id: string,
  now: number,
  projectId: string | null | undefined = undefined,
): HomeDraftsState {
  const scratch = createBlankHomeDraft(id, now, projectId);
  return { activeId: scratch.id, scratch, parked: [], inFlight: [] };
}

export function findHomeDraft(state: HomeDraftsState, draftId: string): HomeDraft | undefined {
  if (state.scratch?.id === draftId) return state.scratch;
  return state.parked.find((d) => d.id === draftId) ?? state.inFlight.find((d) => d.id === draftId);
}

export function activeHomeDraftOf(state: HomeDraftsState): HomeDraft {
  if (state.scratch?.id === state.activeId) return state.scratch;
  const parked = state.parked.find((d) => d.id === state.activeId);
  if (parked) return parked;
  if (state.scratch) return state.scratch;
  if (state.parked.length > 0) return state.parked[0]!;
  return createBlankHomeDraft(state.activeId, 0);
}

export function isParkedHomeDraft(state: HomeDraftsState, draftId: string): boolean {
  return state.parked.some((d) => d.id === draftId);
}

export function hasHomeDraftText(draft: Pick<HomeDraft, "doc">): boolean {
  return draft.doc !== null && !isEmptyDraft(draft.doc.json);
}

export function hasHomeDraftContent(draft: Pick<HomeDraft, "doc">, hasAttachments: boolean): boolean {
  return hasHomeDraftText(draft) || hasAttachments;
}

/** Single-line sidebar preview for an unsent draft's text content. */
export function homeDraftPreviewText(text: string): string {
  return shownText(text).replace(/\s+/g, " ").trim();
}

export function modelSelectionEquals(a: ModelSelection | null, b: ModelSelection | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.effort === b.effort &&
    a.speed === b.speed &&
    a.ultracode === b.ultracode &&
    (a.cyber ?? null) === (b.cyber ?? null) &&
    Boolean(a.effortInherited) === Boolean(b.effortInherited)
  );
}

/**
 * Reconciles a stored/selected Home `ModelSelection` against live provider snapshots and disabled settings:
 * - While `live === null` or the provider is still `checking`/discovering (`models === null`), keeps `choice` (SWR).
 * - When disabled or rejected by live detection (`not_installed`, `not_logged_in`, `error`, `discoveryError`, empty),
 *   withdraws to `null` so Home falls back to the default model.
 * - When the live catalog is ready, drops selections whose model disappeared and clamps unsupported effort/speed/cyber/ultracode.
 */
export function reconcileHomeModel(
  choice: ModelSelection | null,
  live: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): ModelSelection | null {
  if (choice === null) return null;
  if (isProviderRejectedByLive(choice.provider, live, disabledProviders)) return null;
  if (live === null) return choice;
  const snapshot = live.find((p) => p.provider === choice.provider);
  if (!snapshot) return null;
  if (snapshot.status.state !== "ready" || snapshot.models === null || snapshot.discoveryError !== null) {
    return choice;
  }
  const info = snapshot.models.find((m) => m.id === choice.model);
  if (!info) return null;

  let nextEffort = choice.effort;
  if (nextEffort !== null) {
    if (info.efforts.length === 0) {
      nextEffort = null;
    } else if (!info.efforts.includes(nextEffort)) {
      nextEffort = nearestSupportedEffort(nextEffort, info.efforts, info.defaultEffort);
    }
  }
  const nextEffortInherited = nextEffort !== null && Boolean(choice.effortInherited);
  const nextSpeed =
    choice.speed !== null && !info.speeds.some((s) => s.id === choice.speed && s.available !== false)
      ? null
      : choice.speed;
  const allowedCyber = visibleCyberPrograms(info.cyberPrograms);
  const nextCyber =
    choice.cyber !== undefined && choice.cyber !== null && !allowedCyber.includes(choice.cyber)
      ? undefined
      : choice.cyber;
  const nextUltracode = choice.ultracode && !snapshot.capabilities.ultracode ? false : choice.ultracode;

  if (
    nextEffort === choice.effort &&
    nextEffortInherited === Boolean(choice.effortInherited) &&
    nextSpeed === choice.speed &&
    nextCyber === choice.cyber &&
    nextUltracode === choice.ultracode
  ) {
    return choice;
  }
  return {
    provider: choice.provider,
    model: choice.model,
    effort: nextEffort,
    speed: nextSpeed,
    ultracode: nextUltracode,
    ...(nextCyber !== undefined ? { cyber: nextCyber } : {}),
    ...(nextEffortInherited ? { effortInherited: true } : {}),
  };
}

function updateDraftById(
  state: HomeDraftsState,
  draftId: string,
  updater: (draft: HomeDraft) => HomeDraft,
): { state: HomeDraftsState; changed: boolean } {
  if (state.scratch?.id === draftId) {
    const next = updater(state.scratch);
    if (next === state.scratch) return { state, changed: false };
    return { state: { ...state, scratch: next }, changed: true };
  }
  const index = state.parked.findIndex((d) => d.id === draftId);
  if (index >= 0) {
    const current = state.parked[index]!;
    const next = updater(current);
    if (next === current) return { state, changed: false };
    const parked = [...state.parked];
    parked[index] = next;
    return { state: { ...state, parked }, changed: true };
  }
  const inFlightIdx = state.inFlight.findIndex((d) => d.id === draftId);
  if (inFlightIdx >= 0) {
    const current = state.inFlight[inFlightIdx]!;
    const next = updater(current);
    if (next === current) return { state, changed: false };
    const inFlight = [...state.inFlight];
    inFlight[inFlightIdx] = next;
    return { state: { ...state, inFlight }, changed: true };
  }
  return { state, changed: false };
}

export function setDraftDoc(
  state: HomeDraftsState,
  draftId: string,
  doc: StoredDraftDoc | null,
  text: string,
  now: number,
): { state: HomeDraftsState; changed: boolean } {
  const empty = doc === null || isEmptyDraft(doc.json);
  const isScratch = state.scratch?.id === draftId;
  return updateDraftById(state, draftId, (draft) => {
    if (empty) {
      if (draft.doc === null && draft.text === "") return draft;
      return { ...draft, doc: null, text: "", docRev: draft.docRev + 1, updatedAt: now, lastUsedAt: now };
    }
    // Stamp `createdAt` when a brand-new blank scratch receives its first content so new drafts land at the top,
    // while already-parked drafts keep their original `createdAt` and never jump when clicked or edited.
    const createdAt = isScratch && draft.docRev === 0 && !hasHomeDraftText(draft) ? now : draft.createdAt;
    return { ...draft, doc, text, createdAt, docRev: draft.docRev + 1, updatedAt: now, lastUsedAt: now };
  });
}

export function setDraftModel(
  state: HomeDraftsState,
  draftId: string,
  model: ModelSelection | null,
  now: number,
): { state: HomeDraftsState; changed: boolean } {
  return updateDraftById(state, draftId, (draft) => {
    if (modelSelectionEquals(draft.model, model)) return draft;
    const isParked = isParkedHomeDraft(state, draftId);
    const touched = isParked || hasHomeDraftText(draft);
    return {
      ...draft,
      model,
      modelRev: draft.modelRev + 1,
      updatedAt: touched ? now : draft.updatedAt,
      lastUsedAt: touched ? now : draft.lastUsedAt,
    };
  });
}

export function setDraftMode(
  state: HomeDraftsState,
  draftId: string,
  permissionMode: PermissionMode | null,
  now: number,
): { state: HomeDraftsState; changed: boolean } {
  return updateDraftById(state, draftId, (draft) => {
    if (draft.permissionMode === permissionMode) return draft;
    const isParked = isParkedHomeDraft(state, draftId);
    const touched = isParked || hasHomeDraftText(draft);
    return {
      ...draft,
      permissionMode,
      modeRev: draft.modeRev + 1,
      updatedAt: touched ? now : draft.updatedAt,
      lastUsedAt: touched ? now : draft.lastUsedAt,
    };
  });
}

export function setDraftProject(
  state: HomeDraftsState,
  draftId: string,
  projectId: string | null | undefined,
  now: number,
): { state: HomeDraftsState; changed: boolean } {
  return updateDraftById(state, draftId, (draft) => {
    if (draft.projectId === projectId) return draft;
    const isParked = isParkedHomeDraft(state, draftId);
    const touched = isParked || hasHomeDraftText(draft);
    return {
      ...draft,
      projectId,
      updatedAt: touched ? now : draft.updatedAt,
      lastUsedAt: touched ? now : draft.lastUsedAt,
    };
  });
}

/** Updates a draft's `lastUsedAt` (e.g. when adding/removing attachments or explicitly revisiting a card, P2-02). */
export function touchDraft(state: HomeDraftsState, draftId: string, now: number): HomeDraftsState {
  return updateDraftById(state, draftId, (draft) => (draft.lastUsedAt >= now ? draft : { ...draft, lastUsedAt: now }))
    .state;
}

/** Reconciles every in-memory draft's `model` against settled live snapshots and disabled providers. */
export function reconcileStateModels(
  state: HomeDraftsState,
  live: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): HomeDraftsState {
  let changed = false;
  let nextScratch = state.scratch;
  if (nextScratch && nextScratch.model !== null) {
    const reconciled = reconcileHomeModel(nextScratch.model, live, disabledProviders);
    if (!modelSelectionEquals(nextScratch.model, reconciled)) {
      nextScratch = { ...nextScratch, model: reconciled, modelRev: nextScratch.modelRev + 1 };
      changed = true;
    }
  }
  const reconcileList = (list: readonly HomeDraft[]): readonly HomeDraft[] => {
    let copy: HomeDraft[] | null = null;
    for (let i = 0; i < list.length; i++) {
      const draft = list[i]!;
      if (draft.model === null) continue;
      const reconciled = reconcileHomeModel(draft.model, live, disabledProviders);
      if (!modelSelectionEquals(draft.model, reconciled)) {
        copy ??= [...list];
        copy[i] = { ...draft, model: reconciled, modelRev: draft.modelRev + 1 };
        changed = true;
      }
    }
    return copy ?? list;
  };
  const nextParked = reconcileList(state.parked);
  const nextInFlight = reconcileList(state.inFlight);
  if (!changed) return state;
  return { ...state, scratch: nextScratch, parked: nextParked, inFlight: nextInFlight };
}

/**
 * Stable display order for parked sidebar cards: newest created first (`createdAt` DESC) so clicking
 * or editing an existing card never shuffles cards in the sidebar.
 */
function sortParkedDrafts(drafts: readonly HomeDraft[], preferFirstId?: string): HomeDraft[] {
  return [...drafts].toSorted((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (preferFirstId) {
      if (a.id === preferFirstId) return -1;
      if (b.id === preferFirstId) return 1;
    }
    return a.id.localeCompare(b.id);
  });
}

function lruBefore(
  a: Pick<HomeDraft, "lastUsedAt" | "updatedAt" | "createdAt">,
  b: Pick<HomeDraft, "lastUsedAt" | "updatedAt" | "createdAt">,
): boolean {
  if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt < b.lastUsedAt;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt;
  return a.createdAt < b.createdAt;
}

/**
 * Enforces the `max` parked cap by evicting the least-recently-used non-protected entry (`lastUsedAt` ASC)
 * while preserving the remaining entries' stable display order (`createdAt` DESC).
 */
function enforceParkedCap(
  sorted: readonly HomeDraft[],
  max: number,
  protectedIds?: ReadonlySet<string>,
): { kept: HomeDraft[]; evicted: HomeDraft[] } {
  if (sorted.length <= max) return { kept: [...sorted], evicted: [] };
  const list = [...sorted];
  const evicted: HomeDraft[] = [];
  while (list.length > max) {
    let evictIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (protectedIds?.has(list[i]!.id)) continue;
      if (evictIdx === -1 || lruBefore(list[i]!, list[evictIdx]!)) {
        evictIdx = i;
      }
    }
    if (evictIdx === -1) {
      evictIdx = 0;
      for (let i = 1; i < list.length; i++) {
        if (lruBefore(list[i]!, list[evictIdx]!)) evictIdx = i;
      }
    }
    evicted.push(list.splice(evictIdx, 1)[0]!);
  }
  return { kept: list, evicted };
}

/**
 * Promotes recovered/orphaned `inFlight` drafts (`sendToken === undefined`, e.g. from full-slots crash recovery
 * or `deviceCache.onClear`) into `parked` ONLY when genuinely free sidebar slots exist (reserving slots for any
 * active in-flight sends `sendToken !== undefined` so a failed send never evicts another draft, P1-01, P2-01).
 */
export function promoteOrphanedInFlight(state: HomeDraftsState, max = HOME_DRAFTS_MAX): HomeDraftsState {
  if (state.inFlight.length === 0) return state;
  const activeSending = state.inFlight.filter((d) => d.sendToken !== undefined).length;
  const available = max - state.parked.length - activeSending;
  if (available <= 0) return state;
  const orphaned = state.inFlight
    .filter((d) => d.sendToken === undefined)
    .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  if (orphaned.length === 0) return state;
  const promoted = orphaned.slice(0, available);
  const promotedIds = new Set(promoted.map((d) => d.id));
  const nextParked = sortParkedDrafts([...state.parked, ...promoted]);
  const nextInFlight = state.inFlight.filter((d) => !promotedIds.has(d.id));
  return { ...state, parked: nextParked, inFlight: nextInFlight };
}

/** Ensures `activeId` always resolves to a draft in `scratch` or `parked` (P2-01, P2-03). */
function ensureValidActive(state: HomeDraftsState, opts: { newId: () => string; now: number }): HomeDraftsState {
  if (state.scratch?.id === state.activeId || state.parked.some((d) => d.id === state.activeId)) {
    return state;
  }
  const nextScratch = state.scratch ?? createBlankHomeDraft(opts.newId(), opts.now);
  return { ...state, activeId: nextScratch.id, scratch: nextScratch };
}

export interface LeaveDraftOptions {
  hasAttachments: (draftId: string) => boolean;
  /** Whether a draft currently has `startConversation` in flight (detached into `inFlight`, excluded from LRU eviction, P1-03, P1-05). */
  isSending?: (draftId: string) => boolean;
  /** Active send-instance token for a sending draft so stale `finally` calls cannot settle newer sends (P1-02). */
  sendToken?: (draftId: string) => number | undefined;
  /** Resolved project of the outgoing draft if its `projectId === undefined` when parked into the sidebar. */
  parkingDefaultProjectId: string | null;
  /** Optional parked draft ID that must not be evicted if parking overflows `max` (e.g. the card just clicked). */
  protectId?: string;
  newId: () => string;
  now: number;
  max?: number;
}

export interface LeaveDraftResult {
  state: HomeDraftsState;
  parkedDraft: HomeDraft | null;
  evicted: HomeDraft | null;
  removedEmpty: HomeDraft | null;
}

function attachInFlightDraft(
  list: readonly HomeDraft[],
  draft: HomeDraft,
  sendToken: number | undefined,
): readonly HomeDraft[] {
  const stamped: HomeDraft = { ...draft, sendToken: sendToken ?? 0 };
  const idx = list.findIndex((d) => d.id === draft.id);
  if (idx === -1) return [...list, stamped];
  const next = [...list];
  next[idx] = stamped;
  return next;
}

/**
 * Parks a non-empty scratch draft into the sidebar (enforcing the 3-draft LRU cap) or cleans up an emptied
 * parked draft when the user navigates away from the active Home composer.
 * - Sending drafts (`isSending`, both scratch AND parked) detach into `inFlight` stamped with their `sendToken`
 *   so they neither occupy a parked slot nor get evicted while `thread.create` runs (P1-02, P1-03, P1-05).
 * - Empty scratch drafts stay intact in `state.scratch` so their chosen model/effort/mode survive switching away and back.
 * - Removing an emptied parked draft or pruning capacity always keeps `activeId` valid (P2-01, P2-03).
 */
export function parkOrCleanActiveDraft(state: HomeDraftsState, opts: LeaveDraftOptions): LeaveDraftResult {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  const isSending = opts.isSending ?? (() => false);
  const current = findHomeDraft(state, state.activeId);
  if (!current) return { state: ensureValidActive(state, opts), parkedDraft: null, evicted: null, removedEmpty: null };

  const hasContent = hasHomeDraftContent(current, opts.hasAttachments(current.id));

  if (state.scratch?.id === current.id) {
    if (!hasContent) {
      return { state, parkedDraft: null, evicted: null, removedEmpty: null };
    }
    const lockedProject = current.projectId === undefined ? opts.parkingDefaultProjectId : current.projectId;
    const createdAt = current.docRev === 0 && !hasHomeDraftText(current) ? opts.now : current.createdAt;
    const entry: HomeDraft = { ...current, createdAt, projectId: lockedProject, sendToken: undefined };
    if (isSending(current.id)) {
      const blank = createBlankHomeDraft(opts.newId(), opts.now);
      const nextInFlight = attachInFlightDraft(state.inFlight, entry, opts.sendToken?.(entry.id));
      return {
        state: { activeId: blank.id, scratch: blank, parked: state.parked, inFlight: nextInFlight },
        parkedDraft: null,
        evicted: null,
        removedEmpty: null,
      };
    }
    // Detach any other parked drafts that are currently sending so they don't eat into the 3-slot cap (P1-03).
    const sendingParked = state.parked.filter((d) => isSending(d.id));
    const eligibleParked = sendingParked.length > 0 ? state.parked.filter((d) => !isSending(d.id)) : state.parked;
    let nextInFlight = state.inFlight;
    for (const d of sendingParked) {
      nextInFlight = attachInFlightDraft(nextInFlight, d, opts.sendToken?.(d.id));
    }
    const protectedIds = new Set<string>([entry.id]);
    if (opts.protectId) protectedIds.add(opts.protectId);
    const sorted = sortParkedDrafts([entry, ...eligibleParked], entry.id);
    const { kept, evicted } = enforceParkedCap(sorted, max, protectedIds);
    const nextState = promoteOrphanedInFlight(
      ensureValidActive({ activeId: entry.id, scratch: null, parked: kept, inFlight: nextInFlight }, opts),
      max,
    );
    return {
      state: nextState,
      parkedDraft: kept.some((d) => d.id === entry.id) ? entry : null,
      evicted: evicted[0] ?? null,
      removedEmpty: null,
    };
  }

  // Currently editing a parked draft.
  if (isSending(current.id)) {
    // Detach the sending parked draft into `inFlight` without promoting orphaned drafts into its temporary slot,
    // so if `thread.create` fails it can return to `parked` without evicting another draft (P1-01, P1-03).
    const nextParked = state.parked.filter((d) => d.id !== current.id);
    const nextInFlight = attachInFlightDraft(state.inFlight, current, opts.sendToken?.(current.id));
    const nextScratch = state.scratch ?? createBlankHomeDraft(opts.newId(), opts.now);
    return {
      state: { activeId: nextScratch.id, scratch: nextScratch, parked: nextParked, inFlight: nextInFlight },
      parkedDraft: null,
      evicted: null,
      removedEmpty: null,
    };
  }
  if (!hasContent) {
    const nextParked = state.parked.filter((d) => d.id !== current.id);
    const nextScratch = state.scratch ?? createBlankHomeDraft(opts.newId(), opts.now);
    return {
      state: promoteOrphanedInFlight(
        { activeId: nextScratch.id, scratch: nextScratch, parked: nextParked, inFlight: state.inFlight },
        max,
      ),
      parkedDraft: null,
      evicted: null,
      removedEmpty: current,
    };
  }
  // Keep existing parked card order stable when leaving an active parked draft (no jump on click/edit).
  return {
    state,
    parkedDraft: null,
    evicted: null,
    removedEmpty: null,
  };
}

export interface OpenBlankOptions {
  onHome: boolean;
  hasAttachments: (draftId: string) => boolean;
  isSending?: (draftId: string) => boolean;
  sendToken?: (draftId: string) => number | undefined;
  /** Resolved project of `scratch` if it gets parked (captured BEFORE updating `lastHomeProject`, P1-02). */
  parkingDefaultProjectId: string | null;
  /** Explicit target project when opened via sidebar project `+`; `undefined` for normal `⌘N` / New Session. */
  newDraftProjectId?: string | null;
  /** Default/remembered project applied ONLY when creating a brand-new blank draft (never overwrites an existing scratch, P2-02). */
  fallbackProjectId?: string | null;
  newId: () => string;
  now: number;
  max?: number;
}

export interface OpenDraftTransition {
  state: HomeDraftsState;
  parkedDraft: HomeDraft | null;
  evicted: HomeDraft | null;
  removedEmpty: HomeDraft | null;
}

/**
 * Opens or focuses a New Session composer (`⌘N`, compose button, or sidebar project `+`):
 * - While on Home on a blank composer: stays on it (preserving chosen model/effort/mode; applies explicit `+` project if given).
 * - While on Home on a non-empty scratch or parked draft: parks/cleans it first, then reuses an existing `scratch`
 *   (e.g. blank choices preserved across peeking at a parked card, P2-01; or restored non-empty scratch on plain `⌘N`).
 *   If an explicit project `+` is clicked while an inactive non-empty `scratch` exists, safely parks that `scratch`
 *   first rather than overwriting it (P1-01 Path A).
 * - While off Home (thread/archived):
 *   - For normal `⌘N` (`newDraftProjectId === undefined`), reopens any existing `scratch` (whether blank choices
 *     OR a startup-restored non-empty scratch under `launchView === "last"`) without evicting parked drafts.
 *   - For explicit project `+` (`newDraftProjectId !== undefined`), parks any non-empty scratch first and opens a fresh
 *     blank composer in the requested project.
 */
export function openBlankHomeDraft(state: HomeDraftsState, opts: OpenBlankOptions): OpenDraftTransition {
  const isSending = opts.isSending ?? (() => false);
  const isBlankScratch = (d: HomeDraft | null): boolean =>
    d !== null && !hasHomeDraftContent(d, opts.hasAttachments(d.id)) && !isSending(d.id);
  const freshProject = opts.newDraftProjectId !== undefined ? opts.newDraftProjectId : opts.fallbackProjectId;

  const parkOrDetachNonEmptyScratch = (
    base: HomeDraftsState,
    existing: HomeDraft,
  ): {
    parked: readonly HomeDraft[];
    inFlight: readonly HomeDraft[];
    parkedDraft: HomeDraft | null;
    evicted: HomeDraft | null;
    removedEmpty: HomeDraft | null;
  } => {
    if (isSending(existing.id)) {
      const lockedProject = existing.projectId === undefined ? opts.parkingDefaultProjectId : existing.projectId;
      const nextInFlight = attachInFlightDraft(
        base.inFlight,
        { ...existing, projectId: lockedProject },
        opts.sendToken?.(existing.id),
      );
      return {
        parked: base.parked,
        inFlight: nextInFlight,
        parkedDraft: null,
        evicted: null,
        removedEmpty: null,
      };
    }
    const leftScratch = parkOrCleanActiveDraft(
      { ...base, activeId: existing.id },
      {
        hasAttachments: opts.hasAttachments,
        isSending,
        sendToken: opts.sendToken,
        parkingDefaultProjectId: opts.parkingDefaultProjectId,
        newId: opts.newId,
        now: opts.now,
        max: opts.max,
      },
    );
    return {
      parked: leftScratch.state.parked,
      inFlight: leftScratch.state.inFlight,
      parkedDraft: leftScratch.parkedDraft,
      evicted: leftScratch.evicted,
      removedEmpty: leftScratch.removedEmpty,
    };
  };

  if (opts.onHome) {
    if (state.scratch !== null && isBlankScratch(state.scratch) && state.activeId === state.scratch.id) {
      if (opts.newDraftProjectId !== undefined && state.scratch.projectId !== opts.newDraftProjectId) {
        const scratch = { ...state.scratch, projectId: opts.newDraftProjectId };
        return { state: { ...state, scratch }, parkedDraft: null, evicted: null, removedEmpty: null };
      }
      return { state, parkedDraft: null, evicted: null, removedEmpty: null };
    }
    const left = parkOrCleanActiveDraft(state, {
      hasAttachments: opts.hasAttachments,
      isSending,
      sendToken: opts.sendToken,
      parkingDefaultProjectId: opts.parkingDefaultProjectId,
      newId: opts.newId,
      now: opts.now,
      max: opts.max,
    });
    const existingScratch = left.state.scratch;
    if (existingScratch !== null) {
      if (isBlankScratch(existingScratch)) {
        const scratch =
          opts.newDraftProjectId !== undefined && existingScratch.projectId !== opts.newDraftProjectId
            ? { ...existingScratch, projectId: opts.newDraftProjectId }
            : existingScratch;
        return {
          state: {
            activeId: scratch.id,
            scratch,
            parked: left.state.parked,
            inFlight: left.state.inFlight,
          },
          parkedDraft: left.parkedDraft,
          evicted: left.evicted,
          removedEmpty: left.removedEmpty,
        };
      }
      if (!isSending(existingScratch.id) && opts.newDraftProjectId === undefined) {
        return {
          state: {
            activeId: existingScratch.id,
            scratch: existingScratch,
            parked: left.state.parked,
            inFlight: left.state.inFlight,
          },
          parkedDraft: left.parkedDraft,
          evicted: left.evicted,
          removedEmpty: left.removedEmpty,
        };
      }
      // Protect non-empty or sending `existingScratch` before creating a fresh blank composer (P1-01 Path A).
      const saved = parkOrDetachNonEmptyScratch(left.state, existingScratch);
      const blank = createBlankHomeDraft(opts.newId(), opts.now, freshProject);
      return {
        state: {
          activeId: blank.id,
          scratch: blank,
          parked: saved.parked,
          inFlight: saved.inFlight,
        },
        parkedDraft: saved.parkedDraft ?? left.parkedDraft,
        evicted: saved.evicted ?? left.evicted,
        removedEmpty: left.removedEmpty ?? saved.removedEmpty,
      };
    }
    const blank = createBlankHomeDraft(opts.newId(), opts.now, freshProject);
    return {
      state: {
        activeId: blank.id,
        scratch: blank,
        parked: left.state.parked,
        inFlight: left.state.inFlight,
      },
      parkedDraft: left.parkedDraft,
      evicted: left.evicted,
      removedEmpty: left.removedEmpty,
    };
  }

  // Off Home (from thread or archived).
  if (state.scratch !== null) {
    if (isBlankScratch(state.scratch)) {
      const scratch =
        opts.newDraftProjectId !== undefined && state.scratch.projectId !== opts.newDraftProjectId
          ? { ...state.scratch, projectId: opts.newDraftProjectId }
          : state.scratch;
      return {
        state: { ...state, activeId: scratch.id, scratch },
        parkedDraft: null,
        evicted: null,
        removedEmpty: null,
      };
    }
    if (!isSending(state.scratch.id) && opts.newDraftProjectId === undefined) {
      return {
        state: { ...state, activeId: state.scratch.id },
        parkedDraft: null,
        evicted: null,
        removedEmpty: null,
      };
    }
    const saved = parkOrDetachNonEmptyScratch(state, state.scratch);
    const blank = createBlankHomeDraft(opts.newId(), opts.now, freshProject);
    return {
      state: {
        activeId: blank.id,
        scratch: blank,
        parked: saved.parked,
        inFlight: saved.inFlight,
      },
      parkedDraft: saved.parkedDraft,
      evicted: saved.evicted,
      removedEmpty: saved.removedEmpty,
    };
  }
  const blank = createBlankHomeDraft(opts.newId(), opts.now, freshProject);
  return {
    state: { activeId: blank.id, scratch: blank, parked: state.parked, inFlight: state.inFlight },
    parkedDraft: null,
    evicted: null,
    removedEmpty: null,
  };
}

export interface OpenParkedOptions {
  onHome: boolean;
  hasAttachments: (draftId: string) => boolean;
  isSending?: (draftId: string) => boolean;
  sendToken?: (draftId: string) => number | undefined;
  parkingDefaultProjectId: string | null;
  newId: () => string;
  now: number;
  max?: number;
}

/**
 * Opens a specific parked draft from the sidebar top list:
 * - Protects `targetId` from eviction if parking current scratch overflows `max`.
 * - Preserves an empty `state.scratch` (with its chosen model/effort/mode, P2-01) and preserves a startup-restored
 *   non-empty `state.scratch` when opening from a thread (P1-01) so peeking at a card never drops data.
 * - Updates `targetId`'s `lastUsedAt` for true LRU eviction (P2-02) without reordering the visible list mid-click.
 */
export function openParkedHomeDraft(
  state: HomeDraftsState,
  targetId: string,
  opts: OpenParkedOptions,
): OpenDraftTransition & { found: boolean } {
  if (!state.parked.some((d) => d.id === targetId)) {
    return { state, found: false, parkedDraft: null, evicted: null, removedEmpty: null };
  }
  if (opts.onHome && state.activeId === targetId) {
    return {
      state: touchDraft(state, targetId, opts.now),
      found: true,
      parkedDraft: null,
      evicted: null,
      removedEmpty: null,
    };
  }
  if (opts.onHome) {
    const left = parkOrCleanActiveDraft(state, {
      hasAttachments: opts.hasAttachments,
      isSending: opts.isSending,
      sendToken: opts.sendToken,
      parkingDefaultProjectId: opts.parkingDefaultProjectId,
      protectId: targetId,
      newId: opts.newId,
      now: opts.now,
      max: opts.max,
    });
    const next = touchDraft({ ...left.state, activeId: targetId }, targetId, opts.now);
    return {
      state: next,
      found: true,
      parkedDraft: left.parkedDraft,
      evicted: left.evicted,
      removedEmpty: left.removedEmpty,
    };
  }
  return {
    state: touchDraft({ ...state, activeId: targetId }, targetId, opts.now),
    found: true,
    parkedDraft: null,
    evicted: null,
    removedEmpty: null,
  };
}

/**
 * Evacuates a detached `inFlight` draft once its `startConversation` settles (either on failure or when
 * residual new edits/attachments stayed behind after a send, P1-02, P1-03):
 * - When `expectedSendToken` is supplied, settles ONLY if `entry.sendToken === expectedSendToken` so a stale
 *   send's `finally` can never prematurely settle a newer overlapping send or an orphaned post-clear draft (P1-02).
 * - Refreshes `lastUsedAt` and protects `entry.id` so the draft can NEVER evict itself (P1-03 Path B).
 * - Drops empty entries cleanly and promotes any orphaned `inFlight` draft into free parked slots (P2-01).
 */
export function settleInFlightHomeDraft(
  state: HomeDraftsState,
  draftId: string,
  opts: { hasAttachments: (id: string) => boolean; expectedSendToken?: number; now: number; max?: number },
): { state: HomeDraftsState; parkedDraft: HomeDraft | null; evicted: HomeDraft | null } {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  const entry = state.inFlight.find((d) => d.id === draftId);
  if (!entry) return { state, parkedDraft: null, evicted: null };
  if (opts.expectedSendToken !== undefined && entry.sendToken !== opts.expectedSendToken) {
    return { state, parkedDraft: null, evicted: null };
  }
  const nextInFlight = state.inFlight.filter((d) => d.id !== draftId);
  if (!hasHomeDraftContent(entry, opts.hasAttachments(entry.id))) {
    return {
      state: promoteOrphanedInFlight({ ...state, inFlight: nextInFlight }, max),
      parkedDraft: null,
      evicted: null,
    };
  }
  const refreshed: HomeDraft = { ...entry, lastUsedAt: Math.max(entry.lastUsedAt, opts.now), sendToken: undefined };
  const sorted = sortParkedDrafts([refreshed, ...state.parked], refreshed.id);
  const { kept, evicted } = enforceParkedCap(sorted, max, new Set([refreshed.id]));
  return {
    state: promoteOrphanedInFlight({ ...state, parked: kept, inFlight: nextInFlight }, max),
    parkedDraft: refreshed,
    evicted: evicted[0] ?? null,
  };
}

/**
 * Finalizes a Home draft once `startConversation` creates the new thread (`onCreated` commit point):
 * - Separates `textMoved` (whether original text was sent untouched) from `hasRemainingAttachments` (P1-02):
 *   - If `textMoved && hasRemainingAttachments`: clears the already-sent `doc`/`text` while keeping the draft
 *     alive for the newly added attachment(s) so sent text is never re-shown.
 *   - If `!textMoved`: keeps the draft alive with the user's newer text (and any attachments).
 *   - If `textMoved && !hasRemainingAttachments`: removes the draft from `inFlight`/`parked`/`scratch`,
 *     applies `modelRev`/`modeRev` CAS uniformly, protects any existing non-empty `state.scratch` (parking it into
 *     the freed slot rather than overwriting it when concurrent choices on a parked draft need a replacement scratch,
 *     P1-01 Path B), and promotes orphaned `inFlight` drafts when a parked slot opens (P2-01).
 */
export function completeSentHomeDraft(
  state: HomeDraftsState,
  draftId: string,
  opts: {
    textMoved: boolean;
    hasRemainingAttachments: boolean;
    modelRev: number;
    modeRev: number;
    hasAttachments?: (id: string) => boolean;
    isSending?: (id: string) => boolean;
    sendToken?: (id: string) => number | undefined;
    scratchDefaultProjectId?: string | null;
    newId: () => string;
    now: number;
    max?: number;
  },
): { state: HomeDraftsState; removedId: string | null } {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  const hasAttachments = opts.hasAttachments ?? (() => false);
  const isSending = opts.isSending ?? (() => false);
  if (!opts.textMoved) {
    return { state, removedId: null };
  }
  if (opts.hasRemainingAttachments) {
    // Original text moved to the new thread, but newer attachments added during creation remain on `draftId`.
    const cleared = setDraftDoc(state, draftId, null, "", opts.now).state;
    return { state: cleared, removedId: null };
  }

  if (state.inFlight.some((d) => d.id === draftId)) {
    return {
      state: promoteOrphanedInFlight({ ...state, inFlight: state.inFlight.filter((d) => d.id !== draftId) }, max),
      removedId: draftId,
    };
  }
  const buildReplacementScratch = (current: HomeDraft): HomeDraft => {
    const model = current.modelRev === opts.modelRev ? null : current.model;
    const permissionMode = current.modeRev === opts.modeRev ? null : current.permissionMode;
    if (model === null && permissionMode === null) {
      return createBlankHomeDraft(opts.newId(), opts.now);
    }
    return {
      ...createBlankHomeDraft(opts.newId(), opts.now, current.projectId),
      model,
      permissionMode,
      modelRev: current.modelRev,
      modeRev: current.modeRev,
    };
  };
  const parkedEntry = state.parked.find((d) => d.id === draftId);
  if (parkedEntry) {
    let nextParked = state.parked.filter((d) => d.id !== draftId);
    let nextInFlight = state.inFlight;
    const replacement = buildReplacementScratch(parkedEntry);
    const hasConcurrentChoice = replacement.model !== null || replacement.permissionMode !== null;
    let nextScratch: HomeDraft;
    if (hasConcurrentChoice) {
      if (state.scratch !== null && isSending(state.scratch.id)) {
        const lockedProject =
          state.scratch.projectId === undefined ? (opts.scratchDefaultProjectId ?? null) : state.scratch.projectId;
        nextInFlight = attachInFlightDraft(
          nextInFlight,
          { ...state.scratch, projectId: lockedProject },
          opts.sendToken?.(state.scratch.id),
        );
      } else if (state.scratch !== null && hasHomeDraftContent(state.scratch, hasAttachments(state.scratch.id))) {
        // Safely park the existing non-empty scratch into the slot just freed by `parkedEntry` (P1-01 Path B).
        const lockedProject =
          state.scratch.projectId === undefined ? (opts.scratchDefaultProjectId ?? null) : state.scratch.projectId;
        const preserved: HomeDraft = { ...state.scratch, projectId: lockedProject, sendToken: undefined };
        const sorted = sortParkedDrafts([preserved, ...nextParked], preserved.id);
        nextParked = enforceParkedCap(sorted, max, new Set([preserved.id])).kept;
      }
      nextScratch = replacement;
    } else {
      // Preserve an existing scratch (blank choices or restored draft) when no concurrent edit overrides it.
      nextScratch = state.scratch ?? replacement;
    }
    const baseState: HomeDraftsState =
      state.activeId === draftId
        ? { activeId: nextScratch.id, scratch: nextScratch, parked: nextParked, inFlight: nextInFlight }
        : { ...state, scratch: nextScratch, parked: nextParked, inFlight: nextInFlight };
    // When sending the active parked draft activates a non-empty `scratch` (e.g. startup-restored D),
    // `openThread()` immediately triggers `onLeaveHome()` to park that scratch into the freed slot;
    // defer orphaned promotion so `onLeaveHome()` does not cause a spurious eviction (P1-01).
    const deferOrphanPromotion =
      state.activeId === draftId && hasHomeDraftContent(nextScratch, hasAttachments(nextScratch.id));
    return {
      state: deferOrphanPromotion ? baseState : promoteOrphanedInFlight(baseState, max),
      removedId: draftId,
    };
  }
  if (state.scratch?.id === draftId) {
    const replacement = buildReplacementScratch(state.scratch);
    const activeWasScratch = state.activeId === draftId;
    return {
      state: promoteOrphanedInFlight(
        {
          activeId: activeWasScratch ? replacement.id : state.activeId,
          scratch:
            activeWasScratch || replacement.model !== null || replacement.permissionMode !== null ? replacement : null,
          parked: state.parked,
          inFlight: state.inFlight,
        },
        max,
      ),
      removedId: draftId,
    };
  }
  return { state, removedId: null };
}

/**
 * Discards a parked draft from the sidebar; if it was open in HomeView, replaces active view with a blank composer,
 * and promotes any orphaned `inFlight` draft into the freed slot (P2-01).
 */
export function discardParkedHomeDraft(
  state: HomeDraftsState,
  draftId: string,
  opts: { newId: () => string; now: number; max?: number },
): { state: HomeDraftsState; discarded: HomeDraft | null } {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  const target = state.parked.find((d) => d.id === draftId);
  if (!target) return { state, discarded: null };
  const nextParked = state.parked.filter((d) => d.id !== draftId);
  if (state.activeId === draftId) {
    const nextScratch = state.scratch ?? createBlankHomeDraft(opts.newId(), opts.now);
    return {
      state: promoteOrphanedInFlight(
        { activeId: nextScratch.id, scratch: nextScratch, parked: nextParked, inFlight: state.inFlight },
        max,
      ),
      discarded: target,
    };
  }
  return { state: promoteOrphanedInFlight({ ...state, parked: nextParked }, max), discarded: target };
}

/**
 * Restores a manually discarded parked draft back into the sidebar without ever silently deleting another draft (P1-04):
 * - If `parked` has room (`< max`), inserts directly.
 * - If `parked` is full (`>= max`) and `scratch` is empty (`!scratchHasContent`), restores `draft` into `parked` and
 *   moves the overflowed entry into `scratch` (refreshing `lastUsedAt` so it won't self-evict on leave, P2-01).
 * - If `parked` is full AND `scratch` already holds new user content, refuses (`ok: false`) rather than dropping data.
 */
export function restoreDiscardedHomeDraft(
  state: HomeDraftsState,
  draft: HomeDraft,
  opts: { scratchHasContent: boolean; now: number; max?: number },
): { state: HomeDraftsState; ok: boolean; openHome: boolean } {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  if (state.parked.some((d) => d.id === draft.id)) {
    return { state, ok: true, openHome: false };
  }
  if (state.parked.length < max) {
    const sorted = sortParkedDrafts([draft, ...state.parked], draft.id);
    return { state: { ...state, parked: sorted }, ok: true, openHome: false };
  }
  if (opts.scratchHasContent) {
    return { state, ok: false, openHome: false };
  }
  const sorted = sortParkedDrafts([draft, ...state.parked], draft.id);
  const { kept, evicted } = enforceParkedCap(sorted, max, new Set([draft.id]));
  const displaced = evicted[0] ?? null;
  if (!displaced) {
    return { state: { ...state, parked: kept }, ok: true, openHome: false };
  }
  const reopened: HomeDraft = { ...displaced, lastUsedAt: Math.max(displaced.lastUsedAt, opts.now) };
  return {
    state: { activeId: reopened.id, scratch: reopened, parked: kept, inFlight: state.inFlight },
    ok: true,
    openHome: true,
  };
}

/**
 * Undoes an LRU eviction caused by parking `parkedInstead` without ever overwriting new user content in `scratch` (P1-03):
 * - Refuses (`ok: false`) if `state.scratch` already holds new content.
 * - Otherwise restores `evicted` back into `parked`, and moves `parkedInstead` (if still parked) into `scratch` as
 *   active with refreshed `lastUsedAt` (P2-01) so all 4 drafts stay intact across navigation and restarts (P1-01).
 */
export function undoHomeDraftEviction(
  state: HomeDraftsState,
  evicted: HomeDraft,
  parkedInsteadId: string,
  opts: { scratchHasContent: boolean; now: number; max?: number },
): { state: HomeDraftsState; ok: boolean; openHome: boolean } {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  if (opts.scratchHasContent) {
    return { state, ok: false, openHome: false };
  }
  const displaced = state.parked.find((d) => d.id === parkedInsteadId) ?? null;
  const remaining = displaced ? state.parked.filter((d) => d.id !== parkedInsteadId) : [...state.parked];
  if (!remaining.some((d) => d.id === evicted.id)) remaining.push(evicted);
  const sorted = sortParkedDrafts(remaining);
  const { kept, evicted: overflow } = enforceParkedCap(sorted, max, new Set([evicted.id]));
  const rawScratch = displaced ?? overflow[0] ?? null;
  if (rawScratch) {
    const reopened: HomeDraft = { ...rawScratch, lastUsedAt: Math.max(rawScratch.lastUsedAt, opts.now) };
    return {
      state: { activeId: reopened.id, scratch: reopened, parked: kept, inFlight: state.inFlight },
      ok: true,
      openHome: true,
    };
  }
  return {
    state: { ...state, parked: kept },
    ok: true,
    openHome: false,
  };
}

/**
 * Drops only volatile in-memory state on `deviceCache.onClear` while keeping ALL text-bearing drafts
 * (`parked`, non-empty `scratch`, AND text-bearing `inFlight`, P1-04 & P1-07) so environment mismatch
 * or reconnect never drops user text or force-evicts parked drafts.
 * Strips active `sendToken`s so stale pre-clear `finally` handlers can never settle post-clear drafts (P1-02),
 * and promotes orphaned `inFlight` drafts into any free `parked` or empty `scratch` slot (P2-01).
 */
export function clearVolatileHomeDrafts(
  state: HomeDraftsState,
  opts: { newId: () => string; now: number; max?: number },
): HomeDraftsState {
  const max = opts.max ?? HOME_DRAFTS_MAX;
  const textParked = sortParkedDrafts(
    state.parked.filter(hasHomeDraftText).map((d) => ({ ...d, sendToken: undefined })),
  );
  const orphanedInFlight = sortParkedDrafts(
    state.inFlight.filter(hasHomeDraftText).map((d) => ({ ...d, sendToken: undefined })),
  );
  let nextScratch: HomeDraft | null =
    state.scratch !== null && hasHomeDraftText(state.scratch) ? { ...state.scratch, sendToken: undefined } : null;

  const parkedList = [...textParked];
  const remainingInFlight: HomeDraft[] = [];
  for (const d of orphanedInFlight) {
    if (parkedList.length < max) {
      parkedList.push(d);
    } else if (nextScratch === null) {
      nextScratch = d;
    } else {
      remainingInFlight.push(d);
    }
  }
  const finalParked = sortParkedDrafts(parkedList);
  const finalScratch = nextScratch ?? createBlankHomeDraft(opts.newId(), opts.now);
  const activeStillValid = state.activeId === finalScratch.id || finalParked.some((d) => d.id === state.activeId);
  return {
    activeId: activeStillValid ? state.activeId : finalScratch.id,
    scratch: finalScratch,
    parked: finalParked,
    inFlight: remainingInFlight,
  };
}

// ---------- Serialization & Storage ----------

function toStoredHomeDraft(draft: HomeDraft): StoredHomeDraft | null {
  if (!hasHomeDraftText(draft) || draft.doc === null) return null;
  return {
    id: draft.id,
    doc: draft.doc,
    text: draft.text,
    model: draft.model,
    permissionMode: draft.permissionMode,
    ...(draft.projectId !== undefined ? { projectId: draft.projectId } : {}),
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    lastUsedAt: draft.lastUsedAt,
  };
}

function fromStoredHomeDraft(stored: StoredHomeDraft): HomeDraft {
  return {
    id: stored.id,
    doc: stored.doc,
    text: stored.text,
    model: stored.model,
    permissionMode: stored.permissionMode,
    projectId: stored.projectId,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    lastUsedAt: stored.lastUsedAt ?? stored.updatedAt,
    docRev: 1,
    modelRev: stored.model ? 1 : 0,
    modeRev: stored.permissionMode ? 1 : 0,
  };
}

/** Ensures a single `StoredHomeDraft` fits within `maxBytes` while always preserving model/mode/project metadata. */
export function fitHomeDraftToLimit(entry: StoredHomeDraft, maxBytes = HOME_DRAFT_MAX_BYTES): StoredHomeDraft | null {
  if (maxBytes <= 0) return null;
  if (byteLength(JSON.stringify(entry)) <= maxBytes) return entry;
  const emptyDoc: StoredDraftDoc = { source: true, json: { type: "doc" } };
  const shellBytes = byteLength(JSON.stringify({ ...entry, doc: emptyDoc, text: "" }));
  const textBudget =
    maxBytes - shellBytes + byteLength(JSON.stringify({ doc: emptyDoc, text: "", updatedAt: entry.updatedAt }));
  const fitted = fitDraftToLimit({ doc: entry.doc, text: entry.text, updatedAt: entry.updatedAt }, textBudget);
  if (!fitted) return null;
  const rebuilt: StoredHomeDraft = { ...entry, doc: fitted.doc, text: fitted.text };
  if (byteLength(JSON.stringify(rebuilt)) <= maxBytes) return rebuilt;
  const tighter = fitDraftToLimit(
    { doc: entry.doc, text: entry.text, updatedAt: entry.updatedAt },
    Math.max(0, textBudget - 128),
  );
  if (!tighter) return null;
  const candidate: StoredHomeDraft = { ...entry, doc: tighter.doc, text: tighter.text };
  return byteLength(JSON.stringify(candidate)) <= maxBytes ? candidate : null;
}

function parseStoredHomeDraftItem(item: unknown, maxBytes: number): StoredHomeDraft | null {
  if (!isPlainObject(item)) return null;
  if (typeof item.id !== "string" || item.id.trim() === "") return null;
  if (!isValidDraftDoc(item.doc) || isEmptyDraft(item.doc.json)) return null;
  if (typeof item.text !== "string") return null;
  if (typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt)) return null;
  if (typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt)) return null;
  const lastUsedAt =
    typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : item.updatedAt;

  let model: ModelSelection | null = null;
  if (item.model !== null && item.model !== undefined) {
    const parsedModel = ModelSelection.safeParse(item.model);
    if (parsedModel.success) model = parsedModel.data;
  }

  let permissionMode: PermissionMode | null = null;
  if (item.permissionMode !== null && item.permissionMode !== undefined) {
    const parsedMode = PermissionMode.safeParse(item.permissionMode);
    if (parsedMode.success) permissionMode = parsedMode.data;
  }

  let projectId: string | null | undefined = undefined;
  if (Object.hasOwn(item, "projectId")) {
    if (item.projectId === null) projectId = null;
    else if (typeof item.projectId === "string" && item.projectId.trim() !== "") projectId = item.projectId;
  }

  const entry: StoredHomeDraft = {
    id: item.id,
    doc: item.doc,
    text: item.text,
    model,
    permissionMode,
    ...(projectId !== undefined ? { projectId } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastUsedAt,
  };
  return byteLength(JSON.stringify(entry)) <= maxBytes ? entry : null;
}

export type HomeDraftsStorageParseResult =
  | {
      status: "missing";
      drafts: StoredHomeDraft[];
      scratch: StoredHomeDraft | null;
      inFlight: StoredHomeDraft[];
      legacyHomeMigrated: string | null;
    }
  | {
      status: "ok";
      drafts: StoredHomeDraft[];
      scratch: StoredHomeDraft | null;
      inFlight: StoredHomeDraft[];
      legacyHomeMigrated: string | null;
    }
  | {
      status: "invalid_format";
      reason: StorageInvalidReason | "invalid_drafts";
      message?: string;
      drafts: StoredHomeDraft[];
      scratch: StoredHomeDraft | null;
      inFlight: StoredHomeDraft[];
      legacyHomeMigrated: string | null;
    }
  | {
      status: "unsupported_version";
      found: number;
      supported: number;
      drafts: StoredHomeDraft[];
      scratch: StoredHomeDraft | null;
      inFlight: StoredHomeDraft[];
      legacyHomeMigrated: string | null;
    };

/** Deterministic fingerprint for a legacy `HOME_DRAFT_KEY` draft so interrupted migrations stay idempotent (P2-02). */
export function legacyHomeDraftFingerprint(legacy: StoredDraft): string {
  const raw = `${legacy.updatedAt}\0${legacy.text}\0${JSON.stringify(legacy.doc)}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${legacy.updatedAt}-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/** Parses persisted `suco.homeDrafts` JSON (`drafts` up to 3 parked + optional `scratch` + optional `inFlight`, P1-01 & P1-04). */
export function parseHomeDraftsStorage(
  raw: string | null,
  options: { maxEntries?: number; maxBytes?: number } = {},
): HomeDraftsStorageParseResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.homeDrafts.version);
  if (envelope.status === "missing") {
    return { status: "missing", drafts: [], scratch: null, inFlight: [], legacyHomeMigrated: null };
  }
  if (envelope.status === "unsupported_version") {
    return { ...envelope, drafts: [], scratch: null, inFlight: [], legacyHomeMigrated: null };
  }
  if (envelope.status === "invalid_format") {
    return { ...envelope, drafts: [], scratch: null, inFlight: [], legacyHomeMigrated: null };
  }

  const rawDrafts = envelope.payload.drafts;
  if (!Array.isArray(rawDrafts)) {
    return {
      status: "invalid_format",
      reason: "invalid_drafts",
      drafts: [],
      scratch: null,
      inFlight: [],
      legacyHomeMigrated: null,
    };
  }

  const maxEntries = options.maxEntries ?? HOME_DRAFTS_MAX;
  const maxBytes = options.maxBytes ?? HOME_DRAFT_MAX_BYTES;
  const seen = new Set<string>();
  const drafts: StoredHomeDraft[] = [];

  for (const item of rawDrafts) {
    const entry = parseStoredHomeDraftItem(item, maxBytes);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    drafts.push(entry);
  }
  // If storage holds more than `maxEntries`, keep MRU entries first, then restore stable `createdAt` DESC display order.
  const keptParked = drafts
    .toSorted(
      (a, b) =>
        (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt,
    )
    .slice(0, maxEntries)
    .toSorted((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const keptIds = new Set(keptParked.map((d) => d.id));

  let scratch: StoredHomeDraft | null = null;
  if (envelope.payload.scratch !== undefined && envelope.payload.scratch !== null) {
    const parsedScratch = parseStoredHomeDraftItem(envelope.payload.scratch, maxBytes);
    if (parsedScratch && !keptIds.has(parsedScratch.id)) {
      scratch = parsedScratch;
      keptIds.add(parsedScratch.id);
    }
  }

  const inFlight: StoredHomeDraft[] = [];
  if (Array.isArray(envelope.payload.inFlight)) {
    for (const item of envelope.payload.inFlight) {
      const entry = parseStoredHomeDraftItem(item, maxBytes);
      if (!entry || keptIds.has(entry.id)) continue;
      keptIds.add(entry.id);
      inFlight.push(entry);
    }
  }

  const legacyHomeMigrated =
    typeof envelope.payload.legacyHomeMigrated === "string" && envelope.payload.legacyHomeMigrated.trim() !== ""
      ? envelope.payload.legacyHomeMigrated
      : null;

  return { status: "ok", drafts: keptParked, scratch, inFlight, legacyHomeMigrated };
}

/** Collects persistable `parked` (up to `maxEntries`), optional active `scratch`, and crash-guard `inFlight` (P1-01, P1-04). */
export function collectPersistableHomeDrafts(
  state: HomeDraftsState,
  maxEntries = HOME_DRAFTS_MAX,
): { drafts: StoredHomeDraft[]; scratch: StoredHomeDraft | null; inFlight: StoredHomeDraft[] } {
  const parkedCandidates = sortParkedDrafts(state.parked.filter(hasHomeDraftText));
  const drafts: StoredHomeDraft[] = [];
  const seen = new Set<string>();
  for (const d of parkedCandidates) {
    if (seen.has(d.id)) continue;
    const stored = toStoredHomeDraft(d);
    if (!stored) continue;
    seen.add(d.id);
    drafts.push(stored);
    if (drafts.length >= maxEntries) break;
  }
  let scratch: StoredHomeDraft | null = null;
  if (state.scratch && !seen.has(state.scratch.id)) {
    scratch = toStoredHomeDraft(state.scratch);
    if (scratch) seen.add(scratch.id);
  }
  const inFlight: StoredHomeDraft[] = [];
  for (const d of sortParkedDrafts(state.inFlight.filter(hasHomeDraftText))) {
    if (seen.has(d.id)) continue;
    const stored = toStoredHomeDraft(d);
    if (!stored) continue;
    seen.add(d.id);
    inFlight.push(stored);
  }
  return { drafts, scratch, inFlight };
}

export function serializeHomeDrafts(
  state: HomeDraftsState,
  options: { maxEntries?: number; maxBytes?: number; maxTotalBytes?: number; legacyHomeMigrated?: string | null } = {},
): string | null {
  const maxEntries = options.maxEntries ?? HOME_DRAFTS_MAX;
  const maxBytes = options.maxBytes ?? HOME_DRAFT_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? HOME_DRAFTS_MAX_TOTAL_BYTES;
  const legacyHomeMigrated = options.legacyHomeMigrated ?? null;
  const {
    drafts: parkedCandidates,
    scratch: scratchCandidate,
    inFlight: inFlightCandidates,
  } = collectPersistableHomeDrafts(state, maxEntries);
  const build = (drafts: StoredHomeDraft[], scratch: StoredHomeDraft | null, inFlight: StoredHomeDraft[]): string =>
    serializeVersionedPayload(CLIENT_STORAGE.homeDrafts.version, {
      drafts,
      ...(scratch !== null ? { scratch } : {}),
      ...(inFlight.length > 0 ? { inFlight } : {}),
      ...(legacyHomeMigrated ? { legacyHomeMigrated } : {}),
    });

  if (parkedCandidates.length === 0 && scratchCandidate === null && inFlightCandidates.length === 0) {
    // Keep the migration marker persisted while the legacy `"home"` key may still exist on disk (P2-01).
    return legacyHomeMigrated ? build([], null, []) : null;
  }

  const keptParked: StoredHomeDraft[] = [];
  for (const entry of parkedCandidates) {
    const fitted = fitHomeDraftToLimit(entry, maxBytes);
    if (fitted) keptParked.push(fitted);
  }
  const keptScratch = scratchCandidate ? fitHomeDraftToLimit(scratchCandidate, maxBytes) : null;
  const keptInFlight: StoredHomeDraft[] = [];
  for (const entry of inFlightCandidates) {
    const fitted = fitHomeDraftToLimit(entry, maxBytes);
    if (fitted) keptInFlight.push(fitted);
  }
  if (keptParked.length === 0 && keptScratch === null && keptInFlight.length === 0) {
    return legacyHomeMigrated ? build([], null, []) : null;
  }

  let payload = build(keptParked, keptScratch, keptInFlight);
  if (byteLength(payload) <= maxTotalBytes) return payload;

  // Enforce total byte budget using LRU eviction (preserving display order among survivors),
  // dropping LRU parked drafts first, then LRU inFlight, then refitting the sole remaining entry.
  const dropLruEntry = (list: StoredHomeDraft[]): void => {
    let evictIdx = 0;
    for (let i = 1; i < list.length; i++) {
      const a = list[i]!;
      const b = list[evictIdx]!;
      if (
        lruBefore(
          { lastUsedAt: a.lastUsedAt ?? a.updatedAt, updatedAt: a.updatedAt, createdAt: a.createdAt },
          { lastUsedAt: b.lastUsedAt ?? b.updatedAt, updatedAt: b.updatedAt, createdAt: b.createdAt },
        )
      ) {
        evictIdx = i;
      }
    }
    list.splice(evictIdx, 1);
  };
  while (keptParked.length > 0 && byteLength(payload) > maxTotalBytes) {
    if (keptParked.length === 1 && keptScratch === null && keptInFlight.length === 0) break;
    dropLruEntry(keptParked);
    payload = build(keptParked, keptScratch, keptInFlight);
  }
  while (keptInFlight.length > 0 && byteLength(payload) > maxTotalBytes) {
    if (keptInFlight.length === 1 && keptScratch === null && keptParked.length === 0) break;
    dropLruEntry(keptInFlight);
    payload = build(keptParked, keptScratch, keptInFlight);
  }
  if (byteLength(payload) <= maxTotalBytes) return payload;

  const target = keptScratch ?? keptInFlight[0] ?? keptParked[0] ?? null;
  if (!target) return null;
  const emptyWrapperBytes = byteLength(build([], null, [])) + 24;
  const tighter = fitHomeDraftToLimit(target, Math.max(0, maxTotalBytes - emptyWrapperBytes));
  if (!tighter) return null;
  payload = keptScratch
    ? build([], tighter, [])
    : keptInFlight.length > 0
      ? build([], null, [tighter])
      : build([tighter], null, []);
  return byteLength(payload) <= maxTotalBytes ? payload : null;
}

export interface HomeDraftPersistenceOptions {
  storage: DraftStorage;
  key?: string;
  debounceMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
  newId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onError?: (what: "load" | "save" | "degraded", error: unknown) => void;
  onChange?: (state: HomeDraftsState) => void;
}

/**
 * Pure controller managing `HomeDraftsState` + debounced/immediate `suco.homeDrafts` persistence,
 * lossless legacy `"home"` draft migration, quota-only shrink fallback, write-epoch cancellation,
 * and schema-version write protection.
 */
export function createHomeDraftPersistence(options: HomeDraftPersistenceOptions) {
  const storageKey = options.key ?? HOME_DRAFTS_STORAGE_KEY;
  const debounceMs = options.debounceMs ?? HOME_DRAFT_DEBOUNCE_MS;
  const maxEntries = options.maxEntries ?? HOME_DRAFTS_MAX;
  const maxBytes = options.maxBytes ?? HOME_DRAFT_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? HOME_DRAFTS_MAX_TOTAL_BYTES;
  const now = options.now ?? Date.now;
  let seq = 0;
  const newId = options.newId ?? (() => `draft-${++seq}`);
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const onError = options.onError ?? (() => {});

  type WriteOutcome = "none" | "full" | "degraded" | "failed";

  let state = createInitialHomeDraftsState(newId(), now());
  let stateVersion = 0;
  let persistedVersion = 0;
  let losslessUntilVersion = 0;
  let writeEpoch = 0;
  let migratedLegacyFingerprint: string | null = null;
  let persistedLegacyFingerprint: string | null = null;
  let storageBlocked = false;
  let blockedReason: StorageBlockedReason | null = null;
  let blockedNotified = false;
  let dirty = false;
  let timer: unknown = null;
  let writing: Promise<WriteOutcome> | null = null;
  let writingEpoch = -1;
  let writeAgain = false;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const commitState = (next: HomeDraftsState) => {
    if (next === state) return;
    state = next;
    options.onChange?.(state);
  };

  const writeSnapshot = async (attemptVersion: number, myEpoch: number): Promise<WriteOutcome> => {
    if (myEpoch !== writeEpoch) return "none";
    const snapshotState = state;
    const snapshotLegacyFp = migratedLegacyFingerprint;
    const primaryRaw = serializeHomeDrafts(snapshotState, {
      maxEntries,
      maxBytes,
      maxTotalBytes,
      legacyHomeMigrated: snapshotLegacyFp,
    });
    if (primaryRaw === null) {
      await options.storage.removeItem(storageKey);
      if (myEpoch !== writeEpoch) return "none";
      persistedLegacyFingerprint = snapshotLegacyFp;
      return "full";
    }
    try {
      await options.storage.setItem(storageKey, primaryRaw);
      if (myEpoch !== writeEpoch) return "none";
      persistedLegacyFingerprint = snapshotLegacyFp;
      return "full";
    } catch (firstError) {
      if (myEpoch !== writeEpoch) return "none";
      // Re-check lossless protection & stateVersion AFTER `await` (P1-02): if a lossless mutation or newer
      // state arrived while `setItem` was in flight, abort shrinking and let the write loop handle latest state.
      if (
        persistedVersion < losslessUntilVersion ||
        stateVersion !== attemptVersion ||
        !isQuotaStorageError(firstError)
      ) {
        throw firstError;
      }
      const primaryBytes = byteLength(primaryRaw);
      const fallbackBudgets = [Math.floor(primaryBytes / 2), Math.floor(primaryBytes / 4), 16 * 1024].filter(
        (b, idx, arr) => b >= 512 && b < primaryBytes && arr.indexOf(b) === idx,
      );
      let lastError: unknown = firstError;
      for (const budget of fallbackBudgets) {
        if (myEpoch !== writeEpoch) return "none";
        if (persistedVersion < losslessUntilVersion || stateVersion !== attemptVersion) throw firstError;
        // Never persist an uncommitted migration marker in a degraded write (P1-02 Repro B).
        const smaller = serializeHomeDrafts(snapshotState, {
          maxEntries,
          maxBytes,
          maxTotalBytes: budget,
          legacyHomeMigrated: persistedLegacyFingerprint,
        });
        if (!smaller || byteLength(smaller) >= primaryBytes) continue;
        try {
          await options.storage.setItem(storageKey, smaller);
          if (myEpoch !== writeEpoch) return "none";
          onError("degraded", firstError);
          return "degraded";
        } catch (err) {
          if (myEpoch !== writeEpoch) return "none";
          lastError = err;
          if (persistedVersion < losslessUntilVersion || stateVersion !== attemptVersion || !isQuotaStorageError(err)) {
            throw err;
          }
        }
      }
      throw lastError;
    }
  };

  const persistNow = (): Promise<WriteOutcome> => {
    cancelTimer();
    if (storageBlocked) return writing ?? Promise.resolve("none");
    if (!dirty) return writing ?? Promise.resolve("none");
    const myEpoch = writeEpoch;
    if (writing && writingEpoch === myEpoch) {
      writeAgain = true;
      return writing;
    }
    const previousWrite = writing;
    writingEpoch = myEpoch;
    const run = (async (): Promise<WriteOutcome> => {
      if (previousWrite) await previousWrite.catch(() => {});
      let outcome: WriteOutcome = "none";
      for (;;) {
        if (myEpoch !== writeEpoch) return "none";
        const attemptVersion = stateVersion;
        dirty = false;
        writeAgain = false;
        try {
          outcome = await writeSnapshot(attemptVersion, myEpoch);
          if (myEpoch === writeEpoch && (outcome === "full" || outcome === "degraded")) {
            persistedVersion = attemptVersion;
          }
        } catch (error) {
          if (myEpoch !== writeEpoch) return "none";
          outcome = "failed";
          dirty = true;
          if (stateVersion === attemptVersion) {
            onError("save", error);
            break;
          }
          continue;
        }
        if (myEpoch !== writeEpoch) return "none";
        if (stateVersion === attemptVersion && !dirty && !writeAgain) break;
      }
      return outcome;
    })().finally(() => {
      if (writing === run) {
        writing = null;
        writingEpoch = -1;
      }
    });
    writing = run;
    return run;
  };

  const scheduleWrite = (immediate = false, userEdit = false, allowQuotaShrink = true): Promise<WriteOutcome> => {
    stateVersion++;
    if (!allowQuotaShrink) losslessUntilVersion = stateVersion;
    if (storageBlocked) {
      if (userEdit && !blockedNotified && blockedReason !== null) {
        blockedNotified = true;
        onError("save", new Error(formatStorageBlockedReason(blockedReason)));
      }
      return Promise.resolve("none");
    }
    dirty = true;
    if (immediate) return persistNow();
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      void persistNow();
    }, debounceMs);
    return Promise.resolve("none");
  };

  return {
    getState(): HomeDraftsState {
      return state;
    },

    isStorageBlocked(): boolean {
      return storageBlocked;
    },

    isDirty(): boolean {
      return dirty;
    },

    /**
     * Cancels any pending debounced write AND aborts any in-flight write loop from issuing follow-up writes
     * (used on `deviceCache.onClear`, P1-06 & P1-07). Subsequent edits start a fresh epoch normally.
     */
    cancelPendingWrite(): void {
      writeEpoch++;
      cancelTimer();
      dirty = false;
      writeAgain = false;
    },

    async load(): Promise<void> {
      const read = await readStorageEnvelope(options.storage, {
        key: storageKey,
        version: CLIENT_STORAGE.homeDrafts.version,
      });
      if (read.status === "read_error") {
        storageBlocked = true;
        blockedReason = { kind: "read_error", error: read.message };
        cancelTimer();
        dirty = false;
        onError("load", read.error);
        return;
      }
      if (read.status === "unsupported_version") {
        storageBlocked = true;
        blockedReason = { kind: "unsupported_version", found: read.found, supported: read.supported };
        cancelTimer();
        dirty = false;
        onError("load", new Error(`unsupported homeDrafts schemaVersion ${read.found} (expected ${read.supported})`));
        return;
      }
      if (read.status === "invalid_format") {
        storageBlocked = true;
        blockedReason = { kind: "invalid_format" };
        cancelTimer();
        dirty = false;
        onError("load", new Error(read.message ?? `invalid homeDrafts format (${read.reason})`));
        return;
      }
      if (read.status === "missing") return;
      const parsed = parseHomeDraftsStorage(JSON.stringify(read.payload), { maxEntries, maxBytes });
      if (parsed.status !== "ok") {
        storageBlocked = true;
        blockedReason = { kind: "invalid_format" };
        cancelTimer();
        dirty = false;
        onError("load", new Error("invalid homeDrafts payload"));
        return;
      }
      if (parsed.legacyHomeMigrated) {
        migratedLegacyFingerprint = parsed.legacyHomeMigrated;
        persistedLegacyFingerprint = parsed.legacyHomeMigrated;
      }
      const loadedParked = parsed.drafts.map(fromStoredHomeDraft);
      let loadedScratch = parsed.scratch ? fromStoredHomeDraft(parsed.scratch) : null;
      const recoveredInFlight = parsed.inFlight.map(fromStoredHomeDraft);
      if (loadedParked.length === 0 && loadedScratch === null && recoveredInFlight.length === 0) return;

      const mergedMap = new Map<string, HomeDraft>();
      for (const d of loadedParked) mergedMap.set(d.id, d);
      for (const d of state.parked) mergedMap.set(d.id, d);

      const keepInMemoryScratch = state.scratch !== null && hasHomeDraftText(state.scratch);
      const remainingInFlight: HomeDraft[] = [];

      // If the user started typing before async `load()` finished while disk also held a scratch draft,
      // preserve the disk scratch in `parked` or `remainingInFlight` rather than dropping it (P1-01).
      if (keepInMemoryScratch && loadedScratch !== null && !mergedMap.has(loadedScratch.id)) {
        if (mergedMap.size < maxEntries) {
          mergedMap.set(loadedScratch.id, loadedScratch);
        } else {
          remainingInFlight.push(loadedScratch);
        }
        loadedScratch = null;
      }

      // Recover crash-interrupted `inFlight` drafts cleanly without auto-resending (P1-04):
      // fill free `parked` slots first, then an empty `scratch` slot, keeping any true overflow orphaned
      // (`sendToken === undefined`) so `promoteOrphanedInFlight` surfaces it as soon as a slot opens (P2-01).
      for (const d of recoveredInFlight) {
        if (mergedMap.has(d.id)) continue;
        if (mergedMap.size < maxEntries) {
          mergedMap.set(d.id, d);
        } else if (!keepInMemoryScratch && loadedScratch === null) {
          loadedScratch = d;
        } else {
          remainingInFlight.push(d);
        }
      }

      const { kept } = enforceParkedCap(sortParkedDrafts([...mergedMap.values()]), maxEntries);
      const nextScratch = keepInMemoryScratch ? state.scratch : (loadedScratch ?? state.scratch);
      const nextActiveId = !keepInMemoryScratch && loadedScratch !== null ? loadedScratch.id : state.activeId;
      commitState({
        ...state,
        activeId: nextActiveId,
        scratch: nextScratch,
        parked: kept,
        inFlight: remainingInFlight,
      });
    },

    /**
     * Idempotent, lossless migration of a legacy single-slot `HOME_DRAFT_KEY` (`"home"`) text draft into
     * `suco.homeDrafts` (P1-08, P2-02, P2-03):
     * - Assigns a deterministic ID (`legacy-home-<fingerprint>`) and persists `legacyHomeMigrated` so if the
     *   subsequent deletion of `"home"` fails or the app quits early, restarting never imports a duplicate.
     * - Retries safely even if `suco.homeDrafts` already exists, reserves 2 KiB metadata headroom over
     *   `DRAFT_MAX_BYTES`, and returns `true` ONLY once the complete untruncated draft is persisted cleanly.
     */
    async migrateLegacyHomeDraft(legacy: StoredDraft | undefined): Promise<boolean> {
      if (storageBlocked || !legacy || isEmptyDraft(legacy.doc.json)) return false;
      // Wait for any already-running ordinary write to finish before mutating state or migration marker (P1-02).
      if (writing) await writing.catch(() => {});
      if (storageBlocked) return false;
      const fingerprint = legacyHomeDraftFingerprint(legacy);
      const stableId = `legacy-home-${fingerprint}`;
      if (migratedLegacyFingerprint === fingerprint || findHomeDraft(state, stableId) !== undefined) {
        return true;
      }
      const migrated: HomeDraft = {
        id: stableId,
        doc: legacy.doc,
        text: legacy.text,
        model: null,
        permissionMode: null,
        projectId: undefined,
        createdAt: legacy.updatedAt,
        updatedAt: legacy.updatedAt,
        lastUsedAt: legacy.updatedAt,
        docRev: 1,
        modelRev: 0,
        modeRev: 0,
      };
      const storedCandidate = toStoredHomeDraft(migrated);
      if (!storedCandidate || byteLength(JSON.stringify(storedCandidate)) > maxBytes) return false;
      const prevState = state;
      const prevFingerprint = migratedLegacyFingerprint;
      let nextState: HomeDraftsState;
      if (state.parked.length < maxEntries) {
        const sorted = sortParkedDrafts([migrated, ...state.parked], migrated.id);
        nextState = { ...state, parked: sorted };
      } else if (state.scratch === null || !hasHomeDraftText(state.scratch)) {
        nextState = { ...state, activeId: migrated.id, scratch: migrated };
      } else {
        // Already holding 3 parked + 1 non-empty scratch: preserve legacy `"home"` untouched until a slot opens.
        return false;
      }
      const migrationVersion = stateVersion + 1;
      migratedLegacyFingerprint = fingerprint;
      commitState(nextState);
      const outcome = await scheduleWrite(true, false, false);
      if (dirty || outcome !== "full" || persistedLegacyFingerprint !== fingerprint) {
        migratedLegacyFingerprint = prevFingerprint;
        if (stateVersion === migrationVersion) {
          cancelTimer();
          dirty = false;
          losslessUntilVersion = persistedVersion;
          commitState(prevState);
        } else {
          // A concurrent user edit arrived while migration failed; remove only the unpersisted migrated entry.
          const cleaned: HomeDraftsState = {
            ...state,
            parked: state.parked.filter((d) => d.id !== stableId),
            scratch: state.scratch?.id === stableId ? null : state.scratch,
            inFlight: state.inFlight.filter((d) => d.id !== stableId),
          };
          commitState(ensureValidActive(cleaned, { newId, now: now() }));
        }
        return false;
      }
      return true;
    },

    /**
     * Losslessly clears the persisted legacy-migration marker once `HOME_DRAFT_KEY` is confirmed absent from
     * `suco.drafts` (P2-01, Round-5 P1-01). Uses lossless persistence so ENOSPC never shrinks saved drafts.
     */
    clearLegacyHomeMigrationMarker(): Promise<void> {
      if (migratedLegacyFingerprint === null) {
        return Promise.resolve();
      }
      migratedLegacyFingerprint = null;
      return scheduleWrite(false, false, false).then(() => {});
    },

    updateState(
      updater: (current: HomeDraftsState) => HomeDraftsState,
      opts: {
        persist?:
          | "none"
          | "debounced"
          | "immediate"
          | ((before: HomeDraftsState, after: HomeDraftsState) => "none" | "debounced" | "immediate");
        userEdit?: boolean;
      } = {},
    ): Promise<void> {
      const before = state;
      const next = updater(before);
      commitState(next);
      const mode = typeof opts.persist === "function" ? opts.persist(before, next) : (opts.persist ?? "none");
      if (mode === "none") return Promise.resolve();
      return scheduleWrite(mode === "immediate", opts.userEdit ?? true).then(() => {});
    },

    flush(): Promise<void> {
      return persistNow().then(() => {});
    },
  };
}

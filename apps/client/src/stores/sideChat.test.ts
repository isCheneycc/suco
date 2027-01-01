import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, PermissionMode, ProviderSnapshot, Task, Thread } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  activeSideChatOf,
  bringBackText,
  createPromoteTransferDeduper,
  latestReply,
  liveThreadIdsForDraftPrune,
  mergeDraftDocs,
  parseSideCommand,
  planComposerDraftTransfer,
  reconcilePromotedDrafts,
  resolveOwnerSideChatAvailability,
  resolvePromoteDraftConflictAction,
  resolveReopenSide,
  resolveSideTarget,
  resolveWorkbenchSideChatAction,
  sideAutoSendPlan,
  sidePostConfirmDecision,
} from "./sideChat.ts";
import { createDraftPersistence, type DraftStorage, type StoredDraft, threadDraftKey } from "./drafts.ts";
import { thread as testThread } from "./testFixtures.ts";

test("/side and /btw are the same command, with or without a question; anything else is not", () => {
  assert.equal(parseSideCommand("/side"), "");
  assert.equal(parseSideCommand("  /btw  "), "");
  assert.equal(parseSideCommand("/side 项目代号是什么？"), "项目代号是什么？");
  assert.equal(parseSideCommand("/btw what is the port?\nand why"), "what is the port?\nand why");
  assert.equal(parseSideCommand("/sidebar"), null);
  assert.equal(parseSideCommand("/btwx q"), null);
  assert.equal(parseSideCommand("please /side this"), null);
  assert.equal(parseSideCommand("/goal x"), null);
});

const reply = (id: string, ordinal: number, text: string): Item =>
  ({ id, threadId: "s", turnId: "t", ordinal, createdAt: 1, updatedAt: 1, kind: "assistant_message", text }) as Item;

test("the latest reply with text is what the panel brings back", () => {
  assert.equal(latestReply([]), null);
  assert.equal(
    latestReply([
      reply("a", 2, "LANTERN-91"),
      reply("b", 5, "   "),
      { ...reply("u", 6, ""), kind: "user_message", text: "again?" } as Item,
      reply("c", 4, "the newest"),
    ]),
    "the newest",
  );
});

test("the main conversation gets the reply as the user's message, saying where it is from", () => {
  const zh = withFallbackLocale("zh-CN", () => bringBackText("  结论：用 A  \n"));
  const en = withFallbackLocale("en", () => bringBackText("  结论：用 A  \n"));
  assert.equal(zh, "来自旁聊：\n\n结论：用 A");
  assert.equal(en, zh);
});

test("P1-03: sideAutoSendPlan handles empty commands, read-only plan, all writable modes, and attachment-only sends", () => {
  // Empty text and no attachments: just open (even if writable).
  for (const mode of ["plan", "ask", "auto", "review", "full"] as const) {
    assert.deepEqual(sideAutoSendPlan("   ", 0, mode), { kind: "none" });
  }

  // New / read-only side chat (`plan`): sends directly with expectedPermissionMode "plan".
  assert.deepEqual(sideAutoSendPlan("question", 0, "plan"), { kind: "send", expectedPermissionMode: "plan" });
  assert.deepEqual(sideAutoSendPlan("", 1, "plan"), { kind: "send", expectedPermissionMode: "plan" });

  // All 4 writable modes require explicit confirmation for text or attachment-only messages.
  for (const mode of ["ask", "auto", "review", "full"] as const satisfies readonly Exclude<PermissionMode, "plan">[]) {
    assert.deepEqual(sideAutoSendPlan("question", 0, mode), { kind: "confirm", permissionMode: mode });
    assert.deepEqual(sideAutoSendPlan("   ", 2, mode), { kind: "confirm", permissionMode: mode });
  }
});

test("P1-03: sidePostConfirmDecision re-checks active thread, side match, and permissionMode before sending", () => {
  // Unchanged state proceeds with expectedPermissionMode.
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-1",
      sideMatchesOwner: true,
      initialMode: "full",
      currentMode: "full",
    }),
    { kind: "send", expectedPermissionMode: "full" },
  );

  // User switched away to another thread while dialog was open.
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-2",
      sideMatchesOwner: true,
      initialMode: "ask",
      currentMode: "ask",
    }),
    { kind: "aborted_view_changed" },
  );

  // Side chat disappeared or no longer belongs to owner.
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-1",
      sideMatchesOwner: false,
      initialMode: "auto",
      currentMode: "auto",
    }),
    { kind: "aborted_thread_missing" },
  );
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-1",
      sideMatchesOwner: true,
      initialMode: "review",
      currentMode: null,
    }),
    { kind: "aborted_thread_missing" },
  );

  // Permission mode changed while confirmation dialog was open (e.g., ask -> full or full -> plan).
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-1",
      sideMatchesOwner: true,
      initialMode: "ask",
      currentMode: "full",
    }),
    { kind: "aborted_permission_changed", currentMode: "full" },
  );
  assert.deepEqual(
    sidePostConfirmDecision({
      initialMainThreadId: "main-1",
      currentMainThreadId: "main-1",
      sideMatchesOwner: true,
      initialMode: "full",
      currentMode: "plan",
    }),
    { kind: "aborted_permission_changed", currentMode: "plan" },
  );
});

const taskFor = (childThreadId: string, overrides: Partial<Task> = {}): Task =>
  ({
    id: `task-${childThreadId}`,
    number: 2,
    waveId: "w1",
    waveTitle: "wave",
    waveStartedAt: 1,
    requesterThreadId: "main-a",
    childThreadId,
    title: "修复登录态",
    task: "fix",
    summary: null,
    error: null,
    status: "completed",
    generation: 1,
    contextMode: "task_only",
    target: { provider: "claude", model: "default", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    workspaceId: null,
    outerTaskId: null,
    outerGeneration: null,
    workMs: 0,
    createdAt: 1,
    startedAt: 1,
    completedAt: 2,
    updatedAt: 2,
    ...overrides,
  }) as Task;

test("P2-02: resolveSideTarget identifies main session, delegated child (#N + title), archived, and deleted owners", () => {
  const mainA: Thread = testThread("main-a", { title: "主任务", origin: "user" });
  const childB: Thread = testThread("child-b", {
    title: "子线程名",
    parentThreadId: "main-a",
    rootThreadId: "main-a",
    origin: "delegation",
  });
  const sideOfA: Thread = testThread("side-a", {
    title: "",
    parentThreadId: "main-a",
    rootThreadId: "main-a",
    origin: "side",
  });
  const sideOfB: Thread = testThread("side-b", {
    title: "",
    parentThreadId: "child-b",
    rootThreadId: "main-a",
    origin: "side",
  });
  const threads = new Map<string, Thread>([
    [mainA.id, mainA],
    [childB.id, childB],
    [sideOfA.id, sideOfA],
    [sideOfB.id, sideOfB],
  ]);
  const tasks = new Map<string, Task>([["t1", taskFor("child-b")]]);

  // Main session's side chat
  const onMain = resolveSideTarget({ threads, tasks }, "side-a", "main-a");
  assert.equal(onMain.isMain, true);
  assert.equal(onMain.ownerId, "main-a");
  assert.equal(onMain.label, mainA.title);
  assert.equal(onMain.canSend, true);
  assert.equal(onMain.unavailableReason, null);

  // Delegated child's side chat viewed while main-a is open in main view
  const onChild = resolveSideTarget({ threads, tasks }, "side-b", "main-a");
  assert.equal(onChild.isMain, false);
  assert.equal(onChild.ownerId, "child-b");
  assert.equal(onChild.taskNumber, 2);
  assert.equal(onChild.shortLabel, "#2");
  assert.equal(onChild.label, "#2 修复登录态");
  assert.equal(onChild.canSend, true);
  assert.equal(onChild.unavailableReason, null);

  // Archived owner blocks sending
  threads.set("child-b", { ...childB, archivedAt: 100 });
  const archived = resolveSideTarget({ threads, tasks }, "side-b", "main-a");
  assert.equal(archived.canSend, false);
  assert.equal(archived.unavailableReason, "archived");

  // Deleted owner blocks sending
  threads.delete("child-b");
  const missing = resolveSideTarget({ threads, tasks }, "side-b", "main-a");
  assert.equal(missing.canSend, false);
  assert.equal(missing.unavailableReason, "missing");
});

test("P2-02: resolveReopenSide only reuses lastSide when both side chat and owner exist and are unarchived", () => {
  const mainA: Thread = testThread("main-a", { title: "A", origin: "user" });
  const childB: Thread = testThread("child-b", { title: "B", parentThreadId: "main-a", origin: "delegation" });
  const sideC: Thread = testThread("side-c", { title: "", parentThreadId: "child-b", origin: "side" });
  const lastSide = { kind: "side" as const, sourceThreadId: "child-b", targetThreadId: "side-c" };

  const threads = new Map<string, Thread>([
    [mainA.id, mainA],
    [childB.id, childB],
    [sideC.id, sideC],
  ]);

  // Valid child side chat reopens with isMain: false
  assert.deepEqual(resolveReopenSide(lastSide, threads, "main-a"), {
    kind: "reopen",
    tab: lastSide,
    isMain: false,
  });

  // Owner archived -> fall back to main session
  threads.set("child-b", { ...childB, archivedAt: 100 });
  assert.deepEqual(resolveReopenSide(lastSide, threads, "main-a"), {
    kind: "open_main",
    ownerThreadId: "main-a",
  });

  // Owner deleted -> fall back to main session
  threads.delete("child-b");
  assert.deepEqual(resolveReopenSide(lastSide, threads, "main-a"), {
    kind: "open_main",
    ownerThreadId: "main-a",
  });

  // Side archived -> fall back to main session
  threads.set("child-b", childB);
  threads.set("side-c", { ...sideC, archivedAt: 200 });
  assert.deepEqual(resolveReopenSide(lastSide, threads, "main-a"), {
    kind: "open_main",
    ownerThreadId: "main-a",
  });

  // No lastSide -> open main session
  assert.deepEqual(resolveReopenSide(null, threads, "main-a"), {
    kind: "open_main",
    ownerThreadId: "main-a",
  });
});

function sideProviderSnapshot(provider: string, permissionModes: PermissionMode[]): ProviderSnapshot {
  return {
    provider,
    displayName: provider === "grok" ? "Grok Build" : "Codex",
    setup: null,
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: false,
      permissionModes,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: true,
    },
    updatedAt: 1,
  };
}

test("S4: shared side-chat availability reopens an existing main side chat even without lastSide after switching main to Grok", () => {
  const snapshots = [
    sideProviderSnapshot("codex", ["plan", "ask", "auto", "review", "full"]),
    sideProviderSnapshot("grok", ["full"]),
  ];

  const mainGrok: Thread = testThread("main-grok", {
    title: "Main",
    origin: "user",
    model: { provider: "grok", model: "grok-4", effort: null, speed: null, ultracode: false },
  });
  const existingCodexSide: Thread = testThread("side-codex", {
    title: "",
    parentThreadId: "main-grok",
    origin: "side",
    permissionMode: "plan",
    model: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
  });
  const childB: Thread = testThread("child-b", { title: "Child", parentThreadId: "main-grok", origin: "delegation" });
  const childSide: Thread = testThread("side-child", { title: "", parentThreadId: "child-b", origin: "side" });
  const lastChildSide = { kind: "side" as const, sourceThreadId: "child-b", targetThreadId: "side-child" };

  const threadsWithExisting = new Map<string, Thread>([
    [mainGrok.id, mainGrok],
    [existingCodexSide.id, existingCodexSide],
    [childB.id, childB],
    [childSide.id, childSide],
  ]);

  assert.equal(activeSideChatOf(threadsWithExisting, mainGrok.id), existingCodexSide);

  // Without lastSide, main switched to Grok still reopens its existing Codex side chat.
  assert.deepEqual(resolveOwnerSideChatAvailability(mainGrok, threadsWithExisting, snapshots), {
    kind: "reopen",
    sideThread: existingCodexSide,
  });
  assert.deepEqual(resolveWorkbenchSideChatAction(null, threadsWithExisting, mainGrok, snapshots), {
    kind: "open_main",
    availability: { kind: "reopen", sideThread: existingCodexSide },
  });

  // Valid lastSide on a delegated child still reopens that child's side chat directly.
  assert.deepEqual(resolveWorkbenchSideChatAction(lastChildSide, threadsWithExisting, mainGrok, snapshots), {
    kind: "reopen_last",
    tab: lastChildSide,
    isMain: false,
  });

  // Stale lastSide (child archived) falls back to main's existing Codex side chat instead of disabling.
  const staleThreads = new Map(threadsWithExisting);
  staleThreads.set("child-b", { ...childB, archivedAt: 100 });
  assert.deepEqual(resolveWorkbenchSideChatAction(lastChildSide, staleThreads, mainGrok, snapshots), {
    kind: "open_main",
    availability: { kind: "reopen", sideThread: existingCodexSide },
  });

  // No active side chat (or archived side chat) on Grok main -> unavailable (provider_unsupported).
  const noSideThreads = new Map<string, Thread>([
    [mainGrok.id, mainGrok],
    [existingCodexSide.id, { ...existingCodexSide, archivedAt: 200 }],
  ]);
  assert.deepEqual(resolveWorkbenchSideChatAction(null, noSideThreads, mainGrok, snapshots), {
    kind: "open_main",
    availability: { kind: "unavailable", reason: "provider_unsupported" },
  });

  // Archived main thread -> unavailable (archived), not provider_unsupported.
  const archivedMain: Thread = { ...mainGrok, archivedAt: 300 };
  assert.deepEqual(
    resolveWorkbenchSideChatAction(null, new Map([[archivedMain.id, archivedMain]]), archivedMain, snapshots),
    {
      kind: "open_main",
      availability: { kind: "unavailable", reason: "archived" },
    },
  );

  // Codex main with no side chat -> can create new side chat.
  const mainCodex: Thread = testThread("main-codex", {
    title: "Main",
    origin: "user",
    model: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
  });
  assert.deepEqual(resolveWorkbenchSideChatAction(null, new Map([[mainCodex.id, mainCodex]]), mainCodex, snapshots), {
    kind: "open_main",
    availability: { kind: "create" },
  });
});

test("R1-5 & R1-6: atomic promote draft transfer plan, merge, event/RPC idempotency, and snapshot recovery before prune", async () => {
  // 1. Atomic transfer planning (text + attachments as one unit).
  assert.deepEqual(
    planComposerDraftTransfer({
      fromHasText: false,
      fromAttachmentCount: 0,
      toHasText: true,
      toAttachmentCount: 2,
      maxAttachments: 10,
    }),
    { kind: "noop" },
  );
  assert.deepEqual(
    planComposerDraftTransfer({
      fromHasText: true,
      fromAttachmentCount: 2,
      toHasText: false,
      toAttachmentCount: 0,
      maxAttachments: 10,
    }),
    { kind: "move" },
  );
  // Target has text OR attachments -> conflict; canMerge true only when combined attachments <= max.
  assert.deepEqual(
    planComposerDraftTransfer({
      fromHasText: false,
      fromAttachmentCount: 3,
      toHasText: true,
      toAttachmentCount: 7,
      maxAttachments: 10,
    }),
    { kind: "conflict", canMerge: true },
  );
  assert.deepEqual(
    planComposerDraftTransfer({
      fromHasText: true,
      fromAttachmentCount: 6,
      toHasText: true,
      toAttachmentCount: 5,
      maxAttachments: 10,
    }),
    { kind: "conflict", canMerge: false },
  );

  // 2. mergeDraftDocs preserves both drafts in order without dropping content.
  const targetDraft: StoredDraft = {
    doc: {
      source: false,
      json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "child draft" }] }] },
    },
    text: "child draft",
    updatedAt: 100,
  };
  const sideDraft: StoredDraft = {
    doc: {
      source: true,
      json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "side draft" }] }] },
    },
    text: "side draft",
    updatedAt: 200,
  };
  const merged = mergeDraftDocs(targetDraft, sideDraft);
  assert.equal(merged.text, "child draft\nside draft");
  assert.equal(merged.doc.json.content?.length, 2);
  assert.equal(merged.updatedAt, 200);

  // 3. Deduper guarantees real-time `thread.sidePromoted` + RPC response run transfer once (no double prompt/move).
  const dedupe = createPromoteTransferDeduper();
  let calls = 0;
  await Promise.all([
    dedupe("side-1", "child-1", async () => {
      calls++;
      return "settled";
    }),
    dedupe("side-1", "child-1", async () => {
      calls++;
      return "settled";
    }),
  ]);
  await dedupe("side-1", "child-1", async () => {
    calls++;
    return "settled";
  });
  assert.equal(calls, 1);

  // 4. Cross-restart / reconnect snapshot recovery: reconciles promotedFromSideId BEFORE pruneDrafts runs.
  const store = new Map<string, string>();
  const storage: DraftStorage = {
    async getItem(k) {
      return store.get(k) ?? null;
    },
    async setItem(k, v) {
      store.set(k, v);
    },
    async removeItem(k) {
      store.delete(k);
    },
  };
  const beforeCrash = createDraftPersistence({ storage });
  await beforeCrash.load();
  await beforeCrash.set(threadDraftKey("side-lost-rpc"), sideDraft.doc, sideDraft.text, { immediate: true });

  // Simulate app restart / reconnect where side-lost-rpc is deleted and child-promoted exists with promotedFromSideId.
  const afterRestart = createDraftPersistence({ storage });
  await afterRestart.load();
  const promotedChild = testThread("child-promoted", { promotedFromSideId: "side-lost-rpc" });
  const liveThreads = new Map<string, Thread>([[promotedChild.id, promotedChild]]);

  const migrated = await reconcilePromotedDrafts(
    liveThreads.values(),
    (sideId) => afterRestart.has(threadDraftKey(sideId)),
    async (sideId, childId) => {
      await afterRestart.move(threadDraftKey(sideId), threadDraftKey(childId), { overwrite: false });
    },
  );
  assert.equal(migrated, 1);
  await afterRestart.prune(new Set(liveThreads.keys()));
  assert.equal(afterRestart.get(threadDraftKey("child-promoted"))?.text, "side draft");
  assert.equal(afterRestart.has(threadDraftKey("side-lost-rpc")), false);
});

const textDraftDoc = (text: string): StoredDraft["doc"] => ({
  source: true,
  json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
});

test("R2-1: dismissing conflict dialog (null) preserves source draft/attachments, blocks pruneDrafts, and allows retry until explicit choice", async () => {
  assert.equal(resolvePromoteDraftConflictAction(null, true), "defer");
  assert.equal(resolvePromoteDraftConflictAction(undefined, false), "defer");
  assert.equal(resolvePromoteDraftConflictAction("merge", false), "defer");
  assert.equal(resolvePromoteDraftConflictAction("merge", true), "merge");
  assert.equal(resolvePromoteDraftConflictAction("use_side", false), "use_side");
  assert.equal(resolvePromoteDraftConflictAction("keep_new", false), "keep_new");

  const store = new Map<string, string>();
  const storage: DraftStorage = {
    async getItem(k) {
      return store.get(k) ?? null;
    },
    async setItem(k, v) {
      store.set(k, v);
    },
    async removeItem(k) {
      store.delete(k);
    },
  };
  const drafts = createDraftPersistence({ storage });
  await drafts.load();
  await drafts.set(threadDraftKey("side-conflict"), textDraftDoc("side text"), "side text", { immediate: true });
  await drafts.set(threadDraftKey("child-conflict"), textDraftDoc("child text"), "child text", { immediate: true });

  const dedupe = createPromoteTransferDeduper();
  let sourceAttachmentsCleared = false;

  // 1. User dismisses dialog with Escape (action = null) -> deferred, nothing deleted, source protected from prune.
  await dedupe("side-conflict", "child-conflict", async () => {
    const res = resolvePromoteDraftConflictAction(null, true);
    if (res === "defer") return "deferred";
    sourceAttachmentsCleared = true;
    await drafts.delete(threadDraftKey("side-conflict"), { immediate: true });
    return "settled";
  });
  assert.equal(sourceAttachmentsCleared, false, "source attachments untouched on dismiss");
  assert.equal(drafts.get(threadDraftKey("side-conflict"))?.text, "side text", "source draft untouched on dismiss");
  assert.equal(dedupe.pendingSourceIds().has("side-conflict"), true);

  // Subsequent pruneDrafts preserves side-conflict because liveThreadIdsForDraftPrune includes pendingSourceIds.
  await drafts.prune(liveThreadIdsForDraftPrune(["child-conflict"], dedupe.pendingSourceIds()));
  assert.equal(drafts.get(threadDraftKey("side-conflict"))?.text, "side text", "pruneDrafts preserves deferred source");
  assert.equal(drafts.get(threadDraftKey("child-conflict"))?.text, "child text");

  // 2. Retry succeeds (not blocked by settled marker) and explicit keep_new clears source & releases protection.
  await dedupe("side-conflict", "child-conflict", async () => {
    const res = resolvePromoteDraftConflictAction("keep_new", true);
    assert.equal(res, "keep_new");
    sourceAttachmentsCleared = true;
    await drafts.delete(threadDraftKey("side-conflict"), { immediate: true });
    return "settled";
  });
  assert.equal(sourceAttachmentsCleared, true);
  assert.equal(drafts.has(threadDraftKey("side-conflict")), false);
  assert.equal(drafts.get(threadDraftKey("child-conflict"))?.text, "child text");
  assert.equal(dedupe.pendingSourceIds().has("side-conflict"), false);
});

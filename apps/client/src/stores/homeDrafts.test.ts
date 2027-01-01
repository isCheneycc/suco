import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelInfo, ModelSelection, ProviderSnapshot } from "@suco/protocol";
import type { DocNode } from "./composerText.ts";
import {
  createDraftPersistence,
  type DraftStorage,
  HOME_DRAFT_KEY,
  type StoredDraft,
  threadDraftKey,
} from "./drafts.ts";
import {
  clearVolatileHomeDrafts,
  completeSentHomeDraft,
  createBlankHomeDraft,
  createHomeDraftPersistence,
  createInitialHomeDraftsState,
  discardParkedHomeDraft,
  findHomeDraft,
  fitHomeDraftToLimit,
  HOME_DRAFTS_MAX,
  HOME_DRAFTS_STORAGE_KEY,
  type HomeDraftsState,
  homeDraftPreviewText,
  isQuotaStorageError,
  openBlankHomeDraft,
  openParkedHomeDraft,
  parkOrCleanActiveDraft,
  parseHomeDraftsStorage,
  reconcileHomeModel,
  reconcileStateModels,
  restoreDiscardedHomeDraft,
  serializeHomeDrafts,
  setDraftDoc,
  setDraftMode,
  setDraftModel,
  setDraftProject,
  settleInFlightHomeDraft,
  type StoredHomeDraft,
  touchDraft,
  undoHomeDraftEviction,
} from "./homeDrafts.ts";

const paragraph = (text: string): DocNode => ({
  type: "doc",
  content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }],
});

const emptyDoc = (): DocNode => ({ type: "doc", content: [{ type: "paragraph" }] });

const makeTextDraft = (id: string, text: string, t: number) => ({
  ...createBlankHomeDraft(id, t),
  doc: { source: false, json: paragraph(text) },
  text,
  updatedAt: t,
  lastUsedAt: t,
});

const GEMINI_HIGH: ModelSelection = {
  provider: "antigravity",
  model: "gemini-neon",
  effort: "high",
  speed: null,
  ultracode: false,
};

const CODEX_FAST: ModelSelection = {
  provider: "codex",
  model: "gpt-6.3-astra",
  effort: "xhigh",
  speed: "priority",
  ultracode: false,
  cyber: "daybreakBlue",
};

const READY_STATUS: ProviderSnapshot["status"] = {
  state: "ready",
  version: "1.0.0",
  executable: "/usr/local/bin/cli",
  account: { label: "user", plan: "pro", billing: "subscription" },
};

const AG_MODELS: ModelInfo[] = [
  {
    id: "gemini-neon",
    label: "Gemini Neon",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    speeds: [],
    isDefault: true,
  },
];

const CODEX_MODELS: ModelInfo[] = [
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    speeds: [
      { id: "priority", label: "Priority", available: true, disabledReason: null, extraBilling: false },
      {
        id: "ultrafast",
        label: "Ultrafast",
        available: false,
        disabledReason: "fast_mode_disabled",
        extraBilling: true,
      },
    ],
    isDefault: true,
    cyberPrograms: ["standard", "daybreakBlue", "daybreakRed"],
  },
];

function snapshot(
  provider: string,
  status: ProviderSnapshot["status"],
  models: ModelInfo[] | null,
  opts: { discoveryError?: string | null; ultracode?: boolean } = {},
): ProviderSnapshot {
  return {
    provider,
    displayName: provider,
    setup: null,
    status,
    models,
    commands: null,
    plugins: null,
    discoveryError: opts.discoveryError ?? null,
    quota: null,
    capabilities: {
      steer: false,
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: opts.ultracode ?? false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: true,
    },
    updatedAt: 0,
  };
}

function assertInvariants(state: HomeDraftsState, max = HOME_DRAFTS_MAX): void {
  assert.ok(state.parked.length <= max, `parked length ${state.parked.length} exceeds ${max}`);
  const active = findHomeDraft(state, state.activeId);
  assert.ok(active, `activeId "${state.activeId}" must resolve to a live draft`);
  assert.equal(
    state.inFlight.some((d) => d.id === state.activeId),
    false,
    "activeId must not point to an inFlight draft",
  );
  const ids = [
    ...(state.scratch ? [state.scratch.id] : []),
    ...state.parked.map((d) => d.id),
    ...state.inFlight.map((d) => d.id),
  ];
  assert.equal(new Set(ids).size, ids.length, "draft IDs must be unique across scratch, parked, and inFlight");
}

function memoryStorage(
  initial: Record<string, string> = {},
  opts: { maxBytes?: number; failNextWrite?: Error } = {},
): DraftStorage & {
  map: Map<string, string>;
  writes: number;
  removals: number;
  setFailNextWrite: (err: Error | undefined) => void;
} {
  const map = new Map(Object.entries(initial));
  let failNext = opts.failNextWrite;
  const store = {
    map,
    writes: 0,
    removals: 0,
    setFailNextWrite(err: Error | undefined) {
      failNext = err;
    },
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      if (failNext) {
        const err = failNext;
        failNext = undefined;
        throw err;
      }
      if (opts.maxBytes !== undefined && new TextEncoder().encode(value).length > opts.maxBytes) {
        const err = new Error("QuotaExceededError: storage full");
        err.name = "QuotaExceededError";
        throw err;
      }
      store.writes++;
      map.set(key, value);
    },
    async removeItem(key: string) {
      store.removals++;
      map.delete(key);
    },
  };
  return store;
}

describe("homeDrafts state transitions", () => {
  test("preserves model, effort, and permission mode on an empty new session across threads, archived, peeking at parked cards, and sending a parked card (P2-01, P2-02)", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 100);
    state = setDraftDoc(state, "d-0", { source: false, json: paragraph("parked A") }, "parked A", 100).state;
    state = openBlankHomeDraft(state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 110,
    }).state;
    const blankId = state.activeId;
    state = setDraftModel(state, blankId, GEMINI_HIGH, 111).state;
    state = setDraftMode(state, blankId, "plan", 112).state;
    state = setDraftProject(state, blankId, "proj-suco", 113).state;
    assertInvariants(state);

    // 1. Leave Home to a thread while blank -> keeps scratch choices without parking an empty card.
    const left = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 120,
    });
    assertInvariants(left.state);
    assert.equal(left.parkedDraft, null);
    assert.deepEqual(left.state.scratch?.model, GEMINI_HIGH);
    assert.equal(left.state.scratch?.permissionMode, "plan");

    // 2. Peek at parked card A, then send A -> preserves the blank scratch's model, plan mode, and project (P2-02)!
    const peeked = openParkedHomeDraft(left.state, "d-0", {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 140,
    }).state;
    assertInvariants(peeked);
    assert.equal(peeked.activeId, "d-0");
    assert.deepEqual(peeked.scratch?.model, GEMINI_HIGH);

    const sentA = completeSentHomeDraft(peeked, "d-0", {
      textMoved: true,
      hasRemainingAttachments: false,
      modelRev: peeked.parked[0]!.modelRev,
      modeRev: peeked.parked[0]!.modeRev,
      newId,
      now: 150,
    });
    assertInvariants(sentA.state);
    assert.equal(sentA.state.parked.length, 0);
    assert.equal(sentA.state.activeId, blankId);
    assert.deepEqual(sentA.state.scratch?.model, GEMINI_HIGH);
    assert.equal(sentA.state.scratch?.permissionMode, "plan");
    assert.equal(sentA.state.scratch?.projectId, "proj-suco");

    // 3. Normal ⌘N with a different fallbackProjectId must NOT overwrite an existing scratch's explicit project (P2-02).
    const back = openBlankHomeDraft(sentA.state, {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-other",
      newDraftProjectId: undefined,
      fallbackProjectId: "proj-other",
      newId,
      now: 160,
    }).state;
    assertInvariants(back);
    assert.equal(back.scratch?.projectId, "proj-suco");
  });

  test("P1-01: launchView='last' preserves restored scratch and ⌘N reopens it directly without evicting parked drafts", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 10);
    for (const [idx, label] of ["A", "B", "C"].entries()) {
      const id = state.activeId;
      state = setDraftDoc(state, id, { source: false, json: paragraph(label) }, label, (idx + 1) * 100).state;
      state = openBlankHomeDraft(state, {
        onHome: true,
        hasAttachments: () => false,
        parkingDefaultProjectId: "proj-suco",
        newId,
        now: (idx + 1) * 100 + 1,
      }).state;
    }
    state = setDraftDoc(state, state.activeId, { source: false, json: paragraph("D") }, "D", 400).state;
    assertInvariants(state);

    // Simulating `openLastAtLaunch()` opening a thread with `leaveHome: false` -> state stays untouched.
    // Later pressing ⌘N (`onHome: false, newDraftProjectId: undefined`) opens D directly without evicting A!
    const reopened = openBlankHomeDraft(state, {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newDraftProjectId: undefined,
      newId,
      now: 500,
    });
    assertInvariants(reopened.state);
    assert.equal(reopened.evicted, null);
    assert.equal(reopened.state.activeId, state.scratch!.id);
    assert.equal(reopened.state.scratch?.text, "D");
    assert.deepEqual(
      reopened.state.parked.map((d) => d.text),
      ["C", "B", "A"],
    );
  });

  test("P1-02: editing text or adding attachments during send never strands content in inFlight or duplicates sent text", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;

    // Case 1: Original text moved, but user added a new attachment during `thread.create` -> clears old text, keeps draft.
    let s1 = createInitialHomeDraftsState("d-1", 10);
    s1 = setDraftDoc(s1, "d-1", { source: false, json: paragraph("sent text") }, "sent text", 20).state;
    const afterAttOnly = completeSentHomeDraft(s1, "d-1", {
      textMoved: true,
      hasRemainingAttachments: true,
      modelRev: 0,
      modeRev: 0,
      newId,
      now: 30,
    });
    assertInvariants(afterAttOnly.state);
    assert.equal(afterAttOnly.removedId, null);
    assert.equal(afterAttOnly.state.scratch?.text, "");
    assert.equal(afterAttOnly.state.scratch?.doc, null);

    // Case 2: User edited new text AND navigated away while sending -> inFlight evacuates cleanly to parked on settle.
    let s2 = createInitialHomeDraftsState("d-2", 10);
    s2 = setDraftDoc(s2, "d-2", { source: false, json: paragraph("new text") }, "new text", 20).state;
    const detached = parkOrCleanActiveDraft(s2, {
      hasAttachments: () => false,
      isSending: (id) => id === "d-2",
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 25,
    }).state;
    assert.equal(detached.inFlight.length, 1);
    const afterComplete = completeSentHomeDraft(detached, "d-2", {
      textMoved: false,
      hasRemainingAttachments: false,
      modelRev: 0,
      modeRev: 0,
      newId,
      now: 30,
    }).state;
    const settled = settleInFlightHomeDraft(afterComplete, "d-2", { hasAttachments: () => false, now: 35 }).state;
    assertInvariants(settled);
    assert.equal(settled.inFlight.length, 0);
    assert.deepEqual(
      settled.parked.map((d) => d.text),
      ["new text"],
    );
  });

  test("P1-03: sending a parked draft detaches it out of parked slots, and failed inFlight recovery never self-evicts", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 10);
    for (const [idx, label] of ["A", "B", "C"].entries()) {
      const id = state.activeId;
      state = setDraftDoc(state, id, { source: false, json: paragraph(label) }, label, (idx + 1) * 100).state;
      state = openBlankHomeDraft(state, {
        onHome: true,
        hasAttachments: () => false,
        parkingDefaultProjectId: "proj-suco",
        newId,
        now: (idx + 1) * 100 + 1,
      }).state;
    }
    const idA = state.parked.find((d) => d.text === "A")!.id;
    const idB = state.parked.find((d) => d.text === "B")!.id;
    const idC = state.parked.find((d) => d.text === "C")!.id;

    // Path A: Open parked A, start sending A, immediately press ⌘N, type D and park D -> B must NOT be evicted!
    let sA = openParkedHomeDraft(state, idA, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 350,
    }).state;
    sA = openBlankHomeDraft(sA, {
      onHome: true,
      hasAttachments: () => false,
      isSending: (id) => id === idA,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 360,
    }).state;
    assert.equal(
      sA.inFlight.some((d) => d.id === idA),
      true,
    );
    assert.equal(sA.parked.length, 2);
    sA = setDraftDoc(sA, sA.activeId, { source: false, json: paragraph("D") }, "D", 370).state;
    const afterParkD = openBlankHomeDraft(sA, {
      onHome: true,
      hasAttachments: () => false,
      isSending: (id) => id === idA,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 380,
    });
    assert.equal(afterParkD.evicted, null);
    assert.deepEqual(
      afterParkD.state.parked.map((d) => d.text),
      ["D", "C", "B"],
    );
    // A finishes sending -> removed cleanly from inFlight; D, C, B all kept!
    const afterASent = completeSentHomeDraft(afterParkD.state, idA, {
      textMoved: true,
      hasRemainingAttachments: false,
      modelRev: 0,
      modeRev: 0,
      newId,
      now: 390,
    }).state;
    assertInvariants(afterASent);
    assert.equal(afterASent.inFlight.length, 0);
    assert.deepEqual(
      afterASent.parked.map((d) => d.text),
      ["D", "C", "B"],
    );

    // Path B: Send scratch D at t=400, leave Home, revisit A/B/C at t=500..700 (all newer than D), then D fails!
    let sB = setDraftDoc(state, state.activeId, { source: false, json: paragraph("D") }, "D", 400).state;
    const idD = sB.activeId;
    sB = parkOrCleanActiveDraft(sB, {
      hasAttachments: () => false,
      isSending: (id) => id === idD,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 405,
    }).state;
    sB = touchDraft(touchDraft(touchDraft(sB, idA, 500), idB, 600), idC, 700);
    const failedD = settleInFlightHomeDraft(sB, idD, { hasAttachments: () => false, now: 800 });
    assertInvariants(failedD.state);
    assert.equal(failedD.parkedDraft?.id, idD);
    assert.notEqual(failedD.evicted?.id, idD, "failed draft must never evict itself");
    assert.equal(failedD.evicted?.id, idA);
    assert.equal(
      failedD.state.parked.some((d) => d.id === idD),
      true,
    );
  });

  test("P2-01 & P1-04: discard undo refreshes scratch lastUsedAt so leaving immediately never self-evicts or leaves dangling activeId", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 10);
    for (const [idx, label] of ["A", "B", "C"].entries()) {
      const id = state.activeId;
      state = setDraftDoc(state, id, { source: false, json: paragraph(label) }, label, (idx + 1) * 100).state;
      state = openBlankHomeDraft(state, {
        onHome: true,
        hasAttachments: () => false,
        parkingDefaultProjectId: "proj-suco",
        newId,
        now: (idx + 1) * 100 + 1,
      }).state;
    }
    state = setDraftDoc(state, state.activeId, { source: false, json: paragraph("D") }, "D", 400).state;
    const idC = state.parked.find((d) => d.text === "C")!.id;
    const afterDiscard = discardParkedHomeDraft(state, idC, { newId, now: 410 });
    const afterLeaveD = parkOrCleanActiveDraft(afterDiscard.state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 420,
    }).state;

    // Undo discarding C -> oldest A moves to scratch with refreshed lastUsedAt = 500.
    const restored = restoreDiscardedHomeDraft(afterLeaveD, afterDiscard.discarded!, {
      scratchHasContent: false,
      now: 500,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.state.scratch?.text, "A");
    assert.equal(restored.state.scratch?.lastUsedAt, 500);
    assertInvariants(restored.state);

    // Leaving A immediately without editing must NOT self-evict A or leave activeId dangling!
    const leftA = parkOrCleanActiveDraft(restored.state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 510,
    });
    assertInvariants(leftA.state);
    assert.equal(
      leftA.state.parked.some((d) => d.text === "A"),
      true,
    );
    assert.equal(leftA.evicted?.text, "B");
  });

  test("P1-02: clicking another project's '+' keeps the outgoing draft bound to its original project", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 100);
    state = setDraftDoc(state, "d-0", { source: false, json: paragraph("work on A") }, "work on A", 110).state;

    const opened = openBlankHomeDraft(state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-a",
      newDraftProjectId: "proj-b",
      newId,
      now: 120,
    });
    assertInvariants(opened.state);
    assert.equal(opened.state.parked[0]?.projectId, "proj-a");
    assert.equal(opened.state.scratch?.projectId, "proj-b");
  });

  test("enforces max 3 parked drafts with true LRU (P2-02), protects clicked card, and refuses unsafe eviction undo (P1-03)", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 10);
    for (const [idx, label] of ["A", "B", "C"].entries()) {
      const id = state.activeId;
      state = setDraftDoc(state, id, { source: false, json: paragraph(label) }, label, (idx + 1) * 100).state;
      state = openBlankHomeDraft(state, {
        onHome: true,
        hasAttachments: () => false,
        parkingDefaultProjectId: "proj-suco",
        newId,
        now: (idx + 1) * 100 + 1,
      }).state;
    }
    const idA = state.parked[2]!.id;
    const idB = state.parked[1]!.id;

    // Explicitly revisit oldest A at t=350 -> A becomes more recent than B.
    const revisitedA = openParkedHomeDraft(state, idA, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 350,
    }).state;
    let withD = openBlankHomeDraft(revisitedA, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 360,
    }).state;
    withD = setDraftDoc(withD, withD.activeId, { source: false, json: paragraph("D") }, "D", 400).state;

    const leftD = parkOrCleanActiveDraft(withD, {
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 410,
    });
    assertInvariants(leftD.state);
    assert.equal(leftD.evicted?.id, idB);

    // P1-03: Undo refuses if scratch now holds E.
    let withE = openBlankHomeDraft(leftD.state, {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 420,
    }).state;
    withE = setDraftDoc(withE, withE.activeId, { source: false, json: paragraph("E") }, "E", 430).state;
    const refused = undoHomeDraftEviction(withE, leftD.evicted!, leftD.parkedDraft!.id, {
      scratchHasContent: true,
      now: 440,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.state.scratch?.text, "E");
  });

  test("P2-03: emptying a parked draft and leaving always leaves activeId valid", () => {
    let seq = 0;
    const newId = () => `d-${++seq}`;
    let state = createInitialHomeDraftsState("d-0", 10);
    for (const [idx, label] of ["A", "B", "C"].entries()) {
      const id = state.activeId;
      state = setDraftDoc(state, id, { source: false, json: paragraph(label) }, label, (idx + 1) * 100).state;
      state = openBlankHomeDraft(state, {
        onHome: true,
        hasAttachments: () => false,
        parkingDefaultProjectId: "proj-suco",
        newId,
        now: (idx + 1) * 100 + 1,
      }).state;
    }
    const idA = state.parked.find((d) => d.text === "A")!.id;
    state = openParkedHomeDraft(state, idA, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 400,
    }).state;
    state = setDraftDoc(state, idA, { source: false, json: emptyDoc() }, "", 410).state;
    const left = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-suco",
      newId,
      now: 420,
    });
    assertInvariants(left.state);
    assert.equal(left.removedEmpty?.id, idA);
    assert.equal(left.state.activeId, left.state.scratch?.id);
  });

  test("homeDraftPreviewText collapses multiline whitespace cleanly", () => {
    assert.equal(homeDraftPreviewText("  第一行\n\n  第二行\t第三列  "), "第一行 第二行 第三列");
  });
});

describe("reconcileHomeModel", () => {
  test("keeps selection while live snapshots are null or checking, withdraws on disable/failure/missing model, and clamps capabilities", () => {
    const checking = [snapshot("codex", { state: "checking" }, null)];
    assert.equal(reconcileHomeModel(CODEX_FAST, null, []), CODEX_FAST);
    assert.equal(reconcileHomeModel(CODEX_FAST, checking, []), CODEX_FAST);
    assert.equal(reconcileHomeModel(CODEX_FAST, checking, ["codex"]), null);

    const ready = [snapshot("codex", READY_STATUS, CODEX_MODELS)];
    assert.equal(reconcileHomeModel(CODEX_FAST, ready, []), CODEX_FAST);
    assert.equal(reconcileHomeModel({ ...CODEX_FAST, model: "removed-model" }, ready, []), null);

    const drifted: ModelSelection = {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "ultra",
      speed: "ultrafast",
      ultracode: true,
      cyber: "nonexistent",
      effortInherited: true,
    };
    assert.deepEqual(reconcileHomeModel(drifted, ready, []), {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "xhigh",
      speed: null,
      ultracode: false,
      effortInherited: true,
    });

    let agState = createInitialHomeDraftsState("d-ag", 10);
    agState = setDraftModel(agState, "d-ag", GEMINI_HIGH, 20).state;
    assert.equal(reconcileStateModels(agState, [snapshot("antigravity", READY_STATUS, AG_MODELS)], []), agState);
  });
});

describe("suco.homeDrafts persistence, migration, and failure recovery", () => {
  test("P1-01 & P1-04: persists 3 parked + 1 scratch + crash-guard inFlight losslessly across restart", async () => {
    const storage = memoryStorage();
    let clock = 1000;
    let idSeq = 0;
    const nextId = () => `id-${++idSeq}`;
    const p1 = createHomeDraftPersistence({ storage, debounceMs: 0, now: () => ++clock, newId: nextId });
    await p1.load();

    // 3 parked (A, B, C) + 1 scratch (D) + 1 inFlight (S)
    await p1.updateState(
      (s) => {
        let cur = s;
        for (const [idx, item] of [
          { text: "A", model: GEMINI_HIGH, mode: "plan" as const, project: "proj-a" },
          { text: "B", model: CODEX_FAST, mode: "full" as const, project: "proj-b" },
          { text: "C", model: GEMINI_HIGH, mode: "review" as const, project: null },
        ].entries()) {
          const id = cur.activeId;
          cur = setDraftDoc(cur, id, { source: false, json: paragraph(item.text) }, item.text, (idx + 1) * 100).state;
          cur = setDraftModel(cur, id, item.model, (idx + 1) * 100 + 1).state;
          cur = setDraftMode(cur, id, item.mode, (idx + 1) * 100 + 2).state;
          cur = setDraftProject(cur, id, item.project, (idx + 1) * 100 + 3).state;
          cur = openBlankHomeDraft(cur, {
            onHome: true,
            hasAttachments: () => false,
            parkingDefaultProjectId: item.project,
            newId: nextId,
            now: (idx + 1) * 100 + 4,
          }).state;
        }
        // Detach a sending draft S into inFlight while leaving Home, then type D in scratch.
        const idS = cur.activeId;
        cur = setDraftDoc(cur, idS, { source: false, json: paragraph("S") }, "S", 350).state;
        cur = parkOrCleanActiveDraft(cur, {
          hasAttachments: () => false,
          isSending: (id) => id === idS,
          parkingDefaultProjectId: "proj-s",
          newId: nextId,
          now: 360,
        }).state;
        cur = setDraftDoc(cur, cur.activeId, { source: true, json: paragraph("D") }, "D", 400).state;
        return cur;
      },
      { persist: "immediate" },
    );

    // P1-04 Path B: clearVolatileHomeDrafts preserves A, B, C, D, AND S without evicting A, and strips sendTokens.
    const afterClear = clearVolatileHomeDrafts(p1.getState(), { newId: nextId, now: 450 });
    assertInvariants(afterClear);
    assert.deepEqual(
      afterClear.parked.map((d) => d.text),
      ["C", "B", "A"],
    );
    assert.equal(afterClear.scratch?.text, "D");
    assert.deepEqual(
      afterClear.inFlight.map((d) => d.text),
      ["S"],
    );
    assert.equal(afterClear.inFlight[0]?.sendToken, undefined);

    // P2-01 (Round 3): Full-slots restart (3 parked + 1 non-empty scratch + 1 inFlight) keeps S intact and
    // promotes S into `parked` as soon as a parked slot opens, so `openParkedHomeDraft` returns `found: true`.
    const pFullRestart = createHomeDraftPersistence({ storage, now: () => 4000, newId: nextId });
    await pFullRestart.load();
    assertInvariants(pFullRestart.getState());
    assert.deepEqual(
      pFullRestart.getState().parked.map((d) => d.text),
      ["C", "B", "A"],
    );
    assert.equal(pFullRestart.getState().scratch?.text, "D");
    assert.deepEqual(
      pFullRestart.getState().inFlight.map((d) => d.text),
      ["S"],
    );
    const idA = pFullRestart.getState().parked.find((d) => d.text === "A")!.id;
    const idSFull = pFullRestart.getState().inFlight[0]!.id;
    const afterDiscardA = discardParkedHomeDraft(pFullRestart.getState(), idA, { newId: nextId, now: 4100 });
    assertInvariants(afterDiscardA.state);
    assert.deepEqual(
      afterDiscardA.state.inFlight.map((d) => d.text),
      [],
      "orphaned S should promote into parked once A is discarded",
    );
    assert.equal(
      afterDiscardA.state.parked.some((d) => d.id === idSFull),
      true,
    );
    const openedS = openParkedHomeDraft(afterDiscardA.state, idSFull, {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 4200,
    });
    assert.equal(openedS.found, true);
    assert.equal(openedS.state.activeId, idSFull);

    // P1-04 Path A: Crash while S is inFlight and only 2 parked exist -> S recovers cleanly into parked on restart.
    const crashStorage = memoryStorage();
    const pCrash = createHomeDraftPersistence({
      storage: crashStorage,
      debounceMs: 0,
      now: () => ++clock,
      newId: nextId,
    });
    await pCrash.load();
    await pCrash.updateState(
      (s) => {
        const idS = s.activeId;
        const withS = setDraftDoc(s, idS, { source: false, json: paragraph("mid-send") }, "mid-send", 100).state;
        return parkOrCleanActiveDraft(withS, {
          hasAttachments: () => false,
          isSending: (id) => id === idS,
          parkingDefaultProjectId: "proj-suco",
          newId: nextId,
          now: 110,
        }).state;
      },
      { persist: "immediate" },
    );
    const pRecovered = createHomeDraftPersistence({ storage: crashStorage, now: () => 5000, newId: nextId });
    await pRecovered.load();
    assertInvariants(pRecovered.getState());
    assert.deepEqual(
      pRecovered.getState().parked.map((d) => d.text),
      ["mid-send"],
    );
  });

  test("Round-3 P1-01 Path A & B: viewing parked draft never lets project '+' or concurrent send choice overwrite restored non-empty scratch", async () => {
    let seq = 0;
    const nextId = () => `r3-${++seq}`;
    const storage = memoryStorage();
    const p1 = createHomeDraftPersistence({ storage, debounceMs: 0, newId: nextId, now: () => 100 });
    await p1.load();
    // Create parked A (proj-a) + non-empty scratch D (proj-d), persist, and restart into launchView="last".
    await p1.updateState(
      (s) => {
        let cur = setDraftDoc(s, s.activeId, { source: false, json: paragraph("A") }, "A", 100).state;
        cur = setDraftProject(cur, cur.activeId, "proj-a", 101).state;
        cur = openBlankHomeDraft(cur, {
          onHome: true,
          hasAttachments: () => false,
          parkingDefaultProjectId: "proj-a",
          newId: nextId,
          now: 102,
        }).state;
        cur = setDraftDoc(cur, cur.activeId, { source: false, json: paragraph("D") }, "D", 200).state;
        cur = setDraftProject(cur, cur.activeId, "proj-d", 201).state;
        return cur;
      },
      { persist: "immediate" },
    );
    const p2 = createHomeDraftPersistence({ storage, debounceMs: 0, newId: nextId, now: () => 300 });
    await p2.load();
    const idA = p2.getState().parked[0]!.id;
    const idD = p2.getState().scratch!.id;

    // Click parked A from another thread (`onHome: false`): D remains preserved in `scratch`.
    const openedA = openParkedHomeDraft(p2.getState(), idA, {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-d",
      newId: nextId,
      now: 310,
    });
    assertInvariants(openedA.state);
    assert.equal(openedA.state.activeId, idA);
    assert.equal(openedA.state.scratch?.id, idD);

    // Path A: Click project B's '+' while viewing A -> D MUST be safely parked instead of overwritten!
    const afterPlusB = openBlankHomeDraft(openedA.state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: "proj-d",
      newDraftProjectId: "proj-b",
      newId: nextId,
      now: 320,
    });
    assertInvariants(afterPlusB.state);
    assert.equal(afterPlusB.evicted, null);
    assert.equal(afterPlusB.parkedDraft?.id, idD);
    assert.deepEqual(
      afterPlusB.state.parked.map((d) => d.text),
      ["D", "A"],
    );
    assert.equal(afterPlusB.state.scratch?.text, "");
    assert.equal(afterPlusB.state.scratch?.projectId, "proj-b");

    // Path B: Send A and concurrently switch mode on A before `onCreated` -> D MUST be safely parked into A's freed slot!
    const aWithConcurrentMode = setDraftMode(openedA.state, idA, "plan", 330).state;
    const afterSentA = completeSentHomeDraft(aWithConcurrentMode, idA, {
      textMoved: true,
      hasRemainingAttachments: false,
      modelRev: 0,
      modeRev: 0, // submitted before user switched to "plan"
      hasAttachments: () => false,
      scratchDefaultProjectId: "proj-d",
      newId: nextId,
      now: 340,
    });
    assertInvariants(afterSentA.state);
    assert.equal(afterSentA.removedId, idA);
    assert.deepEqual(
      afterSentA.state.parked.map((d) => d.text),
      ["D"],
      "D must survive safely in parked when concurrent choice needs a replacement scratch",
    );
    assert.equal(afterSentA.state.scratch?.permissionMode, "plan");
    assert.equal(afterSentA.state.scratch?.text, "");
  });

  test("Round-3 P1-02: sendToken ownership prevents stale finally from settling a newer overlapping send or post-clear orphan", () => {
    let seq = 0;
    const nextId = () => `tok-${++seq}`;
    let state = createInitialHomeDraftsState("a", 10);
    // Park B, C, E so 3 parked slots are full, and detach A2 into inFlight under sendToken=2.
    state = setDraftDoc(state, "a", { source: false, json: paragraph("A2") }, "A2", 20).state;
    for (const [idx, label] of ["B", "C", "E"].entries()) {
      const id = `p-${label}`;
      state = {
        ...state,
        parked: [
          ...state.parked,
          {
            ...createBlankHomeDraft(id, 100 + idx * 10),
            doc: { source: false, json: paragraph(label) },
            text: label,
            updatedAt: 100 + idx * 10,
            lastUsedAt: 100 + idx * 10,
          },
        ],
      };
    }
    // Leave Home while Send #2 (token=2) is active on A2 -> A2 detaches with sendToken=2.
    state = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      isSending: (id) => id === "a",
      sendToken: (id) => (id === "a" ? 2 : undefined),
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 200,
    }).state;
    // Type F in scratch.
    state = setDraftDoc(state, state.activeId, { source: false, json: paragraph("F") }, "F", 210).state;
    assert.equal(state.inFlight[0]?.sendToken, 2);

    // Stale Send #1 (expectedSendToken=1) runs finally -> MUST be a complete no-op!
    const staleSettle = settleInFlightHomeDraft(state, "a", {
      hasAttachments: () => false,
      expectedSendToken: 1,
      now: 220,
    });
    assert.equal(staleSettle.state, state);
    assert.equal(staleSettle.evicted, null);
    assert.deepEqual(
      staleSettle.state.parked.map((d) => d.text),
      ["B", "C", "E"],
    );

    // Send #2 completes cleanly -> A2 removed, B/C/E + F all intact!
    const completed2 = completeSentHomeDraft(staleSettle.state, "a", {
      textMoved: true,
      hasRemainingAttachments: false,
      modelRev: 0,
      modeRev: 0,
      newId: nextId,
      now: 230,
    });
    assertInvariants(completed2.state);
    assert.deepEqual(
      completed2.state.parked.map((d) => d.text),
      ["B", "C", "E"],
    );
    assert.equal(completed2.state.scratch?.text, "F");

    // Also verify post-deviceCache.onClear: clearVolatileHomeDrafts strips sendToken so stale token=2 cannot settle it!
    const afterClear = clearVolatileHomeDrafts(state, { newId: nextId, now: 240 });
    assert.equal(afterClear.inFlight[0]?.sendToken, undefined);
    const lateAfterClear = settleInFlightHomeDraft(afterClear, "a", {
      hasAttachments: () => false,
      expectedSendToken: 2,
      now: 250,
    });
    assert.equal(lateAfterClear.state, afterClear);
    assert.equal(lateAfterClear.evicted, null);
  });

  test("Round-3 P1-03 & P2-02: lossless delete stays lossless across subsequent flush() under ERR_NSH_QUOTA_EXCEEDED, and legacy home migration is idempotent", async () => {
    // P1-03: Two 2,000-char thread drafts + legacy "home"; app quota rejects large writes, accepts small writes.
    const text2k = "甲".repeat(2000);
    const backing = new Map<string, string>();
    let enforceQuotaLimit = false;
    const quotaStorage: DraftStorage = {
      async getItem(key) {
        return backing.get(key) ?? null;
      },
      async setItem(key, value) {
        if (enforceQuotaLimit && new TextEncoder().encode(value).length > 8000) {
          throw Object.assign(new Error("storage is full: exceeds quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
        }
        backing.set(key, value);
      },
      async removeItem(key) {
        backing.delete(key);
      },
    };
    const d1 = createDraftPersistence({ storage: quotaStorage, debounceMs: 0 });
    await d1.load();
    await d1.set(HOME_DRAFT_KEY, { source: false, json: paragraph("legacy") }, "legacy", { immediate: true });
    await d1.set(threadDraftKey("A"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });
    await d1.set(threadDraftKey("B"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });

    enforceQuotaLimit = true;
    await d1.delete(HOME_DRAFT_KEY, { immediate: true, lossless: true });
    assert.equal(d1.isDirty(), true);
    // Subsequent ordinary flush() MUST still honor lossless and NOT shrink or evict thread:A or thread:B!
    await d1.flush();
    assert.equal(d1.isDirty(), true);

    const dReload = createDraftPersistence({ storage: quotaStorage });
    await dReload.load();
    assert.equal(dReload.get(threadDraftKey("A"))?.text.length, 2000);
    assert.equal(dReload.get(threadDraftKey("B"))?.text.length, 2000);

    // Once space frees up, flush() succeeds cleanly and clears dirty without shrinking anything.
    enforceQuotaLimit = false;
    await d1.flush();
    assert.equal(d1.isDirty(), false);
    const dFinal = createDraftPersistence({ storage: quotaStorage });
    await dFinal.load();
    assert.equal(dFinal.get(HOME_DRAFT_KEY), undefined);
    assert.equal(dFinal.get(threadDraftKey("A"))?.text.length, 2000);
    assert.equal(dFinal.get(threadDraftKey("B"))?.text.length, 2000);

    // P2-02: Legacy migration is idempotent if old "home" key wasn't deleted before restart!
    const homeStorage = memoryStorage();
    const legacyEntry: StoredDraft = {
      doc: { source: true, json: paragraph("legacy once") },
      text: "legacy once",
      updatedAt: 777,
    };
    const h1 = createHomeDraftPersistence({ storage: homeStorage, now: () => 1000 });
    await h1.load();
    assert.equal(await h1.migrateLegacyHomeDraft(legacyEntry), true);
    assert.deepEqual(
      h1.getState().parked.map((d) => d.text),
      ["legacy once"],
    );

    // Simulate crash before "home" key was deleted: restart and call migrateLegacyHomeDraft again.
    const h2 = createHomeDraftPersistence({ storage: homeStorage, now: () => 2000 });
    await h2.load();
    assert.equal(await h2.migrateLegacyHomeDraft(legacyEntry), true);
    assert.deepEqual(
      h2.getState().parked.map((d) => d.text),
      ["legacy once"],
      "must not create duplicate draft on repeated migration",
    );
  });

  test("P1-06: cancelPendingWrite stops an already-in-flight write loop from issuing follow-up writes, while allowing later edits", async () => {
    const writes: string[] = [];
    let releaseFirst: (() => void) | null = null;
    const customStorage: DraftStorage = {
      async getItem() {
        return null;
      },
      async setItem(_key, value) {
        const parsed = JSON.parse(value) as { scratch?: { text: string } };
        writes.push(parsed.scratch?.text ?? "");
        if (writes.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
      async removeItem() {},
    };

    const p = createHomeDraftPersistence({ storage: customStorage, debounceMs: 0 });
    await p.load();

    // Start v1 immediate write (blocked on releaseFirst).
    const firstWrite = p.updateState(
      (s) => setDraftDoc(s, s.activeId, { source: true, json: paragraph("1") }, "1", 10).state,
      { persist: "immediate" },
    );
    assert.equal(writes.length, 1);

    // Queue v2 while v1 is in flight, then cancelPendingWrite() before v1 finishes.
    void p.updateState((s) => setDraftDoc(s, s.activeId, { source: true, json: paragraph("2") }, "2", 20).state, {
      persist: "debounced",
    });
    p.cancelPendingWrite();
    releaseFirst!();
    await firstWrite;
    assert.deepEqual(writes, ["1"], "cancelled loop must not issue follow-up write for v2");

    // Subsequent edit v3 in the new epoch writes cleanly.
    await p.updateState((s) => setDraftDoc(s, s.activeId, { source: true, json: paragraph("3") }, "3", 30).state, {
      persist: "immediate",
    });
    assert.deepEqual(writes, ["1", "3"]);
  });

  test("P1-05 & P2-03: rejects transient and disk I/O errors as quota errors, preserves thread drafts on EIO during legacy cleanup, and migrates near-64KiB legacy drafts even after retry", async () => {
    assert.equal(isQuotaStorageError(new Error("deadline exceeded")), false);
    assert.equal(isQuotaStorageError(new Error("EIO: disk busy")), false);
    assert.equal(isQuotaStorageError(new Error("QuotaExceededError")), true);
    assert.equal(
      isQuotaStorageError(Object.assign(new Error("storage is full"), { code: "ERR_NSH_QUOTA_EXCEEDED" })),
      true,
    );
    assert.equal(isQuotaStorageError(new Error("ENOSPC: no space left on device")), false);
    assert.equal(
      isQuotaStorageError(
        Object.assign(new Error("the app's storage could not be written: Disk quota exceeded"), { code: "EDQUOT" }),
      ),
      false,
    );

    // P1-05 Path A: "deadline exceeded" on first write must NOT shrink/truncate home drafts.
    const timeoutStorage = memoryStorage({}, { failNextWrite: new Error("deadline exceeded") });
    const pTimeout = createHomeDraftPersistence({ storage: timeoutStorage });
    await pTimeout.load();
    const text2k = "甲".repeat(2000);
    await pTimeout.updateState(
      (s) => setDraftDoc(s, s.activeId, { source: false, json: paragraph(text2k) }, text2k, 10).state,
      { persist: "immediate" },
    );
    assert.equal(timeoutStorage.writes, 0);
    assert.equal(pTimeout.isDirty(), true);

    // P1-05 Path B: deleting legacy HOME_DRAFT_KEY from `suco.drafts` on transient EIO must NEVER evict thread drafts!
    const legacyStorage = memoryStorage();
    const d1 = createDraftPersistence({ storage: legacyStorage, debounceMs: 0 });
    await d1.load();
    await d1.set(HOME_DRAFT_KEY, { source: false, json: paragraph("old home") }, "old home", { immediate: true });
    await d1.set(threadDraftKey("A"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });
    await d1.set(threadDraftKey("B"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });
    legacyStorage.setFailNextWrite(new Error("EIO: temporary disk failure"));
    await d1.delete(HOME_DRAFT_KEY, { immediate: true, lossless: true });
    assert.equal(d1.isDirty(), true);
    // Verify disk still retains thread:A and thread:B untruncated!
    const dCheck = createDraftPersistence({ storage: legacyStorage });
    await dCheck.load();
    assert.equal(dCheck.get(threadDraftKey("A"))?.text.length, 2000);
    assert.equal(dCheck.get(threadDraftKey("B"))?.text.length, 2000);

    // P2-03: Near-64KiB valid legacy home draft (~65.4 KiB serialized) migrates losslessly AND retries even when suco.homeDrafts already exists!
    const near64k = "a".repeat(32_680);
    const nearLegacy: StoredDraft = {
      doc: { source: true, json: paragraph(near64k) },
      text: near64k,
      updatedAt: 900,
    };
    const legacyBytes = new TextEncoder().encode(JSON.stringify(nearLegacy)).length;
    assert.ok(
      legacyBytes > 65_400 && legacyBytes <= 65_536,
      `expected near-64KiB valid legacy draft, got ${legacyBytes}`,
    );
    const migStorage = memoryStorage();
    let migSeq = 0;
    const pMig = createHomeDraftPersistence({ storage: migStorage, now: () => 1000, newId: () => `mig-${++migSeq}` });
    await pMig.load();
    // Create an existing draft in suco.homeDrafts first so storage is NOT "missing".
    await pMig.updateState(
      (s) =>
        openBlankHomeDraft(
          setDraftDoc(s, s.activeId, { source: true, json: paragraph("existing") }, "existing", 950).state,
          { onHome: true, hasAttachments: () => false, parkingDefaultProjectId: null, newId: () => "b-2", now: 960 },
        ).state,
      { persist: "immediate" },
    );
    const ok = await pMig.migrateLegacyHomeDraft(nearLegacy);
    assert.equal(ok, true);
    const saved = parseHomeDraftsStorage(migStorage.map.get(HOME_DRAFTS_STORAGE_KEY) ?? null);
    assert.equal(saved.status, "ok");
    assert.equal(
      saved.drafts.some((d) => d.text.length === 32_680),
      true,
    );
  });

  test("fitHomeDraftToLimit and schema write-protection behave safely", async () => {
    const huge = "长内容".repeat(2000);
    const entry: StoredHomeDraft = {
      id: "big-1",
      doc: { source: false, json: paragraph(huge) },
      text: huge,
      model: GEMINI_HIGH,
      permissionMode: "full",
      projectId: "proj-suco",
      createdAt: 100,
      updatedAt: 200,
      lastUsedAt: 200,
    };
    const fitted = fitHomeDraftToLimit(entry, 1024);
    assert.ok(fitted);
    assert.ok(new TextEncoder().encode(JSON.stringify(fitted)).length <= 1024);
    assert.deepEqual(fitted.model, GEMINI_HIGH);

    const futureRaw = JSON.stringify({ schemaVersion: 2, drafts: [{ id: "future" }] });
    const storage = memoryStorage({ [HOME_DRAFTS_STORAGE_KEY]: futureRaw });
    const errors: string[] = [];
    const p = createHomeDraftPersistence({ storage, onError: (what) => errors.push(what) });
    await p.load();
    assert.equal(p.isStorageBlocked(), true);
    assert.deepEqual(errors, ["load"]);
    await p.updateState(
      (s) => setDraftDoc(s, s.activeId, { source: false, json: paragraph("local edit") }, "local edit", 10).state,
      { persist: "immediate", userEdit: true },
    );
    assert.equal(storage.writes, 0);
    assert.equal(storage.map.get(HOME_DRAFTS_STORAGE_KEY), futureRaw);
    assert.equal(serializeHomeDrafts(createInitialHomeDraftsState("empty", 1)), null);
  });

  test("Round-4 P1-01: orphaned inFlight never steals a sending draft's temporary slot (failure path) or causes spurious eviction on openThread (success path)", () => {
    let seq = 0;
    const nextId = () => `r4-${++seq}`;
    // Startup-restored full state: 3 parked (C, B, A) + non-empty scratch D + orphaned S (sendToken: undefined).
    const base: HomeDraftsState = {
      activeId: "d",
      scratch: makeTextDraft("d", "D", 400),
      parked: [makeTextDraft("c", "C", 300), makeTextDraft("b", "B", 200), makeTextDraft("a", "A", 100)],
      inFlight: [makeTextDraft("s", "S", 350)],
    };

    // Click A from another thread (`onHome: false`).
    const openedA = openParkedHomeDraft(base, "a", {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 500,
    }).state;
    assert.equal(openedA.activeId, "a");

    // Path 1 (failure): send A (token=1), leave Home -> A detaches to inFlight; S must NOT steal A's slot!
    const leftWhileSending = parkOrCleanActiveDraft(openedA, {
      hasAttachments: () => false,
      isSending: (id) => id === "a",
      sendToken: (id) => (id === "a" ? 1 : undefined),
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 510,
    });
    assertInvariants(leftWhileSending.state);
    assert.deepEqual(
      leftWhileSending.state.parked.map((d) => d.text),
      ["C", "B"],
      "S must wait while active send A holds a reserved slot",
    );
    assert.deepEqual(
      leftWhileSending.state.inFlight.map((d) => d.text),
      ["S", "A"],
    );

    // A's thread.create fails -> A returns to parked with ZERO eviction of B!
    const failedA = settleInFlightHomeDraft(leftWhileSending.state, "a", {
      hasAttachments: () => false,
      expectedSendToken: 1,
      now: 520,
    });
    assertInvariants(failedA.state);
    assert.equal(failedA.evicted, null, "failed send A must not evict B");
    assert.deepEqual(
      failedA.state.parked.map((d) => d.text),
      ["C", "B", "A"],
    );
    assert.equal(failedA.state.scratch?.text, "D");
    assert.deepEqual(
      failedA.state.inFlight.map((d) => d.text),
      ["S"],
    );

    // Path 2 (success staying on A): A succeeds -> activates D without prematurely promoting S ->
    // `openThread()` calls `onLeaveHome()` -> D parks cleanly into [D, C, B] with ZERO eviction!
    const sentA = completeSentHomeDraft(openedA, "a", {
      textMoved: true,
      hasRemainingAttachments: false,
      modelRev: 0,
      modeRev: 0,
      hasAttachments: () => false,
      newId: nextId,
      now: 530,
    });
    assertInvariants(sentA.state);
    assert.equal(sentA.state.activeId, "d");
    assert.deepEqual(
      sentA.state.parked.map((d) => d.text),
      ["C", "B"],
      "defer orphan promotion while active non-empty scratch D is about to leave via openThread",
    );
    const afterOpenThreadLeave = parkOrCleanActiveDraft(sentA.state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 531,
    });
    assertInvariants(afterOpenThreadLeave.state);
    assert.equal(afterOpenThreadLeave.evicted, null, "openThread leaving Home after sending A must not evict");
    assert.deepEqual(
      afterOpenThreadLeave.state.parked.map((d) => d.text),
      ["D", "C", "B"],
    );
    assert.deepEqual(
      afterOpenThreadLeave.state.inFlight.map((d) => d.text),
      ["S"],
    );
  });

  test("Round-4 P1-02 & P2-01: in-flight ordinary write cannot degrade a newer lossless delete/migration or leak migration marker, and marker survives deleting last migrated draft", async () => {
    // Repro A (`drafts.ts`): ordinary write starts -> lossless delete joins -> ordinary write fails with ERR_NSH_QUOTA_EXCEEDED.
    const text2k = "甲".repeat(2000);
    const draftBacking = new Map<string, string>();
    let pauseNext = false;
    let releasePaused: (() => void) | null = null;
    let rejectLarge = false;
    const draftStorage: DraftStorage = {
      async getItem(key) {
        return draftBacking.get(key) ?? null;
      },
      async setItem(key, value) {
        const bytes = new TextEncoder().encode(value).length;
        if (pauseNext) {
          pauseNext = false;
          await new Promise<void>((resolve) => {
            releasePaused = resolve;
          });
        }
        if (rejectLarge && bytes > 5000) {
          throw Object.assign(new Error("storage is full: exceeds quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
        }
        draftBacking.set(key, value);
      },
      async removeItem(key) {
        draftBacking.delete(key);
      },
    };
    const d1 = createDraftPersistence({ storage: draftStorage, debounceMs: 0 });
    await d1.load();
    await d1.set(HOME_DRAFT_KEY, { source: false, json: paragraph("old") }, "old", { immediate: true });
    await d1.set(threadDraftKey("A"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });
    await d1.set(threadDraftKey("B"), { source: false, json: paragraph(text2k) }, text2k, { immediate: true });

    // Start an ordinary write that blocks, then join a lossless delete of HOME_DRAFT_KEY, then fail with ERR_NSH_QUOTA_EXCEEDED.
    pauseNext = true;
    rejectLarge = true;
    const ordinaryWrite = d1.set(threadDraftKey("B"), { source: false, json: paragraph(text2k + "!") }, text2k + "!", {
      immediate: true,
    });
    const losslessDelete = d1.delete(HOME_DRAFT_KEY, { immediate: true, lossless: true });
    releasePaused!();
    await Promise.all([ordinaryWrite, losslessDelete]);
    await d1.flush();

    // Disk MUST still retain BOTH thread:A and thread:B (no degraded shrink!).
    const dCheck = createDraftPersistence({ storage: draftStorage });
    await dCheck.load();
    assert.equal(dCheck.get(threadDraftKey("A"))?.text.length, 2000);
    assert.equal(dCheck.get(threadDraftKey("B"))?.text.length, 2000);

    // Repro B (`homeDrafts.ts`): ordinary write on X overlaps with migrateLegacyHomeDraft(L) under ERR_NSH_QUOTA_EXCEEDED.
    const homeBacking = new Map<string, string>();
    let pauseHome = false;
    let releaseHome: (() => void) | null = null;
    let limitHomeBytes = 0;
    const homeStorage: DraftStorage = {
      async getItem(key) {
        return homeBacking.get(key) ?? null;
      },
      async setItem(key, value) {
        if (pauseHome) {
          pauseHome = false;
          await new Promise<void>((resolve) => {
            releaseHome = resolve;
          });
        }
        if (limitHomeBytes > 0 && new TextEncoder().encode(value).length > limitHomeBytes) {
          throw Object.assign(new Error("storage is full: exceeds quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
        }
        homeBacking.set(key, value);
      },
      async removeItem(key) {
        homeBacking.delete(key);
      },
    };
    const h1 = createHomeDraftPersistence({ storage: homeStorage, debounceMs: 0, now: () => 1000 });
    await h1.load();
    const xText = "x".repeat(5000);
    const lText = "l".repeat(4000);
    const legacyL: StoredDraft = { doc: { source: false, json: paragraph(lText) }, text: lText, updatedAt: 900 };

    pauseHome = true;
    limitHomeBytes = 6000;
    const ordHomeWrite = h1.updateState(
      (s) => setDraftDoc(s, s.activeId, { source: false, json: paragraph(xText) }, xText, 1001).state,
      { persist: "immediate" },
    );
    const migPromise = h1.migrateLegacyHomeDraft(legacyL);
    releaseHome!();
    await ordHomeWrite;
    const migOk = await migPromise;
    assert.equal(migOk, false, "migration must fail cleanly under ERR_NSH_QUOTA_EXCEEDED");

    // Disk MUST NOT have leaked `legacyHomeMigrated` when L was not persisted!
    const parsedAfterFail = parseHomeDraftsStorage(homeBacking.get(HOME_DRAFTS_STORAGE_KEY) ?? null);
    assert.equal(parsedAfterFail.status, "ok");
    assert.equal(parsedAfterFail.legacyHomeMigrated, null);
    const hRestart = createHomeDraftPersistence({ storage: homeStorage, now: () => 2000 });
    await hRestart.load();
    // Under ERR_NSH_QUOTA_EXCEEDED, retrying migration must still return false (never claiming L was migrated!).
    assert.equal(await hRestart.migrateLegacyHomeDraft(legacyL), false);

    // P2-01: Once space returns, migrate succeeds; if old "home" key survives and user deletes the last
    // migrated draft, `legacyHomeMigrated` stays persisted so restarting does NOT resurrect the deleted draft!
    limitHomeBytes = 0;
    const p2Storage = memoryStorage();
    const hA = createHomeDraftPersistence({ storage: p2Storage, debounceMs: 0, now: () => 1000 });
    await hA.load();
    assert.equal(await hA.migrateLegacyHomeDraft(legacyL), true);
    const migratedId = hA.getState().parked[0]!.id;
    await hA.updateState((s) => discardParkedHomeDraft(s, migratedId, { newId: () => "blank", now: 1100 }).state, {
      persist: "immediate",
    });
    assert.equal(hA.getState().parked.length, 0);
    assert.ok(p2Storage.map.has(HOME_DRAFTS_STORAGE_KEY), "marker must remain persisted while old key may exist");

    // Restart with old "home" still present -> migrateLegacyHomeDraft returns true WITHOUT resurrecting L!
    const hB = createHomeDraftPersistence({ storage: p2Storage, debounceMs: 0, now: () => 2000 });
    await hB.load();
    assert.equal(await hB.migrateLegacyHomeDraft(legacyL), true);
    assert.equal(hB.getState().parked.length, 0, "deleted migrated draft must not reappear");

    // Once old "home" is confirmed deleted, clearLegacyHomeMigrationMarker() removes the empty tombstone cleanly.
    await hB.clearLegacyHomeMigrationMarker();
    await hB.flush();
    assert.equal(p2Storage.map.has(HOME_DRAFTS_STORAGE_KEY), false);

    // Round-5 P1-01: Clearing the migration marker with non-empty drafts under ERR_NSH_QUOTA_EXCEEDED must stay lossless across
    // subsequent ordinary flush() calls, preserving every draft intact and only removing the marker once space returns.
    const markerBacking = new Map<string, string>();
    let markerLimitBytes = 0;
    const markerStorage: DraftStorage = {
      async getItem(key) {
        return markerBacking.get(key) ?? null;
      },
      async setItem(key, value) {
        if (markerLimitBytes > 0 && new TextEncoder().encode(value).length > markerLimitBytes) {
          throw Object.assign(new Error("storage is full: exceeds quota"), { code: "ERR_NSH_QUOTA_EXCEEDED" });
        }
        markerBacking.set(key, value);
      },
      async removeItem(key) {
        markerBacking.delete(key);
      },
    };
    const hMarker = createHomeDraftPersistence({ storage: markerStorage, debounceMs: 0, now: () => 1000 });
    await hMarker.load();
    const existingX = "X".repeat(2000);
    await hMarker.updateState(
      (s) =>
        openBlankHomeDraft(
          setDraftDoc(s, s.activeId, { source: false, json: paragraph(existingX) }, existingX, 1001).state,
          {
            onHome: true,
            hasAttachments: () => false,
            parkingDefaultProjectId: null,
            newId: () => "m-blank",
            now: 1002,
          },
        ).state,
      { persist: "immediate" },
    );
    assert.equal(await hMarker.migrateLegacyHomeDraft(legacyL), true);
    const fullBytes = new TextEncoder().encode(markerBacking.get(HOME_DRAFTS_STORAGE_KEY)!).length;
    assert.ok(fullBytes > 8000);

    // Trigger ERR_NSH_QUOTA_EXCEEDED just below full payload size (smaller degraded writes would succeed if allowed!).
    markerLimitBytes = Math.floor(fullBytes * 0.75);
    await hMarker.clearLegacyHomeMigrationMarker();
    await hMarker.flush();
    assert.equal(hMarker.isDirty(), true);
    // Subsequent ordinary flush() must remain lossless!
    await hMarker.flush();
    assert.equal(hMarker.isDirty(), true);
    const parsedDuringQuota = parseHomeDraftsStorage(markerBacking.get(HOME_DRAFTS_STORAGE_KEY) ?? null);
    assert.equal(parsedDuringQuota.status, "ok");
    assert.equal(parsedDuringQuota.drafts.length, 2);
    assert.equal(
      parsedDuringQuota.drafts.find((d) => d.text.startsWith("l"))?.text.length,
      4000,
      "migrated draft L must remain untruncated",
    );
    assert.equal(
      parsedDuringQuota.drafts.find((d) => d.text.startsWith("X"))?.text.length,
      2000,
      "existing draft X must not be evicted",
    );

    // Once space returns, flush removes ONLY the migration marker and keeps both drafts intact.
    markerLimitBytes = 0;
    await hMarker.flush();
    assert.equal(hMarker.isDirty(), false);
    const parsedAfterRecovery = parseHomeDraftsStorage(markerBacking.get(HOME_DRAFTS_STORAGE_KEY) ?? null);
    assert.equal(parsedAfterRecovery.status, "ok");
    assert.equal(parsedAfterRecovery.legacyHomeMigrated, null);
    assert.equal(parsedAfterRecovery.drafts.length, 2);
    assert.equal(parsedAfterRecovery.drafts.find((d) => d.text.startsWith("l"))?.text.length, 4000);
    assert.equal(parsedAfterRecovery.drafts.find((d) => d.text.startsWith("X"))?.text.length, 2000);
  });

  test("clicking and editing parked sidebar cards keeps their visual order stable while LRU still governs eviction", () => {
    let seq = 0;
    const nextId = () => `stable-${++seq}`;
    let state = createInitialHomeDraftsState("a", 100);
    state = setDraftDoc(state, "a", { source: false, json: paragraph("A") }, "A", 100).state;
    state = openBlankHomeDraft(state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 110,
    }).state;
    const idB = state.activeId;
    state = setDraftDoc(state, idB, { source: false, json: paragraph("B") }, "B", 200).state;
    state = openBlankHomeDraft(state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 210,
    }).state;
    const idC = state.activeId;
    state = setDraftDoc(state, idC, { source: false, json: paragraph("C") }, "C", 300).state;
    state = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 310,
    }).state;
    assert.deepEqual(
      state.parked.map((d) => d.text),
      ["C", "B", "A"],
    );

    // Click A, edit A, click B, click C, leave Home -> visual order MUST stay ["C", "B", "A"]!
    state = openParkedHomeDraft(state, "a", {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 400,
    }).state;
    assert.deepEqual(
      state.parked.map((d) => d.text),
      ["C", "B", "A"],
    );
    state = setDraftDoc(state, "a", { source: false, json: paragraph("A-edited") }, "A-edited", 410).state;
    state = openParkedHomeDraft(state, idB, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 420,
    }).state;
    assert.deepEqual(
      state.parked.map((d) => d.text),
      ["C", "B", "A-edited"],
    );
    state = openParkedHomeDraft(state, idC, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 430,
    }).state;
    state = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 440,
    }).state;
    assert.deepEqual(
      state.parked.map((d) => d.text),
      ["C", "B", "A-edited"],
    );

    // Touch A most recently (t=500), then park a 4th draft D -> B (oldest lastUsedAt=420) is evicted by LRU,
    // and remaining cards stay in stable createdAt DESC order ["D", "C", "A-edited"]!
    state = openParkedHomeDraft(state, "a", {
      onHome: false,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 500,
    }).state;
    state = openBlankHomeDraft(state, {
      onHome: true,
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 510,
    }).state;
    state = setDraftDoc(state, state.activeId, { source: false, json: paragraph("D") }, "D", 520).state;
    const parkedD = parkOrCleanActiveDraft(state, {
      hasAttachments: () => false,
      parkingDefaultProjectId: null,
      newId: nextId,
      now: 530,
    });
    assertInvariants(parkedD.state);
    assert.equal(parkedD.evicted?.text, "B");
    assert.deepEqual(
      parkedD.state.parked.map((d) => d.text),
      ["D", "C", "A-edited"],
    );

    // Byte-budget trimming in `serializeHomeDrafts` also evicts by LRU while keeping surviving display order!
    const text1k = "a".repeat(1000);
    const budgetState: HomeDraftsState = {
      activeId: "c",
      scratch: null,
      parked: [
        { ...makeTextDraft("c", `C:${text1k}`, 300), createdAt: 3, updatedAt: 3, lastUsedAt: 3 },
        { ...makeTextDraft("b", `B:${text1k}`, 200), createdAt: 2, updatedAt: 2, lastUsedAt: 2 },
        { ...makeTextDraft("a", `A:${text1k}`, 100), createdAt: 1, updatedAt: 4, lastUsedAt: 4 },
      ],
      inFlight: [],
    };
    const fullRaw = serializeHomeDrafts(budgetState);
    assert.ok(fullRaw);
    const fullBytes = new TextEncoder().encode(fullRaw).length;

    // Budget just below full payload -> drops B (LRU=2), keeps C and A in stable display order ["C", "A"].
    const trimmed2Raw = serializeHomeDrafts(budgetState, { maxTotalBytes: fullBytes - 1 });
    const parsed2 = parseHomeDraftsStorage(trimmed2Raw);
    assert.equal(parsed2.status, "ok");
    assert.deepEqual(
      parsed2.drafts.map((d) => d.id),
      ["c", "a"],
    );

    // Tight single-draft budget -> drops B (LRU=2) then C (LRU=3), keeping A (MRU=4)!
    const trimmed1Raw = serializeHomeDrafts(budgetState, { maxTotalBytes: Math.floor(fullBytes / 2) });
    const parsed1 = parseHomeDraftsStorage(trimmed1Raw);
    assert.equal(parsed1.status, "ok");
    assert.deepEqual(
      parsed1.drafts.map((d) => d.id),
      ["a"],
    );
  });

  test("NSH 0.12 Storage semantics: ENOSPC/EDQUOT disk flush failure keeps full home drafts in memory without lossy shrinking", async () => {
    // Models NSH 0.12 FileStorage: `setItem` keeps the full value in memory before rejecting with `ENOSPC` / `EDQUOT`,
    // and any subsequent successful write flushes all in-memory entries to disk.
    const memory = new Map<string, string>();
    const disk = new Map<string, string>();
    let flushError: Error | null = null;
    let setCalls = 0;
    let maxFlushedBytes = Infinity;

    const storage: DraftStorage = {
      async getItem(key) {
        return memory.get(key) ?? null;
      },
      async setItem(key, value) {
        setCalls++;
        memory.set(key, value);
        if (flushError && new TextEncoder().encode(value).length > maxFlushedBytes) {
          throw flushError;
        }
        for (const [k, v] of memory) disk.set(k, v);
      },
      async removeItem(key) {
        memory.delete(key);
        if (flushError) throw flushError;
        disk.delete(key);
      },
    };

    const events: string[] = [];
    const h = createHomeDraftPersistence({
      storage,
      debounceMs: 0,
      now: () => 1000,
      onError: (what) => events.push(what),
    });
    await h.load();

    const parkedText = "甲".repeat(2000);
    const activeText = "乙".repeat(2000);
    await h.updateState(
      (s) =>
        openBlankHomeDraft(
          setDraftDoc(s, s.activeId, { source: false, json: paragraph(parkedText) }, parkedText, 1001).state,
          {
            onHome: true,
            hasAttachments: () => false,
            parkingDefaultProjectId: null,
            newId: () => "second",
            now: 1002,
          },
        ).state,
      { persist: "immediate" },
    );

    // Path 1: disk fails for full payload (even if a smaller shrunk payload would fit!).
    // Must NOT shrink/evict parked draft; must emit "save" error (not "degraded") and keep dirty=true.
    setCalls = 0;
    maxFlushedBytes = 6000;
    flushError = Object.assign(
      new Error("the app's storage could not be written: No space left on device (os error 28)"),
      { code: "ENOSPC" },
    );
    await h.updateState(
      (s) => setDraftDoc(s, s.activeId, { source: false, json: paragraph(activeText) }, activeText, 1003).state,
      { persist: "immediate" },
    );
    assert.equal(setCalls, 1, "ENOSPC must NOT issue smaller fallback writes");
    assert.equal(h.isDirty(), true);
    assert.deepEqual(events, ["save"]);

    // Path 2: disk rejects EVERY write with EDQUOT (whose OS message contains "Disk quota exceeded").
    // NSH memory must keep the full payload untouched so a later flush of another key persists complete drafts!
    setCalls = 0;
    maxFlushedBytes = 0;
    flushError = Object.assign(new Error("the app's storage could not be written: Disk quota exceeded (os error 69)"), {
      code: "EDQUOT",
    });
    await h.flush();
    assert.equal(setCalls, 1, "EDQUOT must NOT overwrite NSH in-memory storage with shrunk drafts");
    assert.equal(h.isDirty(), true);
    assert.deepEqual(events, ["save", "save"]);

    // Another unrelated Storage write succeeds once disk recovers -> NSH flushes full in-memory home drafts intact.
    flushError = null;
    maxFlushedBytes = Infinity;
    await storage.setItem("suco.unrelated", "ok");
    const persisted = parseHomeDraftsStorage(disk.get(HOME_DRAFTS_STORAGE_KEY) ?? null);
    assert.equal(persisted.status, "ok");
    assert.equal(persisted.drafts.length, 1);
    assert.equal(persisted.drafts[0]?.text, parkedText, "parked home draft must survive untruncated");
    assert.equal(persisted.scratch?.text, activeText, "active scratch home draft must survive untruncated");
  });
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveSession, Thread, Turn, TurnChecklist } from "@suco/protocol";
import { OFFER_FORCE_AFTER_MS, resolveComposerDock } from "./composerDock.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;

const thread = (patch: Partial<Thread> = {}): Thread => ({
  id: "th-1",
  projectId: null,
  title: "Test",
  parentThreadId: null,
  workspaceId: "w",
  rootThreadId: "th-1",
  depth: 0,
  origin: "user",
  model: CODEX,
  permissionMode: "ask",
  pinnedAt: null,
  archivedAt: null,
  archivedWith: null,
  contextClearPending: false,
  userMessagedAt: null,
  promotedAt: null,
  parentSummaryThrough: null,
  parentSummaryAfter: null,
  groupId: null,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});

const turn = (patch: Partial<Turn> = {}): Turn => ({
  id: "turn-1",
  threadId: "th-1",
  ordinal: 1,
  status: "running",
  workspaceId: "w",
  workspaceVersion: 1,
  requestedBy: "user",
  model: CODEX,
  freshContext: false,
  undoneAt: null,
  handoff: null,
  checklist: null,
  taskId: null,
  generation: null,
  guest: null,
  nativeTurnId: null,
  interruptRequestedAt: null,
  error: null,
  usage: null,
  createdAt: 100,
  startedAt: 100,
  completedAt: null,
  ...patch,
});

const session = (patch: Partial<LiveSession> = {}): LiveSession => ({
  runtimeInstanceId: null,
  threadId: "th-1",
  state: "open",
  provider: "codex",
  appliedPermissionMode: "ask",
  mcpServers: [],
  plugins: null,
  suggestion: null,
  stop: null,
  goal: null,
  ...patch,
});

describe("resolveComposerDock", () => {
  const activeChecklist: TurnChecklist = {
    steps: [
      { title: "A", status: "completed" },
      { title: "B", status: "in_progress" },
    ],
    explanation: null,
    updatedAt: 1000,
  };

  test("filters goal by provider, hides progress on terminal or empty turns, and escalates forced-stop after timeout", () => {
    // Home (null thread): empty dock.
    assert.equal(
      resolveComposerDock({ thread: null, activeTurn: undefined, liveSession: undefined, now: 1000 }).hasAny,
      false,
    );

    // Active turn with checklist + matching provider goal + waiting stop alert escalating to force-stop.
    const slots = resolveComposerDock({
      thread: thread(),
      activeTurn: turn({ status: "running", checklist: activeChecklist, interruptRequestedAt: 1000 }),
      liveSession: session({
        goal: {
          provider: "codex",
          condition: "pass tests",
          status: "active",
          iterations: 2,
          lastReason: null,
          setAt: 1,
        },
      }),
      now: 1000 + OFFER_FORCE_AFTER_MS,
      hasPrompt: true,
    });
    assert.equal(slots.ambient?.condition, "pass tests");
    assert.equal(slots.progress?.turnId, "turn-1");
    assert.equal(slots.alert?.canForce, true);
    assert.equal(slots.hasBlockingOverlay, true);

    // Goal from another provider is hidden.
    const wrongProviderGoal = resolveComposerDock({
      thread: thread(),
      activeTurn: turn({ status: "pending", checklist: activeChecklist }),
      liveSession: session({
        goal: {
          provider: "claude",
          condition: "other",
          status: "active",
          iterations: 1,
          lastReason: null,
          setAt: 1,
        },
      }),
      now: 1000,
    });
    assert.equal(wrongProviderGoal.ambient, null);
    assert.equal(wrongProviderGoal.progress?.turnId, "turn-1");
    assert.equal(wrongProviderGoal.hasBlockingOverlay, false);

    // Terminal turn or explicitly cleared `steps: []` immediately hides ChecklistDock.
    for (const status of ["completed", "interrupted", "failed"] as const) {
      const settled = resolveComposerDock({
        thread: thread(),
        activeTurn: turn({ status, checklist: activeChecklist }),
        liveSession: session(),
        now: 1000,
      });
      assert.equal(settled.progress, null, `${status} turn must not show live ChecklistDock`);
    }
    const cleared = resolveComposerDock({
      thread: thread(),
      activeTurn: turn({ status: "running", checklist: { steps: [], explanation: null, updatedAt: 2000 } }),
      liveSession: session(),
      now: 2000,
    });
    assert.equal(cleared.progress, null);
  });
});

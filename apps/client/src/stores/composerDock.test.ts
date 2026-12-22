import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import type { LiveSession, Thread, Turn, TurnChecklist } from "@suco/protocol";
import {
  applyBlockingOverlayTransition,
  applyStashBlockingTransition,
  checklistDockKey,
  closeStashDock,
  computeSharedDrawerBodyHeight,
  DOCK_DRAWER_MAIN_MAX_HEIGHT,
  DOCK_DRAWER_MIN_HEIGHT,
  DOCK_DRAWER_SIDE_MAX_HEIGHT,
  dockDrawerMaxHeight,
  episodeChecklistAnnotation,
  estimateChecklistBodyHeight,
  estimateStashBodyHeight,
  flatChecklistHeader,
  isChecklistDockOpen,
  isStashDockOpen,
  OFFER_FORCE_AFTER_MS,
  openChecklistDock,
  resolveActiveDockDrawer,
  resolveComposerDock,
  stepAccessibilityLabel,
  summarizeChecklist,
  toggleChecklistDockCollapsed,
  toggleStashDockOpen,
  type ChecklistCollapseReason,
} from "./composerDock.ts";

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

describe("summarizeChecklist", () => {
  test("counts done strictly as completed, handles parallel in_progress suffix, and follows label priority", () => {
    const parallel: TurnChecklist = {
      steps: [
        { title: "读协议", status: "completed" },
        { title: "实现后端", status: "in_progress" },
        { title: "实现前端", status: "in_progress" },
        { title: "跳过旧步骤", status: "skipped" },
        { title: "单测报错", status: "failed" },
        { title: "收尾", status: "pending" },
      ],
      explanation: null,
      updatedAt: 10,
    };
    const s = summarizeChecklist(parallel);
    assert.equal(s.total, 6);
    assert.equal(s.done, 1);
    assert.equal(s.inProgress, 2);
    assert.equal(s.skipped, 1);
    assert.equal(s.failed, 1);
    assert.equal(s.pending, 1);
    assert.equal(s.leadStatus, "in_progress");
    assert.equal(s.label, "实现后端");
    assert.equal(s.parallelSuffix, "等 2 步");
    assert.equal(s.ratioText, "1/6");
    assert.equal(s.countText, "1/6，1 跳过，1 失败");
    assert.equal(s.collapsedAccessibilityLabel, "步骤清单，已完成 1/6 步，1 步已跳过，1 步失败");
    assert.equal(s.progressComplete, false);
    assert.equal(stepAccessibilityLabel(parallel.steps[3]!), "跳过旧步骤，已跳过");
    assert.equal(stepAccessibilityLabel(parallel.steps[4]!), "单测报错，失败");

    // No in_progress -> failed wins over pending.
    const failedFirst = summarizeChecklist({
      steps: [
        { title: "待执行", status: "pending" },
        { title: "构建失败", status: "failed" },
      ],
      explanation: null,
      updatedAt: 10,
    });
    assert.equal(failedFirst.leadStatus, "failed");
    assert.equal(failedFirst.label, "构建失败");
    assert.equal(failedFirst.parallelSuffix, null);

    // No in_progress / failed -> pending wins.
    const pendingFirst = summarizeChecklist({
      steps: [
        { title: "已完成", status: "completed" },
        { title: "下一步", status: "pending" },
      ],
      explanation: null,
      updatedAt: 10,
    });
    assert.equal(pendingFirst.leadStatus, "pending");
    assert.equal(pendingFirst.label, "下一步");

    // All completed -> turns green and uses "已完成全部 N 步".
    const allDone = summarizeChecklist({
      steps: [
        { title: "A", status: "completed" },
        { title: "B", status: "completed" },
      ],
      explanation: null,
      updatedAt: 10,
    });
    assert.equal(allDone.allCompleted, true);
    assert.equal(allDone.progressComplete, true);
    assert.equal(allDone.label, "已完成全部 2 步");

    // Mixed completed + skipped -> NOT allCompleted, uses "已完成 done/total 步".
    const withSkipped = summarizeChecklist({
      steps: [
        { title: "A", status: "completed" },
        { title: "B", status: "skipped" },
      ],
      explanation: null,
      updatedAt: 10,
    });
    assert.equal(withSkipped.allCompleted, false);
    assert.equal(withSkipped.progressComplete, false);
    assert.equal(withSkipped.label, "已完成 1/2 步");
    assert.equal(withSkipped.countText, "1/2，1 跳过");
  });

  test("formats settled episode annotation and flat abnormal headers", () => {
    const doneAnn = episodeChecklistAnnotation([
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "completed" },
        ],
        explanation: null,
        updatedAt: 1,
      },
    ]);
    assert.deepEqual(doneAnn, { suffix: "完成 2 步", failedCount: 0, failedLabel: null });

    const partialAnn = episodeChecklistAnnotation([
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "skipped" },
          { title: "C", status: "failed" },
        ],
        explanation: null,
        updatedAt: 1,
      },
    ]);
    assert.deepEqual(partialAnn, { suffix: "步骤 1/3，跳过 1", failedCount: 1, failedLabel: "1 步失败" });

    const interrupted = flatChecklistHeader(
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "in_progress" },
        ],
        explanation: null,
        updatedAt: 1,
      },
      "interrupted",
    );
    assert.deepEqual(interrupted, { summary: "步骤 1/2，已中断", failedLabel: null });

    const failed = flatChecklistHeader(
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "failed" },
        ],
        explanation: null,
        updatedAt: 1,
      },
      "failed",
    );
    assert.deepEqual(failed, { summary: "步骤 1/2，未完成", failedLabel: "1 步失败" });

    // A completed turn inside a flattened episode (e.g. sibling wake-up turn failed) must NOT say "未完成".
    const completedAll = flatChecklistHeader(
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "completed" },
        ],
        explanation: null,
        updatedAt: 1,
      },
      "completed",
    );
    assert.deepEqual(completedAll, { summary: "完成 2 步", failedLabel: null });

    const completedWithSkip = flatChecklistHeader(
      {
        steps: [
          { title: "A", status: "completed" },
          { title: "B", status: "skipped" },
        ],
        explanation: null,
        updatedAt: 1,
      },
      "completed",
    );
    assert.deepEqual(completedWithSkip, { summary: "步骤 1/2，跳过 1", failedLabel: null });
  });
});

describe("resolveComposerDock & blocking overlay auto-collapse", () => {
  const activeChecklist: TurnChecklist = {
    steps: [
      { title: "A", status: "completed" },
      { title: "B", status: "in_progress" },
    ],
    explanation: null,
    updatedAt: 1000,
  };

  test("resolves all four dock slots, hides progress on terminal or empty turns, and filters goal by provider", () => {
    // Home (null thread): empty dock.
    assert.equal(
      resolveComposerDock({ thread: null, activeTurn: undefined, liveSession: undefined, now: 1000 }).hasAny,
      false,
    );

    // Active turn with checklist + matching provider goal + waiting stop alert + Track 2 prompt slot.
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
    assert.equal(slots.prompt, true);
    assert.equal(slots.hasBlockingOverlay, true);
    assert.equal(slots.hasAny, true);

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

  test("defaults to expanded across panes, isolates manual collapse, and auto-collapses/restores on blocking overlay edges", () => {
    let collapsed: ReadonlyMap<string, ChecklistCollapseReason> = new Map();
    // Both main and side panes default to expanded.
    assert.equal(isChecklistDockOpen(collapsed, "main", "t1"), true);
    assert.equal(isChecklistDockOpen(collapsed, "side", "t1"), true);

    // Manual toggle collapses only (main, t1).
    collapsed = toggleChecklistDockCollapsed(collapsed, "main", "t1");
    assert.equal(isChecklistDockOpen(collapsed, "main", "t1"), false);
    assert.equal(isChecklistDockOpen(collapsed, "side", "t1"), true);
    assert.equal(isChecklistDockOpen(collapsed, "main", "t2"), true);
    assert.equal(collapsed.get(checklistDockKey("main", "t1")), "manual");

    // Blocking overlay rising edge does not downgrade an already-manual collapse, and clearing overlay preserves it.
    const stillManual = applyBlockingOverlayTransition(collapsed, checklistDockKey("main", "t1"), false, true);
    assert.equal(stillManual.get(checklistDockKey("main", "t1")), "manual");
    const afterClearManual = applyBlockingOverlayTransition(stillManual, checklistDockKey("main", "t1"), true, false);
    assert.equal(isChecklistDockOpen(afterClearManual, "main", "t1"), false);

    // Rising edge on an expanded turn auto-collapses it (`"auto"`).
    const autoCollapsed = applyBlockingOverlayTransition(new Map(), checklistDockKey("main", "t2"), false, true);
    assert.equal(isChecklistDockOpen(autoCollapsed, "main", "t2"), false);
    assert.equal(autoCollapsed.get(checklistDockKey("main", "t2")), "auto");

    // User manually re-expands while blocking overlay remains active -> stays open on steady state!
    const reopened = toggleChecklistDockCollapsed(autoCollapsed, "main", "t2");
    assert.equal(isChecklistDockOpen(reopened, "main", "t2"), true);
    const stillOpen = applyBlockingOverlayTransition(reopened, checklistDockKey("main", "t2"), true, true);
    assert.equal(isChecklistDockOpen(stillOpen, "main", "t2"), true);

    // Falling edge (true -> false) restores an `"auto"`-collapsed turn back to default-expanded.
    const restored = applyBlockingOverlayTransition(autoCollapsed, checklistDockKey("main", "t2"), true, false);
    assert.equal(isChecklistDockOpen(restored, "main", "t2"), true);
  });

  test("checklist summaries use singular/plural forms properly in English for 1 vs multiple steps", () => {
    withFallbackLocale("en", () => {
      const oneDone = summarizeChecklist({
        steps: [{ title: "Only step", status: "completed" }],
        explanation: null,
        updatedAt: 1,
      });
      assert.equal(oneDone.label, "Completed 1 step");
      assert.equal(oneDone.collapsedAccessibilityLabel, "Checklist, Completed 1/1 step");

      const twoDone = summarizeChecklist({
        steps: [
          { title: "Step 1", status: "completed" },
          { title: "Step 2", status: "completed" },
        ],
        explanation: null,
        updatedAt: 1,
      });
      assert.equal(twoDone.label, "Completed all 2 steps");
      assert.equal(twoDone.collapsedAccessibilityLabel, "Checklist, Completed 2/2 steps");

      const oneSkipped = summarizeChecklist({
        steps: [{ title: "Skip", status: "skipped" }],
        explanation: null,
        updatedAt: 1,
      });
      assert.equal(oneSkipped.label, "Completed 0/1 step");

      const twoActive = summarizeChecklist({
        steps: [
          { title: "A", status: "in_progress" },
          { title: "B", status: "in_progress" },
        ],
        explanation: null,
        updatedAt: 1,
      });
      assert.equal(twoActive.parallelSuffix, "2 active");

      assert.equal(
        episodeChecklistAnnotation([
          { steps: [{ title: "Only", status: "completed" }], explanation: null, updatedAt: 1 },
        ]).suffix,
        "Done 1 step",
      );
      assert.equal(
        episodeChecklistAnnotation([
          {
            steps: [
              { title: "A", status: "completed" },
              { title: "B", status: "completed" },
            ],
            explanation: null,
            updatedAt: 1,
          },
        ]).suffix,
        "Done 2 steps",
      );
      assert.equal(
        flatChecklistHeader(
          { steps: [{ title: "Only", status: "completed" }], explanation: null, updatedAt: 1 },
          "completed",
        ).summary,
        "Done 1 step",
      );
      assert.equal(
        flatChecklistHeader(
          {
            steps: [
              { title: "A", status: "completed" },
              { title: "B", status: "completed" },
            ],
            explanation: null,
            updatedAt: 1,
          },
          "completed",
        ).summary,
        "Done 2 steps",
      );
    });
  });
});

describe("ComposerDock stash slot & independent collapse state", () => {
  test("renders stash drawer on Home (thread=null) and idle threads only when non-empty", () => {
    const emptyHome = resolveComposerDock({
      thread: null,
      activeTurn: undefined,
      liveSession: undefined,
      now: 1000,
      stashCount: 0,
    });
    assert.equal(emptyHome.hasStash, false);
    assert.equal(emptyHome.hasAny, false);

    const homeWithStash = resolveComposerDock({
      thread: null,
      activeTurn: undefined,
      liveSession: undefined,
      now: 1000,
      stashCount: 2,
    });
    assert.equal(homeWithStash.hasStash, true);
    assert.equal(homeWithStash.hasAny, true);
    assert.equal(homeWithStash.progress, null);

    const idleThreadWithStash = resolveComposerDock({
      thread: thread(),
      activeTurn: undefined,
      liveSession: session(),
      now: 1000,
      stashCount: 1,
    });
    assert.equal(idleThreadWithStash.hasStash, true);
    assert.equal(idleThreadWithStash.hasAny, true);
    assert.equal(idleThreadWithStash.progress, null);
  });

  test("stash drawer defaults to collapsed per pane and toggles/closes independently", () => {
    let open: ReadonlySet<string> = new Set();
    assert.equal(isStashDockOpen(open, "main"), false);
    assert.equal(isStashDockOpen(open, "side"), false);

    open = toggleStashDockOpen(open, "main");
    assert.equal(isStashDockOpen(open, "main"), true);
    assert.equal(isStashDockOpen(open, "side"), false);

    open = closeStashDock(open, "main");
    assert.equal(isStashDockOpen(open, "main"), false);
  });

  test("Option A coexistence: Stash temporarily hides Steps, closing restores prior Steps preference, clicking Steps switches back directly", () => {
    let collapsed: ReadonlyMap<string, ChecklistCollapseReason> = new Map();
    let openStash: ReadonlySet<string> = new Set();

    const active = () =>
      resolveActiveDockDrawer({
        hasProgress: true,
        hasStash: true,
        checklistOpen: isChecklistDockOpen(collapsed, "main", "t1"),
        stashOpen: isStashDockOpen(openStash, "main"),
      });

    // Default: Steps expanded, Stash collapsed.
    assert.equal(active(), "steps");

    // Open Stash -> Steps temporarily hidden (collapsed preference untouched).
    openStash = toggleStashDockOpen(openStash, "main");
    assert.equal(active(), "stash");
    assert.equal(isChecklistDockOpen(collapsed, "main", "t1"), true);

    // Close Stash -> restores prior Steps expanded preference.
    openStash = toggleStashDockOpen(openStash, "main");
    assert.equal(active(), "steps");

    // Manually collapse Steps -> both collapsed ("none").
    collapsed = toggleChecklistDockCollapsed(collapsed, "main", "t1");
    assert.equal(active(), "none");

    // Open Stash from double-collapsed -> shows Stash; closing Stash restores Steps collapsed ("none").
    openStash = toggleStashDockOpen(openStash, "main");
    assert.equal(active(), "stash");
    openStash = toggleStashDockOpen(openStash, "main");
    assert.equal(active(), "none");

    // Open Stash again, then click Steps directly -> closes Stash and opens Steps atomically.
    openStash = toggleStashDockOpen(openStash, "main");
    assert.equal(active(), "stash");
    openStash = closeStashDock(openStash, "main");
    collapsed = openChecklistDock(collapsed, "main", "t1");
    assert.equal(active(), "steps");
  });

  test("blocking overlay rising edge auto-collapses both Stash and Steps, preserves manual reopen, and restores only auto-collapsed Steps", () => {
    let collapsed: ReadonlyMap<string, ChecklistCollapseReason> = new Map();
    let openStash: ReadonlySet<string> = toggleStashDockOpen(new Set(), "main");
    const key = checklistDockKey("main", "t1");

    // Rising edge: both auto-collapse.
    collapsed = applyBlockingOverlayTransition(collapsed, key, false, true);
    openStash = applyStashBlockingTransition(openStash, "main", false, true);
    assert.equal(isChecklistDockOpen(collapsed, "main", "t1"), false);
    assert.equal(isStashDockOpen(openStash, "main"), false);
    assert.equal(
      resolveActiveDockDrawer({
        hasProgress: true,
        hasStash: true,
        checklistOpen: isChecklistDockOpen(collapsed, "main", "t1"),
        stashOpen: isStashDockOpen(openStash, "main"),
      }),
      "none",
    );

    // User manually re-expands Stash during blocking overlay -> stays open on steady state.
    openStash = toggleStashDockOpen(openStash, "main");
    openStash = applyStashBlockingTransition(openStash, "main", true, true);
    assert.equal(isStashDockOpen(openStash, "main"), true);

    // Falling edge: auto-collapsed Steps restores; Stash is not force-closed if manually reopened,
    // and remains closed if it stayed auto-collapsed.
    collapsed = applyBlockingOverlayTransition(collapsed, key, true, false);
    assert.equal(isChecklistDockOpen(collapsed, "main", "t1"), true);
    assert.equal(isStashDockOpen(applyStashBlockingTransition(new Set(), "main", true, false), "main"), false);
  });

  test("computeSharedDrawerBodyHeight is deterministic, includes explanation, caps by pane/window, and avoids bloating short lists", () => {
    const shortChecklist: TurnChecklist = {
      steps: [{ title: "检查配置", status: "in_progress" }],
      explanation: null,
      updatedAt: 1,
    };
    const explainedChecklist: TurnChecklist = {
      steps: [{ title: "检查配置", status: "in_progress" }],
      explanation: "先验证本地构建与类型检查，再同步更新主窗口和旁聊面板的样式。",
      updatedAt: 1,
    };
    const longChecklist: TurnChecklist = {
      steps: Array.from({ length: 10 }, (_, i) => ({ title: `执行步骤 ${i + 1}`, status: "pending" as const })),
      explanation: "完整的多阶段任务清单",
      updatedAt: 1,
    };

    // Explanation increases estimated checklist height.
    assert.ok(
      estimateChecklistBodyHeight(explainedChecklist, "main") > estimateChecklistBodyHeight(shortChecklist, "main"),
    );

    // Short list + 1 stash stays compact (does not bloat to full 184pt cap).
    const compactHeight = computeSharedDrawerBodyHeight({
      pane: "main",
      windowHeight: 900,
      checklist: shortChecklist,
      stashCount: 1,
    });
    assert.equal(compactHeight, estimateStashBodyHeight(1));
    assert.ok(compactHeight > DOCK_DRAWER_MIN_HEIGHT && compactHeight < DOCK_DRAWER_MAIN_MAX_HEIGHT);

    // Shared height equals max(checklist, stash) when under cap, and stays identical regardless of active drawer.
    const twoStepsWithExplanation: TurnChecklist = {
      steps: [
        { title: "整理设计稿", status: "completed" },
        { title: "实现共享标题栏与稳定高度", status: "in_progress" },
        { title: "补充单测并验证", status: "pending" },
      ],
      explanation: "按方案 A 合并顶部标题栏",
      updatedAt: 1,
    };
    const checklistEstimate = estimateChecklistBodyHeight(twoStepsWithExplanation, "main");
    const stashEstimate = estimateStashBodyHeight(2);
    assert.equal(
      computeSharedDrawerBodyHeight({
        pane: "main",
        windowHeight: 900,
        checklist: twoStepsWithExplanation,
        stashCount: 2,
      }),
      Math.max(checklistEstimate, stashEstimate),
    );

    // Long lists clamp to pane max (main: 184, side: 132).
    assert.equal(
      computeSharedDrawerBodyHeight({
        pane: "main",
        windowHeight: 900,
        checklist: longChecklist,
        stashCount: 6,
      }),
      DOCK_DRAWER_MAIN_MAX_HEIGHT,
    );
    assert.equal(
      computeSharedDrawerBodyHeight({
        pane: "side",
        windowHeight: 900,
        checklist: longChecklist,
        stashCount: 6,
      }),
      DOCK_DRAWER_SIDE_MAX_HEIGHT,
    );

    // Small window clamps to 28% of window height (floor 36pt).
    assert.equal(dockDrawerMaxHeight("main", 300), 84);
    assert.equal(
      computeSharedDrawerBodyHeight({
        pane: "main",
        windowHeight: 300,
        checklist: longChecklist,
        stashCount: 5,
      }),
      84,
    );
    assert.equal(dockDrawerMaxHeight("main", 80), DOCK_DRAWER_MIN_HEIGHT);
  });
});

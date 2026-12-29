import { workspace } from "./testFixtures.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { MessageSearchHit, Project, Task } from "@suco/protocol";
import {
  createMessageSearcher,
  delegationNumber,
  type MessageSearch,
  messageQueryOf,
  type PaletteInput,
  paletteEntries,
  RECENT_THREADS,
} from "./commandPalette.ts";
import { DEFAULT_BINDINGS } from "./shortcuts.ts";
import { thread } from "./testFixtures.ts";

const CODEX = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false } as const;

function task(number: number, patch: Partial<Task> = {}): Task {
  return {
    id: `t${number}`,
    requesterThreadId: "root",
    childThreadId: `c${number}`,
    title: `任务 ${number}`,
    task: "",
    context: null,
    projectId: null,
    target: CODEX,
    contextMode: "task_only",
    permissionMode: "auto",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    generation: 1,
    status: "completed",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 1,
    workMs: 0,
    resultTurnId: null,
    ordinal: number,
    number,
    waveId: "w",
    waveTitle: "w",
    waveStartedAt: 1,
    createdAt: number,
    updatedAt: number,
    completedAt: null,
    ...patch,
  };
}

const root = thread("root", { title: "M1 验证：55 条委派", updatedAt: 50 });
const project: Project = { id: "p", name: "suco", defaultWorkspaceId: "w", createdAt: 1 };

function input(patch: Partial<PaletteInput> = {}): PaletteInput {
  return {
    query: "",
    view: { kind: "thread", thread: root },
    threads: [
      root,
      thread("登录", { title: "修复登录失败", projectId: "p", updatedAt: 40 }),
      thread("old", { title: "旧的登录排查", archivedAt: 5, updatedAt: 60 }),
      thread("c1", { title: "子任务", origin: "delegation", parentThreadId: "root", rootThreadId: "root" }),
    ],
    workspaces: new Map([["w", workspace]]),
    projects: new Map([["p", project]]),
    tasks: [1, 2, 10, 12, 21].map((n) => ({ task: task(n), model: "Codex Sol", childExists: n !== 2 })),
    models: [{ key: "model:codex:gpt-6.2-sol", provider: "codex", label: "Sol", full: "Codex Sol", id: "gpt-6.2-sol" }],
    messages: { phase: "idle" },
    appearance: "system",
    rightPanel: true,
    ...patch,
  };
}

const at = (messages: MessageSearch) =>
  paletteEntries(input({ query: "日志", messages })).filter((e) => e.group === "messages");
const hit = (itemId: string, threadId: string): MessageSearchHit => ({
  threadId,
  itemId,
  ordinal: 7,
  kind: "assistant_message",
  snippet: "看看日志",
  match: { start: 2, length: 2 },
  createdAt: 1,
});
const ids = (i: PaletteInput) => paletteEntries(i).map((e) => e.id);
const groups = (i: PaletteInput) => [...new Set(paletteEntries(i).map((e) => e.group))];

describe("delegation numbers", () => {
  test("#N, N and a lone # name a delegation; anything else does not", () => {
    assert.equal(delegationNumber("#12"), 12);
    assert.equal(delegationNumber("12"), 12);
    assert.equal(delegationNumber("#"), null);
    assert.equal(delegationNumber("#1a"), undefined);
    assert.equal(delegationNumber("登录"), undefined);
  });

  test("#1 lists #1 first with its locate entry, then the numbers that start with 1", () => {
    const entries = paletteEntries(input({ query: "#1" }));
    assert.deepEqual(
      entries.filter((e) => e.group === "delegations").map((e) => e.id),
      ["task:t1", "locate:t1", "task:t10", "task:t12"],
    );
    assert.deepEqual(entries[0]!.action, { kind: "openTask", taskId: "t1" });
    assert.deepEqual(entries[1]!.action, { kind: "locateTask", taskId: "t1" });
    // Its number is the delegation's: the message search does not run for it.
    assert.equal(messageQueryOf("#1"), null);
  });

  test("a delegation without its child conversation opens where it was delegated, with no second locate entry", () => {
    const entries = paletteEntries(input({ query: "#2" })).filter((e) => e.group === "delegations");
    assert.deepEqual(
      entries.map((e) => [e.id, e.action.kind, e.row.tag]),
      [
        ["task:t2", "locateTask", "定位到主对话"],
        ["task:t21", "openTask", undefined],
      ],
    );
  });

  test("a title or a model name finds delegations by fuzzy match; outside a conversation there are none", () => {
    assert.ok(ids(input({ query: "任务 21" })).includes("task:t21"));
    assert.ok(ids(input({ query: "sol" })).some((id) => id.startsWith("task:")));
    assert.ok(!ids(input({ query: "#1", view: { kind: "home" } })).some((id) => id.startsWith("task:")));
  });
});

const keyOf = (entries: ReturnType<typeof paletteEntries>, id: string) => entries.find((e) => e.id === id)?.shortcut;

describe("palette entries", () => {
  test("an empty query lists the latest active conversations, then the actions and the settings", () => {
    const entries = paletteEntries(input());
    assert.deepEqual(groups(input()), ["threads", "actions", "settings"]);
    const threads = entries.filter((e) => e.group === "threads").map((e) => e.id);
    // Archived and delegated ones are left out; the latest first.
    assert.deepEqual(threads, ["thread:root", "thread:登录"]);
    assert.ok(threads.length <= RECENT_THREADS);
  });

  test("conversations match by title and project, active ones first, archived ones tagged", () => {
    const entries = paletteEntries(input({ query: "登录" })).filter((e) => e.group === "threads");
    assert.deepEqual(
      entries.map((e) => [e.id, e.row.detail, e.row.tag]),
      [
        ["thread:登录", "suco", undefined],
        ["thread:old", undefined, "已归档"],
      ],
    );
    assert.ok(ids(input({ query: "suco" })).includes("thread:登录"));
    // No "·" anywhere in what screen readers hear.
    assert.ok(paletteEntries(input({ query: "登录" })).every((e) => !e.label.includes("·")));
  });

  test("a promoted delegation is listed as a conversation; one left in the delegations Tab is not", () => {
    const promoted = thread("c1", {
      title: "子任务",
      origin: "delegation",
      parentThreadId: "root",
      rootThreadId: "root",
      promotedAt: 3,
    });
    assert.ok(!ids(input({ query: "子任务" })).includes("thread:c1"));
    assert.ok(ids(input({ query: "子任务", threads: [root, promoted] })).includes("thread:c1"));
  });

  test("searching 外观 puts the settings section first, before the appearance actions", () => {
    const entries = paletteEntries(input({ query: "外观" }));
    assert.deepEqual(entries[0]!.action, { kind: "settings", section: "appearance" });
    assert.ok(entries.some((e) => e.id === "actions:appearanceDark"));
    // An action named exactly comes before the settings.
    assert.equal(paletteEntries(input({ query: "已归档" }))[0]!.id, "actions:archived");
  });

  test("the actions show the keys the user set, none for a shortcut left without one", () => {
    const defaults = paletteEntries(input());
    assert.equal(keyOf(defaults, "actions:newChat"), "mod+n");
    assert.equal(keyOf(defaults, "actions:toggleRight"), "mod+shift+b");
    const changed = paletteEntries(input({ shortcuts: { ...DEFAULT_BINDINGS, newChat: "mod+shift+n", quota: null } }));
    assert.equal(keyOf(changed, "actions:newChat"), "mod+shift+n");
    assert.equal(keyOf(changed, "actions:quota"), undefined);
    // Settings has a section for each: shortcuts and notifications too.
    assert.deepEqual(paletteEntries(input({ query: "快捷键" }))[0]!.action, { kind: "settings", section: "shortcuts" });
    assert.deepEqual(paletteEntries(input({ query: "通知" }))[0]!.action, {
      kind: "settings",
      section: "notifications",
    });
  });

  test("the current appearance is checked; the right panel's entries only where a conversation is open", () => {
    const dark = paletteEntries(input({ appearance: "dark" }));
    assert.equal(dark.find((e) => e.id === "actions:appearanceDark")!.checked, true);
    assert.equal(dark.find((e) => e.id === "actions:appearanceLight")!.checked, false);
    const home = ids(input({ view: { kind: "home" }, rightPanel: false }));
    assert.ok(!home.includes("actions:tabChanges"));
    assert.ok(ids(input()).includes("actions:tabChanges"));
    assert.ok(!ids(input()).includes("actions:newChild"));
    assert.ok(!ids(input({ query: "/sub" })).includes("actions:newChild"));
    assert.ok(!ids(input({ query: "新建子会话" })).includes("actions:newChild"));
    assert.ok(!ids(input()).includes("actions:tabRules"));
  });

  test("groups and the sidebar's view: a new group, the view checked as it is; a project found lists it there", () => {
    const listed = paletteEntries(input());
    assert.ok(listed.some((e) => e.id === "actions:addProject"));
    assert.ok(listed.some((e) => e.id === "actions:newGroup"));
    for (const query of ["添加项目", "新建项目", "project", "add"]) {
      const addProject = paletteEntries(input({ query })).find((e) => e.id === "actions:addProject");
      assert.ok(addProject, query);
      assert.deepEqual(addProject.action, { kind: "command", command: "addProject" });
    }
    assert.equal(listed.find((e) => e.id === "actions:sidebarGrouped")!.checked, true, "grouped by default");
    const byProject = paletteEntries(input({ sidebarMode: "byProject" }));
    assert.equal(byProject.find((e) => e.id === "actions:sidebarGrouped")!.checked, false);
    assert.equal(byProject.find((e) => e.id === "actions:sidebarByProject")!.checked, true);
    assert.equal(paletteEntries(input({ query: "分组" }))[0]!.id, "actions:newGroup");
    // No project entries for an empty query; a project matches by name or folder, before the conversations.
    assert.ok(!listed.some((e) => e.group === "projects"));
    const found = paletteEntries(input({ query: "suco" }));
    const entry = found.find((e) => e.group === "projects")!;
    assert.deepEqual(
      [entry.row.title, entry.row.detail, entry.action],
      ["suco", "/p", { kind: "revealProject", projectId: "p" }],
    );
    assert.ok(found.indexOf(entry) < found.findIndex((e) => e.group === "threads"));
    assert.ok(found.every((e) => !e.label.includes("·")));
  });

  test("models show only while typing, and not where none can be named", () => {
    assert.ok(!groups(input()).includes("models"));
    const entries = paletteEntries(input({ query: "sol" }));
    const model = entries.find((e) => e.group === "models")!;
    assert.deepEqual(model.action, { kind: "mentionModel", key: "model:codex:gpt-6.2-sol" });
    assert.equal(model.label, "@Codex Sol");
    assert.ok(!groups(input({ query: "sol", models: null })).includes("models"));
  });

  test("models prioritize model names over provider names, respect favorites, and preserve Grok Build catalog order", () => {
    const models = [
      {
        key: "model:grok:auto",
        provider: "grok" as const,
        providerName: "Grok Build",
        label: "Auto",
        full: "Grok Build Auto",
        id: "auto",
      },
      {
        key: "model:grok:grok-4.7",
        provider: "grok" as const,
        providerName: "Grok Build",
        label: "Grok 4.7",
        full: "Grok Build Grok 4.7",
        id: "grok-4.7",
      },
      {
        key: "model:grok:grok-4.6",
        provider: "grok" as const,
        providerName: "Grok Build",
        label: "Grok 4.6",
        full: "Grok Build Grok 4.6",
        id: "grok-4.6",
      },
      {
        key: "model:grok:composer-2.5",
        provider: "grok" as const,
        providerName: "Grok Build",
        label: "Composer 2.5",
        full: "Grok Build Composer 2.5",
        id: "composer-2.5",
      },
      {
        key: "model:grok:claude-opus-5.6",
        provider: "grok" as const,
        providerName: "Grok Build",
        label: "Claude Opus 5.6",
        full: "Grok Build Claude Opus 5.6",
        id: "claude-opus-5.6",
      },
      ...Array.from({ length: 20 }, (_, i) => ({
        key: `model:grok:short-${i}`,
        provider: "grok" as const,
        providerName: "Grok Build",
        label: `G${i}`,
        full: `Grok Build G${i}`,
        id: `short-${i}`,
      })),
    ];

    // Searching `grok` surfaces `Grok 4.7` / `Grok 4.6` rather than 12 shorter unrelated Grok Build models.
    const grokHits = paletteEntries(
      input({ query: "grok", models, favorites: [{ provider: "grok", model: "grok-4.6" }] }),
    ).filter((e) => e.group === "models");
    assert.deepEqual(
      grokHits.map((e) => e.row.title),
      ["@Grok 4.6", "@Grok 4.7"],
    );

    // Space-separated cross-field query works in ⌘K.
    const crossHits = paletteEntries(input({ query: "grok claude", models })).filter((e) => e.group === "models");
    assert.deepEqual(
      crossHits.map((e) => e.row.title),
      ["@Claude Opus 5.6"],
    );

    // Full provider display name (`grok build`) puts favorites first and preserves catalog order up to MODEL_LIMIT (12).
    const providerHits = paletteEntries(
      input({ query: "grok build", models, favorites: [{ provider: "grok", model: "claude-opus-5.6" }] }),
    ).filter((e) => e.group === "models");
    assert.equal(providerHits.length, 12);
    assert.deepEqual(
      providerHits.slice(0, 5).map((e) => e.row.title),
      ["@Claude Opus 5.6", "@Auto", "@Grok 4.7", "@Grok 4.6", "@Composer 2.5"],
    );
  });

  test("the message search's states each show as their own line, a failure never as nothing found", () => {
    assert.deepEqual(at({ phase: "idle" }), []);
    const loading = at({ phase: "loading", query: "日志" });
    assert.deepEqual([loading[0]!.row.status, loading[0]!.disabled], ["loading", true]);
    const failed = at({ phase: "failed", query: "日志", error: "timeout: 超过 15 秒无响应" });
    assert.equal(failed[0]!.row.status, "failed");
    assert.equal(failed[0]!.row.title, "搜索消息失败：timeout: 超过 15 秒无响应");
    assert.deepEqual(failed[0]!.action, { kind: "retrySearch" });
    assert.equal(failed[0]!.disabled, false);
    const forbidden = at({ phase: "forbidden", query: "日志", error: "needs scope read" });
    assert.deepEqual([forbidden[0]!.row.status, forbidden[0]!.action.kind], ["forbidden", "none"]);
    // Other groups found something: the messages say they found nothing.
    const empty = paletteEntries(
      input({ query: "登录", messages: { phase: "ready", query: "登录", hits: [], hasMore: false } }),
    ).filter((e) => e.group === "messages");
    assert.equal(empty[0]!.row.status, "empty");
    // Nothing found anywhere: no lone "no messages" line, the palette's empty state shows instead.
    assert.deepEqual(
      paletteEntries(
        input({ query: "qzxjvkw", messages: { phase: "ready", query: "qzxjvkw", hits: [], hasMore: false } }),
      ),
      [],
    );
    // Still searching: the loading line shows even with nothing else found.
    assert.equal(
      paletteEntries(input({ query: "qzxjvkw", messages: { phase: "loading", query: "qzxjvkw" } }))[0]!.row.status,
      "loading",
    );
  });

  test("hits open the message; ones whose conversation is gone are left out; more says so", () => {
    const entries = paletteEntries(
      input({
        query: "日志",
        messages: { phase: "ready", query: "日志", hits: [hit("i1", "old"), hit("i2", "gone")], hasMore: true },
      }),
    ).filter((e) => e.group === "messages");
    assert.deepEqual(
      entries.map((e) => e.id),
      ["message:i1", "messages:more:"],
    );
    assert.deepEqual(entries[0]!.action, { kind: "openMessage", threadId: "old", itemId: "i1", ordinal: 7 });
    assert.deepEqual([entries[0]!.row.detail, entries[0]!.row.tag], ["旧的登录排查", "已归档"]);
  });

  test("typing keeps the groups in order: delegations, actions and settings, models, conversations, messages", () => {
    const order = groups(input({ query: "1", messages: { phase: "ready", query: "1", hits: [], hasMore: false } }));
    assert.deepEqual(order, ["delegations", "threads", "messages"]);
  });
});

const settle = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  const states: MessageSearch[] = [];
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const calls: {
    query: string;
    resolve: (r: { hits: MessageSearchHit[]; hasMore: boolean }) => void;
    reject: (e: unknown) => void;
  }[] = [];
  const searcher = createMessageSearcher({
    delayMs: 180,
    request: (query) =>
      new Promise((resolve, reject) => {
        calls.push({ query, resolve, reject });
      }),
    classify: (error) => ({
      forbidden: (error as { code?: string }).code === "forbidden",
      message: (error as Error).message,
    }),
    onChange: (s) => states.push(s),
    setTimer: (run, ms) => {
      const t = { run, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  const fire = () => {
    for (const t of timers) {
      if (t.cleared) continue;
      t.cleared = true;
      t.run();
    }
  };
  return { searcher, states, timers, calls, fire, settle };
}

describe("message searcher", () => {
  test("waits for typing to pause, shows loading from the first key, and asks once for the last query", async () => {
    const h = harness();
    h.searcher.update("日");
    h.searcher.update("日志");
    assert.deepEqual(h.states.at(-1), { phase: "loading", query: "日志" });
    assert.equal(h.timers.filter((t) => !t.cleared).length, 1);
    assert.equal(h.timers[0]!.ms, 180);
    h.fire();
    assert.deepEqual(
      h.calls.map((c) => c.query),
      ["日志"],
    );
    h.calls[0]!.resolve({ hits: [], hasMore: false });
    await h.settle();
    assert.deepEqual(h.states.at(-1), { phase: "ready", query: "日志", hits: [], hasMore: false });
  });

  test("an answer to an older query, or one after closing, is dropped", async () => {
    const h = harness();
    h.searcher.update("a");
    h.fire();
    h.searcher.update("ab");
    h.fire();
    h.calls[1]!.resolve({ hits: [], hasMore: true });
    h.calls[0]!.resolve({ hits: [], hasMore: false });
    await h.settle();
    assert.deepEqual(h.states.at(-1), { phase: "ready", query: "ab", hits: [], hasMore: true });

    h.searcher.update("abc");
    h.fire();
    h.searcher.reset();
    h.calls[2]!.reject(new Error("late"));
    await h.settle();
    assert.deepEqual(h.states.at(-1), { phase: "idle" });
  });

  test("failures keep the error; forbidden is told apart; retry asks again at once", async () => {
    const h = harness();
    h.searcher.update("x");
    h.fire();
    h.calls[0]!.reject(Object.assign(new Error("boom"), { code: "internal" }));
    await h.settle();
    assert.deepEqual(h.states.at(-1), { phase: "failed", query: "x", error: "boom" });
    h.searcher.retry();
    assert.equal(h.calls.length, 2);
    h.calls[1]!.reject(Object.assign(new Error("needs scope read"), { code: "forbidden" }));
    await h.settle();
    assert.deepEqual(h.states.at(-1), { phase: "forbidden", query: "x", error: "needs scope read" });
  });

  test("an empty query or a #N goes idle and cancels the pending search; the same query is not asked twice", () => {
    const h = harness();
    h.searcher.update("x");
    h.searcher.update("#3");
    assert.deepEqual(h.states.at(-1), { phase: "idle" });
    assert.ok(h.timers.every((t) => t.cleared));
    h.searcher.update(" y ");
    h.searcher.update("y");
    assert.equal(h.timers.filter((t) => !t.cleared).length, 1);
  });
});

describe("side chats (旁聊)", () => {
  const side = thread("side", {
    title: "修复登录的旁聊",
    origin: "side",
    parentThreadId: "root",
    rootThreadId: "root",
    pinnedAt: 3,
    updatedAt: 99,
  });
  const withSide = (patch: Partial<PaletteInput>) => input({ threads: [...input().threads, side], ...patch });
  test("never listed or found as conversations, pinned or not", () => {
    assert.ok(!ids(withSide({})).includes("thread:side"));
    assert.ok(!ids(withSide({ query: "旁聊" })).includes("thread:side"));
    assert.ok(!ids(withSide({ query: "登录" })).includes("thread:side"));
  });
  test("「打开旁聊」 is there for the open conversation, found by /side, /btw and its name", () => {
    assert.ok(!ids(input()).includes("actions:openSide"));
    for (const query of ["", "/side", "/btw", "旁聊"]) {
      const entry = paletteEntries(input({ side: true, query })).find((e) => e.id === "actions:openSide");
      assert.ok(entry, query);
      assert.equal(entry.label, "打开旁聊");
      assert.deepEqual(entry.action, { kind: "command", command: "openSide" });
    }
  });
});

test("settings › 提供方 is searchable in ⌘K by Chinese name and English keywords", () => {
  for (const query of ["提供方", "provider", "codex"]) {
    const entry = paletteEntries(input({ query })).find((e) => e.id === "settings:providers");
    assert.ok(entry, `matches ${query}`);
    assert.equal(entry.label, "提供方");
    assert.deepEqual(entry.action, { kind: "settings", section: "providers" });
  }
});

test("settings › 模型 is searchable in ⌘K by Chinese name and English keywords", () => {
  for (const query of ["模型", "models", "推理强度"]) {
    const entry = paletteEntries(input({ query })).find((e) => e.id === "settings:models");
    assert.ok(entry, `matches ${query}`);
    assert.equal(entry.label, "模型");
    assert.deepEqual(entry.action, { kind: "settings", section: "models" });
  }
});

test("settings › 对话 is searchable in ⌘K by 标题 and title", () => {
  for (const query of ["标题", "title"]) {
    const entry = paletteEntries(input({ query })).find((e) => e.id === "settings:conversation");
    assert.ok(entry, `matches ${query}`);
    assert.equal(entry.label, "对话");
    assert.deepEqual(entry.action, { kind: "settings", section: "conversation" });
  }
});

const labels = (patch: Partial<PaletteInput>) =>
  paletteEntries(input(patch))
    .filter((e) => e.group === "actions")
    .map((e) => e.label);
test("workbench commands follow the active stack, visibility and thread eligibility", () => {
  const openEntries = paletteEntries(input({ tabCount: 3, side: true, rightShown: true })).filter(
    (e) => e.group === "actions",
  );
  const open = openEntries.map((e) => e.label);
  for (const name of ["打开旁聊", "浏览项目文件", "打开改动", "收起侧栏", "关闭其他标签", "关闭全部标签"])
    assert.ok(open.includes(name), name);
  assert.equal(openEntries.find((e) => e.id === "actions:toggleRight")?.row.icon, "rightPanel");
  assert.equal(openEntries.find((e) => e.id === "actions:closeOthers")?.row.icon, "closeOthers");
  assert.equal(openEntries.find((e) => e.id === "actions:closeAll")?.row.icon, "close");
  assert.ok(!labels({ tabCount: 1 }).includes("关闭其他标签"));
  assert.ok(labels({ tabCount: 1 }).includes("展开侧栏"));
  assert.ok(!labels({ tabCount: 0 }).includes("关闭全部标签"));
  assert.ok(!labels({ rightPanel: false, tabCount: 2 }).includes("浏览项目文件"));
  assert.ok(labels({ query: "folder" }).includes("浏览项目文件"));
});

test("release notes command is searchable in ⌘K by Chinese and English keywords", () => {
  for (const query of ["更新日志", "更新内容", "changelog", "release notes"]) {
    const entry = paletteEntries(input({ query })).find((e) => e.id === "actions:releaseNotes");
    assert.ok(entry, `matches ${query}`);
    assert.equal(entry.label, "查看更新日志");
    assert.equal(entry.row.icon, "fileText");
    assert.deepEqual(entry.action, { kind: "command", command: "releaseNotes" });
  }
});

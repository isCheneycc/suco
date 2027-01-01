import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  OrchestrationEvent,
  Project,
  QueueEntry,
  RuntimeRequestRecord,
  Task,
  Thread,
  ThreadGroup,
  Turn,
} from "@suco/protocol";
import { tr } from "./i18n.ts";
import { failureKey } from "./liveStrip.ts";
import { thread } from "./testFixtures.ts";
import { applyEvent, EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import {
  allOrderedProjectIds,
  applySidebarOrderEvent,
  archivedEntries,
  buildSidebar,
  containerThreadIds,
  descendantsOf,
  groupKey,
  isThreadWaiting,
  NO_PROJECT_GROUP,
  reconcileHiddenProjects,
  reconcileSidebarOrder,
  type SidebarOptions,
  type SidebarRow,
  topRowOf,
  tasksUnder,
} from "./sidebarModel.ts";
import { EMPTY_SIDEBAR_ORDER, type SidebarOrder } from "./sidebarOrder.ts";

const project = (id: string, createdAt: number): Project => ({
  id,
  name: id.toUpperCase(),
  defaultWorkspaceId: id,
  createdAt,
});

const makeOrderEvent = <T extends OrchestrationEvent["type"]>(
  type: T,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
): OrchestrationEvent =>
  ({
    sequence: 1,
    eventId: "ev-1",
    occurredAt: 500,
    commandId: null,
    type,
    payload,
  }) as OrchestrationEvent;

type RunningSpec = string | { threadId: string; taskId?: string | null; generation?: number | null };

function state(
  threads: Thread[],
  projects: Project[] = [],
  running: RunningSpec[] = [],
  tasks: Task[] = [],
  requests: RuntimeRequestRecord[] = [],
  queues: QueueEntry[] = [],
): OrchestrationState {
  const pendingRequests = new Map<string, RuntimeRequestRecord[]>();
  for (const r of requests) {
    const list = pendingRequests.get(r.threadId);
    if (list) list.push(r);
    else pendingRequests.set(r.threadId, [r]);
  }
  const queueMap = new Map<string, QueueEntry[]>();
  for (const q of queues) {
    const list = queueMap.get(q.threadId);
    if (list) list.push(q);
    else queueMap.set(q.threadId, [q]);
  }
  return {
    ...EMPTY_STATE,
    projects: new Map(projects.map((p) => [p.id, p])),
    threads: new Map(threads.map((t) => [t.id, t])),
    activeTurns: new Map(
      running.map((entry) => {
        const spec = typeof entry === "string" ? { threadId: entry } : entry;
        return [
          spec.threadId,
          {
            id: `turn-${spec.threadId}`,
            threadId: spec.threadId,
            taskId: spec.taskId ?? null,
            requestedBy: spec.taskId ? "agent" : "user",
            generation: spec.generation ?? null,
            interruptRequestedAt: null,
            guest: null,
          } as Turn,
        ];
      }),
    ),
    tasks: new Map(tasks.map((t) => [t.id, t])),
    pendingRequests,
    queues: queueMap,
  };
}

/** The task that made `child` (its requester is the child's parent). */
const taskOf = (child: Thread, status: Task["status"], id = `task-${child.id}`, patch: Partial<Task> = {}) =>
  ({
    id,
    requesterThreadId: child.parentThreadId!,
    childThreadId: child.id,
    status,
    generation: 1,
    number: 1,
    outerTaskId: null,
    outerGeneration: null,
    createdAt: 1,
    updatedAt: 100,
    completedAt: status === "failed" || status === "completed" ? 100 : null,
    ...patch,
  }) as Task;

const request = (
  threadId: string,
  kind: "delegation_approval" | "tool_approval" | "plan_approval" | "elicitation" = "tool_approval",
  extra: Record<string, unknown> = {},
) =>
  ({
    id: `r-${threadId}-${kind}`,
    turnId: kind === "delegation_approval" ? null : `turn-${threadId}`,
    threadId,
    status: "pending",
    request: { kind, ...extra },
  }) as unknown as RuntimeRequestRecord;

const child = (id: string, parent: Thread, patch: Partial<Thread> = {}) =>
  thread(id, {
    parentThreadId: parent.id,
    rootThreadId: parent.rootThreadId,
    depth: parent.depth + 1,
    origin: "delegation",
    projectId: parent.projectId,
    ...patch,
  });

const group = (id: string, createdAt: number): ThreadGroup => ({ id, name: id, createdAt, updatedAt: createdAt });
const withGroups = (s: OrchestrationState, groups: ThreadGroup[]): OrchestrationState => ({
  ...s,
  groups: new Map(groups.map((g) => [g.id, g])),
});

/** Rows as short strings: headers by group, threads by id with indent. */
function outline(rows: SidebarRow[]): string[] {
  return rows.map((row) => {
    switch (row.kind) {
      case "more":
        return `more ${row.groupKey}`;
      case "pinnedHeader":
        return "# pinned";
      case "groupHeader":
        return `## ${row.group.name}${row.collapsed ? " (collapsed)" : ""}`;
      case "groupEmpty":
        return "  (empty group)";
      case "projectHeader":
        return `# ${row.project.id}${row.collapsed ? " (collapsed)" : ""}`;
      case "noProjectHeader":
        return `# none${row.collapsed ? " (collapsed)" : ""}`;
      case "empty":
        return "  (empty)";
      case "thread": {
        const d = row.delegations;
        const activity = d.running + d.pending + d.failed > 0 ? ` {${d.running}/${d.pending}/${d.failed}}` : "";
        return `${"  ".repeat(row.level + 1)}${row.thread.id}${row.hasChildren ? (row.expanded ? " v" : " >") : ""}${row.running ? " *" : ""}${row.projectName ? ` [${row.projectName}]` : ""}${row.parentArchived ? " (parent archived)" : ""}${activity}`;
      }
    }
  });
}

const none = { collapsedGroups: new Set<string>(), expandedThreads: new Set<string>() };

describe("sidebar model", () => {
  test("pages by top-level sessions independently, leaving pinned rows and children outside the limit", () => {
    const a = Array.from({ length: 11 }, (_, i) => thread("a" + i, { projectId: "a", createdAt: 11 - i }));
    const b = Array.from({ length: 11 }, (_, i) => thread("b" + i, { projectId: "b", createdAt: 11 - i }));
    const data = state(
      [...a, ...b, child("kid", a[9]!, { origin: "user" }), thread("pin", { projectId: "a", pinnedAt: 1 })],
      [project("a", 1), project("b", 2)],
    );
    const opts = { ...none, expandedThreads: new Set(["a9"]) };
    const first = outline(buildSidebar(data, opts));
    assert.deepEqual(first.slice(0, 4), ["# pinned", "  pin", "# a", "  a0"]);
    assert.deepEqual(first.slice(12, 16), ["  a9 v", "    kid", "more a", "# b"]);
    assert.deepEqual(first.slice(-2), ["  b9", "more b"]);
    const next = outline(buildSidebar(data, { ...opts, limits: new Map([["a", 20]]) }));
    assert.deepEqual(next.slice(12, 16), ["  a9 v", "    kid", "  a10", "# b"]);
    assert.deepEqual(next.slice(-2), ["  b9", "more b"]);
    assert.deepEqual(outline(buildSidebar(data, { ...opts, collapsedGroups: new Set(["a"]) })).slice(2, 4), [
      "# a (collapsed)",
      "# b",
    ]);
  });

  test("older selected children and running sessions stay reachable without revealing all history", () => {
    const parent = thread("parent", { createdAt: 2 });
    const data = state(
      [
        thread("new", { createdAt: 4 }),
        thread("hidden", { createdAt: 3 }),
        parent,
        child("kid", parent, { origin: "user" }),
        thread("busy", { createdAt: 1 }),
      ],
      [],
      ["busy"],
    );
    const opts = {
      limits: new Map([[NO_PROJECT_GROUP, 1]]),
      collapsedGroups: new Set<string>(),
      expandedThreads: new Set(["parent"]),
      selectedId: "kid",
    };
    assert.deepEqual(outline(buildSidebar(data, opts)), [
      "# none",
      "  new",
      "  parent v",
      "    kid",
      "  busy *",
      "more no-project",
    ]);
  });

  test("pinned first, then projects in the order added, then no project; newest threads first", () => {
    const rows = buildSidebar(
      state(
        [
          thread("old", { projectId: "a", createdAt: 1 }),
          thread("new", { projectId: "a", createdAt: 5 }),
          thread("pin", { projectId: "b", pinnedAt: 9 }),
          thread("loose", { createdAt: 2 }),
          thread("gone", { archivedAt: 3 }),
        ],
        [project("b", 2), project("a", 1)],
        ["new"],
      ),
      none,
    );
    assert.deepEqual(outline(rows), [
      "# pinned",
      "  pin",
      "# a",
      "  new *",
      "  old",
      "# b",
      "  (empty)",
      "# none",
      "  loose",
    ]);
  });

  test("the user's own children hang under their parent when expanded, one level at most", () => {
    const root = thread("root", { projectId: "a" });
    const kid = child("kid", root, { createdAt: 2, origin: "user" });
    const far = child("far", root, { projectId: "b", createdAt: 3, origin: "user" });
    const grandkid = child("grandkid", kid, { origin: "user", createdAt: 4, depth: 0 });
    const s = state([root, kid, far, grandkid], [project("a", 1), project("b", 2)], ["grandkid"]);
    assert.deepEqual(outline(buildSidebar(s, none)), ["# a", "  root >", "# b", "  (empty)"]);
    // A grandchild lines up with its parent under the same top row: no second level, nothing more to expand.
    const expanded = buildSidebar(s, { ...none, expandedThreads: new Set(["root", "kid"]) });
    assert.deepEqual(outline(expanded), [
      "# a",
      "  root v",
      "    kid",
      "    far [B]",
      "    grandkid *",
      "# b",
      "  (empty)",
    ]);
  });

  test("a child conversation the user started under a hidden delegation hangs under the nearest top row", () => {
    const root = thread("root");
    const d1 = child("d1", root);
    const d2 = child("d2", d1);
    const kid = child("kid", d2, { origin: "user", depth: 2 });
    const s = state([root, d1, d2, kid]);
    assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root"]) })), [
      "# none",
      "  root v",
      "    kid",
    ]);
  });

  test("delegations brought into the sidebar hang one level in under the top row, however deep", () => {
    const root = thread("root", { createdAt: 1 });
    const d1 = child("d1", root, { promotedAt: 5, createdAt: 2 });
    const d2 = child("d2", d1, { createdAt: 3 });
    const d3 = child("d3", d2, { promotedAt: 6, createdAt: 4 });
    const hidden = child("hidden", root, { createdAt: 5 });
    const s = state([root, d1, d2, d3, hidden]);
    assert.deepEqual(outline(buildSidebar(s, none)), ["# none", "  root >"]);
    assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root", "d1"]) })), [
      "# none",
      "  root v",
      "    d1",
      "    d3",
    ]);
  });

  test("a brought-in delegation chains nested outerTaskId tasks up once, and its own row counts what is below it", () => {
    const root = thread("root");
    const d1 = child("d1", root, { promotedAt: 5 });
    const d2 = child("d2", d1);
    const d3 = child("d3", d2, { promotedAt: 6 });
    const d4 = child("d4", d3);
    const s = state(
      [root, d1, d2, d3, d4],
      [],
      [],
      [
        taskOf(d1, "running"),
        taskOf(d2, "failed", "task-d2", { outerTaskId: "task-d1" }),
        taskOf(d3, "running", "task-d3", { outerTaskId: "task-d2" }),
        taskOf(d4, "pending_approval", "task-d4", { outerTaskId: "task-d3" }),
      ],
      [request("d2")],
    );
    // d2 failed, so its stale request and the pending approval below that broken chain do not bubble past it.
    assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root"]) })), [
      "# none",
      "  root v {2/0/1}",
      "    d1 {1/0/1}",
      "    d3 {0/1/0}",
    ]);
  });

  test("brought in and pinned: listed under pinned on its own, still counted in its parent's row", () => {
    const root = thread("root");
    const d1 = child("d1", root, { promotedAt: 5, pinnedAt: 7 });
    const s = state([root, d1], [], [], [taskOf(d1, "running")]);
    assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root"]) })), [
      "# pinned",
      "  d1",
      "# none",
      "  root {1/0/0}",
    ]);
  });

  test("archived, or under an archived or deleted parent: a brought-in delegation leaves the parent's row", () => {
    const root = thread("root");
    const archived = child("archived", root, { promotedAt: 5, archivedAt: 6 });
    const gone = thread("gone", { archivedAt: 3 });
    const kept = child("kept", gone, { promotedAt: 4 });
    const s = state([root, archived, gone, kept]);
    assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root"]) })), [
      "# none",
      "  kept (parent archived)",
      "  root",
    ]);
    assert.equal(topRowOf(s, "archived"), null);
    assert.equal(topRowOf(s, "kept"), "kept");
  });

  test("the row to expand to show a thread's child: the top row that shows the thread", () => {
    const root = thread("root");
    const d1 = child("d1", root);
    const d2 = child("d2", d1, { promotedAt: 3 });
    const kid = child("kid", root, { origin: "user" });
    const s = state([root, d1, d2, kid]);
    assert.equal(topRowOf(s, "d2"), "root");
    assert.equal(topRowOf(s, "kid"), "root");
    assert.equal(topRowOf(s, "d1"), "root", "not listed: its nearest listed ancestor's");
    assert.equal(topRowOf(s, "root"), "root", "a top row");
    assert.equal(topRowOf(s, "missing"), null);
  });

  test("delegations stay out of the list, however many and however deep; the parent row stays one row", () => {
    const root = thread("root");
    const kids = Array.from({ length: 55 }, (_, i) =>
      child(`d${i}`, root, { origin: i % 10 === 0 ? "discussion" : "delegation" }),
    );
    const grandkid = child("grandkid", kids[0]!);
    const rows = buildSidebar(state([root, ...kids, grandkid]), { ...none, expandedThreads: new Set(["root"]) });
    assert.deepEqual(outline(rows), ["# none", "  root"]);
  });

  test("a delegation kept after its parent was archived stands alone with a note; a pinned one goes under pinned", () => {
    const root = thread("root", { archivedAt: 5 });
    const kept = child("kept", root);
    const keptsKid = child("keptsKid", kept);
    const parent = thread("parent", { createdAt: 0 });
    const pinnedKid = child("pinnedKid", parent, { pinnedAt: 7 });
    const rows = buildSidebar(
      state([root, kept, keptsKid, parent, pinnedKid], [], [], [taskOf(keptsKid, "running")]),
      none,
    );
    assert.deepEqual(outline(rows), [
      "# pinned",
      "  pinnedKid",
      "# none",
      "  kept (parent archived) {1/0/0}",
      "  parent",
    ]);
  });

  test("a parent row sums up its delegations below: running, waiting on the user, failed", () => {
    const root = thread("root");
    const a = child("a", root);
    const b = child("b", root);
    const c = child("c", root);
    const nested = child("nested", a);
    const nestedFailed = child("nestedFailed", a);
    const archived = child("archived", root, { archivedAt: 3 });
    const underArchived = child("underArchived", archived, { archivedAt: 3, archivedWith: "archived" });
    const approval = {
      id: "approval",
      requesterThreadId: "nested",
      childThreadId: "notYet",
      outerTaskId: "task-nested",
      outerGeneration: 1,
      status: "pending_approval",
    };
    const s = state(
      [root, a, b, c, nested, nestedFailed, archived, underArchived],
      [],
      [],
      [
        taskOf(a, "running"),
        taskOf(b, "failed"),
        taskOf(c, "completed"),
        taskOf(nested, "running", "task-nested", { outerTaskId: "task-a", outerGeneration: 1 }),
        taskOf(nestedFailed, "failed"),
        taskOf(archived, "failed"),
        taskOf(underArchived, "running"),
        approval as Task,
      ],
      // An old request in a completed child no longer counts. The nested approval counts only once.
      [request("c"), request("nested", "delegation_approval"), request("underArchived")],
    );
    assert.deepEqual(outline(buildSidebar(s, none)), ["# none", "  root {2/1/2}"]);
  });

  test("a pinned delegation's independent new task (outerTaskId: null) does not infect its old parent", () => {
    const root = thread("root");
    const pinned = child("pinned", root, { pinnedAt: 5 });
    const below = child("below", pinned);
    const s = state(
      [root, pinned, below],
      [],
      [{ threadId: "below", taskId: "task-below" }],
      [taskOf(pinned, "failed"), taskOf(below, "running", "task-below", { outerTaskId: null })],
      [request("pinned"), request("below")],
    );
    // `below` is an independent new delegation (`outerTaskId: null`) started in `pinned`, so it only counts on `pinned`,
    // not on `root`. The failed task still belongs to `root`, while its stale request does not.
    assert.deepEqual(outline(buildSidebar(s, none)), ["# pinned", "  pinned {1/1/0}", "# none", "  root {0/0/1}"]);
  });

  test("the delegations Tab lists what the thread and everything below it delegated", () => {
    const root = thread("root");
    const a = child("a", root);
    const nested = child("nested", a, { archivedAt: 2 });
    const other = thread("other");
    const elsewhere = child("elsewhere", other);
    const s = state(
      [root, a, nested, other, elsewhere],
      [],
      [],
      [taskOf(a, "completed"), taskOf(nested, "failed"), taskOf(elsewhere, "running")],
    );
    assert.deepEqual(
      tasksUnder(s, "root").map((t) => t.id),
      ["task-a", "task-nested"],
    );
    assert.deepEqual(
      tasksUnder(s, "a").map((t) => t.id),
      ["task-nested"],
    );
  });

  test("collapsed groups show only their header", () => {
    const rows = buildSidebar(state([thread("x", { projectId: "a" }), thread("y")], [project("a", 1)]), {
      ...none,
      collapsedGroups: new Set(["a", NO_PROJECT_GROUP]),
    });
    assert.deepEqual(outline(rows), ["# a (collapsed)", "# none (collapsed)"]);
  });

  describe("the user's groups (DESIGN §3, §6)", () => {
    test("groups come after pinned and before projects; a grouped row is not listed again under its project", () => {
      const s = withGroups(
        state(
          [
            thread("api", { projectId: "a", groupId: "pay", createdAt: 1 }),
            thread("admin", { projectId: "b", groupId: "pay", createdAt: 2 }),
            thread("scratch", { groupId: "pay", createdAt: 3 }),
            thread("other", { projectId: "a", createdAt: 4 }),
            thread("loose", { createdAt: 5 }),
            thread("pinned", { projectId: "a", groupId: "pay", pinnedAt: 9 }),
          ],
          [project("a", 1), project("b", 2)],
        ),
        [group("pay", 5), group("empty", 9), group("first", 1)],
      );
      assert.deepEqual(outline(buildSidebar(s, none)), [
        "# pinned",
        "  pinned",
        "## first",
        "  (empty group)",
        "## pay",
        "  scratch",
        "  admin [B]",
        "  api [A]",
        "## empty",
        "  (empty group)",
        "# a",
        "  other",
        "# b",
        "  (empty)",
        "# none",
        "  loose",
      ]);
    });

    test("by project, groups are left out and every row is under its project as before", () => {
      const s = withGroups(
        state(
          [thread("api", { projectId: "a", groupId: "pay" }), thread("scratch", { groupId: "pay" })],
          [project("a", 1)],
        ),
        [group("pay", 1)],
      );
      assert.deepEqual(outline(buildSidebar(s, { ...none, mode: "byProject" })), [
        "# a",
        "  api",
        "# none",
        "  scratch",
      ]);
    });

    test("a row whose group the client does not know stays with its project", () => {
      const s = state(
        [thread("api", { projectId: "a", groupId: "gone" }), thread("scratch", { groupId: "gone" })],
        [project("a", 1)],
      );
      assert.deepEqual(outline(buildSidebar(s, none)), ["# a", "  api", "# none", "  scratch"]);
    });

    test("children hang under their grouped parent; only a child in another project names it", () => {
      const root = thread("root", { projectId: "a", groupId: "pay" });
      const same = child("same", root, { origin: "user", createdAt: 2 });
      const far = child("far", root, { origin: "user", projectId: "b", createdAt: 3 });
      // A child's own group is not used: it hangs under its row (one level at most).
      const grouped = child("grouped", root, { origin: "user", groupId: "other", createdAt: 4 });
      const hidden = child("hidden", root);
      const s = withGroups(
        state([root, same, far, grouped, hidden], [project("a", 1), project("b", 2)], [], [taskOf(hidden, "running")]),
        [group("pay", 1), group("other", 2)],
      );
      assert.deepEqual(outline(buildSidebar(s, { ...none, expandedThreads: new Set(["root"]) })), [
        "## pay",
        "  root v [A] {1/0/0}",
        "    same",
        "    far [B]",
        "    grouped",
        "## other",
        "  (empty group)",
        "# a",
        "  (empty)",
        "# b",
        "  (empty)",
      ]);
    });

    test("a group folds by its own key, apart from a project with the same id", () => {
      const s = withGroups(
        state(
          [thread("x", { projectId: "same", groupId: "same" }), thread("y", { projectId: "same" })],
          [project("same", 1)],
        ),
        [group("same", 1)],
      );
      assert.deepEqual(outline(buildSidebar(s, { ...none, collapsedGroups: new Set([groupKey("same")]) })), [
        "## same (collapsed)",
        "# same",
        "  y",
      ]);
      assert.deepEqual(outline(buildSidebar(s, { ...none, collapsedGroups: new Set(["same"]) })), [
        "## same",
        "  x [SAME]",
        "# same (collapsed)",
      ]);
    });

    test("a group whose only conversation is pinned is not called empty; it lists the rest", () => {
      const s = withGroups(state([thread("x", { groupId: "g", pinnedAt: 3 })]), [group("g", 1), group("h", 2)]);
      assert.deepEqual(outline(buildSidebar(s, none)), ["# pinned", "  x", "## g", "## h", "  (empty group)"]);
    });

    test("an archived conversation in a group is not listed", () => {
      const s = withGroups(state([thread("x", { groupId: "g", archivedAt: 1 })]), [group("g", 1)]);
      assert.deepEqual(outline(buildSidebar(s, none)), ["## g", "  (empty group)"]);
    });
  });

  test("descendants come parents first, archived ones included", () => {
    const root = thread("root");
    const kid = child("kid", root);
    const s = state([root, kid, child("grandkid", kid), child("archived", root, { archivedAt: 1 }), thread("other")]);
    assert.deepEqual(
      descendantsOf(s, "root").map((t) => t.id),
      ["kid", "archived", "grandkid"],
    );
  });
});

test("archive view: own archives, plus children whose parent restored or deleted no longer brings them back", () => {
  const s = state([
    thread("own", { archivedAt: 5 }),
    thread("parent", { archivedAt: 4 }),
    thread("withParent", { parentThreadId: "parent", archivedAt: 4, archivedWith: "parent" }),
    thread("restored"),
    thread("leftBehind", { parentThreadId: "restored", archivedAt: 3, archivedWith: "restored" }),
    thread("orphan", { archivedAt: 2, archivedWith: "deleted" }),
    thread("active"),
  ]);
  assert.deepEqual(
    archivedEntries(s).map((t) => t.id),
    ["own", "parent", "leftBehind", "orphan"],
  );
});

const rowIds = (rows: SidebarRow[]) => rows.flatMap((r) => (r.kind === "thread" ? [r.thread.id] : []));

describe("side chats (旁聊) are listed nowhere", () => {
  test("not as rows, pinned, orphaned or with an archived parent, nor counted on their parent's row", () => {
    const main = thread("main", { createdAt: 1 });
    const side = thread("side", { parentThreadId: "main", rootThreadId: "main", origin: "side", createdAt: 2 });
    const pinned = thread("pinned", { parentThreadId: "main", rootThreadId: "main", origin: "side", pinnedAt: 3 });
    const orphan = thread("orphan", { parentThreadId: "gone", rootThreadId: "gone", origin: "side" });
    const rows = buildSidebar(state([main, side, pinned, orphan], [], ["side"]), {
      collapsedGroups: new Set(),
      expandedThreads: new Set(["main"]),
    });
    assert.deepEqual(rowIds(rows), ["main"]);
    const archivedParent = thread("main", { archivedAt: 5 });
    assert.deepEqual(
      rowIds(
        buildSidebar(state([archivedParent, side]), {
          collapsedGroups: new Set(),
          expandedThreads: new Set(),
        }),
      ),
      [],
    );
    // A side chat's row would be its conversation's.
    assert.equal(topRowOf(state([main, side]), "side"), "main");
  });

  test("never in the archive, even once its conversation was restored", () => {
    const main = thread("main");
    const side = thread("side", { parentThreadId: "main", origin: "side", archivedAt: 4, archivedWith: "main" });
    const alone = thread("alone", { origin: "side", archivedAt: 4 });
    assert.deepEqual(archivedEntries(state([main, side, alone])), []);
  });
});

const threadRow = (rows: SidebarRow[], id: string): Extract<SidebarRow, { kind: "thread" }> => {
  const row = rows.find((r): r is Extract<SidebarRow, { kind: "thread" }> => r.kind === "thread" && r.thread.id === id);
  assert.ok(row, `expected row for ${id}`);
  return row;
};

describe("sidebar 7-state machine, bubbling & hierarchy metadata", () => {
  test("own approval & elicitation preempt running; delegation_approval dedupes with pending_approval task", () => {
    const tApproval = thread("tApproval");
    const tInput = thread("tInput");
    const tBoth = thread("tBoth");
    const tDelApprove = thread("tDelApprove");
    const delChild = child("delChild", tDelApprove);
    const delTask = taskOf(delChild, "pending_approval", "task-del", { number: 3 });

    const s = state(
      [tApproval, tInput, tBoth, tDelApprove, delChild],
      [],
      ["tApproval", "tInput", "tBoth", "tDelApprove"],
      [delTask],
      [
        request("tApproval", "tool_approval"),
        request("tInput", "elicitation"),
        request("tBoth", "elicitation"),
        request("tBoth", "plan_approval"),
        request("tDelApprove", "delegation_approval", { taskId: "task-del" }),
      ],
    );

    const rows = buildSidebar(s, none);
    const rA = threadRow(rows, "tApproval");
    assert.equal(rA.status.kind, "approval");
    assert.equal(rA.status.badge, tr("sidebar.badgeApproval"));

    const rI = threadRow(rows, "tInput");
    assert.equal(rI.status.kind, "input");
    assert.equal(rI.status.badge, tr("sidebar.badgeInput"));

    // Approval has higher priority than elicitation.
    const rB = threadRow(rows, "tBoth");
    assert.equal(rB.status.kind, "approval");
    assert.equal(rB.status.badge, tr("sidebar.badgeApproval"));

    // delegation_approval + pending_approval task dedupes cleanly to own approval badge.
    const rD = threadRow(rows, "tDelApprove");
    assert.equal(rD.status.kind, "approval");
    assert.equal(rD.status.badge, tr("sidebar.badgeApproval"));
  });

  test("hidden delegation approval/input bubbles as delegation approval/input only for the matching delegated turn", () => {
    const p1 = thread("p1");
    const d1 = child("d1", p1);
    const t1 = taskOf(d1, "running", "task-d1");
    const p2 = thread("p2");
    const d2 = child("d2", p2);
    const t2 = taskOf(d2, "running", "task-d2");

    const s = state(
      [p1, d1, p2, d2],
      [],
      ["p1", { threadId: "d1", taskId: t1.id }, { threadId: "d2", taskId: t2.id }],
      [t1, t2],
      [request("d1", "tool_approval"), request("d2", "elicitation")],
    );
    const rows = buildSidebar(s, none);

    const r1 = threadRow(rows, "p1");
    assert.equal(r1.status.kind, "approval");
    assert.equal(r1.status.badge, tr("sidebar.badgeDelegationApproval"));

    const r2 = threadRow(rows, "p2");
    assert.equal(r2.status.kind, "input");
    assert.equal(r2.status.badge, tr("sidebar.badgeDelegationInput"));
  });

  test("hidden self-chat and stale requests never add a blocking badge or pending count to the parent", () => {
    const parent = thread("parent");
    const kid = child("kid", parent);
    const task = taskOf(kid, "running");
    for (const running of [
      [],
      ["kid"],
      [{ threadId: "kid", taskId: task.id, generation: 2 }],
      [{ threadId: "kid", taskId: "other" }],
    ]) {
      const s = state([parent, kid], [], running, [task], [request("kid"), request("kid", "elicitation")]);
      const row = threadRow(buildSidebar(s, none), "parent");
      assert.equal(row.status.kind, "waiting");
      assert.equal(row.status.badge, null);
      assert.deepEqual(outline(buildSidebar(s, none)), ["# none", "  parent {1/0/0}"]);
    }
  });

  test("only a task-level approval with a matching running outer task belongs to the parent", () => {
    const parent = thread("parent");
    const kid = child("kid", parent);
    const active = taskOf(kid, "running");
    const grandchild = child("grand", kid);
    const approval = taskOf(grandchild, "pending_approval");
    const record = request("kid", "delegation_approval", { taskId: approval.id });
    const row = (outerTaskId: string | null) =>
      threadRow(
        buildSidebar(
          state([parent, kid], [], [], [active, { ...approval, outerTaskId, outerGeneration: 1 }], [record]),
          none,
        ),
        "parent",
      );
    assert.equal(row(null).status.kind, "waiting");
    assert.equal(row(active.id).status.badge, tr("sidebar.badgeDelegationApproval"));
  });

  test("parallel delegation failure is not swallowed by parent wake-up running or completed turn, and respects seenFailures + seenSince", () => {
    const parent = thread("parent");
    const dFail = child("dFail", parent);
    const dOk = child("dOk", parent);
    const failTask = taskOf(dFail, "failed", "task-fail", { number: 2, completedAt: 500, updatedAt: 500 });
    const okTask = taskOf(dOk, "running", "task-ok", { number: 3 });

    // 1. While parent wake-up is running, running dot shows red dot overlay (`runningFailedCount: 1`).
    const sRunning = state([parent, dFail, dOk], [], ["parent"], [failTask, okTask]);
    const rRunning = threadRow(buildSidebar(sRunning, { ...none, seenSince: 100 }), "parent");
    assert.equal(rRunning.status.kind, "running");
    assert.equal(rRunning.status.runningFailedCount, 1);

    // 2. After parent wake-up succeeds (unreadCompleted) while another delegation is still running (waiting),
    //    unread delegation failure still wins over BOTH waiting and completed!
    const sDone = state([parent, dFail, dOk], [], [], [failTask, okTask]);
    const opts: SidebarOptions = { ...none, unreadCompleted: new Set(["parent"]), seenSince: 100 };
    const rFailed = threadRow(buildSidebar(sDone, opts), "parent");
    assert.equal(rFailed.status.kind, "failed");
    assert.deepEqual(rFailed.status.failedSource, { kind: "delegation", taskNumber: 2, count: 1 });

    // 3. Once seen in `seenFailures`, parent falls through to `waiting` (okTask still running).
    const rAfterSeen = threadRow(
      buildSidebar(sDone, { ...opts, seenFailures: new Set([failureKey(failTask)]) }),
      "parent",
    );
    assert.equal(rAfterSeen.status.kind, "waiting");
    assert.equal(rAfterSeen.status.waitingCount, 1);

    // 4. Failures older than `seenSince` are treated as already seen.
    const rOld = threadRow(buildSidebar(sDone, { ...opts, seenSince: 1000 }), "parent");
    assert.equal(rOld.status.kind, "waiting");
  });

  test("promoted delegation starting independent new task (outerTaskId: null) does not make old parent wait; nested outerTaskId chain does", () => {
    const parent = thread("parent");
    const promoted = child("promoted", parent, { promotedAt: 10 });
    const sub = child("sub", promoted);

    // Independent task after original task completed -> parent is idle, promoted is waiting.
    const sIndependent = state(
      [parent, promoted, sub],
      [],
      [],
      [taskOf(promoted, "completed", "t-orig"), taskOf(sub, "running", "t-new", { outerTaskId: null })],
    );
    const rowsInd = buildSidebar(sIndependent, { ...none, expandedThreads: new Set(["parent"]) });
    assert.equal(threadRow(rowsInd, "parent").status.kind, "idle");
    assert.equal(threadRow(rowsInd, "promoted").status.kind, "waiting");
    assert.equal(threadRow(rowsInd, "promoted").status.waitingCount, 1);

    // Active nested outerTaskId chain -> both parent (waiting on t-orig) and promoted (waiting on t-nested) wait.
    const sNested = state(
      [parent, promoted, sub],
      [],
      [],
      [
        taskOf(promoted, "running", "t-orig"),
        taskOf(sub, "running", "t-nested", { outerTaskId: "t-orig", outerGeneration: 1 }),
      ],
    );
    const rowsNested = buildSidebar(sNested, { ...none, expandedThreads: new Set(["parent"]) });
    assert.equal(threadRow(rowsNested, "parent").status.kind, "waiting");
    assert.equal(threadRow(rowsNested, "parent").status.waitingCount, 1);
    assert.equal(threadRow(rowsNested, "promoted").status.kind, "waiting");
  });

  test("waiting triggers on >=2 parallel delegations or non-paused system/agent queue, never on manual user child or paused queue", () => {
    const pParallel = thread("pParallel");
    const dA = child("dA", pParallel);
    const dB = child("dB", pParallel);

    const pUserChild = thread("pUserChild");
    const uChild = child("uChild", pUserChild, { origin: "user" });

    const pQueued = thread("pQueued");
    const pPaused = thread("pPaused");
    const pGuest = thread("pGuest");

    const s = state(
      [pParallel, dA, dB, pUserChild, uChild, pQueued, pPaused, pGuest],
      [],
      ["uChild"],
      [taskOf(dA, "running", "tA"), taskOf(dB, "running", "tB")],
      [],
      [
        { id: "q1", threadId: "pQueued", origin: "system", pausedAt: null } as QueueEntry,
        { id: "q2", threadId: "pPaused", origin: "system", pausedAt: 99 } as QueueEntry,
      ],
    );
    // invite_reply guest turn counts as running with guestModel set.
    const guestTurn = {
      id: "turn-guest",
      threadId: "pGuest",
      interruptRequestedAt: null,
      guest: { model: { provider: "codex", model: "gpt-5" }, requestId: "req-1", source: "agent" },
    } as unknown as Turn;
    const sWithGuest: OrchestrationState = {
      ...s,
      activeTurns: new Map([...s.activeTurns, ["pGuest", guestTurn]]),
    };

    const rows = buildSidebar(sWithGuest, none);
    assert.equal(threadRow(rows, "pParallel").status.kind, "waiting");
    assert.equal(threadRow(rows, "pParallel").status.waitingCount, 2);

    const rUserParent = threadRow(rows, "pUserChild");
    assert.equal(rUserParent.status.kind, "idle", "manual user child must not put parent in waiting");
    assert.deepEqual(rUserParent.childSummary, { running: 1, failed: 0, unread: 0 });

    assert.equal(threadRow(rows, "pQueued").status.kind, "waiting");
    assert.equal(threadRow(rows, "pPaused").status.kind, "idle");

    const rGuest = threadRow(rows, "pGuest");
    assert.equal(rGuest.status.kind, "running");
    assert.deepEqual(rGuest.status.guestModel, { provider: "codex", model: "gpt-5" });
  });

  test("expand/collapse deduping and informational labels for visible child rows + tree metadata", () => {
    const parent = thread("parent");
    const kid1 = child("kid1", parent, { origin: "user", createdAt: 2 });
    const kid2 = child("kid2", parent, { origin: "user", createdAt: 3 });
    const pinnedChild = child("pinnedChild", parent, { origin: "user", pinnedAt: 5, createdAt: 4 });
    const archivedParent = thread("archivedParent", { archivedAt: 10 });
    const orphanChild = child("orphanChild", archivedParent, { origin: "delegation", createdAt: 5 });

    const s = state(
      [parent, kid1, kid2, pinnedChild, archivedParent, orphanChild],
      [],
      ["kid1"],
      [],
      [request("kid2", "tool_approval")],
    );

    // Collapsed: parent bubbles kid2's blocker as child-approval badge on the parent.
    const collapsedRows = buildSidebar(s, none);
    const pCollapsed = threadRow(collapsedRows, "parent");
    assert.equal(pCollapsed.childCount, 2);
    assert.equal(pCollapsed.status.kind, "approval");
    assert.equal(pCollapsed.status.badge, tr("sidebar.badgeChildApproval"));
    assert.equal(pCollapsed.childSummary.running, 1);

    // Expanded: parent stops duplicating kid2's blocker; kid2 owns approval badge directly; isLastChild marks only kid2.
    const expandedRows = buildSidebar(s, { ...none, expandedThreads: new Set(["parent"]) });
    const pExpanded = threadRow(expandedRows, "parent");
    assert.equal(pExpanded.status.kind, "idle");
    assert.equal(pExpanded.showModelLine, false);

    const rKid1 = threadRow(expandedRows, "kid1");
    assert.equal(rKid1.level, 1);
    assert.equal(rKid1.isLastChild, false);
    assert.equal(rKid1.showModelLine, true);
    assert.equal(rKid1.status.kind, "running");

    const rKid2 = threadRow(expandedRows, "kid2");
    assert.equal(rKid2.level, 1);
    assert.equal(rKid2.isLastChild, true);
    assert.equal(rKid2.showModelLine, true);
    assert.equal(rKid2.status.kind, "approval");
    assert.equal(rKid2.status.badge, tr("sidebar.badgeApproval"));

    // Pinned child & parent-archived child keep showModelLine: true even at level 0.
    const rPinned = threadRow(expandedRows, "pinnedChild");
    assert.equal(rPinned.level, 0);
    assert.equal(rPinned.showModelLine, true);
    const rOrphan = threadRow(expandedRows, "orphanChild");
    assert.equal(rOrphan.level, 0);
    assert.equal(rOrphan.parentArchived, true);
    assert.equal(rOrphan.showModelLine, true);
  });

  test("R1-2: pinned delegation A on active outerTaskId chain bubbles child B's blocker to parent P, while independent or generation-mismatched tasks stop at A", () => {
    const p = thread("p");
    const a = child("a", p, { pinnedAt: 5 });
    const b = child("b", a);
    const taskA = taskOf(a, "running", "task-a", { generation: 2 });
    const taskB = taskOf(b, "running", "task-b", { outerTaskId: "task-a", outerGeneration: 2 });

    const running = [{ threadId: "b", taskId: taskB.id, generation: 1 }];
    // Valid active outerTaskId chain with matching generation -> P surfaces B's blocker (not stuck on waiting).
    const sActive = state([p, a, b], [], running, [taskA, taskB], [request("b", "tool_approval")]);
    const rP = threadRow(buildSidebar(sActive, none), "p");
    assert.equal(rP.status.kind, "approval");
    assert.equal(rP.status.badge, tr("sidebar.badgeDelegationApproval"));

    // Elicitation on B in the same valid active chain -> P surfaces delegation input badge.
    const sInput = state([p, a, b], [], running, [taskA, taskB], [request("b", "elicitation")]);
    const rPInput = threadRow(buildSidebar(sInput, none), "p");
    assert.equal(rPInput.status.kind, "input");
    assert.equal(rPInput.status.badge, tr("sidebar.badgeDelegationInput"));

    // Mismatched outerGeneration -> stops at A; P stays waiting on task-a without inheriting stale B's blocker.
    const taskBStale = taskOf(b, "running", "task-b", { outerTaskId: "task-a", outerGeneration: 1 });
    const sStale = state([p, a, b], [], running, [taskA, taskBStale], [request("b", "tool_approval")]);
    assert.equal(threadRow(buildSidebar(sStale, none), "p").status.kind, "waiting");

    // Independent task (outerTaskId: null) -> stops at A; P stays waiting (if taskA running) or idle (if taskA done).
    const taskBIndep = taskOf(b, "running", "task-b", { outerTaskId: null, outerGeneration: null });
    const sIndep = state(
      [p, a, b],
      [],
      running,
      [taskOf(a, "completed", "task-a"), taskBIndep],
      [request("b", "tool_approval")],
    );
    assert.equal(threadRow(buildSidebar(sIndep, none), "p").status.kind, "idle");
    assert.equal(threadRow(buildSidebar(sIndep, none), "a").status.kind, "approval");
  });

  test("R1-3: pre-start failed delegation (child thread never created) surfaces unread failure on requester, while archived or deleted child stays filtered", () => {
    const p = thread("p");
    const preStartFailed = {
      id: "task-pre",
      requesterThreadId: "p",
      childThreadId: "never-created",
      status: "failed",
      generation: 1,
      number: 4,
      startedAt: null,
      workMs: 0,
      scopeCheck: null,
      resultTurnId: null,
      outerTaskId: null,
      outerGeneration: null,
      createdAt: 10,
      updatedAt: 500,
      completedAt: 500,
    } as Task;

    // 1. Pre-start failure (never created child) -> requester shows failed (`委派 #4 失败`) and running shows red dot.
    const sIdle = state([p], [], [], [preStartFailed]);
    const rIdle = threadRow(buildSidebar(sIdle, { ...none, seenSince: 100 }), "p");
    assert.equal(rIdle.status.kind, "failed");
    assert.deepEqual(rIdle.status.failedSource, { kind: "delegation", taskNumber: 4, count: 1 });

    const sRunning = state([p], [], ["p"], [preStartFailed]);
    const rRunning = threadRow(buildSidebar(sRunning, { ...none, seenSince: 100 }), "p");
    assert.equal(rRunning.status.kind, "running");
    assert.equal(rRunning.status.runningFailedCount, 1);

    // 2. Once marked seen in `seenFailures`, clears cleanly.
    const rSeen = threadRow(
      buildSidebar(sIdle, { ...none, seenSince: 100, seenFailures: new Set([failureKey(preStartFailed)]) }),
      "p",
    );
    assert.equal(rSeen.status.kind, "idle");

    // 3. Deleted child (was started before deletion) stays filtered; archived child stays filtered.
    const deletedChildTask = { ...preStartFailed, id: "task-del", startedAt: 200 } as Task;
    assert.equal(
      threadRow(buildSidebar(state([p], [], [], [deletedChildTask]), { ...none, seenSince: 100 }), "p").status.kind,
      "idle",
    );

    const archivedKid = child("archivedKid", p, { archivedAt: 600 });
    const archivedTask = taskOf(archivedKid, "failed", "task-arch", {
      startedAt: 200,
      completedAt: 500,
      updatedAt: 500,
    });
    assert.equal(
      threadRow(buildSidebar(state([p, archivedKid], [], [], [archivedTask]), { ...none, seenSince: 100 }), "p").status
        .kind,
      "idle",
    );
  });

  test("collapsed running child summary treats promoted delegation/discussion and user children uniformly without faking parent running", () => {
    const pPromotedFollowUp = thread("pPromotedFollowUp");
    const promotedDel = child("promotedDel", pPromotedFollowUp, {
      origin: "delegation",
      promotedAt: 10,
      createdAt: 2,
    });
    const promotedDisc = child("promotedDisc", pPromotedFollowUp, {
      origin: "discussion",
      promotedAt: 11,
      createdAt: 3,
    });
    const userKid = child("userKid", pPromotedFollowUp, { origin: "user", createdAt: 4 });

    // 1. Follow-up runs in promoted delegation/discussion + manual user child while parent is idle:
    //    parent stays idle on line 1 (never fakes running/waiting), while childSummary.running counts all three.
    const sFollowUp = state(
      [pPromotedFollowUp, promotedDel, promotedDisc, userKid],
      [],
      ["promotedDel", "promotedDisc", "userKid"],
      [taskOf(promotedDel, "completed", "t-done")],
    );
    const collapsedFollowUp = threadRow(buildSidebar(sFollowUp, none), "pPromotedFollowUp");
    assert.equal(collapsedFollowUp.expanded, false);
    assert.equal(collapsedFollowUp.status.kind, "idle");
    assert.deepEqual(collapsedFollowUp.childSummary, { running: 3, failed: 0, unread: 0 });

    // 2. Promoted delegation(s) running active delegated task(s) while collapsed:
    //    line 1 deduplicates `waiting` once every waiting root task is covered by a running visible child on line 2
    //    whose active turn matches the task id and generation; expanding restores `waiting` on the parent.
    const pWaiting = thread("pWaiting");
    const activePromoted = child("activePromoted", pWaiting, { origin: "delegation", promotedAt: 10, createdAt: 2 });
    const activePromotedTask = taskOf(activePromoted, "running", "task-activePromoted");
    const sWaiting = state(
      [pWaiting, activePromoted],
      [],
      [{ threadId: "activePromoted", taskId: activePromotedTask.id, generation: activePromotedTask.generation }],
      [activePromotedTask],
    );
    assert.equal(isThreadWaiting(sWaiting, "pWaiting"), true);
    const collapsedWaiting = threadRow(buildSidebar(sWaiting, none), "pWaiting");
    assert.equal(collapsedWaiting.expanded, false);
    assert.equal(collapsedWaiting.status.kind, "idle");
    assert.equal(collapsedWaiting.childSummary.running, 1);

    const expandedWaiting = buildSidebar(sWaiting, { ...none, expandedThreads: new Set(["pWaiting"]) });
    assert.equal(threadRow(expandedWaiting, "pWaiting").status.kind, "waiting");
    assert.equal(threadRow(expandedWaiting, "pWaiting").status.waitingCount, 1);
    assert.equal(threadRow(expandedWaiting, "activePromoted").status.kind, "running");

    // Two promoted running delegations under the same collapsed parent: both covered -> line 1 idle, line 2 running=2.
    const activePromoted2 = child("activePromoted2", pWaiting, { origin: "delegation", promotedAt: 11, createdAt: 3 });
    const tRun1 = taskOf(activePromoted, "running", "t-run-1");
    const tRun2 = taskOf(activePromoted2, "running", "t-run-2");
    const sWaitingTwo = state(
      [pWaiting, activePromoted, activePromoted2],
      [],
      [
        { threadId: "activePromoted", taskId: tRun1.id, generation: tRun1.generation },
        { threadId: "activePromoted2", taskId: tRun2.id, generation: tRun2.generation },
      ],
      [tRun1, tRun2],
    );
    assert.equal(isThreadWaiting(sWaitingTwo, "pWaiting"), true);
    const collapsedWaitingTwo = threadRow(buildSidebar(sWaitingTwo, none), "pWaiting");
    assert.equal(collapsedWaitingTwo.status.kind, "idle");
    assert.equal(collapsedWaitingTwo.childSummary.running, 2);

    // 2b. Mixed ownership while collapsed: 1 hidden delegation + 1 promoted running child -> line 1 keeps waiting (count=1), line 2 running=1.
    const hiddenDel = child("hiddenDel", pWaiting, { origin: "delegation", createdAt: 4 });
    const tProm = taskOf(activePromoted, "running", "t-prom");
    const tHid = taskOf(hiddenDel, "running", "t-hid");
    const sMixedWaiting = state(
      [pWaiting, activePromoted, hiddenDel],
      [],
      [
        { threadId: "activePromoted", taskId: tProm.id, generation: tProm.generation },
        { threadId: "hiddenDel", taskId: tHid.id, generation: tHid.generation },
      ],
      [tProm, tHid],
    );
    assert.equal(isThreadWaiting(sMixedWaiting, "pWaiting"), true);
    const collapsedMixedWaiting = threadRow(buildSidebar(sMixedWaiting, none), "pWaiting");
    assert.equal(collapsedMixedWaiting.status.kind, "waiting");
    assert.equal(collapsedMixedWaiting.status.waitingCount, 1);
    assert.equal(collapsedMixedWaiting.childSummary.running, 1);

    // 2c. Promoted child is itself `waiting` on a nested hidden grandchild (not running itself) -> not covered, line 1 keeps waiting.
    const nestedGrand = child("nestedGrand", activePromoted, { origin: "delegation", createdAt: 5 });
    const outerTask = taskOf(activePromoted, "running", "t-outer");
    const innerTask = taskOf(nestedGrand, "running", "t-inner", { outerTaskId: "t-outer" });
    const sNestedWaiting = state(
      [pWaiting, activePromoted, nestedGrand],
      [],
      [{ threadId: "nestedGrand", taskId: innerTask.id, generation: innerTask.generation }],
      [outerTask, innerTask],
    );
    assert.equal(isThreadWaiting(sNestedWaiting, "pWaiting"), true);
    const collapsedNested = threadRow(buildSidebar(sNestedWaiting, none), "pWaiting");
    assert.equal(collapsedNested.status.kind, "waiting");
    assert.equal(collapsedNested.status.waitingCount, 1);
    assert.equal(collapsedNested.childSummary.running, 0);

    // 2d. Pinned running delegation moves out of parent's `kids` -> not covered by parent's line 2, line 1 keeps waiting.
    const pinnedDel = child("pinnedDel", pWaiting, { origin: "delegation", pinnedAt: 20, createdAt: 2 });
    const idleSibling = child("idleSibling", pWaiting, { origin: "user", createdAt: 3 });
    const tPin = taskOf(pinnedDel, "running", "t-pin");
    const sPinnedWaiting = state(
      [pWaiting, pinnedDel, idleSibling],
      [],
      [{ threadId: "pinnedDel", taskId: tPin.id, generation: tPin.generation }],
      [tPin],
    );
    assert.equal(isThreadWaiting(sPinnedWaiting, "pWaiting"), true);
    const collapsedPinnedWaiting = threadRow(buildSidebar(sPinnedWaiting, none), "pWaiting");
    assert.equal(collapsedPinnedWaiting.status.kind, "waiting");
    assert.equal(collapsedPinnedWaiting.status.waitingCount, 1);
    assert.equal(collapsedPinnedWaiting.childSummary.running, 0);

    // 2e. Covered waiting falls back to `completed` when parent has unread completion, or stays `waiting` when parent has pending auto queue.
    const collapsedCompletedFallback = threadRow(
      buildSidebar(sWaiting, { ...none, unreadCompleted: new Set(["pWaiting"]) }),
      "pWaiting",
    );
    assert.equal(collapsedCompletedFallback.status.kind, "completed");
    assert.equal(collapsedCompletedFallback.childSummary.running, 1);

    const sWithAutoQueue = state(
      [pWaiting, activePromoted],
      [],
      [{ threadId: "activePromoted", taskId: activePromotedTask.id, generation: activePromotedTask.generation }],
      [activePromotedTask],
      [],
      [{ id: "q-sys-1", threadId: "pWaiting", origin: "system", pausedAt: null } as QueueEntry],
    );
    const collapsedAutoQueue = threadRow(buildSidebar(sWithAutoQueue, none), "pWaiting");
    assert.equal(collapsedAutoQueue.status.kind, "waiting");
    assert.equal(collapsedAutoQueue.status.waitingCount, 0);
    assert.equal(collapsedAutoQueue.childSummary.running, 1);

    // 2f. Active turn ownership guard (R2-1): user turn or stale generation turn in the promoted child must NOT cancel
    //     parent's collapsed `waiting` when a newer follow-up generation is queued behind it; only matching taskId+generation cancels it.
    const followupTask = taskOf(activePromoted, "running", "t-gen", { generation: 2, startedAt: null });
    const sUserTurnBehindFollowup = state(
      [pWaiting, activePromoted],
      [],
      [{ threadId: "activePromoted", taskId: null, generation: null }],
      [followupTask],
    );
    assert.equal(isThreadWaiting(sUserTurnBehindFollowup, "pWaiting"), true);
    const collapsedUserTurn = threadRow(buildSidebar(sUserTurnBehindFollowup, none), "pWaiting");
    assert.equal(collapsedUserTurn.status.kind, "waiting");
    assert.equal(collapsedUserTurn.status.waitingCount, 1);
    assert.equal(collapsedUserTurn.childSummary.running, 1);

    const sStaleGenTurn = state(
      [pWaiting, activePromoted],
      [],
      [{ threadId: "activePromoted", taskId: "t-gen", generation: 1 }],
      [followupTask],
    );
    assert.equal(isThreadWaiting(sStaleGenTurn, "pWaiting"), true);
    const collapsedStaleGen = threadRow(buildSidebar(sStaleGenTurn, none), "pWaiting");
    assert.equal(collapsedStaleGen.status.kind, "waiting");
    assert.equal(collapsedStaleGen.status.waitingCount, 1);
    assert.equal(collapsedStaleGen.childSummary.running, 1);

    const sCurrentGenTurn = state(
      [pWaiting, activePromoted],
      [],
      [{ threadId: "activePromoted", taskId: "t-gen", generation: 2 }],
      [followupTask],
    );
    assert.equal(isThreadWaiting(sCurrentGenTurn, "pWaiting"), true);
    const collapsedCurrentGen = threadRow(buildSidebar(sCurrentGenTurn, none), "pWaiting");
    assert.equal(collapsedCurrentGen.status.kind, "idle");
    assert.equal(collapsedCurrentGen.childSummary.running, 1);

    // 3. Expanded: parent keeps its own status and marks expanded=true so line 2 stays quiet while children render own running state.
    const expandedRows = buildSidebar(sFollowUp, { ...none, expandedThreads: new Set(["pPromotedFollowUp"]) });
    const expandedParent = threadRow(expandedRows, "pPromotedFollowUp");
    assert.equal(expandedParent.expanded, true);
    assert.equal(expandedParent.status.kind, "idle");
    assert.equal(threadRow(expandedRows, "promotedDel").status.kind, "running");
    assert.equal(threadRow(expandedRows, "promotedDisc").status.kind, "running");
    assert.equal(threadRow(expandedRows, "userKid").status.kind, "running");

    // 4. Collapsed parent with running + failed + unread children:
    //    - when parent itself is running, line 1 stays running and childSummary exposes both running and failed for line 2;
    //    - when parent is idle, failure floats to line 1 (`status.kind === "failed"`) while childSummary still exposes running.
    const pMixed = thread("pMixed");
    const mixRun = child("mixRun", pMixed, { origin: "delegation", promotedAt: 10, createdAt: 2 });
    const mixFail = child("mixFail", pMixed, { origin: "user", createdAt: 3 });
    const mixUnread = child("mixUnread", pMixed, { origin: "user", createdAt: 4 });
    const optsMixed: SidebarOptions = {
      ...none,
      unreadFailed: new Set(["mixFail"]),
      unreadCompleted: new Set(["mixUnread"]),
    };

    const sParentRunning = state([pMixed, mixRun, mixFail, mixUnread], [], ["pMixed", "mixRun"]);
    const rParentRunning = threadRow(buildSidebar(sParentRunning, optsMixed), "pMixed");
    assert.equal(rParentRunning.status.kind, "running");
    assert.deepEqual(rParentRunning.childSummary, { running: 1, failed: 1, unread: 1 });

    const sParentIdle = state([pMixed, mixRun, mixFail, mixUnread], [], ["mixRun"]);
    const rParentIdle = threadRow(buildSidebar(sParentIdle, optsMixed), "pMixed");
    assert.equal(rParentIdle.status.kind, "failed");
    assert.deepEqual(rParentIdle.childSummary, { running: 1, failed: 1, unread: 1 });
  });

  test("applies manual order for groups, projects, and per-container threads while keeping unlisted defaults", () => {
    const p1Old = thread("p1-old", { projectId: "p1", createdAt: 10 });
    const p1Child = child("p1-child", p1Old, { origin: "user", createdAt: 25 });
    const s = withGroups(
      state(
        [
          thread("pin1", { projectId: "p1", pinnedAt: 100, createdAt: 100 }),
          thread("g1-old", { projectId: "p1", groupId: "g1", createdAt: 10 }),
          thread("g1-new", { projectId: "p1", groupId: "g1", createdAt: 20 }),
          p1Old,
          p1Child,
          thread("p1-mid", { projectId: "p1", createdAt: 20 }),
          thread("p1-fresh", { projectId: "p1", createdAt: 30 }),
          thread("loose-old", { createdAt: 5 }),
          thread("loose-new", { createdAt: 15 }),
        ],
        [project("p1", 1), project("p2", 2), project("p3-new", 3)],
      ),
      [group("g1", 1), group("g2", 2), group("g3-new", 3)],
    );

    const order = {
      groups: ["g2", "g1"],
      projects: ["p2", "p1"],
      threads: {
        [groupKey("g1")]: ["g1-old", "g1-new"],
        p1: ["p1-old", "p1-mid"],
        [NO_PROJECT_GROUP]: ["loose-old", "loose-new"],
      },
    };

    const rows = buildSidebar(s, {
      ...none,
      collapsedGroups: new Set(["p2"]),
      order,
    });
    assert.deepEqual(outline(rows), [
      "# pinned",
      "  pin1",
      "## g2",
      "  (empty group)",
      "## g1",
      "  g1-old [P1]",
      "  g1-new [P1]",
      "## g3-new",
      "  (empty group)",
      "# p2 (collapsed)",
      "# p1",
      "  p1-fresh",
      "  p1-old >",
      "  p1-mid",
      "# p3-new",
      "  (empty)",
      "# none",
      "  loose-old",
      "  loose-new",
    ]);

    const p1Header = rows.find((r) => r.kind === "projectHeader" && r.project.id === "p1");
    const g1Header = rows.find((r) => r.kind === "groupHeader" && r.group.id === "g1");
    assert.equal(p1Header?.kind === "projectHeader" ? p1Header.threadCount : -1, 3);
    assert.equal(g1Header?.kind === "groupHeader" ? g1Header.threadCount : -1, 2);

    // allOrderedProjectIds matches default and manual project ordering (including empty/hidden projects)
    assert.deepEqual(allOrderedProjectIds(s), ["p1", "p2", "p3-new"]);
    assert.deepEqual(allOrderedProjectIds(s, order), ["p2", "p1", "p3-new"]);

    // containerThreadIds returns complete ordered top-level ids respecting mode and excluding child threads
    assert.deepEqual(containerThreadIds(s, "p1", { mode: "grouped", order }), ["p1-fresh", "p1-old", "p1-mid"]);
    assert.deepEqual(containerThreadIds(s, groupKey("g1"), { mode: "grouped", order }), ["g1-old", "g1-new"]);
    assert.deepEqual(containerThreadIds(s, NO_PROJECT_GROUP, { mode: "grouped", order }), ["loose-old", "loose-new"]);
    // In byProject mode, g1's p1 threads return under p1 (unlisted -> newest first at top above manual p1 order), still excluding child threads
    assert.deepEqual(containerThreadIds(s, "p1", { mode: "byProject", order }), [
      "p1-fresh",
      "g1-new",
      "g1-old",
      "p1-old",
      "p1-mid",
    ]);
  });

  test("applySidebarOrderEvent promotes returning threads to top of manually ordered containers and keeps untouched containers sparse", () => {
    const p1 = project("p1", 1);
    const g1 = group("g1", 1);
    const g2 = group("g2", 2);

    // 1. Untouched container stays sparse and preserves native createdAt ordering on unarchive
    const untouchedState = state(
      [
        thread("a", { projectId: "p1", createdAt: 20 }),
        thread("b", { projectId: "p1", createdAt: 10 }),
        thread("c-old", { projectId: "p1", createdAt: 1 }),
      ],
      [p1],
    );
    const untouchedOrder = applySidebarOrderEvent(
      EMPTY_SIDEBAR_ORDER,
      makeOrderEvent("thread.unarchived", { threadId: "c-old", updatedAt: 500 }),
      untouchedState,
    );
    assert.equal(untouchedOrder, EMPTY_SIDEBAR_ORDER);
    assert.deepEqual(outline(buildSidebar(untouchedState, { ...none, order: untouchedOrder })), [
      "# p1",
      "  a",
      "  b",
      "  c-old",
    ]);

    // 2. Manually ordered container [b, a] + newer unlisted d: unpinning older c lands c at #1 ([c, d, b, a])
    const afterUnpinState = state(
      [
        thread("a", { projectId: "p1", createdAt: 20 }),
        thread("b", { projectId: "p1", createdAt: 10 }),
        thread("d-new", { projectId: "p1", createdAt: 50 }),
        thread("c-old", { projectId: "p1", createdAt: 1, pinnedAt: null }),
      ],
      [p1],
    );
    const manualOrder: SidebarOrder = { projects: [], groups: [], threads: { p1: ["b", "a"] } };
    const afterUnpin = applySidebarOrderEvent(
      manualOrder,
      makeOrderEvent("thread.pinSet", { threadId: "c-old", pinnedAt: null, updatedAt: 500 }),
      afterUnpinState,
    );
    assert.deepEqual(outline(buildSidebar(afterUnpinState, { ...none, order: afterUnpin })), [
      "# p1",
      "  c-old",
      "  d-new",
      "  b",
      "  a",
    ]);

    // 3. Unarchiving an older thread into manually ordered container also places it at #1 above newer unlisted threads
    const afterUnarchive = applySidebarOrderEvent(
      manualOrder,
      makeOrderEvent("thread.unarchived", { threadId: "c-old", updatedAt: 500 }),
      afterUnpinState,
    );
    assert.deepEqual(outline(buildSidebar(afterUnpinState, { ...none, order: afterUnarchive })), [
      "# p1",
      "  c-old",
      "  d-new",
      "  b",
      "  a",
    ]);

    // 4. Moving an older thread from g1 into manually ordered g2 places it at #1 in g2 and clears g1
    const afterMoveState = withGroups(
      state(
        [
          thread("g2-a", { projectId: "p1", groupId: "g2", createdAt: 20 }),
          thread("g2-b", { projectId: "p1", groupId: "g2", createdAt: 10 }),
          thread("g2-new", { projectId: "p1", groupId: "g2", createdAt: 50 }),
          thread("c-moved", { projectId: "p1", groupId: "g2", createdAt: 1 }),
          thread("g1-stay", { projectId: "p1", groupId: "g1", createdAt: 15 }),
        ],
        [p1],
      ),
      [g1, g2],
    );
    const groupedOrder: SidebarOrder = {
      projects: [],
      groups: ["g2", "g1"],
      threads: {
        [groupKey("g1")]: ["c-moved", "g1-stay"],
        [groupKey("g2")]: ["g2-b", "g2-a"],
      },
    };
    const afterMove = applySidebarOrderEvent(
      groupedOrder,
      makeOrderEvent("thread.groupChanged", { threadId: "c-moved", groupId: "g2" }),
      afterMoveState,
    );
    assert.deepEqual(afterMove.threads[groupKey("g1")], ["g1-stay"]);
    assert.deepEqual(outline(buildSidebar(afterMoveState, { ...none, order: afterMove })), [
      "## g2",
      "  c-moved [P1]",
      "  g2-new [P1]",
      "  g2-b [P1]",
      "  g2-a [P1]",
      "## g1",
      "  g1-stay [P1]",
      "# p1",
      "  (empty)",
    ]);

    // 5. group.deleted removes group order cleanly without creating snapshots for untouched projects
    const afterGroupDelState = withGroups(
      state([thread("g1-stay", { projectId: "p1", groupId: null, createdAt: 15 })], [p1]),
      [g2],
    );
    const afterGroupDel = applySidebarOrderEvent(
      afterMove,
      makeOrderEvent("group.deleted", { groupId: "g1" }),
      afterGroupDelState,
    );
    assert.deepEqual(afterGroupDel.groups, ["g2"]);
    assert.equal(groupKey("g1") in afterGroupDel.threads, false);
    assert.equal("p1" in afterGroupDel.threads, false);
  });

  test("reconcileSidebarOrder prunes stale entities while preserving valid group orders across modes", () => {
    const parent = thread("t-parent", { projectId: "p1", createdAt: 20 });
    const kid = child("t-kid", parent, { createdAt: 21 });
    const s = withGroups(
      state(
        [
          parent,
          kid,
          thread("t-archived", { projectId: "p1", archivedAt: 100, createdAt: 10 }),
          thread("t-pinned", { projectId: "p1", pinnedAt: 100, createdAt: 15 }),
          thread("t-g1", { projectId: "p1", groupId: "g1", createdAt: 30 }),
          thread("t-loose", { projectId: null, createdAt: 5 }),
        ],
        [project("p1", 1)],
      ),
      [group("g1", 1)],
    );

    const staleOrder: SidebarOrder = {
      projects: ["p-gone", "p1"],
      groups: ["g-gone", "g1"],
      threads: {
        "p-gone": ["x"],
        [groupKey("g-gone")]: ["y"],
        p1: ["t-gone", "t-archived", "t-pinned", "t-kid", "t-loose", "t-parent"],
        [groupKey("g1")]: ["t-parent", "t-g1"],
        [NO_PROJECT_GROUP]: ["t-parent", "t-loose"],
      },
    };

    const reconciled = reconcileSidebarOrder(staleOrder, s);
    assert.deepEqual(reconciled, {
      projects: ["p1"],
      groups: ["g1"],
      threads: {
        p1: ["t-parent"],
        [groupKey("g1")]: ["t-g1"],
        [NO_PROJECT_GROUP]: ["t-loose"],
      },
    });
    // Re-running on clean order returns exact same reference
    assert.equal(reconcileSidebarOrder(reconciled, s), reconciled);
  });

  describe("hidden empty projects", () => {
    test("buildSidebar hides empty projects (expanded or collapsed) and never hides non-empty projects", () => {
      const s = withGroups(
        state(
          [
            thread("t-a", { projectId: "a", createdAt: 10 }),
            thread("t-grouped", { projectId: "c", groupId: "g1", createdAt: 20 }),
          ],
          [project("a", 1), project("b", 2), project("c", 3), project("d", 4)],
        ),
        [group("g1", 1)],
      );
      const hidden = new Set(["a", "b", "c", "d"]);

      // Pure render invariant: non-empty "a" is NEVER hidden; empty "b" (expanded) & "d" (collapsed) are hidden;
      // "c" has its only thread in g1 so it is empty under projects in grouped mode and hidden.
      const groupedRows = buildSidebar(s, {
        ...none,
        mode: "grouped",
        collapsedGroups: new Set(["d"]),
        hiddenProjects: hidden,
      });
      assert.deepEqual(outline(groupedRows), ["## g1", "  t-grouped [C]", "# a", "  t-a"]);

      // Pure render in byProject mode never hides "c" even if callers pass a stale hidden set.
      const byProjectRows = buildSidebar(s, {
        ...none,
        mode: "byProject",
        collapsedGroups: new Set(["d"]),
        hiddenProjects: hidden,
      });
      assert.deepEqual(outline(byProjectRows), ["# a", "  t-a", "# c", "  t-grouped"]);
      assert.equal(hidden.has("c"), true);
    });

    test("M1: switching grouped -> byProject -> grouped clears hidden state once a grouped project becomes visible", () => {
      const pA = project("a", 1);
      const pB = project("b", 2);
      const pEmpty = project("empty", 3);
      const g1 = group("g1", 1);
      const s = withGroups(state([thread("t-b", { projectId: "b", groupId: "g1", createdAt: 10 })], [pA, pB, pEmpty]), [
        g1,
      ]);

      // In grouped mode, b (thread lives in g1) and empty can both be hidden.
      const hidden = new Set(["b", "empty"]);
      assert.equal(reconcileHiddenProjects(hidden, s, "grouped"), hidden);
      assert.deepEqual(outline(buildSidebar(s, { ...none, mode: "grouped", hiddenProjects: hidden })), [
        "## g1",
        "  t-b [B]",
        "# a",
        "  (empty)",
      ]);

      // Switching to byProject reconciles against the new mode -> b is surfaced and cleared from hiddenProjects; empty stays hidden.
      const afterByProject = reconcileHiddenProjects(hidden, s, "byProject");
      assert.deepEqual([...afterByProject], ["empty"]);
      assert.deepEqual(outline(buildSidebar(s, { ...none, mode: "byProject", hiddenProjects: afterByProject })), [
        "# a",
        "  (empty)",
        "# b",
        "  t-b",
      ]);

      // Switching right back to grouped (with no intervening events on project a or anywhere else) keeps b visible.
      const backToGrouped = reconcileHiddenProjects(afterByProject, s, "grouped");
      assert.equal(backToGrouped, afterByProject);
      assert.deepEqual(outline(buildSidebar(s, { ...none, mode: "grouped", hiddenProjects: backToGrouped })), [
        "## g1",
        "  t-b [B]",
        "# a",
        "  (empty)",
        "# b",
        "  (empty)",
      ]);
    });

    test("M2: batch archiving parent and cross-project child together keeps hidden project hidden, while archiving parent alone unhides it", () => {
      const pA = project("a", 1);
      const pB = project("b", 2);
      const parentA = thread("parent-a", { projectId: "a", createdAt: 1 });
      const childB = child("child-b", parentA, { projectId: "b", origin: "user", createdAt: 2 });
      const base = state([parentA, childB], [pA, pB]);
      const hiddenB = new Set(["b"]);

      // Baseline: childB hangs under parentA in project A, so B is empty and stays hidden.
      assert.equal(reconcileHiddenProjects(hiddenB, base, "grouped"), hiddenB);

      // Control 1 (archive parent only): single thread.archived orphans childB into B -> reconciling unhides B.
      const afterParentOnly = applyEvent(
        base,
        makeOrderEvent("thread.archived", { threadId: "parent-a", archivedAt: 50, archivedWith: null }),
      );
      const hiddenAfterParentOnly = reconcileHiddenProjects(hiddenB, afterParentOnly, "grouped");
      assert.equal(hiddenAfterParentOnly.has("b"), false);

      // Control 2 (archive parent + cross-project child in one batch): after both events apply, reconciling keeps B hidden.
      const afterBatch = applyEvent(
        afterParentOnly,
        makeOrderEvent("thread.archived", { threadId: "child-b", archivedAt: 50, archivedWith: "parent-a" }),
      );
      const hiddenAfterBatch = reconcileHiddenProjects(hiddenB, afterBatch, "grouped");
      assert.equal(hiddenAfterBatch, hiddenB);
      assert.equal(hiddenAfterBatch.has("b"), true);
    });

    test("reconcileHiddenProjects handles real protocol lifecycle events via applyEvent and ignores non-top-level or non-visible arrivals", () => {
      const pA = project("a", 1);
      const pB = project("b", 2);
      const g1 = group("g1", 1);

      // Empty hidden set short-circuits with exact same reference.
      const emptySet: ReadonlySet<string> = new Set();
      assert.equal(reconcileHiddenProjects(emptySet, state([], []), "grouped"), emptySet);

      // project.deleted drops only the deleted project.
      const hiddenAB = new Set(["a", "b"]);
      const afterProjDel = applyEvent(state([], [pA, pB]), makeOrderEvent("project.deleted", { projectId: "a" }));
      const prunedAB = reconcileHiddenProjects(hiddenAB, afterProjDel, "grouped");
      assert.deepEqual([...prunedAB], ["b"]);
      assert.equal(reconcileHiddenProjects(prunedAB, afterProjDel, "grouped"), prunedAB);

      // Side chat, unpromoted delegation under live parent, cross-project user child under live parent,
      // pinned thread, and grouped thread in B do NOT unhide B in grouped mode.
      const parentA = thread("parent-a", { projectId: "a", createdAt: 1 });
      const sideInB = thread("side-b", {
        projectId: "b",
        parentThreadId: "parent-a",
        rootThreadId: "parent-a",
        origin: "side",
        createdAt: 2,
      });
      const delInB = child("del-b", parentA, { projectId: "b", createdAt: 3 });
      const userChildInB = child("kid-b", parentA, { projectId: "b", origin: "user", createdAt: 4 });
      const pinnedInB = thread("pin-b", { projectId: "b", pinnedAt: 10, createdAt: 5 });
      const groupedInB = thread("grp-b", { projectId: "b", groupId: "g1", createdAt: 6 });

      const hiddenB = new Set(["b"]);
      let sStillEmptyB = withGroups(state([parentA], [pA, pB]), [g1]);
      for (const ev of [
        makeOrderEvent("thread.created", { thread: sideInB }),
        makeOrderEvent("thread.created", { thread: delInB }),
        makeOrderEvent("thread.created", { thread: userChildInB }),
        makeOrderEvent("thread.created", { thread: pinnedInB }),
        makeOrderEvent("thread.created", { thread: groupedInB }),
      ]) {
        sStillEmptyB = applyEvent(sStillEmptyB, ev);
        assert.equal(reconcileHiddenProjects(hiddenB, sStillEmptyB, "grouped"), hiddenB);
      }

      // 1. thread.created (normal top-level thread in B) -> unhides B.
      const normalB = thread("normal-b", { projectId: "b", createdAt: 10 });
      const afterCreate = applyEvent(sStillEmptyB, makeOrderEvent("thread.created", { thread: normalB }));
      assert.equal(reconcileHiddenProjects(hiddenB, afterCreate, "grouped").has("b"), false);

      // 2. thread.forked (valid protocol payload) -> unhides B.
      const forkedB = thread("forked-b", { projectId: "b", createdAt: 11 });
      const afterFork = applyEvent(
        sStillEmptyB,
        makeOrderEvent("thread.forked", {
          thread: forkedB,
          sourceThreadId: "parent-a",
          throughTurnOrdinal: 1,
          conversations: [],
        }),
      );
      assert.equal(reconcileHiddenProjects(hiddenB, afterFork, "grouped").has("b"), false);

      // 3. thread.unarchived -> unhides B.
      const archivedB = thread("arch-b", { projectId: "b", archivedAt: 5, createdAt: 4 });
      const sWithArchived = state([archivedB], [pB]);
      assert.equal(reconcileHiddenProjects(hiddenB, sWithArchived, "grouped"), hiddenB);
      const afterUnarchive = applyEvent(
        sWithArchived,
        makeOrderEvent("thread.unarchived", { threadId: "arch-b", updatedAt: 20 }),
      );
      assert.equal(reconcileHiddenProjects(hiddenB, afterUnarchive, "grouped").has("b"), false);

      // 4. thread.pinSet (unpin) -> unhides B.
      const afterUnpin = applyEvent(
        sStillEmptyB,
        makeOrderEvent("thread.pinSet", { threadId: "pin-b", pinnedAt: null, updatedAt: 20 }),
      );
      assert.equal(reconcileHiddenProjects(hiddenB, afterUnpin, "grouped").has("b"), false);

      // 5. thread.groupChanged (move out of group) -> unhides B.
      const afterUngroup = applyEvent(
        sStillEmptyB,
        makeOrderEvent("thread.groupChanged", { threadId: "grp-b", groupId: null }),
      );
      assert.equal(reconcileHiddenProjects(hiddenB, afterUngroup, "grouped").has("b"), false);

      // 6. group.deleted (returns grp-b to project B) -> unhides B.
      const afterGroupDelete = applyEvent(sStillEmptyB, makeOrderEvent("group.deleted", { groupId: "g1" }));
      assert.equal(reconcileHiddenProjects(hiddenB, afterGroupDelete, "grouped").has("b"), false);

      // 7. thread.deleted on parent-a orphans cross-project children into B -> unhides B.
      const afterParentDelete = applyEvent(sStillEmptyB, makeOrderEvent("thread.deleted", { threadId: "parent-a" }));
      assert.equal(reconcileHiddenProjects(hiddenB, afterParentDelete, "grouped").has("b"), false);
    });
  });
});

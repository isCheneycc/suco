import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CloseCode, DEFAULT_SETTINGS, type ViewSnapshot } from "@suco/protocol";
import { thread, workspace } from "../stores/testFixtures.ts";
import {
  backoffDelay,
  clearUnavailable,
  DeviceCache,
  currentUpload,
  invalidateSession,
  LiveAssembler,
  OrchestrationFeed,
  type OrchestrationSink,
} from "./streams.ts";

function sink() {
  const log: string[] = [];
  let position = 0;
  let cursor: string | null = null;
  const s: OrchestrationSink & { log: string[] } = {
    log,
    cursor: () => cursor,
    position: () => position,
    subscribed() {},
    reset(snapshot, next) {
      position = snapshot.sequence;
      cursor = next;
      log.push(`reset@${next}:${snapshot.threads.map((t) => t.id).join(",")}`);
    },
    apply(events, next) {
      for (const event of events) {
        position = event.sequence;
        log.push(`${event.type}@${next}`);
      }
      cursor = next;
    },
    clear() {
      cursor = null;
      position = 0;
      log.length = 0;
    },
  };
  return s;
}

const event = (id: number, type = "thread.deleted") => ({
  eventId: `e${id}`,
  occurredAt: 1,
  commandId: null,
  type,
  payload: { threadId: "x" },
});
const frame = (prevCursor: string, nextCursor: string, ...events: unknown[]) => ({
  type: "eventBatch" as const,
  stream: "orchestration" as const,
  prevCursor,
  nextCursor,
  events,
});
const snapshot = (threads: string[] = []): ViewSnapshot => ({
  settings: DEFAULT_SETTINGS,
  fileConflicts: [],
  composerStashes: [],
  workspaces: [],
  projects: [],
  groups: [],
  threads: threads.map((id) => thread(id)),
  activeTurns: [],
  queue: [],
  pendingRequests: [],
  tasks: [],
});

describe("orchestration feed", () => {
  test("only an exact predecessor continues the view, including empty checkpoints and duplicate batches", () => {
    const s = sink();
    const feed = new OrchestrationFeed(s);
    feed.snapshot(snapshot(), "start", true);
    const first = frame("start", "b", event(12), event(99, "thread.future"));
    assert.equal(feed.batch(first), "applied");
    assert.equal(feed.batch(first), "duplicate");
    assert.equal(feed.batch(frame("b", "c")), "applied");
    assert.equal(feed.batch(first), "duplicate");
    assert.equal(feed.batch(frame("wrong", "d", event(123))), "gap");
    assert.equal(feed.batch(frame("c", "d", event(123), { type: "thread.deleted", payload: {} })), "malformed");
    assert.equal(s.cursor(), "c");
    assert.deepEqual(s.log, ["reset@start:", "thread.deleted@b", "unknown@b"]);
  });

  test("the view changes only after a complete snapshot, followed by held batches", () => {
    const s = sink();
    const feed = new OrchestrationFeed(s);
    feed.snapshot(snapshot(["old"]), "previous", true);
    assert.equal(feed.snapshot(snapshot(["a"]), "a", false), "buffered");
    assert.equal(feed.batch(frame("a", "b", event(11))), "buffered");
    assert.equal(s.cursor(), "previous");
    assert.equal(feed.snapshot(snapshot(["b"]), "a", true), "applied");
    assert.deepEqual(s.log, ["reset@previous:old", "reset@a:a,b", "thread.deleted@b"]);
    feed.snapshot(snapshot(), "x", false);
    assert.equal(feed.snapshot(snapshot(), "y", true), "gap");
    assert.equal(s.cursor(), "b");
  });

  test("each frame contributes groups and tasks in order", () => {
    const workspaces: string[] = [];
    const groups: string[] = [];
    const tasks: string[] = [];
    const feed = new OrchestrationFeed({
      ...sink(),
      reset(complete) {
        workspaces.push(...complete.workspaces.map((w) => w.id));
        groups.push(...complete.groups.map((g) => g.id));
        tasks.push(...complete.tasks.map((t) => t.id));
      },
    });
    for (const id of ["a", "b"])
      feed.snapshot(
        {
          ...snapshot(),
          workspaces: [{ ...workspace, id }],
          tasks: [{ id } as never],
          groups: [{ id, name: id, createdAt: 1, updatedAt: 1 }],
        },
        "x",
        id === "b",
      );
    assert.deepEqual(workspaces, ["a", "b"]);
    assert.deepEqual(groups, ["a", "b"]);
    assert.deepEqual(tasks, ["a", "b"]);
  });

  test("a held batch covered by the snapshot is already applied", () => {
    const s = sink();
    const feed = new OrchestrationFeed(s);
    feed.snapshot(snapshot(), "a", false);
    feed.batch(frame("before", "a", event(9)));
    feed.snapshot(snapshot(), "a", true);
    assert.deepEqual(s.log, ["reset@a:"]);
  });
});

test("a late upload from a replaced socket is rejected after body decoding", async () => {
  let socket = 1;
  let resolve!: (s: string) => void;
  const body = new Promise<string>((done) => {
    resolve = done;
  });
  const uploaded = currentUpload(
    () => body,
    () => socket === 1,
    () => new Error("stale connection"),
  );
  socket = 2;
  resolve("old attachment");
  await assert.rejects(uploaded, /stale connection/);
  assert.equal(
    await currentUpload(
      async () => "new attachment",
      () => socket === 2,
      () => new Error("stale"),
    ),
    "new attachment",
  );
});

test("renegotiating optional streams clears just disabled caches, revocation drops the whole view", () => {
  const orchestration = sink();
  new OrchestrationFeed(orchestration).snapshot(snapshot(["secret"]), "cursor", true);
  const cleared: string[] = [];
  const local = new DeviceCache();
  const valid = local.capture();
  const previews = new Map([
    ["image", "/image?token=revoked"],
    ["failure", "/image?token=revoked"],
    ["rollback", "private preview"],
    ["changes", "private changes"],
  ]);
  local.onClear(() => {
    previews.clear();
    cleared.push("local");
  });
  const baseClear = orchestration.clear.bind(orchestration);
  orchestration.clear = () => {
    cleared.push("orchestration");
    baseClear();
  };
  const caches = {
    local,
    orchestration,
    providers(value: unknown) {
      assert.equal(value, null);
      cleared.push("providers");
    },
    live: {
      reset(value: unknown) {
        assert.deepEqual(value, { sessions: [], items: [] });
        cleared.push("live");
      },
    },
  };
  clearUnavailable(caches, { orchestration: true, providers: false, live: true });
  assert.deepEqual(cleared, ["providers"]);
  clearUnavailable(caches, { orchestration: true, providers: true, live: false });
  assert.deepEqual(cleared, ["providers", "live"]);
  assert.equal(invalidateSession(1006, caches), false);
  assert.equal(orchestration.cursor(), "cursor");
  assert.equal(invalidateSession(CloseCode.sessionRevoked, caches), true);
  // Device/session revocation clears local + orchestration caches before resetting live sessions.
  assert.deepEqual(cleared, ["providers", "live", "providers", "local", "orchestration", "live"]);
  assert.equal(orchestration.cursor(), null);
  assert.equal(valid(), false);
  if (valid()) previews.set("image", "late response");
  assert.equal(previews.size, 0);
  assert.deepEqual(orchestration.log, []);
});

const session = (threadId: string) => ({ threadId }) as never;

describe("live assembler", () => {
  test("returns the whole state only with the final frame, then starts over", () => {
    const live = new LiveAssembler();
    assert.equal(live.frame([session("a")], [], false), null);
    assert.deepEqual(live.frame([session("b")], [], true), { sessions: [session("a"), session("b")], items: [] });
    assert.deepEqual(live.frame([], [], true), { sessions: [], items: [] });
  });
});

test("backoff doubles from 250 ms up to 5 s", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(backoffDelay), [250, 500, 1000, 2000, 4000, 5000, 5000]);
});

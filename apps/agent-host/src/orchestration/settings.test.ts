import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type Command,
  DEFAULT_KNOWN_PROVIDERS,
  DEFAULT_SETTINGS,
  FRESH_ENVIRONMENT_SETTINGS,
  failSafeSettings,
  SETTINGS_SCHEMA_VERSION,
  parseStoredSettings,
} from "@suco/protocol";
import { ViewAuthorizer } from "../api/view.ts";
import { delegatedMode } from "../harnesses/permissions.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  let clock = 1_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => clock });
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  return { orchestrator, read: orchestrator.readModel, run, tick: (ms: number) => (clock += ms) };
}

describe("settings", () => {
  test("defaults until changed; a patch changes only its fields and reaches the snapshot", () => {
    const h = setup();
    assert.deepEqual(h.read.settings(), DEFAULT_SETTINGS);
    h.run({ type: "settings.update", patch: { sendKey: "mod+enter", retention: "30" } });
    assert.deepEqual(h.read.settings(), { ...DEFAULT_SETTINGS, sendKey: "mod+enter", retention: "30" });
    assert.equal(h.read.snapshot().settings.sendKey, "mod+enter");
    const before = h.orchestrator.events.headSequence();
    h.run({ type: "settings.update", patch: { sendKey: "mod+enter" } });
    assert.equal(h.orchestrator.events.headSequence(), before, "no change, no event");
    h.run({ type: "settings.update", patch: { launchView: "last" } });
    assert.equal(h.read.settings().retention, "30", "fields left out of a patch stay");
    h.run({ type: "settings.update", patch: { providerPermissionModes: { claude: "plan" } } });
    h.run({ type: "settings.update", patch: { providerPermissionModes: { codex: "auto" } } });
    assert.deepEqual(h.read.settings().providerPermissionModes, { claude: "plan", codex: "auto" });

    assert.equal(h.read.settings().titleModel, null);
    h.run({ type: "settings.update", patch: { titleModel: "off" } });
    assert.equal(h.read.settings().titleModel, "off");
    const picked = { provider: "codex", model: "gpt-6-luna", effort: "low" as const, speed: null, ultracode: false };
    h.run({ type: "settings.update", patch: { titleModel: picked } });
    assert.deepEqual(h.read.settings().titleModel, picked);
    assert.deepEqual(h.read.snapshot().settings.titleModel, picked);
    h.run({ type: "settings.update", patch: { titleModel: null } });
    assert.equal(h.read.settings().titleModel, null);
  });

  test("legacy settings row with titleModel='auto' normalizes to null without resetting other settings", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(
      JSON.stringify({ ...DEFAULT_SETTINGS, sendKey: "mod+enter", titleModel: "auto" }),
    );
    const orchestrator = new Orchestrator(db, { now: () => 1_000 });
    const loaded = orchestrator.readModel.settings();
    assert.equal(loaded.titleModel, null);
    assert.equal(loaded.sendKey, "mod+enter");
  });

  test("a default project must exist", () => {
    const h = setup();
    assert.throws(
      () => h.run({ type: "settings.update", patch: { defaultProjectId: "nope" } }),
      (e: unknown) => e instanceof CommandRejected && e.code === "project_not_found",
    );
  });

  test("retention looks at the whole tree: a child used lately or pinned keeps its tree out of the archive", () => {
    const h = setup();
    h.run({ type: "settings.update", patch: { retention: "30" } });
    const child = (root: string) => {
      h.run({ type: "thread.create", threadId: root, projectId: null, title: "", ...THREAD_DEFAULTS });
      h.run({
        type: "task.delegate",
        taskId: `task-${root}`,
        threadId: root,
        childThreadId: `${root}-child`,
        title: "t",
        task: "work",
        summary: null,
        contextMode: "task_only",
        target: THREAD_DEFAULTS.model,
        permissionMode: THREAD_DEFAULTS.permissionMode,
        projectId: null,
        needsApproval: false,
      });
      finishTurns();
      return `${root}-child`;
    };
    /** Ends every running turn, and the wake-ups they start, until none runs. */
    const finishTurns = () => {
      for (let turn = h.read.activeTurns()[0]; turn; turn = h.read.activeTurns()[0]) {
        h.run({
          type: "turn.markCompleted",
          threadId: turn.threadId,
          turnId: turn.id,
          status: "completed",
          error: null,
          usage: null,
        });
      }
    };
    const idleChild = child("idle");
    const busyChild = child("busy");
    const pinnedChild = child("pinned");
    h.run({ type: "thread.setPinned", threadId: pinnedChild, pinned: true });
    h.tick(31 * DAY);
    // A turn in the child yesterday: its tree is not idle.
    h.run({ type: "thread.sendMessage", threadId: busyChild, messageId: "m-busy", text: "more" });
    finishTurns();
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("idle")?.archivedAt, null);
    assert.equal(h.read.thread(idleChild)?.archivedWith, "idle");
    for (const id of ["busy", busyChild, "pinned", pinnedChild]) assert.equal(h.read.thread(id)?.archivedAt, null, id);
    // Restoring the root brings back what was archived with it, in the same commit.
    h.run({ type: "thread.unarchive", threadId: "idle", withArchivedWith: true });
    assert.equal(h.read.thread("idle")?.archivedAt, null);
    assert.equal(h.read.thread(idleChild)?.archivedAt, null);
    // Restoring counts as activity: the next sweep leaves the tree alone until it is idle again.
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("idle")?.archivedAt, null);
    h.tick(31 * DAY);
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("idle")?.archivedAt, null);
  });

  test("retention counts from when the last turn ended, not when it began", () => {
    const h = setup();
    h.run({ type: "settings.update", patch: { retention: "30" } });
    h.run({ type: "thread.create", threadId: "long", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.sendMessage", threadId: "long", messageId: "m1", text: "work" });
    h.tick(2 * 60 * 60 * 1000);
    const turn = h.read.activeTurn("long")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "long",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.tick(30 * DAY - 60 * 60 * 1000);
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("long")?.archivedAt, null, "an hour short of 30 days after it ended");
    h.tick(2 * 60 * 60 * 1000);
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("long")?.archivedAt, null);
  });

  test("retention archives idle top-level conversations with their children; pinned ones stay", () => {
    const h = setup();
    for (const id of ["old", "pinned", "fresh"])
      h.run({ type: "thread.create", threadId: id, projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.setPinned", threadId: "pinned", pinned: true });
    h.tick(31 * DAY);
    h.run({ type: "thread.create", threadId: "new", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "threads.archiveIdle" });
    assert.equal(h.read.thread("old")?.archivedAt, null, "forever by default");
    h.run({ type: "settings.update", patch: { retention: "30" } });
    h.run({ type: "threads.archiveIdle" });
    assert.notEqual(h.read.thread("old")?.archivedAt, null);
    assert.notEqual(h.read.thread("fresh")?.archivedAt, null);
    assert.equal(h.read.thread("pinned")?.archivedAt, null);
    assert.equal(h.read.thread("new")?.archivedAt, null);
  });

  test("delegated models always ask: ask, or the requester's mode when stricter", () => {
    assert.equal(delegatedMode("full", { delegationPermission: "inherit" }), "full");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }), "ask");
    assert.equal(delegatedMode("plan", { delegationPermission: "ask" }), "plan");
    assert.equal(delegatedMode("ask", { delegationPermission: "inherit" }, "full"), "full");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }, "full"), "ask");
    assert.equal(delegatedMode("full", { delegationPermission: "ask" }, "plan"), "plan");
  });
});

describe("clear local data", () => {
  test("deletes every project and conversation and resets settings; refused while a turn runs", () => {
    const h = setup();
    h.run({ type: "project.create", projectId: "p", name: "P", path: "/tmp" });
    h.run({ type: "thread.create", threadId: "a", projectId: "p", title: "", ...THREAD_DEFAULTS });
    h.run({ type: "thread.create", threadId: "b", projectId: null, title: "", ...THREAD_DEFAULTS });
    h.run({ type: "settings.update", patch: { retention: "90" } });
    h.run({ type: "thread.sendMessage", threadId: "b", messageId: "m", text: "hi" });
    assert.throws(
      () =>
        h.run({
          type: "data.clear",
          environmentId: h.orchestrator.environmentId,
          expectedScope: h.orchestrator.clearScope(),
        }),
      (e: unknown) => e instanceof CommandRejected && e.code === "threads_running",
    );
    const turn = h.read.activeTurn("b")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "b",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.run({
      type: "data.clear",
      environmentId: h.orchestrator.environmentId,
      expectedScope: h.orchestrator.clearScope(),
    });
    assert.deepEqual([h.read.threads().length, h.read.projects().length], [0, 0]);
    assert.deepEqual(h.read.settings(), FRESH_ENVIRONMENT_SETTINGS);
  });
});

describe("A-02: Host settings field isolation, conservative fallbacks, and version/corruption protection", () => {
  test("invalid editor isolates to fallback while preserving valid settings, unknown fields, and untouched raw value across unrelated updates", () => {
    const db = openDatabase(":memory:");
    const initialRaw = {
      disabledProviders: ["codex"],
      defaultPermissionMode: "plan",
      retention: "90",
      onboarded: true,
      editor: "unsupported-editor",
      unknownExtra: { keep: 1 },
    };
    db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(JSON.stringify(initialRaw));
    const orchestrator = new Orchestrator(db, { now: () => 1_000 });
    const read = orchestrator.readModel;

    // 1. Field-level isolation: valid fields preserved, only invalid editor falls back to "system"
    const inspected = read.inspectSettings();
    assert.equal(inspected.status, "partial");
    assert.deepEqual(inspected.invalidFields, ["editor"]);
    assert.deepEqual(inspected.invalidProviderModes, []);
    const loaded = read.settings();
    assert.deepEqual(loaded.disabledProviders, ["codex"]);
    assert.equal(loaded.defaultPermissionMode, "plan");
    assert.equal(loaded.retention, "90");
    assert.equal(loaded.onboarded, true);
    assert.equal(loaded.editor, "system");

    // 2. Unrelated update (sendKey) writes schemaVersion=1 and preserves valid settings, unknownExtra, and raw editor
    const committed: unknown[] = [];
    orchestrator.onCommitted((events) => committed.push(...events));
    orchestrator.dispatch({
      commandId: "upd-sendkey",
      command: { type: "settings.update", patch: { sendKey: "mod+enter" } },
    });
    const storedAfterSendKey = JSON.parse(
      String((db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value),
    ) as Record<string, unknown>;
    assert.equal(storedAfterSendKey.schemaVersion, SETTINGS_SCHEMA_VERSION);
    assert.equal(storedAfterSendKey.sendKey, "mod+enter");
    assert.deepEqual(storedAfterSendKey.disabledProviders, ["codex"]);
    assert.equal(storedAfterSendKey.defaultPermissionMode, "plan");
    assert.equal(storedAfterSendKey.retention, "90");
    assert.equal(storedAfterSendKey.onboarded, true);
    assert.deepEqual(storedAfterSendKey.unknownExtra, { keep: 1 });
    assert.equal(storedAfterSendKey.editor, "unsupported-editor", "untouched invalid value stays intact on disk");

    // Event, readModel.settings(), and snapshot all agree; ViewAuthorizer strips internal patch on wire
    const settingsEvent = orchestrator.events.readAfter(0, 10).find((e) => e.type === "settings.changed");
    assert.ok(settingsEvent && settingsEvent.type === "settings.changed");
    assert.deepEqual(settingsEvent.payload.settings, read.settings());
    assert.deepEqual(read.snapshot().settings, read.settings());
    const auth = new ViewAuthorizer({
      environmentId: orchestrator.environmentId,
      sessionId: "s1",
      subjectId: "u1",
      deviceId: "d1",
      deviceName: "dev",
      scopes: ["read", "write", "admin"],
      authVersion: 1,
      createdAt: 1,
      expiresAt: 100000,
      lastSeenAt: 1,
      revokedAt: null,
    });
    const wired = auth.event(settingsEvent);
    assert.ok(wired && wired.type === "settings.changed");
    assert.equal("patch" in wired.payload, false, "wire event strips internal patch");

    // 3. Explicit repair to editor="system" emits event and repairs disk row even though effective value was already "system"
    const seqBeforeRepair = orchestrator.events.headSequence();
    orchestrator.dispatch({
      commandId: "repair-editor",
      command: { type: "settings.update", patch: { editor: "system" } },
    });
    assert.ok(orchestrator.events.headSequence() > seqBeforeRepair, "explicit repair emits settings.changed");
    const storedAfterRepair = JSON.parse(
      String((db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value),
    ) as Record<string, unknown>;
    assert.equal(storedAfterRepair.editor, "system");
    assert.deepEqual(storedAfterRepair.unknownExtra, { keep: 1 });
    assert.equal(read.inspectSettings().status, "ok");
  });

  test("security-sensitive invalid fields fail closed without widening permissions, retention, title generation, or enabled providers", () => {
    const known = ["claude", "codex", "antigravity", "custom-p"] as const;
    const db = openDatabase(":memory:");
    db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(
      JSON.stringify({
        defaultPermissionMode: "godmode",
        providerPermissionModes: { claude: "bogus", codex: "auto", "INVALID KEY": "full" },
        delegationPermission: "yolo",
        retention: "1",
        titleModel: "invalid-model",
        disabledProviders: ["extra-disabled", 42],
      }),
    );
    const orchestrator = new Orchestrator(db, { now: () => 1_000, knownProviders: known });
    const inspected = orchestrator.readModel.inspectSettings();
    assert.equal(inspected.status, "partial");
    assert.equal(inspected.settings.defaultPermissionMode, "plan");
    assert.deepEqual(inspected.settings.providerPermissionModes, { claude: "plan", codex: "auto" });
    assert.equal(inspected.settings.delegationPermission, "ask");
    assert.equal(inspected.settings.retention, "forever");
    assert.equal(inspected.settings.titleModel, "off");
    assert.deepEqual(inspected.settings.disabledProviders, [
      "extra-disabled",
      "claude",
      "codex",
      "antigravity",
      "custom-p",
    ]);
    assert.deepEqual(inspected.invalidProviderModes, ["claude"]);

    // Explicitly repairing claude to "plan" updates claude on disk while preserving invalid key and codex="auto"
    orchestrator.dispatch({
      commandId: "fix-claude-mode",
      command: { type: "settings.update", patch: { providerPermissionModes: { claude: "plan" } } },
    });
    const stored = JSON.parse(
      String((db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value),
    ) as { providerPermissionModes: Record<string, unknown> };
    assert.equal(stored.providerPermissionModes.claude, "plan");
    assert.equal(stored.providerPermissionModes.codex, "auto");
    assert.equal(stored.providerPermissionModes["INVALID KEY"], "full");

    // Non-plain-object providerPermissionModes and non-array disabledProviders fail closed for all known providers
    const nonObj = parseStoredSettings(
      JSON.stringify({ providerPermissionModes: "full", disabledProviders: "none" }),
      known,
    );
    assert.equal(nonObj.status, "partial");
    assert.deepEqual(nonObj.settings.providerPermissionModes, {
      claude: "plan",
      codex: "plan",
      antigravity: "plan",
      "custom-p": "plan",
    });
    assert.deepEqual(nonObj.settings.disabledProviders, [...known]);

    // Patching one provider when raw providerPermissionModes was non-object keeps conservative plan for other providers in DB & snapshot
    const db2 = openDatabase(":memory:");
    db2
      .prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)")
      .run(JSON.stringify({ providerPermissionModes: "full" }));
    const o2 = new Orchestrator(db2, { now: () => 1_000, knownProviders: known });
    o2.dispatch({
      commandId: "fix-nonobj",
      command: { type: "settings.update", patch: { providerPermissionModes: { claude: "ask" } } },
    });
    const ev = o2.events.readAfter(0, 10).find((e) => e.type === "settings.changed");
    assert.ok(ev && ev.type === "settings.changed");
    assert.deepEqual(o2.readModel.settings().providerPermissionModes, {
      claude: "ask",
      codex: "plan",
      antigravity: "plan",
      "custom-p": "plan",
    });
    assert.deepEqual(ev.payload.settings, o2.readModel.settings());
  });

  test("corrupt rows and future schemaVersion expose fail-safe read settings, reject settings.update atomically without modifying DB, and allow data.clear reset", () => {
    const cases: Array<{
      label: string;
      raw: string;
      expectedStatus: "corrupt" | "unsupported_version";
      expectedCode: "settings_corrupt" | "settings_unsupported_version";
    }> = [
      { label: "broken JSON", raw: "{not-json", expectedStatus: "corrupt", expectedCode: "settings_corrupt" },
      { label: "array root", raw: "[]", expectedStatus: "corrupt", expectedCode: "settings_corrupt" },
      { label: "null root", raw: "null", expectedStatus: "corrupt", expectedCode: "settings_corrupt" },
      {
        label: "zero schemaVersion",
        raw: JSON.stringify({ schemaVersion: 0 }),
        expectedStatus: "corrupt",
        expectedCode: "settings_corrupt",
      },
      {
        label: "string schemaVersion",
        raw: JSON.stringify({ schemaVersion: "1" }),
        expectedStatus: "corrupt",
        expectedCode: "settings_corrupt",
      },
      {
        label: "fractional schemaVersion",
        raw: JSON.stringify({ schemaVersion: 1.5 }),
        expectedStatus: "corrupt",
        expectedCode: "settings_corrupt",
      },
      {
        label: "future schemaVersion 2",
        raw: JSON.stringify({ schemaVersion: 2, sendKey: "mod+enter" }),
        expectedStatus: "unsupported_version",
        expectedCode: "settings_unsupported_version",
      },
    ];

    for (const c of cases) {
      const db = openDatabase(":memory:");
      db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(c.raw);
      const orchestrator = new Orchestrator(db, { now: () => 1_000 });
      const read = orchestrator.readModel;

      const inspected = read.inspectSettings();
      assert.equal(inspected.status, c.expectedStatus, `${c.label}: inspectSettings reports ${c.expectedStatus}`);
      assert.deepEqual(
        read.settings(),
        failSafeSettings(DEFAULT_KNOWN_PROVIDERS),
        `${c.label}: read.settings() returns conservative fail-safe defaults`,
      );
      assert.deepEqual(read.snapshot().settings, failSafeSettings(DEFAULT_KNOWN_PROVIDERS));

      const seqBefore = orchestrator.events.headSequence();
      assert.throws(
        () =>
          orchestrator.dispatch({
            commandId: "try-update",
            command: { type: "settings.update", patch: { sendKey: "mod+enter" } },
          }),
        (err: unknown) => err instanceof CommandRejected && err.code === c.expectedCode,
        `${c.label}: settings.update throws CommandRejected(${c.expectedCode})`,
      );
      assert.equal(orchestrator.events.headSequence(), seqBefore, `${c.label}: rejected update writes no events`);
      assert.equal(
        (db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value,
        c.raw,
        `${c.label}: raw DB row remains byte-for-byte untouched`,
      );

      // Explicit data.clear still succeeds and restores the new environment defaults
      orchestrator.dispatch({
        commandId: "clear-all",
        command: {
          type: "data.clear",
          environmentId: orchestrator.environmentId,
          expectedScope: orchestrator.clearScope(),
        },
      });
      assert.equal(read.inspectSettings().status, "ok");
      assert.deepEqual(read.settings(), FRESH_ENVIRONMENT_SETTINGS);
      const resetStored = JSON.parse(
        String((db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value),
      ) as Record<string, unknown>;
      assert.equal(resetStored.schemaVersion, SETTINGS_SCHEMA_VERSION);
    }
  });

  test("legacy valid settings row without schemaVersion remains fully compatible", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(
      JSON.stringify({ ...DEFAULT_SETTINGS, retention: "30", onboarded: true }),
    );
    const orchestrator = new Orchestrator(db, { now: () => 1_000 });
    const inspected = orchestrator.readModel.inspectSettings();
    assert.equal(inspected.status, "ok");
    assert.equal(inspected.schemaVersion, null);
    assert.equal(inspected.settings.retention, "30");
    assert.equal(inspected.settings.onboarded, true);
  });

  test("effortOverrides merges by key, deletes on null without leaving tombstones, isolates bad entries, and survives restart", () => {
    const db = openDatabase(":memory:");
    const o1 = new Orchestrator(db, { now: () => 1_000 });
    o1.dispatch({
      commandId: "e1",
      command: { type: "settings.update", patch: { effortOverrides: { codex: "high" } } },
    });
    o1.dispatch({
      commandId: "e2",
      command: { type: "settings.update", patch: { effortOverrides: { "antigravity/gemini-4-neon": "xhigh" } } },
    });
    assert.deepEqual(o1.readModel.settings().effortOverrides, {
      codex: "high",
      "antigravity/gemini-4-neon": "xhigh",
    });

    // Null deletes the key cleanly with no `: null` tombstone left in the persisted JSON row.
    o1.dispatch({
      commandId: "e3",
      command: { type: "settings.update", patch: { effortOverrides: { codex: null } } },
    });
    assert.deepEqual(o1.readModel.settings().effortOverrides, {
      "antigravity/gemini-4-neon": "xhigh",
    });
    const stored = JSON.parse(
      String((db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string }).value),
    ) as { effortOverrides: Record<string, unknown> };
    assert.equal(Object.hasOwn(stored.effortOverrides, "codex"), false);
    assert.deepEqual(stored.effortOverrides, { "antigravity/gemini-4-neon": "xhigh" });

    // Restart recovery preserves effortOverrides.
    const o2 = new Orchestrator(db, { now: () => 2_000 });
    assert.deepEqual(o2.readModel.settings().effortOverrides, {
      "antigravity/gemini-4-neon": "xhigh",
    });

    // Corrupt entry inside effortOverrides is isolated without tightening permissions or disabling providers.
    db.prepare("UPDATE settings SET value = ? WHERE id = 1").run(
      JSON.stringify({
        schemaVersion: SETTINGS_SCHEMA_VERSION,
        defaultPermissionMode: "auto",
        disabledProviders: [],
        effortOverrides: {
          "antigravity/gemini-4-neon": "xhigh",
          "codex/bad": "not-an-effort",
        },
      }),
    );
    const o3 = new Orchestrator(db, { now: () => 3_000 });
    const inspected = o3.readModel.inspectSettings();
    assert.equal(inspected.status, "partial");
    assert.deepEqual(inspected.invalidFields, ["effortOverrides"]);
    assert.deepEqual(inspected.settings.effortOverrides, { "antigravity/gemini-4-neon": "xhigh" });
    assert.equal(inspected.settings.defaultPermissionMode, "auto");
    assert.deepEqual(inspected.settings.disabledProviders, []);
  });
});

test("one CLI preference migrates the old path and preserves unrecognized sibling settings", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const future = { mode: "future", metadata: { keep: true } };
  db.prepare("INSERT OR REPLACE INTO settings (id,value) VALUES (1,?)").run(
    JSON.stringify({ antigravityCliPath: "/custom/agy", providerRuntimes: { future } }),
  );
  const orchestrator = new Orchestrator(db);
  orchestrator.dispatch({
    commandId: "codex",
    command: { type: "settings.update", patch: { providerRuntimes: { codex: { mode: "managed" } } } },
  });
  const raw = orchestrator.readModel.inspectSettings();
  assert.equal(raw.status, "partial");
  assert.deepEqual(raw.raw.providerRuntimes, {
    future,
    codex: { mode: "managed" },
    antigravity: { mode: "custom", path: "/custom/agy" },
  });
  assert.equal(Object.hasOwn(raw.raw, "antigravityCliPath"), false);
});

test("existing settings row containing removed legacy UI toggle loads cleanly without loss or error", () => {
  const db = openDatabase(":memory:");
  try {
    for (const legacyValue of [false, true, "not-a-boolean"]) {
      db.prepare("INSERT OR REPLACE INTO settings (id, value) VALUES (1, ?)").run(
        JSON.stringify({
          schemaVersion: SETTINGS_SCHEMA_VERSION,
          sendKey: "mod+enter",
          defaultPermissionMode: "auto",
          disabledProviders: [],
          legacyUiToggle: legacyValue,
        }),
      );
      const orchestrator = new Orchestrator(db, { now: () => 1_000 });
      const inspected = orchestrator.readModel.inspectSettings();
      assert.equal(inspected.status, "ok");
      assert.deepEqual(inspected.invalidFields, []);
      assert.equal(inspected.settings.sendKey, "mod+enter");
      assert.equal(inspected.settings.defaultPermissionMode, "auto");
      assert.deepEqual(inspected.settings.disabledProviders, []);
      assert.equal(Object.hasOwn(orchestrator.readModel.settings(), "legacyUiToggle"), false);
      assert.equal(Object.hasOwn(orchestrator.readModel.snapshot().settings, "legacyUiToggle"), false);
    }

    // Subsequent unrelated settings.update succeeds cleanly and persists across restart.
    const o1 = new Orchestrator(db, { now: () => 2_000 });
    o1.dispatch({ commandId: "upd-retention", command: { type: "settings.update", patch: { retention: "30" } } });
    const o2 = new Orchestrator(db, { now: () => 3_000 });
    assert.equal(o2.readModel.inspectSettings().status, "ok");
    assert.equal(o2.readModel.settings().retention, "30");
    assert.equal(o2.readModel.settings().sendKey, "mod+enter");
  } finally {
    db.close();
  }
});

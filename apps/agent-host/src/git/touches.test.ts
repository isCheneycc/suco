import { captureHandler } from "../checkpoints/capture.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Command, Item } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { Checkpoints, endCheckpoint } from "../checkpoints/checkpoints.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import {
  insideFolder,
  TOOL_TOUCHES_EFFECT,
  toolTouchesHandler,
  touchesReactor,
  TURN_TOUCHES_EFFECT,
} from "./touches.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
});
const temp = () => {
  const dir = realpathSync(makeTempDir("suco-touch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
    cwd: dir,
    stdio: "ignore",
  });

function setup(root: string) {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db);
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "project.create", projectId: "p1", name: "app", path: root });
  run({ type: "thread.create", threadId: "a", projectId: "p1", title: "A", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "a", messageId: "m1", text: "go" });
  const turnId = orchestrator.readModel.activeTurn("a")!.id;
  return { orchestrator, run, turnId, read: orchestrator.readModel };
}

describe("file touches from tools and turns (PRD §4.9)", () => {
  test("a path inside the folder, made relative; `..`, the folder itself and links out of it are dropped", async () => {
    const root = temp();
    const outside = temp();
    write(root, { "src/a.ts": "a" });
    symlinkSync(outside, join(root, "out"));
    symlinkSync(join(outside, "x.txt"), join(root, "link.txt"));
    assert.equal(await insideFolder(root, join(root, "src/a.ts")), "src/a.ts");
    assert.equal(await insideFolder(root, "src/a.ts"), "src/a.ts");
    assert.equal(
      await insideFolder(root, "src/./gone/b.ts"),
      "src/gone/b.ts",
      "a deleted file's path is kept as written",
    );
    assert.equal(await insideFolder(root, "../elsewhere.ts"), null);
    assert.equal(await insideFolder(root, root), null);
    assert.equal(await insideFolder(root, "out/x.txt"), null, "a linked folder that leads elsewhere");
    assert.equal(await insideFolder(root, "link.txt"), null, "a link to a file elsewhere");
    assert.equal(await insideFolder(root, ""), null);
  });

  test("a completed edit tool's files are recorded for its turn; failed calls and placeholders are not", async () => {
    const root = temp();
    // Include both a root-level decoy matching the omission sentinel and a real nested file with the same basename.
    write(root, { "src/a.ts": "a", "b.md": "b", "… 3 more": "decoy", "src/… 1 more": "nested" });
    const h = setup(root);
    const record = (
      itemId: string,
      changes: { path: string; change: "modify" | "delete" | "add" }[],
      status = "completed",
    ) =>
      h.run({
        type: "item.record",
        threadId: "a",
        turnId: h.turnId,
        itemId,
        content: { kind: "tool_call", tool: { kind: "file_change", changes }, status: status as never, output: null },
      });
    record("i1", [
      { path: join(root, "src/a.ts"), change: "modify" },
      { path: "b.md", change: "modify" },
      { path: "deleted.ts", change: "delete" },
      { path: "… 3 more", change: "modify" },
      { path: "src/… 1 more", change: "modify" },
      { path: "/etc/hosts", change: "modify" },
    ]);
    const item = h.read.item("i1") as Item;
    const [effect] = touchesReactor({
      type: "item.recorded",
      payload: { item },
      sequence: 1,
      eventId: "e",
      occurredAt: 1,
      commandId: null,
    });
    assert.equal(effect?.kind, TOOL_TOUCHES_EFFECT);
    const commands = (await toolTouchesHandler(h.orchestrator)(effect!.payload, { effectId: 1, attempt: 1 })) ?? [];
    const touch = commands[0];
    assert.ok(touch?.type === "files.recordTouches" && touch.identities?.length === touch.paths.length);
    assert.deepEqual(commands, [
      {
        type: "files.recordTouches",
        identities: touch.identities,
        threadId: "a",
        turnId: h.turnId,
        source: "tool",
        paths: ["src/a.ts", "b.md", "deleted.ts", "src/… 1 more"],
        touchedAt: 1,
      },
    ]);
    record("i2", [{ path: "b.md", change: "modify" }], "failed");
    assert.deepEqual(await toolTouchesHandler(h.orchestrator)({ itemId: "i2" }, { effectId: 2, attempt: 1 }), []);
  });

  test("an ended turn records what changed from its checkpoint to its end, shell writes included; nothing after", async () => {
    const root = temp();
    git(root, "init", "-q");
    write(root, { "a.txt": "1", "keep.txt": "k" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    const checkpoints = new Checkpoints({
      supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}),
      log: () => {},
    });
    const h = setup(root);
    assert.equal(await checkpoints.save(root, h.turnId), true);
    write(root, { "a.txt": "2", "shell/new.txt": "made by a command" });
    assert.equal(await checkpoints.save(root, endCheckpoint(h.turnId)), true);
    // Written after the turn ended (another conversation, the next turn): never this turn's.
    write(root, { "later.txt": "after the end" });
    h.run({
      type: "turn.markCompleted",
      threadId: "a",
      turnId: h.turnId,
      status: "completed",
      error: null,
      usage: null,
    });
    const effect = touchesReactor(
      h.orchestrator.events.readAfter(0, 1000).find((e) => e.type === "turn.completed")!,
    )[0]!;
    assert.equal(effect.kind, TURN_TOUCHES_EFFECT);
    const handler = captureHandler(h.orchestrator, checkpoints, async () => {});
    const commands = (await handler(effect.payload, { effectId: 1, attempt: 1 })) ?? [];
    assert.equal(commands.length, 1);
    h.run(commands[0]!);
    const captured = h.read.turnCapture(h.turnId)!;
    assert.equal(captured.set.status, "incomplete");
    assert.deepEqual(
      captured.files.map((f) => [f.repoPath, f.attribution]),
      [
        ["a.txt", "unknown"],
        ["shell/new.txt", "unknown"],
      ],
    );
    assert.deepEqual(await handler(effect.payload, { effectId: 1, attempt: 2 }), []);
    const second = (await handler(effect.payload, { effectId: 2, attempt: 1 })) ?? [];
    h.run(second[0]!);
    assert.equal(h.read.turnCapture(h.turnId)?.set.captureVersion, 2);
    assert.equal(h.read.turn(h.turnId)?.generation, null);
  });
});

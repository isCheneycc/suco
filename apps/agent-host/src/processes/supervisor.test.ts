import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { openDatabase } from "../storage/db.ts";
import { leaderStartTime, parseProcessTable, ProcessSupervisor } from "./supervisor.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (condition: () => boolean, timeoutMs = 3000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const rows = (db: ReturnType<typeof openDatabase>) => db.prepare("SELECT pgid FROM processes").all().length;

/** A shell that starts a background `sleep` (a grandchild in the same group), prints its pid, then waits. */
const SHELL_WITH_GRANDCHILD = "sleep 60 & echo $!; wait";
const readGrandchildPid = (child: { stdout: NodeJS.ReadableStream | null }) =>
  new Promise<number>((resolve) => child.stdout!.once("data", (d) => resolve(Number(String(d).trim()))));

const detached = (command: string, args: string[]) =>
  spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] });

describe("process supervisor", () => {
  test("stop() kills the leader and the commands it started", async () => {
    const db = openDatabase(":memory:");
    const supervisor = new ProcessSupervisor(db, () => {});
    const managed = supervisor.spawn({ command: "/bin/sh", args: ["-c", SHELL_WITH_GRANDCHILD], label: "shell" });
    const grandchild = await readGrandchildPid(managed.child);
    assert.equal(rows(db), 1);

    await supervisor.stop(managed, 1000);

    await until(() => !alive(grandchild));
    assert.equal(alive(managed.pid), false);
    assert.equal(rows(db), 0);
    assert.equal(supervisor.runningCount, 0);
  });

  test("parseProcessTable() keeps the start time, spaces and all, and leaves rows without one at null", () => {
    assert.deepEqual(
      parseProcessTable("    1     0     1 Fri Nov 20 01:38:46 2026    \n  331     1   331\nbad line\n"),
      [
        { pid: 1, ppid: 0, pgid: 1, start: "Fri Nov 20 01:38:46 2026" },
        { pid: 331, ppid: 1, pgid: 331, start: null },
      ],
    );
  });

  test("treeGroups() records each leader's start time as leaderStartTime() reads it, from the same snapshot", async () => {
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    const managed = supervisor.spawn({
      command: "/bin/sh",
      args: ["-c", `perl -e 'setpgrp(0, 0); sleep 60' & echo $!; wait`],
      label: "shell",
    });
    const command = await readGrandchildPid(managed.child);
    let groups = await supervisor.treeGroups(managed);
    for (let i = 0; i < 50 && !groups.some((g) => g.pgid === command); i++) {
      await new Promise((r) => setTimeout(r, 20));
      groups = await supervisor.treeGroups(managed);
    }
    assert.deepEqual(
      groups.map((g) => [g.pgid, g.leaderStart]),
      [
        [managed.pid, leaderStartTime(managed.pid)],
        [command, leaderStartTime(command)],
      ],
    );
    assert.ok(groups.every((g) => g.leaderStart !== null));
    // Unread at spawn: read then, while it cannot have been reaped.
    assert.deepEqual(await supervisor.treeGroups({ ...managed, start: null }), groups);
    assert.equal(await supervisor.stopTree(managed, 1000), true);
  });

  test("stopTree() also kills commands the leader started in process groups of their own", async () => {
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    // The background command moves itself into a new group, as Claude's and Codex's command runners do.
    const managed = supervisor.spawn({
      command: "/bin/sh",
      args: ["-c", `perl -e 'setpgrp(0, 0); sleep 60' & echo $!; wait`],
      label: "shell",
    });
    const command = await readGrandchildPid(managed.child);
    let below = await supervisor.descendants(managed.pid);
    // perl runs setpgrp a moment after it starts.
    for (let i = 0; i < 50 && below[0]?.pgid !== command; i++) {
      await new Promise((r) => setTimeout(r, 20));
      below = await supervisor.descendants(managed.pid);
    }
    assert.deepEqual(
      below.map((p) => [p.pid, p.pgid]),
      [[command, command]],
      "its own group",
    );

    assert.equal(await supervisor.stopTree(managed, 1000), true);
    // Dead at once; gone from the process table once reaped.
    await until(() => !alive(command) && !alive(managed.pid));
  });

  test("a leader that ignores SIGTERM is killed after the grace period", async () => {
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    const managed = supervisor.spawn({
      command: "/bin/sh",
      args: ["-c", "trap '' TERM; echo ready; sleep 60 & wait"],
      label: "stubborn",
    });
    await new Promise((r) => managed.child.stdout!.once("data", r));
    const started = Date.now();
    await supervisor.stop(managed, 200);
    assert.ok(Date.now() - started >= 200);
    assert.equal(alive(managed.pid), false);
  });

  test("when the leader exits on its own, what it left in its group is killed", async () => {
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    // The shell exits right after printing; its background sleep would otherwise outlive it.
    const managed = supervisor.spawn({ command: "/bin/sh", args: ["-c", "sleep 60 & echo $!"], label: "leaver" });
    const grandchild = await readGrandchildPid(managed.child);
    await managed.exited;
    await until(() => !alive(grandchild));
  });

  test("reapOrphans kills only groups it can confirm as ours", async () => {
    const db = openDatabase(":memory:");
    const deadHost = 999_999;
    const insert = db.prepare(
      "INSERT INTO processes (pgid, host_pid, command, label, started_at, leader_start) VALUES (?, ?, ?, ?, 0, ?)",
    );

    // Ours: recorded by a dead Host, same leader (pid, executable, start time).
    const orphan = detached("/bin/sh", ["-c", SHELL_WITH_GRANDCHILD]);
    const orphanGrandchild = await readGrandchildPid(orphan);
    insert.run(orphan.pid!, deadHost, "/bin/sh", "orphan", leaderStartTime(orphan.pid!));
    // Still owned by a live Host (this test's parent process stands in for it).
    const owned = detached("/bin/sleep", ["60"]);
    insert.run(owned.pid!, process.ppid, "/bin/sleep", "owned", leaderStartTime(owned.pid!));
    // Pid reused by another program.
    const otherProgram = detached("/bin/sleep", ["60"]);
    insert.run(otherProgram.pid!, deadHost, "/usr/bin/codex", "other program", leaderStartTime(otherProgram.pid!));
    // Pid reused by the same program started later (same name, different start time).
    const sameName = detached("/bin/sleep", ["60"]);
    insert.run(sameName.pid!, deadHost, "/bin/sleep", "same name", "Mon Jan  1 00:00:00 2024");
    // Leader gone, group still alive: cannot be attributed, so it is left alone.
    const leaderless = detached("/bin/sh", ["-c", "sleep 60 & echo $!"]);
    const leaderlessChild = await readGrandchildPid(leaderless);
    await new Promise((r) => leaderless.once("exit", r));
    insert.run(leaderless.pid!, deadHost, "/bin/sh", "leaderless", "whatever");

    const logs: string[] = [];
    const supervisor = new ProcessSupervisor(db, (...parts) => logs.push(parts.join(" ")));
    assert.equal(supervisor.reapOrphans({ pid: orphan.pid!, label: "codex app-server" }), 0);
    assert.equal(supervisor.reapOrphans({ pid: owned.pid!, label: "orphan" }), 0);
    assert.ok(alive(orphan.pid!));
    const reaped = supervisor.reapOrphans();

    assert.equal(reaped, 1);
    await until(() => !alive(orphan.pid!) && !alive(orphanGrandchild));
    for (const p of [owned, otherProgram, sameName]) assert.ok(alive(p.pid!));
    assert.ok(alive(leaderlessChild));
    assert.ok(logs.some((l) => l.includes("not reaping leaderless")));
    // Unconfirmed groups that still exist keep their row: it may be the only trace of a process of ours.
    assert.deepEqual(
      db
        .prepare("SELECT label FROM processes ORDER BY label")
        .all()
        .map((r) => r.label),
      ["leaderless", "other program", "owned", "same name"],
    );
    for (const p of [owned, otherProgram, sameName]) p.kill("SIGKILL");
    process.kill(leaderlessChild, "SIGKILL");
  });

  test("a leader recorded under one time zone is still recognized by a Host running in another", async () => {
    const db = openDatabase(":memory:");
    const savedTz = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    const orphan = detached("/bin/sleep", ["60"]);
    await until(() => leaderStartTime(orphan.pid!) !== null);
    db.prepare(
      "INSERT INTO processes (pgid, host_pid, command, label, started_at, leader_start) VALUES (?, 999999, '/bin/sleep', 'tz', 0, ?)",
    ).run(orphan.pid!, leaderStartTime(orphan.pid!));
    process.env.TZ = "America/Los_Angeles";
    try {
      assert.equal(new ProcessSupervisor(db, () => {}).reapOrphans(), 1);
      await until(() => !alive(orphan.pid!));
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  test("a child that cannot be registered is killed instead of being left unmanaged", async () => {
    const db = openDatabase(":memory:");
    db.exec("DROP TABLE processes"); // stands in for a failing write (disk full, …)
    const supervisor = new ProcessSupervisor(db, () => {});
    const marker = `${60 + Math.random()}`; // a unique argument to find the child by
    assert.throws(
      () => supervisor.spawn({ command: "/bin/sleep", args: [marker], label: "unregistered" }),
      /no such table/,
    );
    const running = () => spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).stdout.trim();
    await until(() => running() === "");
    assert.equal(supervisor.runningCount, 0);
  });

  test("a command that cannot start throws instead of crashing the Host later", () => {
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    assert.throws(
      () => supervisor.spawn({ command: "/definitely/not/here", label: "missing" }),
      /failed to start missing/,
    );
  });
});

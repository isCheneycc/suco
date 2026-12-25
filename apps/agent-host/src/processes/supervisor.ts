import { type ChildProcess, execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { basename } from "node:path";
import type { Log } from "../log.ts";
import type { Database } from "../storage/db.ts";

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly label: string;
  /** Its start time as `leaderStartTime` gave it at spawn (not yet reapable, so surely its own); null if unread. */
  readonly start: string | null;
  /** Resolves once the child has exited; never rejects. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface SpawnRequest {
  command: string;
  args?: readonly string[];
  label: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: SpawnOptions["stdio"];
}

const DEFAULT_GRACE_MS = 3000;
/** How long SIGKILLed processes get to disappear (they cannot resist it, only be slow to be reaped). */
const KILL_WAIT_MS = 2000;

/** A process group as found, with its leader's start time, so a later signal can tell it from a reused id. */
export interface GroupRef {
  pgid: number;
  leaderStart: string | null;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** Start time as `leaderStartTime` gives it; null when the row has none. */
  start: string | null;
}

/** `kept` with the groups of `found` it does not have yet (by group id; the entry kept wins). */
export function mergeGroups(kept: readonly GroupRef[], found: readonly GroupRef[]): GroupRef[] {
  const known = new Set(kept.map((g) => g.pgid));
  return [...kept, ...found.filter((g) => !known.has(g.pgid))];
}

/** Rows of `ps -o pid=,ppid=,pgid=,lstart=` (the start time last, since it has spaces in it). */
export function parseProcessTable(text: string): ProcessInfo[] {
  const rows: ProcessInfo[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    const pid = Number(match?.[1]);
    if (match && pid) {
      rows.push({ pid, ppid: Number(match[2]), pgid: Number(match[3]), start: match[4]?.trim() || null });
    }
  }
  return rows;
}

/** The rows below `pid` (not `pid` itself), never one in the Host's own group. */
function rowsBelow(rows: readonly ProcessInfo[], pid: number): ProcessInfo[] {
  const found = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (!found.has(row.pid) && found.has(row.ppid)) {
        found.add(row.pid);
        grew = true;
      }
    }
  }
  found.delete(pid);
  // A child that joined the Host's group would take the Host down with it.
  const host = rows.find((r) => r.pid === process.pid)?.pgid;
  return rows.filter((r) => found.has(r.pid) && r.pgid > 1 && r.pgid !== host);
}

/** Fixed locale and zone for `ps` start times: the text is compared across Host runs, which may differ in both. */
const PS_ENV = { LC_ALL: "C", TZ: "UTC" };

/** Polls `done` until it holds or `ms` passed; resolves with whether it held. */
async function settles(done: () => Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Starts every Host child (harness CLIs, git, …) as the leader of its own process group, so stopping a task
 * also stops the commands it started (Codex's `turn/interrupt` leaves running commands alive), and records
 * the group in SQLite. NSH SIGKILLs the Host on app quit, which skips any cleanup, so groups left behind by a
 * dead Host are killed by the next Host on startup (`reapOrphans`).
 *
 * Limits:
 * - a grandchild that moves itself into a new process group escapes the group signal;
 * - after a Host crash, a group whose leader has also died cannot be attributed with certainty and is left
 * running (logged);
 * - commands a CLI runs in groups of their own (Claude's Bash tool, Codex's commands) need `stopTree`.
 */
export class ProcessSupervisor {
  readonly #db: Database;
  readonly #log: Log;
  readonly #running = new Map<number, ManagedProcess>();

  constructor(db: Database, log: Log) {
    this.#db = db;
    this.#log = log;
  }

  get runningCount(): number {
    return this.#running.size;
  }

  spawn(request: SpawnRequest): ManagedProcess {
    const child = spawn(request.command, request.args ?? [], {
      cwd: request.cwd,
      env: request.env,
      stdio: request.stdio ?? "pipe",
      detached: true, // new process group with pgid = pid
    });
    const pid = child.pid;
    if (pid === undefined) {
      // spawn reports ENOENT and friends asynchronously through 'error'; swallow that event (an unhandled
      // 'error' would crash the Host) and surface the failure synchronously instead.
      child.once("error", () => {});
      throw new Error(`failed to start ${request.label} (${request.command})`);
    }
    const start = leaderStartTime(pid);
    try {
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO processes (pgid, host_pid, command, label, started_at, leader_start)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(pid, process.pid, request.command, request.label, Date.now(), start);
    } catch (error) {
      // Unregistered, it could never be reaped after a crash: do not leave it running.
      child.once("error", () => {});
      signalGroup(pid, "SIGKILL");
      throw error;
    }
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => {
        this.#running.delete(pid);
        // Whatever the leader left in its group is orphaned work (commands outlive an interrupted turn).
        // The group id cannot be reused while the group exists, so signalling it here is safe.
        if (groupExists(pid)) {
          this.#log(`${request.label} (pid ${pid}) exited, killing what it left in its process group`);
          signalGroup(pid, "SIGKILL");
        }
        this.#forget(pid);
        resolve({ code, signal });
      });
      child.once("error", (error) => {
        this.#log(`${request.label} (pid ${pid}) error`, error);
      });
    });
    const managed: ManagedProcess = { child, pid, label: request.label, start, exited };
    this.#running.set(pid, managed);
    return managed;
  }

  /**
   * Runs a short command to completion (version checks, `command -v`) and collects its output, capped at
   * `maxOutputBytes` per stream. On timeout the whole group is stopped and `timedOut` is set.
   */
  async run(
    request: SpawnRequest & { timeoutMs: number; maxOutputBytes?: number; signal?: AbortSignal },
  ): Promise<RunResult> {
    request.signal?.throwIfAborted();
    const limit = request.maxOutputBytes ?? 1024 * 1024;
    const managed = this.spawn({ ...request, stdio: ["ignore", "pipe", "pipe"] });
    const collect = (stream: NodeJS.ReadableStream | null) => {
      let text = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        if (text.length < limit) text += chunk.slice(0, limit - text.length);
      });
      return () => text;
    };
    const stdout = collect(managed.child.stdout);
    const stderr = collect(managed.child.stderr);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.stop(managed, 500);
    }, request.timeoutMs);
    const abort = () => void this.stop(managed, 500);
    request.signal?.addEventListener("abort", abort, { once: true });
    try {
      const { code, signal } = await managed.exited;
      request.signal?.throwIfAborted();
      return { code, signal, stdout: stdout(), stderr: stderr(), timedOut };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
    }
  }

  /** SIGTERM to the whole group, SIGKILL after `graceMs` if the leader is still alive. */
  async stop(managed: ManagedProcess, graceMs = DEFAULT_GRACE_MS): Promise<void> {
    if (managed.child.exitCode !== null || managed.child.signalCode !== null) return; // swept on exit
    signalGroup(managed.pid, "SIGTERM");
    const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), graceMs).unref());
    if ((await Promise.race([managed.exited, timer])) === "timeout") {
      this.#log(`${managed.label} (pid ${managed.pid}) ignored SIGTERM, sending SIGKILL`);
      signalGroup(managed.pid, "SIGKILL");
    }
    await managed.exited;
  }

  /**
   * Stops `managed` together with every process group under it: commands a CLI ran in groups of their own
   * (Claude's Bash tool, Codex's commands), which a signal to the leader's group does not reach. Resolves with
   * whether all of them are gone.
   */
  async stopTree(managed: ManagedProcess, graceMs = DEFAULT_GRACE_MS): Promise<boolean> {
    return (await this.stopGroups(await this.treeGroups(managed), graceMs)).length === 0;
  }

  /**
   * The process groups of `managed` and everything under it, as of now: take this before anything can make the
   * leader exit, since what it leaves running is reparented and no longer found under it. A leader that has
   * already exited is left out (its pid may be reused; what was left in its group was killed on exit).
   */
  async treeGroups(managed: ManagedProcess): Promise<GroupRef[]> {
    if (managed.child.exitCode !== null || managed.child.signalCode !== null) return [];
    // Its start time, read while it cannot have been reaped (at spawn, or now: reaping only happens between
    // callbacks, so its pid is still its own), identifies it in the snapshot, taken after an await.
    const start = managed.start ?? leaderStartTime(managed.pid);
    if (start === null) throw new Error(`could not read the start time of ${managed.label} (pid ${managed.pid})`);
    // Groups and their leaders' start times from one snapshot: a leader looked up later may be a reused id.
    const rows = await this.#processTable();
    // Ours if it exits right after the snapshot too: what was under it is still ours to stop. Gone from the
    // snapshot, or the pid reused: what it left is reparented and no longer found, as when it had exited before.
    if (rows.find((r) => r.pid === managed.pid)?.start !== start) return [];
    const pgids = new Set([managed.pid]);
    for (const p of rowsBelow(rows, managed.pid)) pgids.add(p.pgid);
    // A group whose leader is not in the snapshot cannot be attributed: null, never signalled.
    return [...pgids].map((pgid) => ({ pgid, leaderStart: rows.find((r) => r.pid === pgid)?.start ?? null }));
  }

  /** Every process below `pid` (not `pid` itself), from one `ps` snapshot. */
  async descendants(pid: number): Promise<ProcessInfo[]> {
    return rowsBelow(await this.#processTable(), pid);
  }

  async #processTable(): Promise<ProcessInfo[]> {
    const result = await this.run({
      command: "ps",
      args: ["-A", "-o", "pid=,ppid=,pgid=,lstart="],
      label: "ps",
      timeoutMs: 5000,
      env: { ...process.env, ...PS_ENV },
    });
    if (result.code !== 0) throw new Error(`ps failed (${result.code ?? result.signal}): ${result.stderr.trim()}`);
    return parseProcessTable(result.stdout);
  }

  /**
   * SIGTERM to each group, SIGKILL after `graceMs` to those still alive; resolves with the groups still
   * running (none: all gone), for another attempt. Only a group whose leader is still the process recorded is
   * signalled: a group id is reused once the group is gone. One that cannot be confirmed so (its leader died,
   * members remain) or that the Host may not signal (a member of another user) counts as still running.
   */
  async stopGroups(groups: readonly GroupRef[], graceMs = DEFAULT_GRACE_MS): Promise<GroupRef[]> {
    const signal = async (sig: NodeJS.Signals) => {
      for (const group of await this.#stillRunning(groups)) {
        if (group.leaderStart !== null && leaderStartTime(group.pgid) === group.leaderStart)
          signalGroup(group.pgid, sig);
        else this.#log(`process group ${group.pgid}: its leader is not the recorded one, not signalling it`);
      }
    };
    await signal("SIGTERM");
    if (await settles(async () => (await this.#stillRunning(groups)).length === 0, graceMs)) return [];
    this.#log(
      `process groups ${(await this.#stillRunning(groups)).map((g) => g.pgid).join(", ")} ignored SIGTERM, sending SIGKILL`,
    );
    await signal("SIGKILL");
    await settles(async () => (await this.#stillRunning(groups)).length === 0, KILL_WAIT_MS);
    return this.#stillRunning(groups);
  }

  /**
   * The groups that still have a member that is not a zombie. macOS answers EPERM both for a group of zombies (a
   * leader that exited before it was reaped) and for one with a member of another user: `ps` tells them apart.
   */
  async #stillRunning(groups: readonly GroupRef[]): Promise<GroupRef[]> {
    const denied: GroupRef[] = [];
    const running: GroupRef[] = [];
    for (const group of groups) {
      const probe = signalGroup(group.pgid, 0);
      if (probe === "sent") running.push(group);
      else if (probe === "denied") denied.push(group);
    }
    if (denied.length === 0) return running;
    const result = await this.run({ command: "ps", args: ["-A", "-o", "pgid=,stat="], label: "ps", timeoutMs: 5000 });
    if (result.code !== 0) return [...running, ...denied]; // cannot tell: not gone
    const live = new Set<number>();
    for (const line of result.stdout.split("\n")) {
      const [pgid, stat] = line.trim().split(/\s+/);
      if (pgid && stat && !stat.startsWith("Z")) live.add(Number(pgid));
    }
    return [...running, ...denied.filter((group) => live.has(group.pgid))];
  }

  async stopAll(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    await Promise.all([...this.#running.values()].map((p) => this.stop(p, graceMs)));
  }

  /**
   * Kills process groups recorded by Hosts that are no longer running. Pids get reused, so a group only counts
   * as ours while its leader is the very process we started: same pid leading the same group, same executable,
   * same start time. Anything that cannot be confirmed is left alone and logged.
   */
  reapOrphans(only?: { pid: number; label: string }): number {
    const rows = this.#db
      .prepare("SELECT pgid, host_pid, command, label, leader_start FROM processes")
      .all() as unknown as OrphanRow[];
    let reaped = 0;
    for (const row of rows) {
      if (only && (row.pgid !== only.pid || row.label !== only.label)) continue;
      if (row.host_pid === process.pid || isAlive(row.host_pid)) continue;
      if (isOurGroup(row)) {
        this.#log(`reaping orphan ${row.label} (pgid ${row.pgid}) left by host ${row.host_pid}`);
        if (signalGroup(row.pgid, "SIGKILL") === "denied") {
          // Kept: a member runs as another user, so it is still there and the row is the only trace of it.
          this.#log(`cannot kill orphan ${row.label} (pgid ${row.pgid}): not permitted`);
          continue;
        }
        reaped++;
      } else if (groupExists(row.pgid)) {
        // Kept, not deleted: it may still be ours, and the row is the only trace of it.
        this.#log(`not reaping ${row.label} (pgid ${row.pgid}): cannot confirm it is the process Suco started`);
        continue;
      }
      this.#forget(row.pgid);
    }
    return reaped;
  }

  #forget(pgid: number): void {
    this.#db.prepare("DELETE FROM processes WHERE pgid = ?").run(pgid);
  }
}

/**
 * Signals a group (`0` only probes it). `denied` is EPERM, which macOS answers for a group whose members are all
 * zombies as well as for one with a member of another user; callers that care tell them apart (`#stillRunning`).
 */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): "sent" | "gone" | "denied" {
  try {
    process.kill(-pgid, signal);
    return "sent";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "denied";
    throw error;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface OrphanRow {
  pgid: number;
  host_pid: number;
  command: string;
  label: string;
  leader_start: string | null;
}

/** `ps` start time of a process in UTC (second resolution, absolute date, so it also differs across reboots). */
export function leaderStartTime(pid: number): string | null {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, ...PS_ENV },
    }).trim();
    return out || null;
  } catch {
    return null; // ps exits 1 when the pid does not exist
  }
}

/**
 * Whether the recorded leader is still the process we started. A group whose leader has died cannot be
 * attributed (its id may since have been reused by another group), so it is not ours to kill.
 */
function isOurGroup(row: OrphanRow): boolean {
  if (row.leader_start === null || !isAlive(row.pgid)) return false;
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "pgid=,comm=", "-p", String(row.pgid)], { encoding: "utf8" }).trim();
  } catch {
    return false;
  }
  const match = /^(\d+)\s+(.+)$/.exec(out);
  if (!match || Number(match[1]) !== row.pgid || basename(match[2]!) !== basename(row.command)) return false;
  return leaderStartTime(row.pgid) === row.leader_start;
}

// End-to-end: the Host as the client will run it — spawned, bootstrapped over stdin, discovered via stdout.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type HostReady,
  parseHostReadyLine,
  LAUNCH_MISMATCH_EXIT_CODE,
  LAUNCH_PROTOCOL_VERSION,
  readinessMessage,
} from "@suco/protocol";
import { makeTempDir } from "./temp.ts";
import { hmacHex } from "./api/auth.ts";
import { newSecret, openSession, readinessProof, TestSocket } from "./testing/hostClient.ts";
import { THREAD_DEFAULTS } from "./testing/fixtures.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const DAEMON = fileURLToPath(new URL("./daemon.ts", import.meta.url));
const TEST_ENV = { ...process.env, SUCO_DISABLE_PROVIDERS: "1" };

interface Spawned {
  child: ChildProcess;
  ready: HostReady;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function spawnHost(secret: string, dataDir: string, daemon = false): Promise<Spawned> {
  const child = daemon
    ? spawn(process.execPath, [DAEMON, "--data-dir", dataDir], {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        env: TEST_ENV,
      })
    : spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"], env: TEST_ENV });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const portBase = 49000 + Math.floor(Math.random() * 1000);
  if (daemon) {
    const input = child.stdio[3];
    assert.ok(input && "end" in input);
    input.end(secret + "\n");
    child.stdin!.end();
  } else
    child.stdin!.write(
      `${JSON.stringify({ launchProtocolVersion: LAUNCH_PROTOCOL_VERSION, secret, dataDir, portBase })}\n`,
    );
  const lines = createInterface({ input: child.stdout! });
  const stdout: string[] = [];
  const ready = await new Promise<HostReady>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line; stdout: ${stdout.join("|")}`)), 10_000);
    lines.on("line", (line) => {
      stdout.push(line);
      const parsed = parseHostReadyLine(line);
      if (parsed) {
        clearTimeout(timer);
        resolve(parsed);
      }
    });
    child.once("exit", () => reject(new Error("host exited before ready")));
  });
  assert.deepEqual(stdout.length, 1, "stdout carries only the ready line");
  return { child, ready, exited };
}

describe("host process", () => {
  const dataDir = makeTempDir("suco-host-");
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const secret = newSecret();

  test("bootstraps from stdin, proves its identity, and keeps events across a SIGKILL", async () => {
    const first = await spawnHost(secret, dataDir);
    assert.equal(first.ready.pid, first.child.pid);
    assert.equal(await readinessProof(first.ready.port, "c1"), hmacHex(secret, readinessMessage("c1", first.ready)));

    const token = await openSession(first.ready.port, secret);
    const socket = await TestSocket.resume(first.ready.port, token);
    const { cursor } = await socket.snapshot();
    const ack = await socket.request("orchestration.dispatch", {
      commandId: "persist-1",
      command: { type: "thread.create", threadId: "survivor", projectId: null, title: "kept", ...THREAD_DEFAULTS },
    });
    assert.equal(ack.type, "response");
    socket.close();
    first.child.kill("SIGKILL");
    await first.exited;

    const second = await spawnHost(secret, dataDir);
    assert.equal(first.ready.environmentId, second.ready.environmentId);
    assert.notEqual(first.ready.hostInstanceId, second.ready.hostInstanceId);
    const again = await TestSocket.resume(second.ready.port, token);
    again.send({ type: "subscribe", stream: "orchestration", cursor });
    await again.next(); // subscribed
    const replayed = await again.next();
    assert.ok(replayed.type === "eventBatch" && replayed.prevCursor === cursor);
    assert.equal((replayed.events[0] as { type: string }).type, "workspace.created");
    const event = replayed.events[1] as { type: string; payload: { thread: { id: string } } };
    assert.ok(event?.type === "thread.created");
    assert.equal(event.payload.thread.id, "survivor");
    again.close();

    second.child.stdin!.end();
    assert.deepEqual(await second.exited, { code: 0, signal: null }, "stdin EOF: client gone, Host exits");
    assert.match(readFileSync(join(dataDir, "host.log"), "utf8"), /stdin closed: client gone/);
  });

  test("a second Host on the same data directory refuses to start while the first one runs", async () => {
    const first = await spawnHost(secret, dataDir);
    const second = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"], env: TEST_ENV });
    let stderr = "";
    second.stderr!.on("data", (d) => (stderr += d));
    second.stdin!.write(
      `${JSON.stringify({ launchProtocolVersion: LAUNCH_PROTOCOL_VERSION, secret: newSecret(), dataDir })}\n`,
    );
    const code = await new Promise((resolve) => second.once("exit", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /another Host is already using/);

    // SIGKILL releases the lock with the process: the next Host starts normally.
    first.child.kill("SIGKILL");
    await first.exited;
    const third = await spawnHost(secret, dataDir);
    third.child.stdin!.end();
    assert.equal((await third.exited).code, 0);
  });

  test("daemon ignores stdin EOF, survives socket closure and gracefully releases the shared lock on SIGTERM", async (t) => {
    const dir = makeTempDir("suco-daemon-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const daemon = await spawnHost(secret, dir, true);
    try {
      assert.equal(daemon.ready.mode, "daemon");
      assert.ok(!JSON.stringify(daemon.ready).includes(secret));
      const client = await TestSocket.open(daemon.ready.port, secret);
      client.close();
      await client.closed;
      const again = await TestSocket.open(daemon.ready.port, secret);
      assert.equal((await again.request("host.ping", {})).type, "response");
      again.close();
      const second = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"], env: TEST_ENV });
      second.stdin.end(JSON.stringify({ launchProtocolVersion: LAUNCH_PROTOCOL_VERSION, secret, dataDir: dir }) + "\n");
      assert.equal(await new Promise((resolve) => second.once("exit", resolve)), 1);
    } finally {
      daemon.child.kill("SIGTERM");
      assert.deepEqual(await daemon.exited, { code: 0, signal: null });
    }
    assert.ok(!readFileSync(join(dir, "host.log"), "utf8").includes(secret));
    const hosted = await spawnHost(secret, dir);
    hosted.child.stdin!.end();
    assert.equal((await hosted.exited).code, 0);
    assert.equal(hosted.ready.environmentId, daemon.ready.environmentId);
    assert.notEqual(hosted.ready.hostInstanceId, daemon.ready.hostInstanceId);
  });

  test("wrong launch version is rejected before opening the data directory", async () => {
    const child = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"], env: TEST_ENV });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end(JSON.stringify({ launchProtocolVersion: 2, secret, dataDir }) + "\n");
    assert.equal(await new Promise((resolve) => child.once("exit", resolve)), LAUNCH_MISMATCH_EXIT_CODE);
    assert.match(stderr, /invalid bootstrap: launchProtocolVersion/);
    assert.ok(!stderr.includes(secret));
  });

  test("a malformed bootstrap line exits with an error that does not echo the secret", async () => {
    const child = spawn(process.execPath, [MAIN], { stdio: ["pipe", "pipe", "pipe"], env: TEST_ENV });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d));
    const leaked = "f".repeat(63); // one char short of a valid secret
    child.stdin!.write(
      `${JSON.stringify({ launchProtocolVersion: LAUNCH_PROTOCOL_VERSION, secret: leaked, dataDir })}\n`,
    );
    const code = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /invalid bootstrap: secret/);
    assert.ok(!stderr.includes(leaked));
  });
});

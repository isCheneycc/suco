import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { listenersFor, parseListeners } from "../../processes/listeners.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { CodexTerminals } from "./terminals.ts";

test("only loopback and wildcard TCP listeners count", () => {
  const rows = parseListeners(
    "p1\ncssh\nn[::1]:8000\nn127.0.0.1:8000\nn192.168.0.1:22\np2\ncnode\nn*:5173\nn0.0.0.0:5174\nn[::]:8080\n",
  );
  assert.deepEqual(
    rows.map((r) => [r.pid, r.name, r.port]),
    [
      [1, "ssh", 8000],
      [1, "ssh", 8000],
      [2, "node", 5173],
      [2, "node", 5174],
      [2, "node", 8080],
    ],
  );
});

test("lsof status 1 preserves partial results only without a diagnostic", async () => {
  const result = { code: 1, signal: null, timedOut: false, stdout: "p42\ncnode\nf12\nn127.0.0.1:5173\n" };
  const scan = (stderr: string) => listenersFor({ run: async () => ({ ...result, stderr }) }, [42, 43]);
  assert.deepEqual(await scan(""), [{ pid: 42, name: "node", port: 5173 }]);
  await assert.rejects(scan("permission denied"), /permission denied/);
});

test(
  "matches only listed commands of this session and stops by fresh handle",
  { skip: process.platform !== "darwin" },
  async () => {
    const db = openDatabase(":memory:");
    const processes = new ProcessSupervisor(db, () => {});
    const start = (threadId: string) =>
      processes.spawn({
        command: process.execPath,
        args: [
          "-e",
          `const {createServer}=require("node:net");const ports=[];
      for(let i=0;i<2;i++){
        const s=createServer().listen(0,"127.0.0.1",()=>{ports.push(s.address().port);if(ports.length===2)console.log(ports.join(","))});
      }`,
        ],
        env: { ...process.env, CODEX_THREAD_ID: threadId, CODEX_TOOL_CALL_ID: "call" },
        label: "session local port fixture",
      });
    const own = start("thread");
    const other = start("other");
    try {
      const [line] = await once(own.child.stdout!, "data");
      const ports = String(line)
        .trim()
        .split(",")
        .map(Number)
        .toSorted((a, b) => a - b);
      let data = [{ itemId: "call", processId: "opaque", osPid: null }];
      const server = {
        processes,
        pid: process.pid,
        request: async (method: string, params: unknown) => {
          if (method === "thread/backgroundTerminals/list") return { data };
          assert.equal(method, "thread/backgroundTerminals/terminate");
          assert.deepEqual(params, { threadId: "thread", processId: "opaque" });
          await processes.stop(own);
          data = [];
          return { terminated: true };
        },
      };
      const services = new CodexTerminals(server as never, "thread");
      const snapshot = await services.list();
      assert.equal(snapshot.services.length, 1);
      const service = snapshot.services[0]!;
      assert.deepEqual(service.ports, ports);
      assert.equal(service.name, "node");
      assert.ok(!JSON.stringify(snapshot).includes("opaque"));
      await assert.rejects(
        new CodexTerminals(server as never, "thread").stop(service.id, () => {}),
        /no longer running/,
      );
      await assert.rejects(
        services.stop(service.id, () => {
          throw new Error("revoked");
        }),
        /revoked/,
      );
      await services.stop(service.id, () => {});
      assert.deepEqual(await services.list(), { supported: true, watch: false, services: [] });
      assert.equal(other.child.exitCode, null);
      assert.equal(other.child.signalCode, null);
    } finally {
      await Promise.all([processes.stop(own), processes.stop(other)]);
      db.close();
    }
  },
);

test("a negative terminate reply is harmless only when the exact command has gone", async () => {
  const command = { itemId: "cmd", processId: "handle" };
  let data = [command];
  let exits = false;
  const calls: string[] = [];
  const server = {
    request: async (method: string) => {
      calls.push(method);
      if (method === "thread/backgroundTerminals/list") return { data };
      assert.equal(method, "thread/backgroundTerminals/terminate");
      if (exits) data = [];
      return { terminated: false };
    },
  };
  const terminals = new CodexTerminals(server as never, "thread");
  await terminals.endCommands(new Set());
  assert.deepEqual(calls, []);
  const items = new Set(["cmd"]);
  await assert.rejects(terminals.endCommands(items), /did not terminate/);
  exits = true;
  await terminals.endCommands(items);
  assert.deepEqual(data, []);
});

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { RpcResult } from "@suco/protocol";
import { z } from "zod";
import { listenersFor } from "../../processes/listeners.ts";
import { RpcError, type CodexAppServer } from "./appServer.ts";

const page = z.object({
  data: z.array(
    z.object({
      itemId: z.string(),
      processId: z.string(),
      osPid: z.int().positive().nullish(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
type Terminal = z.infer<typeof page>["data"][number];
type Snapshot = RpcResult<"localServices.list">;
type Service = Snapshot["services"][number];

const sameTerminal = (a: Terminal, b: Terminal) => a.itemId === b.itemId && a.processId === b.processId;

export class CodexTerminals {
  readonly #server: CodexAppServer;
  readonly #threadId: string;
  readonly #instance = randomUUID();

  constructor(server: CodexAppServer, threadId: string) {
    this.#server = server;
    this.#threadId = threadId;
  }

  async #terminals(): Promise<Terminal[]> {
    const terminals: Terminal[] = [];
    let cursor: string | null = null;
    do {
      const raw: unknown = await this.#server.request(
        "thread/backgroundTerminals/list",
        { threadId: this.#threadId, cursor },
        3000,
      );
      const result = page.parse(raw);
      terminals.push(...result.data);
      cursor = result.nextCursor ?? null;
    } while (cursor);
    return terminals;
  }

  // processId is a Codex handle, not a PID. When osPid is absent, match the pair
  // Codex injects into exec_command. macOS hides system ssh's environment, so it
  // carries the same pair in a local Tag. Never log or retain ps output.
  async #owners(terminals: Terminal[]): Promise<Map<number, Terminal>> {
    const { processes, pid } = this.#server;
    const rows = (await processes.descendants(pid)).filter((row) => row.pgid !== pid);
    const groups = new Map<number, Terminal>();
    const byPid = new Map(rows.map((row) => [row.pid, row.pgid]));
    const byItem = new Map<string, Terminal>();
    for (const terminal of terminals) {
      if (terminal.osPid == null) byItem.set(terminal.itemId, terminal);
      else {
        const group = byPid.get(terminal.osPid);
        if (group) groups.set(group, terminal);
      }
    }
    if (byItem.size && rows.length) {
      const result = await processes.run({
        command: "/bin/ps",
        args: ["eww", "-p", rows.map((row) => row.pid).join(","), "-o", "pid=,command="],
        timeoutMs: 3000,
        label: "Codex command identity",
      });
      if (result.code !== 0 && !(result.code === 1 && !result.stderr))
        throw new Error(`ps failed (${result.code ?? result.signal})`);
      for (const line of result.stdout.split("\n")) {
        const [rawPid, command, ...args] = line.trim().split(/\s+/);
        const group = byPid.get(Number(rawPid));
        if (!group) continue;
        const tag = /(?:^|\/)ssh$/.test(command ?? "")
          ? args.find((arg) => arg.startsWith("Tag=suco:" + this.#threadId + ":"))
          : undefined;
        const item =
          tag?.slice(("Tag=suco:" + this.#threadId + ":").length) ??
          (args.includes("CODEX_THREAD_ID=" + this.#threadId)
            ? args.find((arg) => arg.startsWith("CODEX_TOOL_CALL_ID="))?.slice("CODEX_TOOL_CALL_ID=".length)
            : undefined);
        const terminal = item && byItem.get(item);
        if (terminal) groups.set(group, terminal);
      }
    }
    const owners = new Map<number, Terminal>();
    for (const row of rows) {
      const owner = groups.get(row.pgid);
      if (owner) owners.set(row.pid, owner);
    }
    return owners;
  }

  async #discover() {
    const terminals = await this.#terminals();
    const services = new Map<string, { service: Service; terminal: Terminal }>();
    if (!terminals.length) return { watch: false, services };
    const owners = await this.#owners(terminals);
    for (const { pid, name, port } of await listenersFor(this.#server.processes, [...owners.keys()])) {
      const terminal = owners.get(pid);
      if (!terminal) continue;
      const id = createHash("sha256")
        .update(JSON.stringify([this.#instance, terminal.itemId, terminal.processId]))
        .digest("hex");
      const service = services.get(id)?.service ?? { id, name, ports: [] as number[] };
      if (!service.ports.includes(port)) service.ports.push(port);
      services.set(id, { service, terminal });
    }
    for (const { service } of services.values()) service.ports.sort((a, b) => a - b);
    return { watch: true, services };
  }

  async list(): Promise<Snapshot> {
    if (process.platform === "darwin") {
      try {
        const { watch, services } = await this.#discover();
        return { supported: true, watch, services: [...services.values()].map((entry) => entry.service) };
      } catch (error) {
        if (!(error instanceof RpcError && error.code === -32601)) throw error;
      }
    }
    return { supported: false, watch: false, services: [] };
  }

  async stop(id: string, authorize: () => void): Promise<void> {
    const target = (await this.#discover()).services.get(id);
    if (!target) throw new Error("Local service is no longer running");
    authorize();
    await this.#terminate(target.terminal);
    await this.#waitUntilGone((t) => sameTerminal(t, target.terminal));
  }

  async #terminate(terminal: Terminal): Promise<void> {
    const result = await this.#server.request<{ terminated: boolean }>(
      "thread/backgroundTerminals/terminate",
      {
        threadId: this.#threadId,
        processId: terminal.processId,
      },
      3000,
    );
    // A command can exit after list but before terminate. A negative reply is
    // only a failure if that exact command is still registered.
    if (!result.terminated && (await this.#terminals()).some((t) => sameTerminal(t, terminal))) {
      throw new Error("Codex did not terminate the background command");
    }
  }

  async endCommands(items?: ReadonlySet<string>): Promise<void> {
    if (items?.size === 0) return;
    const matches = (t: Terminal) => !items || items.has(t.itemId);
    if (items) {
      await Promise.all((await this.#terminals()).filter(matches).map((t) => this.#terminate(t)));
    } else {
      await this.#server.request("thread/backgroundTerminals/clean", { threadId: this.#threadId }, 3000);
    }
    await this.#waitUntilGone(matches);
  }

  async #waitUntilGone(matches: (t: Terminal) => boolean): Promise<void> {
    const deadline = Date.now() + 3000;
    while ((await this.#terminals()).some(matches)) {
      if (Date.now() >= deadline) throw new Error("Codex background command is still running");
      await delay(200);
    }
  }
}

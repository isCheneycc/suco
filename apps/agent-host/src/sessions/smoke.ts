import { requestTarget } from "@suco/protocol";
// Manual end-to-end smoke test of conversations against the real CLIs (not part of `pnpm test`):
// `node src/sessions/smoke.ts [--provider antigravity|codex|claude] [handoff] [delegation]`. Goes through the whole Host
// (commands → Orchestrator → Session Manager → adapter) with the cheapest models: a plain turn, an approval denied by
// the user, stop with a queued message that waits for resume, and a steer.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Command, ModelSelection, Turn } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { deletionDigest, deletionTargets } from "../orchestration/decider.ts";
import { AntigravityAdapter } from "../harnesses/antigravity/adapter.ts";
import { ClaudeAdapter } from "../harnesses/claude/adapter.ts";
import { CodexAdapter } from "../harnesses/codex/adapter.ts";
import { loginShellPath } from "../harnesses/environment.ts";
import { startHost } from "../host.ts";

type SmokeProvider = "claude" | "codex" | "antigravity";

const CHEAP: Record<SmokeProvider, ModelSelection> = {
  claude: { provider: "claude", model: "claude-haiku-5-5", effort: "low", speed: null, ultracode: false },
  codex: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
  antigravity: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "low", speed: null, ultracode: false },
};

const dataDir = makeTempDir("suco-smoke-host-");
const projectDir = makeTempDir("suco-smoke-project-");
const host = await startHost({
  secret: "smoke",
  databasePath: join(dataDir, "state.sqlite"),
  log: (...parts) => console.error("[host]", ...parts),
  quotaIntervalMs: 0,
  adapters: (processes) => {
    let path: Promise<string> | null = null;
    const shellPath = () => (path ??= loginShellPath(processes));
    return [
      new ClaudeAdapter({ processes, log: () => {}, path: shellPath }),
      new CodexAdapter({ processes, log: () => {}, path: shellPath, clientVersion: "0.0.0-smoke" }),
      new AntigravityAdapter({ processes, log: () => {}, path: shellPath, clientVersion: "0.0.0-smoke" }),
    ];
  },
});
const read = host.orchestrator.readModel;
let n = 0;
const run = (command: Command) => host.orchestrator.dispatch({ commandId: `smoke-${++n}`, command });

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const finished = (threadId: string, ordinal: number) =>
  until(`turn ${ordinal}`, () => {
    const turn = read.history(threadId, null, 100).turns.find((t) => t.ordinal === ordinal);
    return turn && turn.status !== "pending" && turn.status !== "running" ? turn : undefined;
  });

function show(threadId: string, turn: Turn) {
  const items = read
    .history(threadId, null, 500)
    .items.filter((i) => i.turnId === turn.id)
    .map((i) =>
      i.kind === "tool_call" ? `tool(${i.tool.kind}:${i.status})` : `${i.kind}(${JSON.stringify(i.text.slice(0, 60))})`,
    );
  console.log(`  turn ${turn.ordinal}: ${turn.status}${turn.error ? ` [${turn.error}]` : ""} → ${items.join(", ")}`);
}

async function smoke(provider: SmokeProvider) {
  console.log(`\n=== ${provider}`);
  const snapshot = await host.providers.refresh(provider);
  if (snapshot.status.state !== "ready") return console.log("not ready:", snapshot.status.state);
  const tiers = (snapshot.models ?? []).flatMap((m) =>
    m.speeds.map((t) => `${m.id}/${t.id}:${t.available === null ? "unknown" : t.available ? "ok" : t.disabledReason}`),
  );
  console.log("speed tiers:", tiers.join(", ") || "(none)");
  const threadId = `smoke-${provider}`;
  run({ type: "thread.create", threadId, projectId: "p", title: "", model: CHEAP[provider], permissionMode: "ask" });

  console.log("plain turn");
  run({ type: "thread.sendMessage", threadId, messageId: `${provider}-1`, text: "Reply with just OK." });
  show(threadId, await finished(threadId, 1));

  console.log("permission mode the provider reports after a change");
  run({ type: "thread.setPermissionMode", threadId, permissionMode: "auto" });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const live = host.sessions.liveState().sessions.find((x) => x.threadId === threadId);
  console.log("  asked auto, in effect:", live?.appliedPermissionMode ?? "unconfirmed");
  run({ type: "thread.setPermissionMode", threadId, permissionMode: "ask" });
  await new Promise((resolve) => setTimeout(resolve, 1500));

  console.log("approval denied by the user");
  run({
    type: "thread.sendMessage",
    threadId,
    messageId: `${provider}-2`,
    text: "Create a file named hello.txt containing hi. Use your file writing tool directly; do not ask me first.",
  });
  const request = await until(
    "an approval request or the end of the turn",
    () => read.pendingRequests(threadId)[0] ?? (read.activeTurn(threadId) ? undefined : ("ended" as const)),
  );
  if (request === "ended") console.log("  the turn ended without asking");
  else {
    console.log(
      "  request:",
      request.request.kind,
      request.request.kind === "tool_approval" ? request.request.tool.kind : "",
    );
    run({
      type: "request.respond",
      threadId,
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "deny", message: null },
    });
  }
  show(threadId, await finished(threadId, 2));

  console.log("stop with a queued message, then resume");
  run({
    type: "thread.sendMessage",
    threadId,
    messageId: `${provider}-3`,
    text: "Run the shell command `sleep 20`, then reply DONE.",
  });
  await until("turn 3 running", () => read.activeTurn(threadId)?.status === "running");
  run({ type: "thread.sendMessage", threadId, messageId: `${provider}-4`, text: "Reply with just QUEUED." });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  run({ type: "turn.interrupt", threadId, turnId: read.activeTurn(threadId)!.id });
  show(threadId, await finished(threadId, 3));
  console.log(
    "  queue after stop:",
    read.queue(threadId).map((e) => `${e.id}${e.pausedAt ? " (paused)" : ""}`),
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log("  active turn while paused:", read.activeTurn(threadId)?.id ?? "none");
  run({ type: "queue.resume", threadId });
  show(threadId, await finished(threadId, 4));

  console.log("steer");
  run({
    type: "thread.sendMessage",
    threadId,
    messageId: `${provider}-5`,
    text: "Run the shell command `sleep 5 && echo first`, then tell me what it printed.",
  });
  await until("turn 5 running", () => read.activeTurn(threadId)?.status === "running");
  run({ type: "thread.sendMessage", threadId, messageId: `${provider}-6`, text: "Also end your reply with STEERED." });
  run({ type: "queue.sendNow", threadId, messageId: `${provider}-6` });
  // An approval for the sleep command may come first; allow it.
  const allow = setInterval(() => {
    for (const r of read.pendingRequests(threadId)) {
      run({
        type: "request.respond",
        threadId,
        requestId: r.id,
        ...requestTarget(r),
        answer: { kind: "approve", scope: "once" },
      });
    }
  }, 200);
  const steered = await finished(threadId, 5);
  clearInterval(allow);
  show(threadId, steered);
  const later = read.history(threadId, null, 100).turns.filter((t) => t.ordinal > 5);
  for (const turn of later) show(threadId, await finished(threadId, turn.ordinal));
  console.log(
    "  queue:",
    read.queue(threadId).map((e) => e.id),
  );

  console.log("MCP sign-in wiring (a server that does not exist; nothing leaves this machine)");
  try {
    console.log("  unexpected:", await host.sessions.mcpLogin(threadId, "suco-smoke-missing-server"));
  } catch (error) {
    console.log("  refused:", error instanceof Error ? error.message.slice(0, 160) : error);
  }

  console.log("delete a thread while its command runs");
  const doomed = `${threadId}-doomed`;
  run({
    type: "thread.create",
    threadId: doomed,
    projectId: "p",
    title: "",
    model: CHEAP[provider],
    permissionMode: "full",
  });
  const seconds = provider === "claude" ? 37 : provider === "antigravity" ? 39 : 38;
  run({
    type: "thread.sendMessage",
    threadId: doomed,
    messageId: `${provider}-d`,
    // Claude's Bash tool refuses a bare `sleep` (it points to background runs instead), so wait in python.
    text: `Run exactly this shell command in the foreground: \`python3 -c 'import time; time.sleep(${seconds})'\`. Then reply DONE.`,
  });
  await until("the sleep command to start", () => sleeping(seconds)).catch((error: unknown) => {
    const turns = read.history(doomed, null, 50).turns.map((t) => `${t.status}${t.error ? ` [${t.error}]` : ""}`);
    const items = read
      .history(doomed, null, 50)
      .items.map((i) => (i.kind === "tool_call" ? `tool:${i.status}` : i.kind));
    throw new Error(`${String(error)}; turns: ${turns.join(", ")}; items: ${items.join(", ")}`);
  });
  // As a client deletes: through the RPC, which stops the running turn first.
  const rpc = createRpcHandlers(host.orchestrator, host.providers, host.sessions);
  await rpc["orchestration.dispatch"]({
    commandId: `smoke-${++n}`,
    command: {
      type: "thread.delete",
      threadId: doomed,
      confirmed: {
        digest: deletionDigest(deletionTargets(read, { type: "thread.delete", threadId: doomed })),
        restartInterrupting: null,
      },
    },
  });
  // A stop takes effect before the delete commits: nothing may be left even right away.
  console.log(`  sleep ${seconds} still running when the delete returns:`, sleeping(seconds));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  console.log(`  sleep ${seconds} still running 3 s after delete:`, sleeping(seconds));
}

/**
 * Cross-provider handoff: Claude → a new Codex conversation (whole thread), then back to
 * the resumed Claude conversation (only what it missed). Each answer must come from the handoff.
 */
async function handoffSmoke() {
  console.log("\n=== handoff");
  for (const provider of ["claude", "codex"] as const) {
    const snapshot = await host.providers.refresh(provider);
    if (snapshot.status.state !== "ready") return console.log(`${provider} not ready:`, snapshot.status.state);
  }
  const threadId = "smoke-handoff";
  run({ type: "thread.create", threadId, projectId: "p", title: "", model: CHEAP.claude, permissionMode: "ask" });
  const ask = async (ordinal: number, text: string) => {
    run({ type: "thread.sendMessage", threadId, messageId: `handoff-${ordinal}`, text });
    const turn = await finished(threadId, ordinal);
    show(threadId, turn);
    const handoff = read.turn(turn.id)?.handoff;
    if (handoff) console.log("  handoff:", JSON.stringify(handoff));
    const usage = read.turn(turn.id)?.usage;
    console.log("  context:", usage?.contextTokens ?? "unknown", "/", usage?.contextWindow ?? "unknown");
    const answer = read
      .history(threadId, null, 500)
      .items.findLast((i) => i.turnId === turn.id && i.kind === "assistant_message");
    return answer && "text" in answer ? answer.text : "";
  };
  await ask(1, "Remember: the project nickname is MANGO-RIVER. Reply with just OK.");
  const claudeConversation = read.nativeThreadId(threadId, "claude");
  run({ type: "thread.setModel", threadId, model: CHEAP.codex });
  const a2 = await ask(2, "What is the project nickname? Reply with just the nickname, without using any tools.");
  console.log("  codex knows the nickname:", a2.includes("MANGO-RIVER"));
  await ask(3, "Remember also: the release name is BLUE-OTTER. Reply with just NOTED.");
  run({ type: "thread.setModel", threadId, model: CHEAP.claude });
  const a4 = await ask(
    4,
    "Reply with the project nickname and the release name, comma separated, without using any tools.",
  );
  console.log("  claude knows both:", a4.includes("MANGO-RIVER") && a4.includes("BLUE-OTTER"));
  console.log("  claude resumed its own conversation:", read.nativeThreadId(threadId, "claude") === claudeConversation);
  // Back to Codex: its conversation resumes and gets only Claude's last turn.
  const codexConversation = read.nativeThreadId(threadId, "codex");
  await ask(5, "Remember also: the port is 6150. Reply with just NOTED.");
  run({ type: "thread.setModel", threadId, model: CHEAP.codex });
  const a6 = await ask(
    6,
    "Reply with the project nickname, the release name and the port, comma separated, without tools.",
  );
  console.log(
    "  codex knows all three:",
    ["MANGO-RIVER", "BLUE-OTTER", "6150"].every((x) => a6.includes(x)),
  );
  console.log("  codex resumed its own conversation:", read.nativeThreadId(threadId, "codex") === codexConversation);
}

/**
 * Delegation through the real Suco MCP endpoint: `parent` delegates a tiny task to `child`;
 * the child's result must come back to the parent by a wake-up.
 */
async function delegationSmoke(parent: SmokeProvider, child: SmokeProvider) {
  console.log(`\n=== delegation ${parent} → ${child}`);
  for (const provider of [parent, child]) {
    const snapshot = await host.providers.refresh(provider);
    if (snapshot.status.state !== "ready") return console.log(`${provider} not ready:`, snapshot.status.state);
  }
  const threadId = `smoke-delegate-${parent}`;
  run({ type: "thread.create", threadId, projectId: "p", title: "", model: CHEAP[parent], permissionMode: "auto" });
  const target = JSON.stringify({ provider: child, model: CHEAP[child].model, effort: "low" });
  run({
    type: "thread.sendMessage",
    threadId,
    messageId: `delegate-${parent}`,
    text:
      `Use the Suco MCP tool delegate_task (server "suco") with target ${target} and the task ` +
      `"Reply with just the word PELICAN-42. Use no tools." Then end your turn; do not wait.`,
  });
  const task = await until("a task", () => read.tasksRequestedBy(threadId)[0], 180_000).catch((error: unknown) => {
    for (const turn of read.history(threadId, null, 100).turns) show(threadId, turn);
    for (const item of read.history(threadId, null, 100).items) {
      if (item.kind === "tool_call")
        console.log("  tool:", JSON.stringify(item.tool).slice(0, 300), item.status, item.output?.slice(0, 300));
      if (item.kind === "assistant_message") console.log("  reply:", item.text.slice(0, 300));
    }
    throw error;
  });
  console.log("  task:", task.id, task.status, "child:", task.childThreadId);
  await until(
    "the task to finish",
    () => {
      const t = read.task(task.id);
      return t && t.status !== "running" && t.status !== "pending_approval" ? t : undefined;
    },
    240_000,
  );
  console.log("  task result:", read.task(task.id)?.status, JSON.stringify(read.task(task.id)?.summary));
  await until(
    "the wake-up turn to end",
    () => {
      const turns = read.history(threadId, null, 100).turns;
      const wake = turns.find((t) => t.requestedBy === "system");
      return wake && wake.status !== "pending" && wake.status !== "running" ? wake : undefined;
    },
    240_000,
  );
  const reply = read.lastReply(threadId) ?? "";
  console.log("  parent reported:", JSON.stringify(reply.slice(0, 200)));
  console.log("  parent knows the result:", reply.includes("PELICAN-42"));
  const servers = await host.sessions.mcpStatus(threadId).catch((error: unknown) => String(error));
  console.log(
    "  MCP servers seen by the parent:",
    Array.isArray(servers) ? servers.map((m) => `${m.name}:${m.state}`).join(", ") : servers,
  );
}

function sleeping(seconds: number): boolean {
  return spawnSync("pgrep", ["-f", `sleep.${seconds}`]).status === 0;
}

try {
  run({ type: "project.create", projectId: "p", name: "smoke", path: projectDir });
  const args = process.argv.slice(2);
  const flagProviders: SmokeProvider[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--provider" && i + 1 < args.length) {
      const value = args[++i];
      if (value === "claude" || value === "codex" || value === "antigravity") flagProviders.push(value);
    } else if (args[i]?.startsWith("--provider=")) {
      const value = args[i]!.slice("--provider=".length);
      if (value === "claude" || value === "codex" || value === "antigravity") flagProviders.push(value);
    }
  }
  if (args.includes("handoff")) await handoffSmoke();
  if (args.includes("delegation")) await delegationSmoke("claude", "codex");
  if (args.includes("delegation") || args.includes("delegation-codex")) await delegationSmoke("codex", "claude");
  if (args.includes("delegation-antigravity")) await delegationSmoke("antigravity", "codex");
  const positionalProviders = args.filter(
    (a): a is SmokeProvider => a === "claude" || a === "codex" || a === "antigravity",
  );
  const providers = [...new Set([...flagProviders, ...positionalProviders])];
  if (!args.some((a) => a === "handoff" || a.startsWith("delegation")) || providers.length > 0) {
    for (const provider of providers.length > 0 ? providers : (["codex", "antigravity"] as const))
      await smoke(provider);
  }
} finally {
  await host.close();
  console.log("\nleft running:", host.processes.runningCount);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
}

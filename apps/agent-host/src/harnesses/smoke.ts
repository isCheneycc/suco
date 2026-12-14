// Manual smoke test against the real CLIs (not part of `pnpm test`): `node src/harnesses/smoke.ts [claude|codex]`.
// Uses the cheapest models and tiny turns per provider: a plain reply, an image to describe, a denied file write
// and `/compact`, plus a one-shot title where the provider has one.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelSelection, PermissionMode } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { ClaudeAdapter } from "./claude/adapter.ts";
import { CodexAdapter } from "./codex/adapter.ts";
import type { HarnessAdapter, HarnessEvent, SessionRuntime, TurnAttachment } from "./contract.ts";
import { loginShellPath } from "./environment.ts";

const CHEAP: Record<string, ModelSelection> = {
  claude: { provider: "claude", model: "claude-haiku-5-5", effort: "low", speed: null, ultracode: false },
  codex: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
};

const log = (...parts: unknown[]) => console.error("[log]", ...parts);
const processes = new ProcessSupervisor(openDatabase(":memory:"), log);
let pathPromise: Promise<string> | null = null;
const path = () => (pathPromise ??= loginShellPath(processes));
const adapters: Record<string, () => HarnessAdapter> = {
  claude: () => new ClaudeAdapter({ processes, log, path }),
  codex: () => new CodexAdapter({ processes, log, path, clientVersion: "0.0.0-smoke" }),
};

const redact = (value: unknown) => JSON.stringify(value).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>");

/** A 1×1 red PNG. */
const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

async function turn(
  session: SessionRuntime,
  events: HarnessEvent[],
  text: string,
  answer?: "deny",
  attachments: TurnAttachment[] = [],
) {
  const start = events.length;
  const done = new Promise<HarnessEvent>((resolve) => {
    const timer = setInterval(() => {
      const fresh = events.slice(start);
      const request = fresh.find((e) => e.type === "request.opened");
      if (request?.type === "request.opened" && answer && !(request as { answered?: boolean }).answered) {
        (request as { answered?: boolean }).answered = true;
        console.log("  request:", redact(request.request));
        void session.respondToRequest(request.requestId, { kind: "deny", message: null });
      }
      const end = fresh.find((e) => e.type === "turn.completed" || e.type === "session.failed");
      if (end) {
        clearInterval(timer);
        resolve(end);
      }
    }, 50);
  });
  await session.startTurn({ inputId: crypto.randomUUID(), text, attachments });
  const end = await done;
  const fresh = events.slice(start);
  console.log(
    "  events:",
    fresh
      .filter((e) => !e.type.endsWith(".delta"))
      .map((e) => (e.type === "tool.completed" ? `tool.completed(${e.tool.kind}:${e.status})` : e.type))
      .join(" → "),
  );
  const replies = fresh.flatMap((e) => (e.type === "message.completed" ? [e.text] : []));
  if (replies.length > 0) console.log("  reply:", JSON.stringify(replies.join(" | ").slice(0, 200)));
  console.log("  end:", redact(end));
}

async function smoke(name: string) {
  const adapter = adapters[name]!();
  console.log(`\n=== ${name}`);
  const status = await adapter.detect();
  console.log("status:", redact(status));
  if (status.state !== "ready") return;
  const discovery = await adapter.discover();
  console.log(
    "models:",
    discovery.models
      .map(
        (m) =>
          `${m.id}[${m.efforts.join(",")}]${m.speeds.map((s) => ` ${s.id}:${s.available ? "ok" : s.disabledReason}`).join("")}`,
      )
      .join("; "),
  );
  console.log("commands:", discovery.commands.length, "plugins:", discovery.plugins?.length ?? "unknown");
  console.log("quota:", redact(await adapter.readQuota()));

  const cwd = makeTempDir(`suco-smoke-${name}-`);
  const events: HarnessEvent[] = [];
  const mode: PermissionMode = "ask";
  const session = await adapter.openSession({
    threadId: "smoke",
    cwd,
    resume: null,
    suco: null,
    selection: CHEAP[name]!,
    permissionMode: mode,
    onEvent: (e) => events.push(e),
  });
  console.log("native thread:", session.nativeThreadId);
  try {
    await turn(session, events, "Reply with just OK.");
    const image = join(cwd, "red.png");
    writeFileSync(image, RED_PNG);
    await turn(session, events, "What color is this image? Answer with one word.", undefined, [
      { kind: "image", name: "red.png", mime: "image/png", path: image },
    ]);
    await turn(
      session,
      events,
      "Create a file named hello.txt containing hi. Use your file writing tool directly; do not ask me first.",
      "deny",
    );
    console.log("mcp servers:", (await session.mcpServers()).map((s) => `${s.name}:${s.state}`).join(", ") || "(none)");
    console.log("compact:");
    await turn(session, events, "/compact");
    if (adapter.complete) {
      const title = await adapter.complete(
        "Write a title of at most 6 words for a conversation about fixing a queue that pauses after a restart. Answer with the title only.",
      );
      console.log("title:", JSON.stringify(title));
    }
  } finally {
    await session.close();
    await adapter.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const name of process.argv.slice(2).length ? process.argv.slice(2) : ["claude", "codex"]) await smoke(name);
await processes.stopAll();
console.log("\nleft running:", processes.runningCount);

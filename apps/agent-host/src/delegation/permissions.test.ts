import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { type Command, type ModelSelection, type PermissionMode } from "@suco/protocol";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { SucoTools, ToolError } from "./tools.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const modelOf = (provider: string, model = `${provider}-1`): ModelSelection => ({
  provider,
  model,
  effort: null,
  speed: null,
  ultracode: false,
});

function assertNoSelfEscalationHint(message: string) {
  assert.doesNotMatch(
    message,
    /escalat|retry with|try .*full|pass .*permissionMode|set permissionMode|request .*full|ask .*full|elevat/i,
    `MCP error must not suggest self-escalation: ${message}`,
  );
}

async function setup(mode: PermissionMode = "ask") {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-mcp-perm-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const codex = new FakeAdapter({
    provider: "codex",
    displayName: "Codex",
    discovery: {
      models: [{ id: "codex-1", label: "Codex", efforts: [], defaultEffort: null, speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const grok = new FakeAdapter({
    provider: "grok",
    displayName: "Grok",
    capabilities: { permissionModes: ["full"] },
    discovery: {
      models: [{ id: "grok-1", label: "Grok", efforts: [], defaultEffort: null, speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const dual = new FakeAdapter({
    provider: "dual",
    displayName: "Dual",
    capabilities: { permissionModes: ["plan", "full"] },
    discovery: {
      models: [{ id: "dual-1", label: "Dual", efforts: [], defaultEffort: null, speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const stricter = new FakeAdapter({
    provider: "stricter",
    displayName: "Stricter",
    capabilities: { permissionModes: ["ask", "full"] },
    discovery: {
      models: [{ id: "stricter-1", label: "Stricter", efforts: [], defaultEffort: null, speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const providers = new ProviderRegistry([codex, grok, dual, stricter], { log: () => {}, quotaIntervalMs: 0 });
  for (const id of ["codex", "grok", "dual", "stricter"]) await providers.refresh(id);
  let seq = 0;
  const tools = new SucoTools({ orchestrator, providers, log: () => {}, newId: () => `id${++seq}` });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  let cmdSeq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++cmdSeq}`, command });
  run({
    type: "thread.create",
    threadId: "p",
    projectId: null,
    title: "Main",
    model: modelOf("codex"),
    permissionMode: mode,
  });
  const send = async (text: string, threadId = "p") => {
    run({ type: "thread.sendMessage", threadId, messageId: `m${++cmdSeq}`, text });
    await sessions.idle();
  };
  return {
    db,
    orchestrator,
    read: orchestrator.readModel,
    providers,
    sessions,
    tools,
    codex,
    grok,
    dual,
    stricter,
    run,
    send,
  };
}

describe("MCP permission support checks", () => {
  test("capabilities reports each provider's supported permissionModes and the turn's effective permission ceiling", async () => {
    const h = await setup("ask");
    const caps = (await h.tools.call("p", "capabilities", {})) as {
      permissionMode: PermissionMode;
      providers: Array<{ provider: string; permissionModes: PermissionMode[] }>;
    };
    assert.equal(caps.permissionMode, "ask");
    assert.deepEqual(caps.providers.find((p) => p.provider === "grok")?.permissionModes, ["full"]);
    assert.deepEqual(caps.providers.find((p) => p.provider === "dual")?.permissionModes, ["plan", "full"]);
    assert.deepEqual(caps.providers.find((p) => p.provider === "stricter")?.permissionModes, ["ask", "full"]);
  });

  test("delegate_task rejects unsupported inherited/effective permissions with factual diagnostics and no self-escalation hint, while preserving approval flow", async () => {
    const h = await setup("ask");
    await h.send("work");

    // 1. Inherited "ask" to full-only Grok -> rejected with clear modes & reason, no self-escalation hint.
    await assert.rejects(
      h.tools.call("p", "delegate_task", { task: "analyze", target: { provider: "grok", model: "grok-1" } }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /Grok \(grok\)/);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );
    assert.equal(h.read.tasks().length, 0);

    // 2. Explicit permissionMode: "full" from "ask" (delegationPermission: "inherit") -> opens user approval!
    const pending = (await h.tools.call("p", "delegate_task", {
      task: "implement",
      target: { provider: "grok", model: "grok-1" },
      permissionMode: "full",
    })) as { taskId: string; status: string; permissionMode: PermissionMode };
    assert.equal(pending.status, "pending_approval");
    assert.equal(pending.permissionMode, "full");

    // 3. When delegationPermission is "ask", even explicit permissionMode: "full" resolves to "ask" -> rejected!
    h.run({ type: "settings.update", patch: { delegationPermission: "ask" } });
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "full" });
    await assert.rejects(
      h.tools.call("p", "delegate_task", {
        task: "implement",
        target: { provider: "grok", model: "grok-1" },
        permissionMode: "full",
      }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );

    // 4. Writable request that would degrade to plan on Dual -> rejected with explicit reason.
    h.run({ type: "settings.update", patch: { delegationPermission: "inherit" } });
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "auto" });
    await assert.rejects(
      h.tools.call("p", "delegate_task", { task: "edit", target: { provider: "dual", model: "dual-1" } }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /read-only "plan"/);
        assert.match(error.message, /supported permission modes: plan, full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );

    // 5. Stricter non-plan fallback ("auto" on ["ask", "full"]) -> allowed!
    const stricterTask = (await h.tools.call("p", "delegate_task", {
      task: "edit safely",
      target: { provider: "stricter", model: "stricter-1" },
    })) as { status: string; childThreadId: string };
    assert.equal(stricterTask.status, "running");
    await h.sessions.idle();
    assert.equal(h.stricter.sessions.at(-1)?.mode, "ask");
  });

  test("delegate_task respects turnPermission cap on a delegated child thread", async () => {
    const h = await setup("ask");
    await h.send("start");
    const outer = (await h.tools.call("p", "delegate_task", {
      task: "outer",
      target: { provider: "codex", model: "codex-1" },
    })) as { childThreadId: string };
    await h.sessions.idle();
    // Thread permission widens to full, but the active delegated turn is still capped by its delegationGrant ("ask").
    h.run({ type: "thread.setPermissionMode", threadId: outer.childThreadId, permissionMode: "full" });
    const childCaps = (await h.tools.call(outer.childThreadId, "capabilities", {})) as {
      permissionMode: PermissionMode;
    };
    assert.equal(childCaps.permissionMode, "ask");

    await assert.rejects(
      h.tools.call(outer.childThreadId, "delegate_task", {
        task: "nested",
        target: { provider: "grok", model: "grok-1" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );
  });

  test("task_followup rejects unsupported child permission mode and preserves follow-up approval flow for supported modes", async () => {
    const h = await setup("full");
    await h.send("start");
    const created = (await h.tools.call("p", "delegate_task", {
      task: "first",
      target: { provider: "grok", model: "grok-1" },
    })) as { taskId: string; childThreadId: string };
    await h.sessions.idle();
    h.grok.sessions.at(-1)!.reply("done");
    await h.sessions.idle();

    // Requester tightens to "ask", child stays "full" (supported by Grok) -> follow-up requires approval as usual.
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    const approval = (await h.tools.call("p", "task_followup", {
      taskId: created.taskId,
      message: "second",
    })) as { status: string };
    assert.equal(approval.status, "pending_approval");

    // Create a second task whose child is mutated directly to an unsupported mode ("ask" on Grok) -> follow-up refused!
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "full" });
    const created2 = (await h.tools.call("p", "delegate_task", {
      task: "first-2",
      target: { provider: "grok", model: "grok-1" },
    })) as { taskId: string; childThreadId: string };
    await h.sessions.idle();
    h.grok.sessions.at(-1)!.reply("done-2");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: created2.childThreadId, permissionMode: "ask" });
    await assert.rejects(
      h.tools.call("p", "task_followup", { taskId: created2.taskId, message: "should fail" }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /Grok \(grok\)/);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );
  });

  test("invite_reply rejects unsupported guest provider mode and allows supported mode", async () => {
    const h = await setup("ask");
    await h.send("ask turn");

    await assert.rejects(
      h.tools.call("p", "invite_reply", {
        target: { provider: "grok", model: "grok-1" },
        message: "reply directly",
      }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /Grok \(grok\)/);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );
    assert.equal(h.read.queue("p").length, 0);

    h.codex.sessions.at(-1)!.reply("done ask");
    await h.sessions.idle();

    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "full" });
    await h.send("full turn");
    const invited = (await h.tools.call("p", "invite_reply", {
      target: { provider: "grok", model: "grok-1" },
      message: "reply in full",
    })) as { status: string };
    assert.equal(invited.status, "queued");
  });

  test("thread_send rejects delivering to a target session whose permission mode is unsupported by its provider", async () => {
    const h = await setup("full");
    // Target thread on Grok with incompatible "ask" permission mode (e.g. legacy state).
    h.run({
      type: "thread.create",
      threadId: "target-grok",
      projectId: null,
      title: "Grok Target",
      model: modelOf("grok"),
      permissionMode: "ask",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "m-link",
      text: "contact target [suco-thread:target-grok]",
      sessionIds: ["target-grok"],
    });
    await h.sessions.idle();

    await assert.rejects(
      h.tools.call("p", "thread_send", { threadId: "target-grok", message: "hello" }),
      (error: unknown) => {
        assert.ok(error instanceof ToolError);
        assert.match(error.message, /Grok \(grok\)/);
        assert.match(error.message, /"ask"/);
        assert.match(error.message, /supported permission modes: full/);
        assertNoSelfEscalationHint(error.message);
        return true;
      },
    );
    assert.equal(h.read.queue("target-grok").length, 0);
  });
});

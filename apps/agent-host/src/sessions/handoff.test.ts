import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWellFormedText, type Item, type RuntimeRequestRecord, type Turn } from "@suco/protocol";
import { renderHandoff, withHandoff } from "../harnesses/contract.ts";
import { TEST_MODEL } from "../testing/fixtures.ts";
import {
  CHUNK_UNITS,
  chunkCount,
  chunkOf,
  clip,
  estimateTokens,
  GUEST_HANDOFF_BUDGET_TOKENS,
  HANDOFF_BUDGET_TOKENS,
  HANDOFF_MAX_BYTES,
  HEADER,
  handoffBudget,
  handoffRecords,
  selectHandoff,
  shortCommand,
} from "./handoff.ts";

const CWD = "/work/app";

function turn(
  id: string,
  ordinal: number,
  provider: "claude" | "codex" | "antigravity",
  extra: Partial<Turn> = {},
): Turn {
  return {
    id,
    threadId: "t1",
    ordinal,
    status: "completed",
    workspaceId: "w",
    workspaceVersion: 1,
    requestedBy: "user",
    model: { ...TEST_MODEL, provider },
    freshContext: false,
    undoneAt: null,
    handoff: null,
    checklist: null,
    taskId: null,
    generation: null,
    guest: null,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 0,
    startedAt: 0,
    completedAt: 0,
    ...extra,
  };
}

let ordinal = 0;
const meta = (turnId: string) => ({
  id: `i${++ordinal}`,
  threadId: "t1",
  turnId,
  ordinal,
  createdAt: 0,
  updatedAt: 0,
});
const user = (
  turnId: string,
  text: string,
  extra: { origin?: "user" | "agent" | "system"; guest?: NonNullable<Turn["guest"]> } = {},
): Item => ({
  ...meta(turnId),
  kind: "user_message",
  text,
  resources: [],
  origin: "user",
  taskId: null,
  references: [],
  ...extra,
});
const reply = (turnId: string, text: string): Item => ({ ...meta(turnId), kind: "assistant_message", text });
const command = (turnId: string, cmd: string, output: string, status: "completed" | "failed" = "completed"): Item => ({
  ...meta(turnId),
  kind: "tool_call",
  tool: { kind: "command", command: cmd, cwd: CWD },
  status,
  output,
});

describe("handoff records", () => {
  test("final replies, progress, commands, file changes, plans and errors; reasoning and bookkeeping left out", () => {
    ordinal = 0;
    const items: Item[] = [
      user("a", "Build it"),
      { ...meta("a"), kind: "reasoning", text: "thinking" },
      reply("a", "Let me look."),
      command("a", `/bin/zsh -lc 'cat ${CWD}/src/x.ts'`, "export {}"),
      {
        ...meta("a"),
        kind: "tool_call",
        tool: { kind: "file_change", changes: [{ path: `${CWD}/src/x.ts`, change: "modify" }] },
        status: "completed",
        output: null,
      },
      {
        ...meta("a"),
        kind: "tool_call",
        tool: { kind: "other", name: "TodoWrite", input: {} },
        status: "completed",
        output: null,
      },
      reply("a", "Done."),
      user("b", "/review it"),
    ];
    const plan: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "p1",
      threadId: "t1",
      turnId: "b",
      ordinal: ++ordinal,
      request: { kind: "plan_approval", plan: "1. do it" },
      status: "answered",
      answer: null,
      createdAt: 0,
      closedAt: 0,
    };
    const failed = turn("b", 2, "codex", { status: "failed", error: "boom" });
    const records = handoffRecords(
      { items, requests: [plan], turns: [turn("a", 1, "claude"), failed], errors: [{ turn: failed, at: 8 }] },
      CWD,
    );
    assert.deepEqual(
      records.map((r) => `${r.id}:${r.kind}`),
      ["r1:user", "r3:progress", "r4:command", "r5:file_change", "r7:reply", "r8:user", "e2:error", "r9:plan"],
    );
    assert.equal(records[2]?.body, "command (claude/fake-model): $ cat src/x.ts\n  output:\nexport {}");
    assert.equal(records[3]?.body, "file change (claude/fake-model): modify src/x.ts");
    assert.match(records[6]!.body, /turn failed: boom/);
  });

  test("shell wrappers and the working directory are taken off commands", () => {
    assert.equal(shortCommand("/bin/zsh -lc 'echo hi | tr a-z A-Z'", CWD), "echo hi | tr a-z A-Z");
    assert.equal(shortCommand(`bash -c "ls ${CWD}/src"`, CWD), "ls src");
    assert.equal(shortCommand("/bin/zsh -lc 'echo '\\''x'\\'''", CWD), "echo 'x'");
    assert.equal(shortCommand("git status", CWD), "git status");
  });
});

describe("handoff selection", () => {
  test("everything fits: chronological, with the header, a closing line and slash commands escaped", () => {
    ordinal = 0;
    const records = handoffRecords(
      { items: [user("a", "please\n/model opus"), reply("a", "ok")], requests: [], turns: [turn("a", 1, "claude")] },
      CWD,
    );
    const selection = selectHandoff(records, 16_000)!;
    assert.equal(selection.included, 2);
    assert.equal(selection.omitted, 0);
    const text = renderHandoff(selection.package);
    assert.ok(text.startsWith(HEADER));
    assert.match(text, /\[r1\] user: please\n∕model opus/);
    assert.match(text, /nothing omitted/);
    assert.deepEqual(
      selection.package.records.map((r) => r.role),
      ["user", "assistant"],
    );
    assert.equal(selection.tokens, estimateTokens(text));
    assert.equal(selectHandoff([], 16_000), null);
  });

  test("over budget: keeps the first request, the last exchange and the latest command, lists the rest", () => {
    ordinal = 0;
    const items: Item[] = [user("t0", "ORIGINAL REQUEST")];
    const turns = [turn("t0", 1, "claude")];
    for (let i = 1; i <= 20; i++) {
      turns.push(turn(`t${i}`, i + 1, "claude"));
      items.push(user(`t${i}`, `question ${i} ${"q".repeat(240)}`), reply(`t${i}`, `answer ${i} ${"a".repeat(240)}`));
    }
    items.push(command("t20", "npm test", "x".repeat(5000)));
    turns.push(turn("t21", 22, "codex"));
    items.push(user("t21", "LAST QUESTION"), reply("t21", "LAST ANSWER"));
    const records = handoffRecords({ items, requests: [], turns }, CWD);
    const selection = selectHandoff(records, 1_200)!;
    const text = renderHandoff(selection.package);
    const cut = '…[r42: UTF-16 [21,3021) omitted. First missing block: thread_read {"ids":["r42"],"chunk":0}.]…';
    for (const kept of ["ORIGINAL REQUEST", "LAST QUESTION", "LAST ANSWER", "$ npm test", cut]) {
      assert.ok(text.includes(kept), `keeps ${kept}`);
    }
    assert.ok(selection.omitted > 0);
    assert.ok(selection.tokens <= 1_200, `${selection.tokens} within budget`);
    assert.match(text, /Left out to stay within budget .*: r2–r\d+/);
    // Oldest first, whatever the priority they were picked in.
    assert.ok(text.indexOf("ORIGINAL REQUEST") < text.indexOf("LAST QUESTION"));
  });

  test("a long message counts against the budget, down to a floor", () => {
    assert.equal(handoffBudget("hi"), 16_000 - 1);
    assert.equal(handoffBudget("hi", GUEST_HANDOFF_BUDGET_TOKENS), 6_000 - 1);
    assert.equal(handoffBudget("x".repeat(200_000)), 2_000);
    assert.equal(handoffBudget("x".repeat(200_000), GUEST_HANDOFF_BUDGET_TOKENS), 2_000);
  });

  test("an inline package goes before the message, which stays last", () => {
    ordinal = 0;
    const selection = selectHandoff(
      handoffRecords({ items: [user("a", "earlier")], requests: [], turns: [turn("a", 1, "codex")] }, CWD),
      16_000,
    )!;
    const text = withHandoff("now", selection.package);
    assert.ok(text.startsWith(HEADER));
    assert.ok(text.endsWith("=== New user message ===\nnow"));
    assert.equal(withHandoff("now", null), "now");
  });
});

const many = (n: number, text: (i: number) => string) => {
  ordinal = 0;
  const items: Item[] = [];
  for (let i = 0; i < n; i++) items.push(i % 2 === 0 ? user(`t${i}`, text(i)) : reply(`t${i - 1}`, text(i)));
  const turns = items.filter((i) => i.kind === "user_message").map((i, n2) => turn(i.turnId, n2 + 1, "claude"));
  return handoffRecords({ items, requests: [], turns }, CWD);
};

describe("handoff limits", () => {
  test("thousands of short records: the omitted list stays short and the package within budget, with content", () => {
    const selection = selectHandoff(
      many(2_000, (i) => `m${i}`),
      2_000,
    )!;
    assert.ok(selection.included > 0, "carries records");
    assert.ok(selection.tokens <= 2_000, `${selection.tokens} tokens`);
    assert.match(selection.package.footer, /r1–r|r2–r/);
  });

  test("never over 64 KB, even with a large budget and multi-byte text", () => {
    const selection = selectHandoff(
      many(6_000, (i) => `消息${i}${"字".repeat(40)}`),
      1_000_000,
    )!;
    const bytes = new TextEncoder().encode(renderHandoff(selection.package)).length;
    assert.ok(bytes <= 64 * 1024, `${bytes} bytes`);
    assert.ok(selection.omitted > 0);
  });

  test("records not read count as omitted, with their range", () => {
    ordinal = 0;
    const records = handoffRecords(
      { items: [user("a", "newest")], requests: [], turns: [turn("a", 1, "claude")] },
      CWD,
    );
    const selection = selectHandoff(records, 16_000, {
      count: 500,
      items: { from: 1, to: 600 },
      errors: { from: 3, to: 9 },
    })!;
    assert.equal(selection.omitted, 500);
    assert.match(selection.package.footer, /r1–r600, turn errors e3–e9 \(500 older records, not considered\)/);
  });

  test("a long command keeps its start and its output tail", () => {
    ordinal = 0;
    const records = handoffRecords(
      {
        items: [command("a", `echo ${"x".repeat(20_000)}`, "OUTPUT-END")],
        requests: [],
        turns: [turn("a", 1, "claude")],
      },
      CWD,
    );
    assert.ok(records[0]!.body.length < 9_000);
    assert.ok(records[0]!.body.endsWith("OUTPUT-END"));
  });

  test("a thousand failed turns: the omitted list stays bounded and still reaches the last record by id", () => {
    ordinal = 0;
    const items: Item[] = [];
    const turns: Turn[] = [];
    const errors: { turn: Turn; at: number }[] = [];
    for (let i = 1; i <= 1_000; i++) {
      const t = turn(`t${i}`, i, "codex", { status: "failed", error: `failure ${i}` });
      turns.push(t);
      const message = user(t.id, `try ${i}`);
      items.push(message);
      errors.push({ turn: t, at: message.ordinal });
    }
    const selection = selectHandoff(handoffRecords({ items, requests: [], turns, errors }, CWD), 2_000)!;
    const { footer } = selection.package;
    assert.ok(footer.length < 2_400, `${footer.length} characters`);
    assert.ok(selection.tokens <= 2_000);
    const included = new Set(selection.package.records.map((r) => /^\[(\w+)\]/.exec(r.text)![1]));
    const lastOmitted = (prefix: string) =>
      Array.from({ length: 1_000 }, (_, i) => `${prefix}${i + 1}`)
        .filter((id) => !included.has(id))
        .at(-1)!;
    assert.ok(footer.includes(`–${lastOmitted("e")}\n`), `errors reach ${lastOmitted("e")}`);
    assert.ok(footer.includes(`–${lastOmitted("r")};`), `items reach ${lastOmitted("r")}`);
  });
});

const OPUS = { ...TEST_MODEL, model: "claude-opus-5-5" };
const FABLE = { ...TEST_MODEL, model: "claude-fable-5-2" };
const ASTRA = { ...TEST_MODEL, provider: "codex" as const, model: "gpt-6.2-astra" };

describe("handoff authors", () => {
  test("replies name their concrete model; the user's messages never take their turn's model", () => {
    ordinal = 0;
    const main = turn("a", 1, "claude", { model: OPUS });
    const guestTurn = turn("b", 2, "claude", {
      model: FABLE,
      guest: { model: FABLE, invitedBy: "user", inviter: null, fromTurnId: null, chain: 0, requestId: null, asOf: 0 },
    });
    const invited = turn("c", 3, "codex", {
      model: ASTRA,
      guest: { model: ASTRA, invitedBy: "agent", inviter: OPUS, fromTurnId: "a", chain: 1, requestId: null, asOf: 0 },
    });
    const guestNote = (turnId: string, text: string, guest: NonNullable<Turn["guest"]>) =>
      user(turnId, text, { guest });
    const records = handoffRecords(
      {
        items: [
          user("a", "Plan the export"),
          reply("a", "Here is the plan."),
          guestNote("b", "Fable, is this sound?", guestTurn.guest!),
          reply("b", "Mostly."),
          guestNote("c", "Astra, what is the riskiest step?", invited.guest!),
          reply("c", "Step 3."),
        ],
        requests: [],
        turns: [main, guestTurn, invited],
      },
      CWD,
    );
    assert.deepEqual(
      records.map((r) => r.body),
      [
        "user: Plan the export",
        "reply (claude/claude-opus-5-5): Here is the plan.",
        "user (to claude/claude-fable-5-2, for this one reply): Fable, is this sound?",
        "reply (claude/claude-fable-5-2): Mostly.",
        "claude/claude-opus-5-5 invited codex/gpt-6.2-astra to reply: Astra, what is the riskiest step?",
        "reply (codex/gpt-6.2-astra): Step 3.",
      ],
    );
    // The user's words carry no model, not even their turn's; an invitation is the inviting model's.
    assert.deepEqual(
      records.map((r) => [r.authorRole, r.provider, r.model]),
      [
        ["user", null, null],
        ["assistant", "claude", "claude-opus-5-5"],
        ["user", null, null],
        ["assistant", "claude", "claude-fable-5-2"],
        ["agent", "claude", "claude-opus-5-5"],
        ["assistant", "codex", "gpt-6.2-astra"],
      ],
    );
  });

  test("a delegating agent's and Suco's messages carry no model either", () => {
    ordinal = 0;
    const records = handoffRecords(
      {
        items: [user("a", "do the task", { origin: "agent" }), user("b", "task done", { origin: "system" })],
        requests: [],
        turns: [turn("a", 1, "codex"), turn("b", 2, "codex")],
      },
      CWD,
    );
    assert.deepEqual(
      records.map((r) => [r.body, r.authorRole, r.model]),
      [
        ["delegating agent: do the task", "agent", null],
        ["suco: task done", "system", null],
      ],
    );
  });
});

describe("long records", () => {
  test("a cut names the record, the UTF-16 range left out and the chunk to read (S10's r161)", () => {
    ordinal = 160;
    const text = `${"a".repeat(6_920)}The staging port is 8473.${"b".repeat(16_036 - 6_920 - 25)}`;
    assert.equal(text.length, 16_036);
    const [record] = handoffRecords(
      { items: [reply("a", text)], requests: [], turns: [turn("a", 1, "codex", { model: ASTRA })] },
      CWD,
    );
    assert.equal(record?.id, "r161");
    const marker =
      '…[r161: UTF-16 [6000,14036) omitted. First missing block: thread_read {"ids":["r161"],"chunk":3}.]…';
    assert.ok(record!.body.includes(marker), record!.body.slice(5_990, 6_200));
    assert.ok(!record!.body.includes("8473"), "the middle is left out");
    assert.equal(record!.text, text, "the whole text stays on the record for thread_read");
    // The chunk the cut names starts where the cut does and holds the missing sentence.
    const chunk = chunkOf(text, 3)!;
    assert.deepEqual([chunk.start, chunk.endExclusive, chunk.nextChunk], [6_000, 8_000, 4]);
    assert.ok(chunk.text.includes("The staging port is 8473."));
  });

  test("another thread's records name it in the hint", () => {
    const cut = clip("r5", "x".repeat(9_000), 6_000, 2_000, "other");
    assert.ok(cut.includes('thread_read {"threadId":"other","ids":["r5"],"chunk":3}'), cut.slice(5_990, 6_120));
  });

  test("a cut never splits a surrogate pair", () => {
    const emoji = "😀";
    // The head would end between the halves of the emoji at 5999–6000, the tail start between those of the last one.
    const text = `${"a".repeat(5_999)}${emoji}${"b".repeat(3_000)}${emoji}${"c".repeat(1_999)}`;
    const cut = clip("r1", text, 6_000, 2_000);
    assert.ok(isWellFormedText(cut), "no lone surrogate");
    assert.ok(cut.startsWith(`${"a".repeat(5_999)}…[r1: UTF-16 [5999,`), "the head stops before the pair");
    assert.ok(cut.endsWith(`.]…${"c".repeat(1_999)}`), "the tail starts after the pair");
    const end = text.length - 1_999;
    assert.ok(
      cut.includes(`[5999,${end}) omitted. First missing block: thread_read {"ids":["r1"],"chunk":2}`),
      "the range left out holds both pairs whole",
    );
  });

  test("chunks of text with emoji across their edges join back to the text, each well-formed", () => {
    const emoji = "👩‍💻";
    // Pairs straddle the 2000 and 4000 boundaries.
    const text = `${"x".repeat(1_999)}${emoji}${"y".repeat(1_995)}🎉${"z".repeat(10)}`;
    const count = chunkCount(text);
    const chunks = Array.from({ length: count }, (_, i) => chunkOf(text, i)!);
    assert.equal(chunks.map((c) => c.text).join(""), text, "nothing lost or repeated");
    for (const c of chunks) assert.ok(isWellFormedText(c.text), `chunk at ${c.start} well-formed`);
    for (const [i, c] of chunks.entries()) {
      assert.equal(c.nextChunk, i < count - 1 ? i + 1 : null);
      if (i > 0) assert.equal(c.start, chunks[i - 1]!.endExclusive);
    }
    assert.equal(chunks[1]!.start, 2_000 + 1, "moved past the pair at 1999–2000");
    assert.equal(chunkOf(text, count), null, "past the end");
    assert.deepEqual(chunkOf("", 0), { start: 0, endExclusive: 0, totalLength: 0, nextChunk: null, text: "" });
    assert.equal(chunkCount("x".repeat(CHUNK_UNITS)), 1);
    assert.equal(chunkCount("x".repeat(CHUNK_UNITS + 1)), 2);
  });

  test("many long replies: the package stays within 16k estimated tokens and 64 KiB, each cut with its hint", () => {
    ordinal = 0;
    const items: Item[] = [];
    const turns: Turn[] = [];
    for (let i = 1; i <= 30; i++) {
      turns.push(turn(`t${i}`, i, i % 2 ? "claude" : "codex", { model: i % 2 ? OPUS : ASTRA }));
      items.push(user(`t${i}`, `question ${i}`), reply(`t${i}`, `answer ${i} ${"字".repeat(20_000)}`));
    }
    const selection = selectHandoff(handoffRecords({ items, requests: [], turns }, CWD), HANDOFF_BUDGET_TOKENS)!;
    const text = renderHandoff(selection.package);
    assert.ok(selection.tokens <= HANDOFF_BUDGET_TOKENS, `${selection.tokens} tokens`);
    assert.ok(new TextEncoder().encode(text).length <= HANDOFF_MAX_BYTES, "within 64 KiB");
    assert.match(text, /First missing block: thread_read \{"ids":\["r\d+"\],"chunk":3\}/);
    assert.ok(selection.omitted > 0);
  });

  test("handoffRecords filters antigravity tool_call/other/update_steps while preserving other providers and MCP", () => {
    ordinal = 0;
    const turns = [turn("t-agy", 1, "antigravity"), turn("t-codex", 2, "codex")];
    const items: Item[] = [
      {
        ...meta("t-agy"),
        kind: "tool_call",
        tool: { kind: "other", name: "update_steps", input: { steps: [{ title: "a", status: "done" }] } },
        status: "completed",
        output: null,
      },
      {
        ...meta("t-agy"),
        kind: "tool_call",
        tool: { kind: "mcp", server: "ext", tool: "update_steps", input: { ok: true } },
        status: "completed",
        output: null,
      },
      {
        ...meta("t-codex"),
        kind: "tool_call",
        tool: { kind: "other", name: "update_steps", input: { steps: [] } },
        status: "completed",
        output: null,
      },
    ];
    const records = handoffRecords({ items, requests: [], turns }, CWD);
    assert.equal(records.length, 2);
    assert.ok(records.some((r) => r.text.startsWith("ext.update_steps")));
    assert.ok(records.some((r) => r.provider === "codex" && r.text.startsWith("update_steps")));
  });

  test("handoffRecords renders artifact_delivery items and rewrites bound refs to short handles when formatRef is provided", () => {
    ordinal = 0;
    const ref = {
      kind: "artifact_revision" as const,
      environmentId: "11111111-1111-4111-8111-111111111111",
      artifactId: "22222222-2222-4222-8222-222222222222",
      revisionId: "33333333-3333-4333-8333-333333333333",
      manifestId: "44444444-4444-4444-8444-444444444444",
      entryPath: "preview.html",
      title: "Preview",
      artifactKind: "html" as const,
      mime: "text/html",
      size: 120,
    };
    const longUri = `suco://artifact/${ref.artifactId}/${ref.revisionId}`;
    const shortHandle = "suco://ref/7-4";
    const turns = [turn("t1", 1, "codex")];
    const items: Item[] = [
      {
        ...meta("t1"),
        kind: "user_message",
        text: `Check [old](${longUri}) and \`${longUri}\``,
        origin: "user",
        resources: [],
        taskId: null,
        references: [],
        inlineAssets: [{ target: longUri, ref }],
      },
      {
        ...meta("t1"),
        kind: "artifact_delivery",
        resources: [ref],
      },
      {
        ...meta("t1"),
        kind: "assistant_message",
        text: `Updated [Preview](${longUri})`,
        resources: [ref],
        assetTargets: [longUri],
      },
    ];
    const records = handoffRecords({ items, requests: [], turns }, CWD, {
      formatRef: () => shortHandle,
    });
    assert.equal(records.length, 3);
    assert.equal(records[0]!.kind, "user");
    assert.equal(records[0]!.text, `Check [old](${shortHandle}) and \`${longUri}\``);
    assert.equal(records[1]!.kind, "delivery");
    assert.ok(records[1]!.text.includes(shortHandle));
    assert.equal(records[1]!.text.includes(ref.artifactId), false);
    assert.equal(records[2]!.kind, "reply");
    assert.equal(records[2]!.text, `Updated [Preview](${shortHandle})`);
  });
});

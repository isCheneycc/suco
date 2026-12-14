import assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessEvent } from "../contract.ts";
import { CODEX_REASONING_SUMMARY, CodexSession, codexSideRequest, codexThreadParams } from "./adapter.ts";
import { CodexThreadMapper } from "./mapping.ts";
import type { Notification } from "./protocol.ts";

// Reasoning summaries on Codex, as codex-cli 0.174.0 sends them (checked 2026-12-09 with `codex app-server`,
// gpt-6-luna at high): `summaryTextDelta` per part (`summaryIndex`), a `summaryPartAdded` before each later part, and
// the reasoning item's `summary` (one string per part, each a bold title) on `item/completed`.

const THREAD = "th-1";
const SETTINGS = { model: "gpt-6-luna", effort: "low", serviceTier: "default" };

test("every way a thread starts asks for reasoning summaries: thread/start, resume and a side chat's fork", () => {
  const common = codexThreadParams({ cwd: "/w", permissionMode: "ask", suco: null }, SETTINGS);
  assert.deepEqual(common.config, { model_reasoning_effort: "low", model_reasoning_summary: "auto" });
  assert.equal(CODEX_REASONING_SUMMARY, "auto");
  const fork = codexSideRequest({ mainNativeId: "main-1", preface: null, pendingMessage: null }, common);
  const fresh = codexSideRequest({ mainNativeId: null, preface: null, pendingMessage: null }, common);
  assert.equal(obj(fork.params.config).model_reasoning_summary, "auto");
  assert.equal(obj(fresh.params.config).model_reasoning_summary, "auto");
  // Next to Suco's server, which still goes in the same config.
  const suco = codexThreadParams(
    { cwd: "/w", permissionMode: "ask", suco: { url: "http://127.0.0.1:1/mcp", token: "t", instructions: "I" } },
    SETTINGS,
  );
  assert.equal(obj(suco.config).model_reasoning_summary, "auto");
  assert.equal(obj(suco.config)["mcp_servers.suco.url"], "http://127.0.0.1:1/mcp");
  assert.equal(suco.developerInstructions, "I");
});

test("turn/start and the settings a /goal applies ask for them too (a thread resumed while loaded keeps its own)", async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: `turn-${requests.length}` } };
      if (method === "thread/goal/set") return { goal: null };
      return {};
    },
  };
  const adapter = { log: () => {}, forget: () => {}, closing: () => {}, resolveSelection: () => SETTINGS };
  const session = new CodexSession(adapter as never, server as never, THREAD, {
    threadId: "suco-1",
    cwd: "/w",
    resume: null,
    selection: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });
  await session.startTurn({ inputId: "a", text: "hi", attachments: [] });
  assert.equal(requests.find((r) => r.method === "turn/start")?.params.summary, "auto");
  session.handle({
    method: "turn/completed",
    params: { threadId: THREAD, turn: { id: "x", status: "completed", items: [], error: null } },
  } as never);
  await session.startTurn({ inputId: "b", text: "/goal tests pass", attachments: [] });
  assert.equal(requests.find((r) => r.method === "thread/settings/update")?.params.summary, "auto");
});

function mapped(frames: [string, Record<string, unknown>][]): HarnessEvent[] {
  const mapper = new CodexThreadMapper(THREAD);
  mapper.expectTurn("in-1");
  const n = (method: string, params: Record<string, unknown>) =>
    mapper.map({ method, params: { threadId: THREAD, ...params } } as Notification);
  return [
    ...n("turn/started", { turn: { id: "t1", status: "inProgress", items: [] } }),
    ...frames.flatMap(([method, params]) => n(method, { turnId: "t1", ...params })),
  ];
}
const delta = (itemId: string, summaryIndex: number, text: string): [string, Record<string, unknown>] => [
  "item/reasoning/summaryTextDelta",
  { itemId, summaryIndex, delta: text },
];
const partAdded = (itemId: string, summaryIndex: number): [string, Record<string, unknown>] => [
  "item/reasoning/summaryPartAdded",
  { itemId, summaryIndex },
];
const completed = (itemId: string, summary: string[]): [string, Record<string, unknown>] => [
  "item/completed",
  { item: { type: "reasoning", id: itemId, summary, content: [] } },
];
const reasoning = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.type === "reasoning.delta" || e.type === "reasoning.completed" ? [[e.type, e.text]] : []));
const streamed = (events: HarnessEvent[], itemId: string) =>
  events.map((e) => (e.type === "reasoning.delta" && e.itemId === itemId ? e.text : "")).join("");
const final = (events: HarnessEvent[], itemId: string) =>
  events.find(
    (e): e is Extract<HarnessEvent, { type: "reasoning.completed" }> =>
      e.type === "reasoning.completed" && e.itemId === itemId,
  );

test("one part: streamed as it comes, then completed with the same text", () => {
  const events = mapped([
    delta("rs_1", 0, "**Checking"),
    delta("rs_1", 0, " parity**"),
    completed("rs_1", ["**Checking parity**"]),
  ]);
  assert.deepEqual(reasoning(events), [
    ["reasoning.delta", "**Checking"],
    ["reasoning.delta", " parity**"],
    ["reasoning.completed", "**Checking parity**"],
  ]);
});

test("several parts: each later part starts a new paragraph, streamed and completed alike", () => {
  const events = mapped([
    delta("rs_1", 0, "**Enumerating Pell solutions**"),
    partAdded("rs_1", 1),
    delta("rs_1", 1, "**Checking"),
    delta("rs_1", 1, " Pell solutions**"),
    partAdded("rs_1", 2),
    delta("rs_1", 2, "**Done**"),
    completed("rs_1", ["**Enumerating Pell solutions**", "**Checking Pell solutions**", "**Done**"]),
  ]);
  const text = "**Enumerating Pell solutions**\n\n**Checking Pell solutions**\n\n**Done**";
  assert.equal(streamed(events, "rs_1"), text);
  assert.equal(final(events, "rs_1")?.text, text);
  assert.equal(events.filter((e) => e.type === "reasoning.completed").length, 1, "completed once");
});

test("a second reasoning item starts without a break; an empty summary leaves no reasoning at all", () => {
  const events = mapped([
    delta("rs_1", 0, "**A**"),
    partAdded("rs_1", 1),
    delta("rs_1", 1, "**B**"),
    completed("rs_1", ["**A**", "**B**"]),
    delta("rs_2", 0, "**C**"),
    completed("rs_2", ["**C**"]),
    // A model with nothing to summarize (gpt-6.2-sol at low): an item with no parts, no text.
    ["item/started", { item: { type: "reasoning", id: "rs_3", summary: [], content: [] } }],
    completed("rs_3", []),
    // Empty parts are skipped, not turned into blank paragraphs.
    completed("rs_4", ["", "**D**", ""]),
  ]);
  assert.equal(streamed(events, "rs_2"), "**C**");
  assert.equal(final(events, "rs_2")?.text, "**C**");
  assert.equal(final(events, "rs_3"), undefined);
  assert.equal(final(events, "rs_4")?.text, "**D**");
  assert.equal(events.filter((e) => e.type === "reasoning.delta" && e.text === "").length, 0, "no empty delta");
});

test("a part's first text after the turn ended is not taken for a later part of an earlier one", () => {
  const mapper = new CodexThreadMapper(THREAD);
  const n = (method: string, params: Record<string, unknown>) =>
    mapper.map({ method, params: { threadId: THREAD, ...params } } as Notification);
  mapper.expectTurn("in-1");
  n("turn/started", { turn: { id: "t1", status: "inProgress", items: [] } });
  n("item/reasoning/summaryTextDelta", { turnId: "t1", itemId: "rs_1", summaryIndex: 1, delta: "**A**" });
  // Interrupted before the item completed: the turn's end lets go of what it streamed.
  n("turn/completed", { turn: { id: "t1", status: "interrupted", items: [], error: null } });
  mapper.expectTurn("in-2");
  n("turn/started", { turn: { id: "t2", status: "inProgress", items: [] } });
  const events = n("item/reasoning/summaryTextDelta", {
    turnId: "t2",
    itemId: "rs_1",
    summaryIndex: 0,
    delta: "**B**",
  });
  assert.deepEqual(reasoning(events), [["reasoning.delta", "**B**"]]);
});

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

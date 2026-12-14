import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { ClaudeAdapter, forkedUuids, type SessionFiles } from "./adapter.ts";

// Copying a Claude Code session for a rollback or a fork: the SDK's static `forkSession` renumbers every
// message, so the copy's uuids are matched to the original's by position and content.

type Message = { type: string; uuid: string; message: unknown };
const msg = (type: string, uuid: string, text: string): Message => ({
  type,
  uuid,
  message: { role: type, content: text },
});

function adapter(sessions: Map<string, Message[]>, logs: string[] = []) {
  const forks: { from: string; upTo: string }[] = [];
  const files: SessionFiles = {
    messages: async (id) => sessions.get(id) ?? [],
    fork: async (id, upTo) => {
      forks.push({ from: id, upTo });
      const chain = sessions.get(id) ?? [];
      const end = chain.findIndex((m) => m.uuid === upTo) + 1;
      const copy = `${id}-copy${forks.length}`;
      sessions.set(
        copy,
        chain.slice(0, end).map((m) => ({ ...m, uuid: `${m.uuid}'` })),
      );
      return copy;
    },
  };
  const claude = new ClaudeAdapter({
    processes: {} as ProcessSupervisor,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
    path: async () => "",
    sessionFiles: files,
  });
  return { claude, forks };
}

const CHAIN = [
  msg("user", "u1", "first"),
  msg("assistant", "a1", "one"),
  msg("user", "u2", "second"),
  msg("assistant", "a2", "two"),
];

test("a copy cut after a turn's last message keeps that chain, each uuid matched to the copy's", async () => {
  const sessions = new Map([["s1", CHAIN]]);
  const { claude, forks } = adapter(sessions);
  const copy = await claude.forkConversation({
    nativeThreadId: "s1",
    cwd: "/w",
    upTo: { nativeTurnId: null, anchor: "a1" },
  });
  assert.deepEqual(forks, [{ from: "s1", upTo: "a1" }]);
  assert.equal(copy.nativeThreadId, "s1-copy1");
  assert.deepEqual(
    [...copy.anchors!],
    [
      ["u1", "u1'"],
      ["a1", "a1'"],
    ],
  );
  const last = await claude.forkConversation({
    nativeThreadId: "s1",
    cwd: "/w",
    upTo: { nativeTurnId: null, anchor: "a2" },
  });
  assert.equal(last.anchors?.get("a2"), "a2'");
});

test("a copy that is not what was read up to the cut (the session went on, or changed) is not taken", async () => {
  // The copy holds more than the chain up to the cut (a message came in between) or differs from it.
  const grown: SessionFiles = {
    messages: async (id) => (id === "s1" ? CHAIN : [...CHAIN.slice(0, 2), msg("user", "x", "extra")]),
    fork: async () => "s1-copy",
  };
  const strict = new ClaudeAdapter({
    processes: {} as ProcessSupervisor,
    log: () => {},
    path: async () => "",
    sessionFiles: grown,
  });
  await assert.rejects(
    strict.forkConversation({ nativeThreadId: "s1", cwd: "/w", upTo: { nativeTurnId: null, anchor: "a1" } }),
    /does not line up/,
  );
});

test("no cut point, or one the session does not have, is refused before anything is copied", async () => {
  const { claude, forks } = adapter(new Map([["s1", CHAIN]]));
  await assert.rejects(
    claude.forkConversation({ nativeThreadId: "s1", cwd: "/w", upTo: { nativeTurnId: "n", anchor: null } }),
    /no message id/,
  );
  await assert.rejects(
    claude.forkConversation({ nativeThreadId: "s1", cwd: "/w", upTo: { nativeTurnId: null, anchor: "gone" } }),
    /has no message gone/,
  );
  assert.deepEqual(forks, []);
});

test("copies that do not line up message for message give no uuids rather than guessed ones", () => {
  assert.deepEqual(forkedUuids(CHAIN.slice(0, 2), [msg("user", "x", "first")]).size, 0);
  assert.deepEqual(
    forkedUuids(CHAIN.slice(0, 2), [msg("user", "x", "first"), msg("assistant", "y", "changed")]).size,
    0,
  );
  assert.deepEqual([...forkedUuids(CHAIN.slice(0, 1), [msg("user", "x", "first")])], [["u1", "x"]]);
});

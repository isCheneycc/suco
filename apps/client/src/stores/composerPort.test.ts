import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_DELEGATION_DEPTH, type Item, type ModelSelection, type QueueEntry } from "@suco/protocol/client";
import {
  canNameModels,
  type ComposerPort,
  editQueuedInComposer,
  editSentInComposer,
  focusComposer,
  followUpWith,
  insertInComposer,
  insertModelTag,
  mentionableProviders,
  pendingPromoteConflictIds,
  putBackSentInComposer,
  registerComposerPort,
  transferComposerDraft,
} from "./composerPort.ts";
import type { ComposerTag } from "./composerText.ts";

describe("composerPort", () => {
  test("provides safe no-op fallbacks when unregistered", async () => {
    assert.equal(insertModelTag(null, { kind: "model", text: "@m", label: "m", detail: "Codex" }), false);
    assert.equal(pendingPromoteConflictIds().size, 0);
    assert.deepEqual(mentionableProviders(), []);
    insertInComposer("t1", "hello");
    focusComposer("t1");
    followUpWith("t1", {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: null,
      speed: null,
      ultracode: false,
    });
    await transferComposerDraft("s1", "c1");
  });

  test("forwards every imperative API to the registered port and restores fallback on unregister", async () => {
    const calls: string[] = [];
    const conflicts = new Set(["side-1"]);
    const model: ModelSelection = {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: null,
      speed: null,
      ultracode: false,
    };
    const tag: ComposerTag = { kind: "model", text: "@Astra", label: "Astra", detail: "Codex" };
    const queueEntry = { id: "q1", threadId: "t1" } as QueueEntry;
    const userMessage = { id: "m1", kind: "user_message", threadId: "t1" } as Extract<Item, { kind: "user_message" }>;

    const port: ComposerPort = {
      insertInComposer(threadId, text, options) {
        calls.push(`insert:${threadId}:${text}:${String(options?.focus)}:${String(options?.deferWhileSubmitting)}`);
      },
      focusComposer(threadId) {
        calls.push(`focus:${threadId ?? "home"}`);
      },
      insertModelTag(threadId, t) {
        calls.push(`tag:${threadId ?? "home"}:${t.label}`);
        return true;
      },
      followUpWith(threadId, m) {
        calls.push(`followUp:${threadId}:${m.model}`);
      },
      async transferComposerDraft(from, to) {
        calls.push(`transfer:${from}->${to}`);
      },
      pendingPromoteConflictIds: () => conflicts,
      async editQueuedInComposer(entry) {
        calls.push(`editQueued:${entry.id}`);
      },
      async editSentInComposer(msg, sentTo, _rollBack, restoreOnDone) {
        calls.push(`editSent:${msg.id}:${sentTo?.model ?? "none"}:${String(restoreOnDone)}`);
      },
      putBackSentInComposer(msg, sentTo) {
        calls.push(`putBack:${msg.id}:${sentTo?.model ?? "none"}`);
      },
      mentionableProviders: () => [{ provider: "codex", name: "Codex", models: [] }],
    };

    const unregister = registerComposerPort(port);

    insertInComposer("t1", "note");
    insertInComposer("t1", "quiet", { focus: false, deferWhileSubmitting: true });
    focusComposer(null);
    assert.equal(insertModelTag("t1", tag), true);
    followUpWith("t1", model);
    await transferComposerDraft("s1", "c1");
    assert.equal(pendingPromoteConflictIds(), conflicts);
    await editQueuedInComposer(queueEntry);
    await editSentInComposer(userMessage, model, async () => true, false);
    putBackSentInComposer(userMessage, null);
    assert.equal(mentionableProviders().length, 1);

    assert.deepEqual(calls, [
      "insert:t1:note:undefined:undefined",
      "insert:t1:quiet:false:true",
      "focus:home",
      "tag:t1:Astra",
      "followUp:t1:gpt-6.3-astra",
      "transfer:s1->c1",
      "editQueued:q1",
      "editSent:m1:gpt-6.3-astra:false",
      "putBack:m1:none",
    ]);

    // Stale unregister must not clear a replacement port.
    const secondPort: ComposerPort = { ...port, insertModelTag: () => false };
    const unregisterSecond = registerComposerPort(secondPort);
    unregister();
    assert.equal(pendingPromoteConflictIds(), conflicts);

    unregisterSecond();
    assert.equal(pendingPromoteConflictIds().size, 0);
    assert.deepEqual(mentionableProviders(), []);
  });

  test("canNameModels enforces nesting depth and excludes side chats", () => {
    assert.equal(canNameModels(null), true);
    assert.equal(canNameModels({ depth: 0, origin: "user" }), true);
    assert.equal(canNameModels({ depth: MAX_DELEGATION_DEPTH - 1, origin: "user" }), true);
    assert.equal(canNameModels({ depth: MAX_DELEGATION_DEPTH, origin: "user" }), false);
    assert.equal(canNameModels({ depth: 0, origin: "side" }), false);
  });
});

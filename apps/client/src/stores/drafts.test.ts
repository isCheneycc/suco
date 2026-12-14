import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWellFormedText } from "@suco/protocol";
import type { DocNode } from "../features/session/composerText.ts";
import {
  createDraftPersistence,
  DRAFTS_STORAGE_KEY,
  type DraftStorage,
  fitDraftToLimit,
  HOME_DRAFT_KEY,
  parseDrafts,
  pruneDraftEntries,
  serializeDrafts,
  type StoredDraft,
  threadDraftKey,
} from "./drafts.ts";

const paragraph = (text: string): DocNode => ({
  type: "doc",
  content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }],
});

const taggedDoc = (): DocNode => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "请 " },
        {
          type: "tag",
          attrs: {
            kind: "model",
            text: "@Codex{suco-model:codex/gpt-6.2-sol}",
            label: "Codex",
            detail: "Codex",
          },
        },
        { type: "text", text: " 看下 " },
        {
          type: "tag",
          attrs: {
            kind: "file",
            text: "@src/app.ts",
            label: "@src/app.ts",
            detail: "src/app.ts",
          },
        },
      ],
    },
  ],
});

function memoryStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  let sets = 0;
  let removes = 0;
  const storage: DraftStorage = {
    async getItem(key) {
      return store.get(key) ?? null;
    },
    async setItem(key, value) {
      sets++;
      store.set(key, value);
    },
    async removeItem(key) {
      removes++;
      store.delete(key);
    },
  };
  return { storage, store, stats: () => ({ sets, removes }) };
}

describe("draft serialization and validation", () => {
  test("round-trips rich ComposerDoc with inline @model and @file tags", () => {
    const doc = { source: false, json: taggedDoc() };
    const t1 = threadDraftKey("t1");
    const entries = new Map<string, StoredDraft>([
      [t1, { doc, text: "请 @Codex{suco-model:codex/gpt-6.2-sol} 看下 @src/app.ts", updatedAt: 100 }],
      [HOME_DRAFT_KEY, { doc: { source: true, json: paragraph("新对话草稿") }, text: "新对话草稿", updatedAt: 200 }],
    ]);
    const raw = serializeDrafts(entries);
    const parsed = parseDrafts(raw);
    assert.deepEqual(parsed.get(t1), entries.get(t1));
    assert.deepEqual(parsed.get(HOME_DRAFT_KEY), entries.get(HOME_DRAFT_KEY));
  });

  test("skips empty docs and tolerates corrupted JSON or individual malformed entries", () => {
    assert.equal(parseDrafts(null).size, 0);
    assert.equal(parseDrafts("{bad json").size, 0);
    assert.equal(parseDrafts(JSON.stringify({ version: 2, entries: {} })).size, 0);

    const mixed = JSON.stringify({
      version: 1,
      entries: {
        [threadDraftKey("good")]: {
          doc: { source: false, json: paragraph("keep me") },
          text: "keep me",
          updatedAt: 50,
        },
        [threadDraftKey("empty")]: { doc: { source: false, json: paragraph("   ") }, text: "   ", updatedAt: 60 },
        [threadDraftKey("badDoc")]: { doc: { source: "yes", json: { type: "doc" } }, text: "x", updatedAt: 70 },
        [threadDraftKey("notDoc")]: { doc: { source: false, json: { type: "paragraph" } }, text: "x", updatedAt: 80 },
        [threadDraftKey("badTime")]: { doc: { source: false, json: paragraph("hi") }, text: "hi", updatedAt: "soon" },
      },
    });
    const parsed = parseDrafts(mixed);
    assert.deepEqual([...parsed.keys()], [threadDraftKey("good")]);
  });

  test("enforces LRU max entries, total byte budget, and surrogate-safe single draft truncation", () => {
    const entries = new Map<string, StoredDraft>();
    for (let i = 1; i <= 5; i++) {
      entries.set(threadDraftKey(`t${i}`), {
        doc: { source: true, json: paragraph(`draft ${i}`) },
        text: `draft ${i}`,
        updatedAt: i * 10,
      });
    }
    const raw = serializeDrafts(entries, { maxEntries: 3 });
    const parsed = parseDrafts(raw, { maxEntries: 3 });
    assert.deepEqual([...parsed.keys()].toSorted(), [threadDraftKey("t3"), threadDraftKey("t4"), threadDraftKey("t5")]);

    // Total payload byte budget evicts oldest entries first while keeping newest intact.
    const bulky = new Map<string, StoredDraft>();
    for (let i = 1; i <= 10; i++) {
      const body = `entry-${i}-` + "x".repeat(600);
      bulky.set(threadDraftKey(`b${i}`), {
        doc: { source: true, json: paragraph(body) },
        text: body,
        updatedAt: i * 10,
      });
    }
    const cappedRaw = serializeDrafts(bulky, { maxEntries: 100, maxBytes: 4096, maxTotalBytes: 4000 });
    assert.ok(new TextEncoder().encode(cappedRaw).length <= 4000);
    const cappedParsed = parseDrafts(cappedRaw);
    assert.ok(cappedParsed.has(threadDraftKey("b10")));
    assert.equal(cappedParsed.has(threadDraftKey("b1")), false);

    const hugeText = "😀".repeat(20_000);
    const huge: StoredDraft = {
      doc: { source: false, json: paragraph(hugeText) },
      text: hugeText,
      updatedAt: 1,
    };
    const fitted = fitDraftToLimit(huge, 4 * 1024);
    assert.ok(fitted !== null);
    assert.ok(new TextEncoder().encode(JSON.stringify(fitted)).length <= 4 * 1024);
    assert.equal(isWellFormedText(fitted.text), true, "no split surrogate pair");
    assert.ok(fitted.text.length > 0);
  });

  test("namespaces thread ID 'home' separately from HOME_DRAFT_KEY and prunes deleted threads", () => {
    const threadNamedHome = threadDraftKey("home");
    assert.notEqual(threadNamedHome, HOME_DRAFT_KEY);

    const entries = new Map<string, StoredDraft>([
      [
        HOME_DRAFT_KEY,
        { doc: { source: false, json: paragraph("home composer") }, text: "home composer", updatedAt: 1 },
      ],
      [threadNamedHome, { doc: { source: false, json: paragraph("thread home") }, text: "thread home", updatedAt: 2 }],
      [threadDraftKey("keep"), { doc: { source: false, json: paragraph("a") }, text: "a", updatedAt: 3 }],
      [threadDraftKey("gone"), { doc: { source: false, json: paragraph("b") }, text: "b", updatedAt: 4 }],
      ["legacy-unprefixed", { doc: { source: false, json: paragraph("old") }, text: "old", updatedAt: 5 }],
    ]);
    assert.equal(pruneDraftEntries(entries, new Set(["keep", "home"])), true);
    assert.deepEqual([...entries.keys()].toSorted(), [HOME_DRAFT_KEY, threadNamedHome, threadDraftKey("keep")]);
    assert.equal(pruneDraftEntries(entries, new Set(["keep", "home"])), false);

    // Deleting thread "home" removes its draft without touching HOME_DRAFT_KEY.
    assert.equal(pruneDraftEntries(entries, new Set(["keep"])), true);
    assert.deepEqual([...entries.keys()].toSorted(), [HOME_DRAFT_KEY, threadDraftKey("keep")]);
  });
});

describe("draft persistence controller", () => {
  test("debounces typing, flushes immediately on demand, reloads across restarts, and clears by rev or clearAll", async () => {
    const timers: { fn: () => void; cleared: boolean }[] = [];
    const mem = memoryStorage();
    let clock = 100;

    const p1 = createDraftPersistence({
      storage: mem.storage,
      debounceMs: 300,
      now: () => ++clock,
      setTimer: (fn) => {
        const handle = { fn, cleared: false };
        timers.push(handle);
        return handle;
      },
      clearTimer: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
    });
    await p1.load();

    const t1 = threadDraftKey("t1");
    const t2 = threadDraftKey("t2");
    const t3 = threadDraftKey("t3");

    // Debounced writes coalesce and do not hit Storage before timer fires or flush().
    await p1.set(t1, { source: false, json: paragraph("hello") }, "hello");
    await p1.set(t1, { source: false, json: taggedDoc() }, "请 @Codex{suco-model:codex/gpt-6.2-sol} 看下 @src/app.ts");
    assert.equal(mem.stats().sets, 0);
    assert.equal(timers[0]!.cleared, true);

    await p1.set(HOME_DRAFT_KEY, { source: true, json: paragraph("draft on home") }, "draft on home");
    await p1.flush();
    assert.equal(mem.stats().sets, 1);
    assert.ok(mem.store.has(DRAFTS_STORAGE_KEY));

    // Simulate app restart with fresh persistence instance over the same storage.
    const p2 = createDraftPersistence({ storage: mem.storage, debounceMs: 300 });
    await p2.load();
    assert.deepEqual(p2.get(t1)?.doc.json, taggedDoc());
    assert.equal(p2.get(HOME_DRAFT_KEY)?.text, "draft on home");

    // Move home draft to new thread preserves rev, so rev-checked clear matches after send.
    const homeRev = p2.get(HOME_DRAFT_KEY)!.rev;
    await p2.move(HOME_DRAFT_KEY, t2);
    assert.equal(p2.get(HOME_DRAFT_KEY), undefined);
    assert.equal(p2.get(t2)?.text, "draft on home");
    assert.equal(p2.get(t2)?.rev, homeRev);

    await p2.delete(t2, { expectedRev: homeRev + 999, immediate: true });
    assert.equal(p2.get(t2)?.text, "draft on home", "mismatched rev preserves newer typing");
    await p2.delete(t2, { expectedRev: homeRev, immediate: true });
    assert.equal(p2.get(t2), undefined);

    // Prune orphan threads.
    await p2.prune(new Set(["other"]));
    assert.equal(p2.get(t1), undefined);

    // Clear all removes key from storage.
    await p2.set(t3, { source: false, json: paragraph("temp") }, "temp", { immediate: true });
    assert.ok(mem.store.has(DRAFTS_STORAGE_KEY));
    await p2.clearAll();
    assert.equal(p2.size(), 0);
    assert.equal(mem.store.has(DRAFTS_STORAGE_KEY), false);
  });

  test("preserves full oversized draft in memory while truncating only on disk, and clears cleanly after home move", async () => {
    const mem = memoryStorage();
    const p = createDraftPersistence({ storage: mem.storage, maxBytes: 1024 });
    await p.load();

    const longText = "A".repeat(4000);
    await p.set(HOME_DRAFT_KEY, { source: false, json: paragraph(longText) }, longText, { immediate: true });
    // In memory, the full 4000-char draft is NOT truncated.
    assert.equal(p.get(HOME_DRAFT_KEY)?.text.length, 4000);
    const rev = p.get(HOME_DRAFT_KEY)!.rev;

    // On disk, the persisted copy fits within 1024 bytes.
    const reloaded = createDraftPersistence({ storage: mem.storage, maxBytes: 1024 });
    await reloaded.load();
    assert.ok((reloaded.get(HOME_DRAFT_KEY)?.text.length ?? 0) > 0);
    assert.ok((reloaded.get(HOME_DRAFT_KEY)?.text.length ?? 4000) < 4000);

    // Moving home draft to new thread and clearing by rev removes it cleanly even though it exceeded maxBytes.
    const newThread = threadDraftKey("t-long");
    await p.move(HOME_DRAFT_KEY, newThread);
    assert.equal(p.get(newThread)?.text.length, 4000);
    await p.delete(newThread, { expectedRev: rev, immediate: true });
    assert.equal(p.get(newThread), undefined);
  });

  test("shrinks payload on quota rejection and preserves dirty state for retry when writes keep failing", async () => {
    let limit = 3000;
    let forceFail = false;
    const savedValues: string[] = [];
    const errors: string[] = [];
    const storage: DraftStorage = {
      async getItem() {
        return savedValues.at(-1) ?? null;
      },
      async setItem(_key, value) {
        if (forceFail || new TextEncoder().encode(value).length > limit) {
          throw new Error("QuotaExceededError");
        }
        savedValues.push(value);
      },
      async removeItem() {
        savedValues.length = 0;
      },
    };

    let clock = 10;
    const p = createDraftPersistence({
      storage,
      maxTotalBytes: 64 * 1024,
      now: () => ++clock,
      onError: (what) => errors.push(what),
    });
    await p.load();

    // Write 6 drafts whose combined payload exceeds storage's 3000-byte quota.
    for (let i = 1; i <= 6; i++) {
      const body = `draft-${i}-` + "z".repeat(450);
      await p.set(threadDraftKey(`q${i}`), { source: true, json: paragraph(body) }, body);
    }
    await p.flush();
    assert.equal(errors.length, 0, "quota shrink fallback should succeed without losing newest drafts");
    assert.equal(p.isDirty(), false);
    const persisted = parseDrafts(savedValues.at(-1) ?? null);
    assert.ok(persisted.has(threadDraftKey("q6")), "newest draft kept on disk");
    assert.equal(persisted.has(threadDraftKey("q1")), false, "oldest draft evicted on quota fallback");

    // When storage rejects every write, dirty stays true and a later flush succeeds once storage recovers.
    forceFail = true;
    await p.set(threadDraftKey("q7"), { source: true, json: paragraph("must survive") }, "must survive", {
      immediate: true,
    });
    assert.equal(errors.length, 1);
    assert.equal(p.isDirty(), true, "failed write must keep dirty=true");

    forceFail = false;
    limit = 64 * 1024;
    await p.flush();
    assert.equal(p.isDirty(), false);
    assert.ok(parseDrafts(savedValues.at(-1) ?? null).has(threadDraftKey("q7")));
  });
});

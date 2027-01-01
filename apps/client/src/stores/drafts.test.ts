import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isWellFormedText } from "@suco/protocol";
import type { DocNode } from "./composerText.ts";
import {
  createDraftPersistence,
  DRAFT_MAX_BYTES,
  DRAFTS_MAX_ENTRIES,
  DRAFTS_MAX_TOTAL_BYTES,
  DRAFTS_STORAGE_KEY,
  type DraftStorage,
  fitDraftToLimit,
  HOME_DRAFT_KEY,
  parseDraftsStorage,
  pruneDraftEntries,
  serializeDrafts,
  type StoredDraft,
  threadDraftKey,
  threadIdFromDraftKey,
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
    const parsed = parseDraftsStorage(raw).entries;
    assert.deepEqual(parsed.get(t1), entries.get(t1));
    assert.deepEqual(parsed.get(HOME_DRAFT_KEY), entries.get(HOME_DRAFT_KEY));
  });

  test("skips empty docs and tolerates corrupted JSON or individual malformed entries", () => {
    assert.equal(DRAFTS_STORAGE_KEY, "suco.drafts");
    assert.equal(parseDraftsStorage(null).entries.size, 0);
    assert.equal(parseDraftsStorage("{bad json").entries.size, 0);
    assert.equal(parseDraftsStorage(JSON.stringify({ schemaVersion: 2, entries: {} })).entries.size, 0);
    // Legacy `version: 1` envelope without `schemaVersion` is rejected cleanly.
    assert.deepEqual(parseDraftsStorage(JSON.stringify({ version: 1, entries: {} })).status, "invalid_format");

    const mixed = JSON.stringify({
      schemaVersion: 1,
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
    const parsed = parseDraftsStorage(mixed).entries;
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
    const parsed = parseDraftsStorage(raw, { maxEntries: 3 }).entries;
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
    const cappedParsed = parseDraftsStorage(cappedRaw).entries;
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
  test("debounces typing, flushes immediately on demand, reloads across restarts, and clears by rev", async () => {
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

    // Prune orphan threads removes empty storage entry.
    await p2.prune(new Set(["other"]));
    assert.equal(p2.get(t1), undefined);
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
    const persisted = parseDraftsStorage(savedValues.at(-1) ?? null).entries;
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
    assert.ok(parseDraftsStorage(savedValues.at(-1) ?? null).entries.has(threadDraftKey("q7")));
  });

  test("P2-01: move supports overwrite:false, persists immediately, and survives reload and prune", async () => {
    const map = new Map<string, string>();
    const storage: DraftStorage = {
      async getItem(k) {
        return map.get(k) ?? null;
      },
      async setItem(k, v) {
        map.set(k, v);
      },
      async removeItem(k) {
        map.delete(k);
      },
    };
    let clock = 100;
    const p = createDraftPersistence({ storage, now: () => ++clock });
    await p.load();

    // Moving from side chat to new child session succeeds and persists immediately.
    await p.set(threadDraftKey("side-1"), { source: true, json: paragraph("side draft") }, "side draft");
    const moved = await p.move(threadDraftKey("side-1"), threadDraftKey("child-1"), { overwrite: false });
    assert.equal(moved, true);
    assert.equal(p.has(threadDraftKey("side-1")), false);
    assert.equal(p.get(threadDraftKey("child-1"))?.text, "side draft");

    // Reloading after restart and pruning deleted side-1 preserves child-1's migrated draft.
    const reloaded = createDraftPersistence({ storage, now: () => ++clock });
    await reloaded.load();
    await reloaded.prune(new Set(["child-1"]));
    assert.equal(reloaded.get(threadDraftKey("child-1"))?.text, "side draft");

    // overwrite:false refuses to clobber an existing non-empty target draft and preserves both entries.
    await p.set(threadDraftKey("side-2"), { source: true, json: paragraph("from side") }, "from side");
    const refused = await p.move(threadDraftKey("side-2"), threadDraftKey("child-1"), { overwrite: false });
    assert.equal(refused, false);
    assert.equal(p.get(threadDraftKey("child-1"))?.text, "side draft", "existing target draft stays intact");
    assert.equal(p.get(threadDraftKey("side-2"))?.text, "from side", "source draft is not lost");

    // Default overwrite:true preserves home-to-thread migration compatibility.
    const overwritten = await p.move(threadDraftKey("side-2"), threadDraftKey("child-1"));
    assert.equal(overwritten, true);
    assert.equal(p.get(threadDraftKey("child-1"))?.text, "from side");
    assert.equal(p.has(threadDraftKey("side-2")), false);

    // Persisted format uses fixed key `suco.drafts` with `schemaVersion: 1` (never `version`).
    const raw = map.get("suco.drafts");
    assert.ok(raw);
    const decoded = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(decoded.schemaVersion, 1);
    assert.equal("version" in decoded, false);
  });

  test("S-01: blocks storage mutation on unsupported_version, invalid_format, and read_error while keeping memory editable", async () => {
    const cases: { name: string; initial?: string; failGet?: Error }[] = [
      { name: "unsupported_version", initial: JSON.stringify({ schemaVersion: 2, entries: {} }) },
      { name: "legacy_version_key", initial: JSON.stringify({ version: 1, entries: {} }) },
      { name: "corrupt_json", initial: "{not-json" },
      { name: "read_error", failGet: new Error("storage offline") },
    ];

    for (const c of cases) {
      const store = new Map<string, string>();
      if (c.initial !== undefined) store.set(DRAFTS_STORAGE_KEY, c.initial);
      let sets = 0;
      let removes = 0;
      const errors: string[] = [];
      const storage: DraftStorage = {
        async getItem(key) {
          if (c.failGet) throw c.failGet;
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
      const p = createDraftPersistence({
        storage,
        onError: (what) => errors.push(what),
      });
      await p.load();
      assert.equal(p.isStorageBlocked(), true, c.name);
      assert.deepEqual(errors, ["load"], c.name);

      // In-memory edits, move, prune, and flush must never clobber or delete disk data.
      await p.set(threadDraftKey("t1"), { source: true, json: paragraph("in-memory") }, "in-memory", {
        immediate: true,
      });
      assert.equal(p.get(threadDraftKey("t1"))?.text, "in-memory");
      await p.move(threadDraftKey("t1"), threadDraftKey("t2"), { overwrite: false });
      assert.equal(p.get(threadDraftKey("t2"))?.text, "in-memory");
      await p.prune(new Set());
      await p.flush();

      assert.equal(sets, 0, `${c.name}: must not write to Storage`);
      assert.equal(removes, 0, `${c.name}: must not remove Storage entry`);
      if (c.initial !== undefined) {
        assert.equal(store.get(DRAFTS_STORAGE_KEY), c.initial, `${c.name}: existing disk payload stays intact`);
      }
    }
  });

  test("S-01: enforces default 64 KiB single draft, 1 MiB total budget, and 100-entry cap with CJK and emoji", () => {
    const encoder = new TextEncoder();
    // 1. Default 64 KiB single draft limit with mixed Chinese + emoji surrogate pairs.
    const mixedUnit = "你好🚀世界🎉";
    const bigText = mixedUnit.repeat(6_000);
    const single: StoredDraft = {
      doc: { source: false, json: paragraph(bigText) },
      text: bigText,
      updatedAt: 1,
    };
    const fitted = fitDraftToLimit(single, DRAFT_MAX_BYTES);
    assert.ok(fitted !== null);
    assert.ok(encoder.encode(JSON.stringify(fitted)).length <= DRAFT_MAX_BYTES);
    assert.equal(isWellFormedText(fitted.text), true);

    // 2. Default 100-entry LRU limit.
    const over100 = new Map<string, StoredDraft>();
    for (let i = 1; i <= 105; i++) {
      over100.set(threadDraftKey(`c${i}`), {
        doc: { source: true, json: paragraph(`草稿${i}🚀`) },
        text: `草稿${i}🚀`,
        updatedAt: i,
      });
    }
    const raw100 = serializeDrafts(over100);
    const parsed100 = parseDraftsStorage(raw100).entries;
    assert.equal(parsed100.size, DRAFTS_MAX_ENTRIES);
    assert.equal(parsed100.has(threadDraftKey("c1")), false);
    assert.equal(parsed100.has(threadDraftKey("c105")), true);

    // 3. Default 1 MiB total budget with CJK + emoji entries (~40 KiB each x 40 entries > 1 MiB).
    const heavy = new Map<string, StoredDraft>();
    const chunk = "中文字段😀".repeat(1_800);
    for (let i = 1; i <= 40; i++) {
      heavy.set(threadDraftKey(`h${i}`), {
        doc: { source: true, json: paragraph(chunk) },
        text: chunk,
        updatedAt: i * 10,
      });
    }
    const rawHeavy = serializeDrafts(heavy);
    assert.ok(encoder.encode(rawHeavy).length <= DRAFTS_MAX_TOTAL_BYTES);
    const parsedHeavy = parseDraftsStorage(rawHeavy).entries;
    assert.equal(parsedHeavy.has(threadDraftKey("h40")), true);
    assert.equal(parsedHeavy.has(threadDraftKey("h1")), false);
    assert.equal(isWellFormedText(parsedHeavy.get(threadDraftKey("h40"))!.text), true);
  });

  test("R1-10: write-protected drafts stay silent on load/prune/flush, notify once on first user edit, preserve disk & memory, and never false-alarm on normal saves", async () => {
    // 1. Unsupported version: read-only startup is silent on save, prune/flush stay silent,
    // first user edit notifies once with localized reason, subsequent edits do not spam, disk is untouched.
    {
      const futureRaw = JSON.stringify({ schemaVersion: 2, entries: { home: { text: "future" } } });
      const mem = memoryStorage();
      mem.store.set(DRAFTS_STORAGE_KEY, futureRaw);
      const events: Array<{ what: string; message: string }> = [];
      const p = createDraftPersistence({
        storage: mem.storage,
        onError: (what, err) => events.push({ what, message: err instanceof Error ? err.message : String(err) }),
      });

      await p.load();
      assert.equal(p.isStorageBlocked(), true);
      assert.equal(events.filter((e) => e.what === "save").length, 0, "read-only startup emits no save notice");

      // Lifecycle paths must not trigger save notice
      await p.prune(new Set(["t1"]));
      await p.flush();
      assert.equal(events.filter((e) => e.what === "save").length, 0, "lifecycle prune/flush stay silent");
      assert.equal(mem.store.get(DRAFTS_STORAGE_KEY), futureRaw, "disk data untouched");

      // First actual user edit triggers exactly one save notice, while keeping draft in memory
      await p.set(HOME_DRAFT_KEY, { source: false, json: paragraph("a") }, "a");
      assert.equal(p.get(HOME_DRAFT_KEY)?.text, "a");
      assert.equal(events.filter((e) => e.what === "save").length, 1);
      assert.match(events.find((e) => e.what === "save")!.message, /v2.*v1/);

      // Repeated keystrokes, move, and delete do not spam notices
      await p.set(HOME_DRAFT_KEY, { source: false, json: paragraph("ab") }, "ab");
      await p.move(HOME_DRAFT_KEY, threadDraftKey("t1"));
      await p.delete(threadDraftKey("t1"));
      assert.equal(events.filter((e) => e.what === "save").length, 1, "notifies at most once per blocked session");
      assert.equal(mem.store.get(DRAFTS_STORAGE_KEY), futureRaw, "disk data still completely untouched");
    }

    // 2. Read error & invalid format also notify once with their exact localized reasons
    for (const [label, setupStorage, expectedPattern] of [
      [
        "read_error",
        {
          getItem: async () => {
            throw new Error("EIO");
          },
          setItem: async () => {
            throw new Error("must not write");
          },
          removeItem: async () => {
            throw new Error("must not remove");
          },
        } satisfies DraftStorage,
        /EIO/,
      ],
      [
        "invalid_format",
        (() => {
          const m = memoryStorage();
          m.store.set(DRAFTS_STORAGE_KEY, "{not-valid-json");
          return m.storage;
        })(),
        /格式无效|format is invalid/,
      ],
    ] as const) {
      const saveNotices: string[] = [];
      const p = createDraftPersistence({
        storage: setupStorage,
        onError: (what, err) => {
          if (what === "save") saveNotices.push(err instanceof Error ? err.message : String(err));
        },
      });
      await p.load();
      assert.equal(saveNotices.length, 0, `${label}: silent on load`);
      await p.set(HOME_DRAFT_KEY, { source: false, json: paragraph("hi") }, "hi");
      assert.equal(saveNotices.length, 1, `${label}: notifies once on user edit`);
      assert.match(saveNotices[0]!, expectedPattern, `${label}: message explains cause`);
    }

    // 3. Normal save never false-alarms
    {
      const mem = memoryStorage();
      const saveNotices: string[] = [];
      const p = createDraftPersistence({
        storage: mem.storage,
        onError: (what, err) => {
          if (what === "save") saveNotices.push(err instanceof Error ? err.message : String(err));
        },
      });
      await p.load();
      await p.set(HOME_DRAFT_KEY, { source: false, json: paragraph("ok") }, "ok", { immediate: true });
      assert.equal(saveNotices.length, 0);
      assert.ok(mem.store.has(DRAFTS_STORAGE_KEY));
    }
  });

  test("onKeysChange fires only on key membership changes and threadIdFromDraftKey extracts thread IDs", async () => {
    assert.equal(threadIdFromDraftKey(threadDraftKey("t-1")), "t-1");
    assert.equal(threadIdFromDraftKey(HOME_DRAFT_KEY), null);
    assert.equal(threadIdFromDraftKey("legacy-raw"), null);

    const mem = memoryStorage();
    const snapshots: string[][] = [];
    const p = createDraftPersistence({
      storage: mem.storage,
      debounceMs: 0,
      onKeysChange: (keys) => snapshots.push([...keys].toSorted()),
    });
    await p.load();
    assert.equal(snapshots.length, 0);

    // First write adds key -> notifies once.
    await p.set(threadDraftKey("t-1"), { source: false, json: paragraph("a") }, "a", { immediate: true });
    assert.deepEqual(snapshots, [[threadDraftKey("t-1")]]);

    // Subsequent typing edits inside the same draft -> zero extra notifications!
    await p.set(threadDraftKey("t-1"), { source: false, json: paragraph("ab") }, "ab", { immediate: true });
    await p.set(threadDraftKey("t-1"), { source: false, json: paragraph("abc") }, "abc", { immediate: true });
    assert.equal(snapshots.length, 1);

    // Emptying or deleting notifies once.
    await p.set(threadDraftKey("t-1"), { source: false, json: paragraph("") }, "", { immediate: true });
    assert.deepEqual(snapshots, [[threadDraftKey("t-1")], []]);

    // Move & prune & reload notify accurately.
    await p.set(threadDraftKey("side-1"), { source: false, json: paragraph("s") }, "s", { immediate: true });
    await p.move(threadDraftKey("side-1"), threadDraftKey("t-2"));
    assert.deepEqual(snapshots.at(-1), [threadDraftKey("t-2")]);
    await p.prune(new Set());
    assert.deepEqual(snapshots.at(-1), []);

    // Reload from disk notifies once with loaded keys.
    await p.set(threadDraftKey("t-3"), { source: false, json: paragraph("saved") }, "saved", { immediate: true });
    const reloadedSnapshots: string[][] = [];
    const p2 = createDraftPersistence({
      storage: mem.storage,
      onKeysChange: (keys) => reloadedSnapshots.push([...keys].toSorted()),
    });
    await p2.load();
    assert.deepEqual(reloadedSnapshots, [[threadDraftKey("t-3")]]);
  });

  test("NSH 0.12 Storage semantics: ENOSPC/EDQUOT disk flush failure keeps full payload in memory without lossy shrinking", async () => {
    // Models NSH 0.12 FileStorage: on disk flush error (`ENOSPC` / `EDQUOT`), `setItem` stores the full value in
    // memory BEFORE rejecting; a later successful write to ANY key flushes all in-memory entries to disk.
    const memory = new Map<string, string>();
    const disk = new Map<string, string>();
    let flushError: Error | null = null;
    let setCalls = 0;

    const storage: DraftStorage = {
      async getItem(key) {
        return memory.get(key) ?? null;
      },
      async setItem(key, value) {
        setCalls++;
        memory.set(key, value);
        if (flushError) throw flushError;
        for (const [k, v] of memory) disk.set(k, v);
      },
      async removeItem(key) {
        memory.delete(key);
        if (flushError) throw flushError;
        disk.delete(key);
      },
    };

    const errors: Array<{ what: string; error: unknown }> = [];
    const p = createDraftPersistence({
      storage,
      debounceMs: 0,
      onError: (what, error) => errors.push({ what, error }),
    });
    await p.load();

    const textA = "甲".repeat(1500);
    const textB = "乙".repeat(1500);
    await p.set(threadDraftKey("a"), { source: false, json: paragraph(textA) }, textA, { immediate: true });

    // Simulate ENOSPC / EDQUOT disk flush errors where a smaller write would have succeeded or overwritten memory.
    for (const [code, msg] of [
      ["ENOSPC", "the app's storage could not be written: No space left on device (os error 28)"],
      ["EDQUOT", "the app's storage could not be written: Disk quota exceeded (os error 69)"],
    ] as const) {
      setCalls = 0;
      flushError = Object.assign(new Error(msg), { code });
      await p.set(threadDraftKey("b"), { source: false, json: paragraph(textB) }, textB, { immediate: true });
      assert.equal(setCalls, 1, `${code} must NOT issue lossy shrink fallback writes`);
      assert.equal(p.isDirty(), true, `${code} must keep dirty=true for retry`);
    }
    assert.equal(errors.length, 2);

    // Suppose another unrelated Storage key succeeds once disk space returns, flushing NSH's in-memory entries:
    // the flushed `suco.drafts` entry MUST still hold both complete, untruncated drafts!
    flushError = null;
    await storage.setItem("suco.unrelated", "ok");
    const persisted = parseDraftsStorage(disk.get("suco.drafts") ?? null);
    assert.equal(persisted.status, "ok");
    assert.equal(persisted.entries.get(threadDraftKey("a"))?.text, textA);
    assert.equal(persisted.entries.get(threadDraftKey("b"))?.text, textB);
  });
});

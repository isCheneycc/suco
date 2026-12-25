import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveDelta, LiveItem, LiveUiUpdate } from "@suco/protocol";
import { fingerprintUiFenceBody, isValidPrecompiledUiEntry } from "@suco/shared";
import {
  DEFAULT_STREAM_UI_THROTTLE_MS,
  STREAM_UI_MAX_ACTIVE_ITEMS,
  STREAM_UI_MAX_ITEM_BYTES,
  StreamUiPrecompiler,
} from "./streamCompiler.ts";

interface FakeTimer {
  id: number;
  fn: () => void;
  fireAt: number;
  cancelled: boolean;
}

function createFakeClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map<number, FakeTimer>();
  let totalScheduled = 0;

  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      totalScheduled += 1;
      timers.set(id, { id, fn, fireAt: now + ms, cancelled: false });
      return id;
    },
    clearTimer: (handle: unknown) => {
      const id = handle as number;
      const t = timers.get(id);
      if (t) {
        t.cancelled = true;
        timers.delete(id);
      }
    },
    advance(ms: number) {
      now += ms;
      while (true) {
        let next: FakeTimer | undefined;
        for (const t of timers.values()) {
          if (!t.cancelled && t.fireAt <= now && (!next || t.fireAt < next.fireAt)) {
            next = t;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        next.fn();
      }
    },
    activeTimers: () => timers.size,
    totalScheduled: () => totalScheduled,
  };
}

function makeDelta(itemId: string, text: string, overrides: Partial<LiveDelta> = {}): LiveDelta {
  return {
    threadId: "t-stream",
    turnId: "turn-1",
    itemId,
    kind: "assistant_message",
    text,
    ...overrides,
  };
}

describe("StreamUiPrecompiler", () => {
  test("a partial stroke cannot mask a completed canvas visibility condition in the same delta", () => {
    for (const show of [false, true]) {
      const emitted: LiveUiUpdate[] = [];
      const clock = createFakeClock();
      const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), clock);
      const prefix =
        '```suco-ui\n{"initialState":{"show":' +
        show +
        '},"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"circle","cx":50,"cy":50,"r":10,"fill":"primary"';
      const next = ',"visibleWhen":{"stateKey":"show","equals":true},"stroke":"#019';
      compiler.onDelta(makeDelta("canvas", prefix));
      assert.equal(emitted[0]?.entries[0]?.partial, true);
      clock.advance(DEFAULT_STREAM_UI_THROTTLE_MS);
      compiler.onDelta(makeDelta("canvas", next));
      const snapshot = compiler.syncSnapshot({ ...makeDelta("canvas", prefix + next), truncated: false });
      if (show) {
        assert.equal(emitted.length, 1, "do not repaint the circle with a temporary color");
        assert.deepEqual(snapshot, emitted[0]);
      } else {
        assert.deepEqual(emitted.at(-1)?.entries, [], "revoke the old circle immediately");
        assert.equal(snapshot, null);
      }
    }
  });

  test("an ambiguous variant prefix neither publishes new text nor retracts an existing preview", () => {
    const emitted: LiveUiUpdate[] = [];
    const clock = createFakeClock();
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), clock);
    const prefix = '```suco-ui\n{"version":1,"fallbackText":"summary","root":{"type":"text","content":"A';
    const ambiguous = 'B","v';
    const snapshot = { ...makeDelta("live", prefix + ambiguous), truncated: false };
    compiler.onDelta(makeDelta("live", prefix));
    clock.advance(120);
    compiler.onDelta(makeDelta("live", ambiguous));
    assert.equal(emitted.length, 1);
    assert.deepEqual(compiler.syncSnapshot(snapshot), emitted[0]);
    const fresh = new StreamUiPrecompiler(() => assert.fail("no preview until disambiguation"));
    assert.equal(fresh.syncSnapshot(snapshot), null);

    clock.advance(120);
    compiler.onDelta(makeDelta("live", 'ariant":"heading"}'));
    const next = emitted[1]?.entries[0];
    assert.ok(isValidPrecompiledUiEntry(next) && next.result.ok && next.result.doc.root.type === "text");
    assert.equal(next.result.doc.root.content, "AB");
    assert.equal(next.result.doc.root.variant, "heading");

    compiler.onDelta(makeDelta("guard", prefix));
    clock.advance(120);
    compiler.onDelta(makeDelta("guard", ambiguous));
    clock.advance(120);
    compiler.onDelta(makeDelta("guard", "i"));
    assert.deepEqual(emitted.at(-1)?.entries, []);
    assert.equal(compiler.syncSnapshot({ ...snapshot, itemId: "guard", text: snapshot.text + "i" }), null);
  });

  test("only publishes changed previews, including non-text changes, and always hands off to strict compilation", () => {
    const emitted: LiveUiUpdate[] = [];
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), { throttleMs: 0 });
    let source = "";
    const send = (text: string) => {
      source += text;
      compiler.onDelta(makeDelta("stable", text));
    };
    send('```suco-ui\n{"version":1,"root":{"type":"text","content":"hello"');
    assert.equal(emitted.length, 1);
    for (const part of [",", '"sty', 'le":']) send(part);
    assert.equal(emitted.length, 1);
    send('{"color":"primary"}');
    assert.equal(emitted.length, 2);
    send("}");
    send(',"fallbackText":"alternate');
    send(' description"}');
    const hydrated = compiler.syncSnapshot({ ...makeDelta("stable", source), truncated: false });
    assert.equal(hydrated?.entries[0]?.rawHash, fingerprintUiFenceBody(source.slice(source.indexOf("\n") + 1)));
    send("\n");
    assert.equal(emitted.length, 2);
    send("```");
    assert.equal(emitted.length, 3);
    assert.equal(emitted[1]!.entries[0]!.partial, true);
    const final = emitted[2]!.entries[0];
    assert.ok(isValidPrecompiledUiEntry(final));
    assert.equal(final.partial, undefined);
    assert.ok(final.result.ok);
    assert.equal(final.result.doc.fallbackText, "alternate description");
  });

  test("O(1) fast gate allocates zero timers and emits nothing for plain prose, non-UI fences, or non-assistant deltas", () => {
    const clock = createFakeClock();
    const emitted: LiveUiUpdate[] = [];
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), {
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    compiler.onDelta(makeDelta("i-plain", "Just some plain markdown prose."));
    compiler.onDelta(makeDelta("i-plain", "\n```ts\nconst x = 1;\n```\nDone."));
    compiler.onDelta(
      makeDelta("i-reason", '```suco-ui\n{"root":{"type":"text","content":"x"}}\n```', { kind: "reasoning" }),
    );
    compiler.onDelta(
      makeDelta("i-tool", '```suco-ui\n{"root":{"type":"text","content":"x"}}\n```', { kind: "tool_output" }),
    );

    assert.equal(emitted.length, 0);
    assert.equal(clock.totalScheduled(), 0);
    assert.equal(clock.activeTimers(), 0);
    assert.equal(compiler.pendingTimerCount(), 0);
  });

  test("handles split fence tokens, throttles at 100ms leading+trailing, reuses closed blocks by rawHash, and deduplicates trailing prose", () => {
    assert.equal(DEFAULT_STREAM_UI_THROTTLE_MS, 100);
    const clock = createFakeClock();
    const emitted: LiveUiUpdate[] = [];
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), {
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Split opener across tiny deltas: `` + `suco + -ui
    compiler.onDelta(makeDelta("i-1", "Summary:\n``"));
    assert.equal(clock.totalScheduled(), 0);
    compiler.onDelta(makeDelta("i-1", "`suco"));
    assert.equal(clock.totalScheduled(), 0);
    compiler.onDelta(
      makeDelta(
        "i-1",
        '-ui\n{"version":1,"title":"Live","root":{"type":"stack","children":[{"type":"metric","label":"QPS","value":"120"}',
      ),
    );

    // Leading compile fires immediately on first complete partial frame.
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.entries.length, 1);
    assert.equal(emitted[0]!.entries[0]!.partial, true);
    assert.equal(isValidPrecompiledUiEntry(emitted[0]!.entries[0]), true);

    // Burst of deltas within 100ms coalesces into a single trailing timer.
    clock.advance(20);
    compiler.onDelta(makeDelta("i-1", ',{"type":"text","content":"Second'));
    assert.equal(emitted.length, 1);
    assert.equal(clock.activeTimers(), 1);

    clock.advance(30);
    compiler.onDelta(makeDelta("i-1", ' line"}]}}'));
    assert.equal(emitted.length, 1);
    assert.equal(clock.activeTimers(), 1);

    // Advance past 100ms boundary -> trailing debounce emits updated partial.
    clock.advance(60);
    assert.equal(clock.activeTimers(), 0);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1]!.entries[0]!.partial, true);
    const partialEntry = emitted[1]!.entries[0]!;
    assert.equal(isValidPrecompiledUiEntry(partialEntry), true);

    // Close fence 0 and open fence 1 -> fence 0 transitions to non-partial, fence 1 streams as partial.
    clock.advance(110);
    compiler.onDelta(
      makeDelta(
        "i-1",
        '\n```\n\n```suco-ui\n{"version":1,"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"circle","cx":50,"cy":50,"r":20,"fill":"#2563EB"}',
      ),
    );
    assert.equal(emitted.length, 3);
    assert.equal(emitted[2]!.entries.length, 2);
    assert.equal(emitted[2]!.entries[0]!.partial, undefined);
    assert.equal(emitted[2]!.entries[1]!.partial, true);
    const closedBlock0 = emitted[2]!.entries[0]!;

    // Update block 1 -> block 0 keeps identical rawHash & compiled result, block 1 updates.
    clock.advance(110);
    compiler.onDelta(makeDelta("i-1", ',{"kind":"text","x":100,"y":50,"content":"OK"}]}}\n```'));
    assert.equal(emitted.length, 4);
    assert.equal(emitted[3]!.entries.length, 2);
    assert.equal(emitted[3]!.entries[0]!.rawHash, closedBlock0.rawHash);
    assert.equal(emitted[3]!.entries[0]!.partial, undefined);
    assert.equal(emitted[3]!.entries[1]!.partial, undefined);

    // Trailing prose after both fences are closed produces identical batch signature -> zero duplicate emits!
    clock.advance(150);
    compiler.onDelta(makeDelta("i-1", "\nMore explanation after the cards..."));
    clock.advance(150);
    compiler.onDelta(makeDelta("i-1", " and even more prose."));
    assert.equal(emitted.length, 4);
  });

  test("enforces LRU active item cap (32), max item char cap, wire byte cap, and cleans up all timers on clearItem/clearTurn/clearThread/clearAll", () => {
    assert.equal(STREAM_UI_MAX_ACTIVE_ITEMS, 32);
    const clock = createFakeClock();
    const emitted: LiveUiUpdate[] = [];
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), {
      maxActiveItems: 3,
      maxItemChars: 2048,
      maxWireBytes: 4096,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    const uiStart = '```suco-ui\n{"version":1,"root":{"type":"text","content":"A"';
    // Schedule pending timers on 3 items, then add a 4th -> oldest is evicted with its timer cancelled!
    for (const [id, threadId, turnId] of [
      ["i-1", "t-1", "turn-1"],
      ["i-2", "t-1", "turn-2"],
      ["i-3", "t-2", "turn-3"],
    ] as const) {
      compiler.onDelta(makeDelta(id, uiStart, { threadId, turnId }));
      clock.advance(10);
      compiler.onDelta(makeDelta(id, "!", { threadId, turnId }));
    }
    assert.equal(compiler.activeCount(), 3);
    assert.equal(clock.activeTimers(), 3);

    // Adding 4th item evicts i-1 and cancels its timer.
    compiler.onDelta(makeDelta("i-4", uiStart, { threadId: "t-2", turnId: "turn-4" }));
    assert.equal(compiler.activeCount(), 3);
    assert.equal(clock.activeTimers(), 2);

    // clearItem cancels pending timer for i-2.
    compiler.clearItem("i-2");
    assert.equal(compiler.activeCount(), 2);
    assert.equal(clock.activeTimers(), 1);

    // clearTurn cancels i-3.
    compiler.clearTurn("turn-3");
    assert.equal(compiler.activeCount(), 1);
    assert.equal(clock.activeTimers(), 0);

    // Overflowing maxItemChars stops compiling and cancels any pending timer.
    compiler.onDelta(makeDelta("i-4", "x", { threadId: "t-2", turnId: "turn-4" }));
    assert.equal(clock.activeTimers(), 1);
    compiler.onDelta(makeDelta("i-4", "x".repeat(3000), { threadId: "t-2", turnId: "turn-4" }));
    assert.equal(clock.activeTimers(), 0);

    // clearThread / clearAll remove remaining items cleanly.
    compiler.clearThread("t-2");
    assert.equal(compiler.activeCount(), 0);

    // Tight wire byte cap suppresses oversized live.ui emit cleanly.
    const tinyEmitted: LiveUiUpdate[] = [];
    const tinyCompiler = new StreamUiPrecompiler((ui) => tinyEmitted.push(ui), {
      maxWireBytes: 256,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    tinyCompiler.onDelta(
      makeDelta("i-big", '```suco-ui\n{"version":1,"root":{"type":"text","content":"' + "a".repeat(300) + '"}}\n```'),
    );
    assert.equal(tinyEmitted.length, 0);
    tinyCompiler.clearAll();
    assert.equal(tinyCompiler.activeCount(), 0);
    assert.equal(clock.activeTimers(), 0);
  });

  test("Stage 5b-1 (S6 + S1 + M3): enforces UTF-8 byte cap on CJK text, emits explicit revocation on security gate failure while retaining transient truncation, and hydrates reconnect/late-subscribe snapshots", () => {
    assert.equal(STREAM_UI_MAX_ITEM_BYTES, 512 * 1024);
    const clock = createFakeClock();
    const emitted: LiveUiUpdate[] = [];
    const compiler = new StreamUiPrecompiler((ui) => emitted.push(ui), {
      maxItemBytes: 1500,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // S6: 600 Chinese chars = 1800 UTF-8 bytes (> 1500 byte cap despite char length 600 < 1500).
    compiler.onDelta(makeDelta("i-cjk", "中".repeat(450)));
    assert.equal(compiler.activeCount(), 1);
    compiler.onDelta(
      makeDelta("i-cjk", "中".repeat(150) + '\n```suco-ui\n{"root":{"type":"text","content":"Never"}}\n```'),
    );
    assert.equal(emitted.length, 0);
    assert.equal(clock.activeTimers(), 0);

    // S1: Single-fence transient truncation retains prior partial; security gate failure emits explicit `entries: []`.
    const s1Clock = createFakeClock();
    const s1Emitted: LiveUiUpdate[] = [];
    const s1 = new StreamUiPrecompiler((ui) => s1Emitted.push(ui), {
      now: s1Clock.now,
      setTimer: s1Clock.setTimer,
      clearTimer: s1Clock.clearTimer,
    });
    s1.onDelta(makeDelta("i-s1", '```suco-ui\n{"initialState":{"name":"Ada"},"root":{"type":"text","content":"Hi '));
    assert.equal(s1Emitted.length, 1);
    assert.equal(s1Emitted[0]!.entries.length, 1);

    // Transient unclosed template (`{{na`) retains previous partial without emitting empty revocation.
    s1Clock.advance(120);
    s1.onDelta(makeDelta("i-s1", "{{na"));
    assert.equal(s1Emitted.length, 1);

    // Complete template, then hit `"visibleWhen":` fail-closed security gate -> explicit revocation `entries: []`!
    s1Clock.advance(120);
    s1.onDelta(makeDelta("i-s1", 'me}}","visibleWhen":'));
    assert.equal(s1Emitted.length, 2);
    assert.deepEqual(s1Emitted[1]!.entries, []);

    // S1 multi-fence symmetry: closed fence 0 + growing fence 1 retains fence 1 across transient truncation,
    // and revokes only fence 1 when fence 1 hits a fail-closed security gate.
    const mfClock = createFakeClock();
    const mfEmitted: LiveUiUpdate[] = [];
    const mf = new StreamUiPrecompiler((ui) => mfEmitted.push(ui), {
      now: mfClock.now,
      setTimer: mfClock.setTimer,
      clearTimer: mfClock.clearTimer,
    });
    mf.onDelta(
      makeDelta(
        "i-mf",
        [
          "```suco-ui",
          '{"root":{"type":"text","content":"First"},"fallbackText":"First"}',
          "```",
          "",
          "```suco-ui",
          '{"initialState":{"name":"Ada"},"root":{"type":"text","content":"Second ',
        ].join("\n"),
      ),
    );
    assert.equal(mfEmitted.length, 1);
    assert.equal(mfEmitted[0]!.entries.length, 2);
    assert.equal(mfEmitted[0]!.entries[0]!.partial, undefined);
    assert.equal(mfEmitted[0]!.entries[1]!.partial, true);

    mfClock.advance(120);
    mf.onDelta(makeDelta("i-mf", "{{na"));
    assert.equal(mfEmitted.length, 1, "multi-fence transient truncation must retain fence 1 without flashing");

    mfClock.advance(120);
    mf.onDelta(makeDelta("i-mf", 'me}}","visibleWhen":'));
    assert.equal(mfEmitted.length, 2, "security gate failure on fence 1 must revoke fence 1 while keeping fence 0");
    assert.equal(mfEmitted[1]!.entries.length, 1);
    assert.equal(mfEmitted[1]!.entries[0]!.index, 0);

    // M3: syncSnapshot rebuilds from authoritative snapshot, returns cached entries for late subscriber,
    // and markTruncatedIfAbsent protects truncated reconnects without harming unbroken online entries.
    const m3Clock = createFakeClock();
    const m3Emitted: LiveUiUpdate[] = [];
    const m3 = new StreamUiPrecompiler((ui) => m3Emitted.push(ui), {
      now: m3Clock.now,
      setTimer: m3Clock.setTimer,
      clearTimer: m3Clock.clearTimer,
    });

    const snapItem: LiveItem = {
      threadId: "t-m3",
      turnId: "turn-m3",
      itemId: "item-m3",
      kind: "assistant_message",
      text: '```suco-ui\n{"root":{"type":"text","content":"Total: 1234',
      truncated: false,
    };
    const hydrated1 = m3.syncSnapshot(snapItem);
    assert.ok(hydrated1 && hydrated1.entries.length === 1);
    assert.equal(hydrated1.entries[0]!.partial, true);

    // Late subscribers with the same snapshot still get cached entries immediately.
    const hydrated2 = m3.syncSnapshot(snapItem);
    assert.ok(hydrated2 && hydrated2.entries.length === 1);
    assert.equal(hydrated2.entries[0]!.rawHash, hydrated1.entries[0]!.rawHash);

    // Subsequent delta appends onto authoritative snapshot cleanly -> "Total: 12345".
    m3Clock.advance(120);
    m3.onDelta(makeDelta("item-m3", '5"}}', { threadId: "t-m3", turnId: "turn-m3" }));
    assert.equal(m3Emitted.length, 1);
    const updatedRes = m3Emitted[0]!.entries[0]!.result as { ok: true; searchText: string };
    assert.equal(updatedRes.searchText, "Total: 12345");

    // markTruncatedIfAbsent does NOT harm existing unbroken entry `item-m3`,
    // while blocking a freshly reconnected truncated item `item-trunc`.
    m3.markTruncatedIfAbsent("item-m3", "t-m3", "turn-m3");
    m3Clock.advance(120);
    m3.onDelta(makeDelta("item-m3", "\n```", { threadId: "t-m3", turnId: "turn-m3" }));
    assert.equal(m3Emitted.length, 2);
    assert.equal(m3Emitted[1]!.entries[0]!.partial, undefined);

    m3.markTruncatedIfAbsent("item-trunc", "t-m3", "turn-m3");
    m3.onDelta(
      makeDelta("item-trunc", '```suco-ui\n{"root":{"type":"text","content":"Bad"}}\n```', {
        threadId: "t-m3",
        turnId: "turn-m3",
      }),
    );
    assert.equal(m3Emitted.length, 2);
  });

  test("Stage 5c-1 (S1-R2 + M3-R2): revokes stale previews on byte overflow and LRU eviction, blocks isFirstDelta=false restarts, and flushes dirty syncSnapshot without stale hydration", () => {
    // 1. Byte overflow revokes previously emitted partial preview.
    const ovClock = createFakeClock();
    const ovEmitted: LiveUiUpdate[] = [];
    const ov = new StreamUiPrecompiler((ui) => ovEmitted.push(ui), {
      maxItemBytes: 1200,
      now: ovClock.now,
      setTimer: ovClock.setTimer,
      clearTimer: ovClock.clearTimer,
    });
    ov.onDelta(makeDelta("i-ov", '```suco-ui\n{"root":{"type":"text","content":"Alive"}}\n```'), {
      isFirstDelta: true,
    });
    assert.equal(ovEmitted.length, 1);
    assert.equal(ovEmitted[0]!.entries.length, 1);

    ovClock.advance(120);
    ov.onDelta(makeDelta("i-ov", "a".repeat(1300)), { isFirstDelta: false });
    assert.equal(ovEmitted.length, 2, "byte overflow must emit explicit revocation");
    assert.deepEqual(ovEmitted[1]!.entries, []);
    assert.equal(ovClock.activeTimers(), 0);

    // 2. LRU eviction revokes evicted item's preview, and subsequent delta with isFirstDelta=false never restarts it!
    const lruClock = createFakeClock();
    const lruEmitted: LiveUiUpdate[] = [];
    const lru = new StreamUiPrecompiler((ui) => lruEmitted.push(ui), {
      maxActiveItems: 2,
      now: lruClock.now,
      setTimer: lruClock.setTimer,
      clearTimer: lruClock.clearTimer,
    });
    lru.onDelta(makeDelta("i-a", '```suco-ui\n{"root":{"type":"text","content":"Item A"'), { isFirstDelta: true });
    assert.equal(lruEmitted.length, 1);
    assert.equal(lruEmitted[0]!.itemId, "i-a");

    lru.onDelta(makeDelta("i-b", "plain b"), { isFirstDelta: true });
    lru.onDelta(makeDelta("i-c", "plain c"), { isFirstDelta: true });
    assert.equal(lruEmitted.length, 2, "LRU eviction must revoke evicted item preview");
    assert.equal(lruEmitted[1]!.itemId, "i-a");
    assert.deepEqual(lruEmitted[1]!.entries, []);

    // Later delta for evicted `i-a` arrives with `isFirstDelta: false` and a fresh fence -> MUST NOT restart at index 0!
    lru.onDelta(makeDelta("i-a", '\n```suco-ui\n{"root":{"type":"text","content":"Wrong Index 0"}}\n```'), {
      isFirstDelta: false,
    });
    assert.equal(lruEmitted.length, 2);
    assert.equal(lru.activeCount(), 2);

    // 3. Dirty `syncSnapshot` (0ms -> 10ms -> 20ms): revokes stale "Secret" synchronously instead of hydrating it.
    const dirtyClock = createFakeClock();
    const dirtyEmitted: LiveUiUpdate[] = [];
    const dirty = new StreamUiPrecompiler((ui) => dirtyEmitted.push(ui), {
      throttleMs: 100,
      now: dirtyClock.now,
      setTimer: dirtyClock.setTimer,
      clearTimer: dirtyClock.clearTimer,
    });
    const part1 = '```suco-ui\n{"root":{"type":"text","content":"Secret"';
    const part2 = ',"visibleWhen":';

    // t=0ms: leading compile emits "Secret"
    dirty.onDelta(makeDelta("i-dirty", part1, { threadId: "t-d", turnId: "turn-d" }), { isFirstDelta: true });
    assert.equal(dirtyEmitted.length, 1);
    assert.equal(dirtyEmitted[0]!.entries.length, 1);

    // t=10ms: security-revoking delta arrives inside 100ms throttle window -> buffered dirty + timer pending
    dirtyClock.advance(10);
    dirty.onDelta(makeDelta("i-dirty", part2, { threadId: "t-d", turnId: "turn-d" }), { isFirstDelta: false });
    assert.equal(dirtyEmitted.length, 1);
    assert.equal(dirty.pendingTimerCount(), 1);

    // t=20ms: late subscriber syncs authoritative snapshot -> flushes dirty revocation to existing watchers, returns null!
    dirtyClock.advance(10);
    const hydratedRevoked = dirty.syncSnapshot({
      threadId: "t-d",
      turnId: "turn-d",
      itemId: "i-dirty",
      kind: "assistant_message",
      text: part1 + part2,
      truncated: false,
    });
    assert.equal(hydratedRevoked, null, "dirty syncSnapshot must never hydrate stale revoked Secret");
    assert.equal(dirtyEmitted.length, 2, "existing watchers must receive immediate revocation");
    assert.deepEqual(dirtyEmitted[1]!.entries, []);
    assert.equal(dirty.pendingTimerCount(), 0, "pending throttle timer must be cancelled");

    // Advancing past original 100ms deadline emits nothing more.
    dirtyClock.advance(200);
    assert.equal(dirtyEmitted.length, 2);

    // 4. Dirty `syncSnapshot` with a valid update (0ms -> 10ms -> 20ms): flushes updated entry once & returns it for unicast.
    const upd1 = '```suco-ui\n{"root":{"type":"text","content":"Hello';
    const upd2 = ' World"}}';
    dirty.onDelta(makeDelta("i-upd", upd1, { threadId: "t-d", turnId: "turn-d" }), { isFirstDelta: true });
    assert.equal(dirtyEmitted.length, 3);
    dirtyClock.advance(10);
    dirty.onDelta(makeDelta("i-upd", upd2, { threadId: "t-d", turnId: "turn-d" }), { isFirstDelta: false });
    assert.equal(dirtyEmitted.length, 3);
    dirtyClock.advance(10);
    const hydratedUpdated = dirty.syncSnapshot({
      threadId: "t-d",
      turnId: "turn-d",
      itemId: "i-upd",
      kind: "assistant_message",
      text: upd1 + upd2,
      truncated: false,
    });
    assert.ok(hydratedUpdated && hydratedUpdated.entries.length === 1);
    assert.equal((hydratedUpdated.entries[0]!.result as { searchText: string }).searchText, "Hello World");
    assert.equal(dirtyEmitted.length, 4, "existing watchers receive flushed update once");
    assert.equal((dirtyEmitted[3]!.entries[0]!.result as { searchText: string }).searchText, "Hello World");
    dirtyClock.advance(200);
    assert.equal(dirtyEmitted.length, 4);
  });
});

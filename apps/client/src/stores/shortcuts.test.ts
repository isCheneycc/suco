import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkBinding,
  clearBinding,
  createShortcutsStorageController,
  DEFAULT_BINDINGS,
  isDefaultBindings,
  normalizeKeystroke,
  parseBindings,
  parseShortcutsStorage,
  type PressedKey,
  rebind,
  recordKey,
  resetBinding,
  savedBindings,
  serializeShortcutsStorage,
  SHORTCUTS,
} from "./shortcuts.ts";

const press = (code: string, key: string, mods: Partial<PressedKey["modifiers"]> = {}): PressedKey => ({
  code,
  key,
  modifiers: { control: false, alt: false, shift: false, platform: false, ...mods },
});

test("every default is a key the shortcut may take, and no two share one", () => {
  const keys = SHORTCUTS.map((s) => s.defaultKeys);
  assert.equal(new Set(keys).size, keys.length);
  for (const s of SHORTCUTS) {
    assert.equal(normalizeKeystroke(s.defaultKeys), s.defaultKeys, `${s.id} is written in the one order`);
    assert.equal(checkBinding(DEFAULT_BINDINGS, s.id, s.defaultKeys), null, s.id);
  }
  // The keys the app bound before they could be changed.
  assert.equal(DEFAULT_BINDINGS.settings, "mod+,");
  assert.ok(!("oneTurnMenu" in DEFAULT_BINDINGS));
  assert.ok(!SHORTCUTS.some((s) => (s.id as string) === "oneTurnMenu"));
});

test("keystrokes are written one way, and what keymap does not take is no keystroke", () => {
  assert.equal(normalizeKeystroke("alt+mod+/"), "mod+alt+/");
  assert.equal(normalizeKeystroke("Shift+Cmd+B"), "mod+shift+b");
  assert.equal(normalizeKeystroke("option+space"), "alt+space");
  assert.equal(normalizeKeystroke("mod+F12"), "mod+f12");
  for (const bad of ["", "mod+", "mod++", "mod+mod+k", "mod+kk", "hyper+k", "mod+=", "mod+f25", "shift"]) {
    assert.equal(normalizeKeystroke(bad), null, bad);
  }
});

test("a key pressed while recording reads from the physical key, modifiers alone waiting for one", () => {
  assert.deepEqual(recordKey(press("KeyK", "k", { platform: true })), { kind: "keys", keys: "mod+k" });
  // ⌥ changes the character a key types (⌥K is ˚ on the US layout): the key is still K.
  assert.deepEqual(recordKey(press("KeyK", "˚", { platform: true, alt: true })), { kind: "keys", keys: "mod+alt+k" });
  assert.deepEqual(recordKey(press("Slash", "?", { platform: true, shift: true })), {
    kind: "keys",
    keys: "mod+shift+/",
  });
  assert.deepEqual(recordKey(press("Comma", ",", { platform: true })), { kind: "keys", keys: "mod+," });
  assert.deepEqual(recordKey(press("Equal", "=", { platform: true })), { kind: "keys", keys: "mod+plus" });
  assert.deepEqual(recordKey(press("Space", " ", { alt: true })), { kind: "keys", keys: "alt+space" });
  assert.deepEqual(recordKey(press("Tab", "Tab", { shift: true })), { kind: "keys", keys: "shift+tab" });
  assert.deepEqual(recordKey(press("F5", "F5")), { kind: "keys", keys: "f5" });
  assert.deepEqual(recordKey(press("MetaLeft", "Meta", { platform: true })), { kind: "modifier" });
  assert.deepEqual(recordKey(press("ShiftRight", "Shift", { shift: true })), { kind: "modifier" });
  // A source without codes: the key's name.
  assert.deepEqual(recordKey(press("", "Enter", { platform: true })), { kind: "keys", keys: "mod+enter" });
  assert.deepEqual(recordKey(press("", "J", { control: true })), { kind: "keys", keys: "ctrl+j" });
  assert.deepEqual(recordKey(press("MediaPlayPause", "MediaPlayPause")), {
    kind: "unsupported",
    key: "MediaPlayPause",
  });
});

const check = (keys: string) => checkBinding(DEFAULT_BINDINGS, "newChat", keys);

test("a shortcut may not take a typing key, Escape, the system's or the editor's keys", () => {
  assert.deepEqual(check("k"), { kind: "needsModifier" });
  assert.deepEqual(check("shift+k"), { kind: "needsModifier" });
  assert.deepEqual(check("space"), { kind: "needsModifier" });
  assert.equal(check("f6"), null, "a function key alone is fine");
  assert.equal(
    checkBinding(clearBinding(DEFAULT_BINDINGS, "permission"), "newChat", "shift+tab"),
    null,
    "⇧Tab is the one key with Shift alone",
  );
  assert.equal(check("ctrl+alt+n"), null);
  assert.deepEqual(check("escape"), { kind: "fixed" });
  assert.deepEqual(check("mod+escape"), { kind: "fixed" });
  for (const reserved of ["mod+q", "cmd+v", "mod+enter"]) {
    const problem = check(reserved);
    assert.equal(problem?.kind, "reserved", reserved);
    assert.ok(problem.use.length > 0, reserved);
  }
  assert.deepEqual(check("mod+kk"), { kind: "invalid" });
});

test("a key another shortcut has is refused, or taken from it when asked to replace", () => {
  assert.deepEqual(checkBinding(DEFAULT_BINDINGS, "newChat", "mod+k"), { kind: "conflict", with: "palette" });
  assert.equal(checkBinding(DEFAULT_BINDINGS, "newChat", "mod+n"), null, "its own key is no conflict");
  assert.deepEqual(rebind(DEFAULT_BINDINGS, "newChat", "mod+k"), {
    ok: false,
    problem: { kind: "conflict", with: "palette" },
  });
  const replaced = rebind(DEFAULT_BINDINGS, "newChat", "mod+k", { replace: true });
  assert.ok(replaced.ok);
  assert.equal(replaced.bindings.newChat, "mod+k");
  assert.equal(replaced.bindings.palette, null, "the other one is left without a key");
  // Replacing never takes what may not be taken.
  const reservedRebind = rebind(DEFAULT_BINDINGS, "newChat", "mod+c", { replace: true });
  assert.equal(reservedRebind.ok, false);
  assert.equal(reservedRebind.problem.kind, "reserved");
  assert.ok(reservedRebind.problem.use.length > 0);
  // The global shortcut shares the keys too.
  assert.deepEqual(checkBinding(DEFAULT_BINDINGS, "find", "alt+space"), { kind: "conflict", with: "summon" });
});

test("a shortcut goes back to its default, unless another took it meanwhile", () => {
  const moved = rebind(DEFAULT_BINDINGS, "newChat", "mod+shift+n");
  assert.ok(moved.ok);
  const taken = rebind(moved.bindings, "palette", "mod+n");
  assert.ok(taken.ok);
  assert.deepEqual(resetBinding(taken.bindings, "newChat"), {
    ok: false,
    problem: { kind: "conflict", with: "palette" },
  });
  const back = resetBinding(taken.bindings, "newChat", { replace: true });
  assert.ok(back.ok);
  assert.equal(back.bindings.newChat, "mod+n");
  assert.equal(back.bindings.palette, null);
});

test("only changed keys are saved, and saved keys read back with the defaults around them", () => {
  assert.deepEqual(savedBindings(DEFAULT_BINDINGS), {});
  assert.ok(isDefaultBindings(DEFAULT_BINDINGS));
  const changed = rebind(clearBinding(DEFAULT_BINDINGS, "summon"), "find", "mod+shift+f");
  assert.ok(changed.ok);
  const saved = savedBindings(changed.bindings);
  assert.deepEqual(saved, { find: "mod+shift+f", summon: null });
  assert.deepEqual(parseBindings(JSON.parse(JSON.stringify(saved))), changed.bindings);
  assert.ok(!isDefaultBindings(changed.bindings));

  for (const junk of [null, undefined, "x", [], 3]) assert.deepEqual(parseBindings(junk), DEFAULT_BINDINGS);
  // A key that cannot be read, or may not be taken, gives the default back.
  assert.deepEqual(parseBindings({ newChat: "mod+kk", find: 4, palette: "mod+c" }), DEFAULT_BINDINGS);
  // A saved key wins over another shortcut's default, which is left without one.
  const parsed = parseBindings({ newChat: "mod+k" });
  assert.equal(parsed.newChat, "mod+k");
  assert.equal(parsed.palette, null);
  // Two saved keys that collide: the first in the list keeps it, the other has its default back.
  const both = parseBindings({ newChat: "mod+j", palette: "mod+j" });
  assert.equal(both.newChat, "mod+j");
  assert.equal(both.palette, "mod+k");
  // Legacy persisted keys removed in newer versions (such as `oneTurnMenu`) are ignored without disturbing others.
  const legacy = parseBindings({ oneTurnMenu: "mod+alt+/", newChat: "mod+j", palette: null });
  assert.ok(!("oneTurnMenu" in legacy));
  assert.equal(legacy.newChat, "mod+j");
  assert.equal(legacy.palette, null);
  assert.equal(legacy.modelMenu, DEFAULT_BINDINGS.modelMenu);
  const legacyNull = parseBindings({ oneTurnMenu: null, find: "mod+alt+/", quota: "alt+enter" });
  assert.ok(!("oneTurnMenu" in legacyNull));
  assert.equal(legacyNull.find, "mod+alt+/");
  assert.equal(legacyNull.quota, "alt+enter");
});

test("recordKey prefers layout-produced ASCII key on non-US keyboards and falls back to physical code under Alt", () => {
  // QWERTZ: logical Z sits on physical KeyY.
  assert.deepEqual(
    recordKey({ key: "z", code: "KeyY", modifiers: { platform: true, control: false, alt: false, shift: false } }),
    { kind: "keys", keys: "mod+z" },
  );
  // macOS Option+/: e.key is composed '÷', so physical code Slash is used.
  assert.deepEqual(
    recordKey({ key: "÷", code: "Slash", modifiers: { platform: true, control: false, alt: true, shift: false } }),
    { kind: "keys", keys: "mod+alt+/" },
  );
});

test("S-01: suco.shortcuts envelope round-trips unbound nulls, resets defaults, rejects legacy bare map and detects newer versions", () => {
  assert.deepEqual(parseShortcutsStorage(null), { status: "missing", bindings: DEFAULT_BINDINGS });

  const changed = rebind(clearBinding(DEFAULT_BINDINGS, "summon"), "find", "mod+shift+f");
  assert.ok(changed.ok);
  const raw = serializeShortcutsStorage(changed.bindings);
  assert.deepEqual(JSON.parse(raw), {
    schemaVersion: 1,
    bindings: { find: "mod+shift+f", summon: null },
  });
  assert.deepEqual(parseShortcutsStorage(raw), { status: "ok", bindings: changed.bindings });

  // Reset to defaults serializes empty `bindings: {}` inside schemaVersion 1 envelope.
  const resetRaw = serializeShortcutsStorage(DEFAULT_BINDINGS);
  assert.deepEqual(JSON.parse(resetRaw), { schemaVersion: 1, bindings: {} });
  assert.deepEqual(parseShortcutsStorage(resetRaw), { status: "ok", bindings: DEFAULT_BINDINGS });

  // Legacy bare map (no schemaVersion / no bindings wrapper) is rejected cleanly.
  assert.equal(parseShortcutsStorage(JSON.stringify({ find: "mod+shift+f", summon: null })).status, "invalid_format");
  assert.equal(parseShortcutsStorage("{broken").status, "invalid_format");
  assert.equal(parseShortcutsStorage(JSON.stringify({ schemaVersion: 1, bindings: [] })).status, "invalid_format");

  // Unsupported higher version returns defaults + unsupported_version status.
  assert.deepEqual(parseShortcutsStorage(JSON.stringify({ schemaVersion: 2, bindings: {} })), {
    status: "unsupported_version",
    found: 2,
    supported: 1,
    bindings: DEFAULT_BINDINGS,
  });
});

test("R1-8: shortcuts storage controller blocks overwrites on read_error, re-probes safely, and preserves recovered v1 bindings", async () => {
  // 1. Persistent read_error rejects writes without touching storage.
  {
    let sets = 0;
    const ctrl = createShortcutsStorageController({
      getItem: async () => {
        throw new Error("EIO");
      },
      setItem: async () => {
        sets++;
      },
    });
    const loaded = await ctrl.load();
    assert.equal(loaded.status, "read_error");
    const edited = rebind(DEFAULT_BINDINGS, "find", "mod+shift+f");
    assert.ok(edited.ok);
    await assert.rejects(ctrl.save(edited.bindings, DEFAULT_BINDINGS), /EIO/);
    assert.equal(sets, 0);
  }

  // 2. Transient read_error that recovers to schemaVersion:2 still refuses to overwrite.
  {
    const v2Raw = JSON.stringify({ schemaVersion: 2, bindings: { find: "mod+shift+f" } });
    let failRead = true;
    let savedValue = v2Raw;
    let sets = 0;
    const ctrl = createShortcutsStorageController({
      getItem: async () => {
        if (failRead) throw new Error("temporary read failure");
        return savedValue;
      },
      setItem: async (_k, v) => {
        sets++;
        savedValue = v;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;
    const edited = rebind(DEFAULT_BINDINGS, "newChat", "mod+shift+n");
    assert.ok(edited.ok);
    await assert.rejects(ctrl.save(edited.bindings, DEFAULT_BINDINGS), /unsupported shortcuts schemaVersion 2/);
    assert.equal(sets, 0);
    assert.equal(savedValue, v2Raw);
  }

  // 3. Transient read_error that recovers to valid v1 merges the user's edit onto the real disk baseline.
  {
    const diskBindings = rebind(DEFAULT_BINDINGS, "find", "mod+shift+f");
    assert.ok(diskBindings.ok);
    let stored = serializeShortcutsStorage(diskBindings.bindings);
    let failRead = true;
    const ctrl = createShortcutsStorageController({
      getItem: async () => {
        if (failRead) throw new Error("temporary read failure");
        return stored;
      },
      setItem: async (_k, v) => {
        stored = v;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;
    // User edits only `newChat` while UI showed defaults after the transient read_error.
    const edited = rebind(DEFAULT_BINDINGS, "newChat", "mod+shift+n");
    assert.ok(edited.ok);
    const persisted = await ctrl.save(edited.bindings, DEFAULT_BINDINGS);
    assert.equal(persisted.newChat, "mod+shift+n", "applied user's new edit");
    assert.equal(persisted.find, "mod+shift+f", "preserved existing custom binding from recovered disk baseline");
    const parsed = parseShortcutsStorage(stored);
    assert.equal(parsed.status, "ok");
    if (parsed.status === "ok") {
      assert.equal(parsed.bindings.newChat, "mod+shift+n");
      assert.equal(parsed.bindings.find, "mod+shift+f");
    }
  }
});

test("R2-2 & R2-3: shortcuts recovery rejects conflicting rebind without clobbering disk and keeps read_error guard when setItem fails", async () => {
  // R2-2: disk has find = mod+shift+f; startup hit read_error; user assigns newChat = mod+shift+f -> rejected, disk intact.
  {
    const diskBindings = rebind(DEFAULT_BINDINGS, "find", "mod+shift+f");
    assert.ok(diskBindings.ok);
    const initialRaw = serializeShortcutsStorage(diskBindings.bindings);
    let stored = initialRaw;
    let failRead = true;
    let sets = 0;
    const recovered: { value: typeof DEFAULT_BINDINGS | null } = { value: null };
    const ctrl = createShortcutsStorageController(
      {
        getItem: async () => {
          if (failRead) throw new Error("EIO");
          return stored;
        },
        setItem: async (_k, v) => {
          sets++;
          stored = v;
        },
      },
      { onRecovered: (b) => (recovered.value = b) },
    );
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;
    const conflicting = rebind(DEFAULT_BINDINGS, "newChat", "mod+shift+f");
    assert.ok(conflicting.ok);
    await assert.rejects(ctrl.save(conflicting.bindings, DEFAULT_BINDINGS), /conflicts with find/);
    assert.equal(sets, 0, "must never overwrite disk when recovered baseline conflicts");
    assert.equal(stored, initialRaw, "disk custom binding find=mod+shift+f stays intact");
    assert.equal(recovered.value?.find, "mod+shift+f", "UI receives recovered disk baseline");
  }

  // R2-3: startup read_error -> first save re-probes ok but setItem throws -> second save still re-probes and keeps disk find.
  {
    const diskBindings = rebind(DEFAULT_BINDINGS, "find", "mod+shift+f");
    assert.ok(diskBindings.ok);
    let stored = serializeShortcutsStorage(diskBindings.bindings);
    let failRead = true;
    let failWrite = true;
    const ctrl = createShortcutsStorageController({
      getItem: async () => {
        if (failRead) throw new Error("EIO");
        return stored;
      },
      setItem: async (_k, v) => {
        if (failWrite) throw new Error("QuotaExceeded");
        stored = v;
      },
    });
    assert.equal((await ctrl.load()).status, "read_error");
    failRead = false;

    const firstEdit = rebind(DEFAULT_BINDINGS, "newChat", "mod+shift+n");
    assert.ok(firstEdit.ok);
    await assert.rejects(ctrl.save(firstEdit.bindings, DEFAULT_BINDINGS), /QuotaExceeded/);

    // UI still holds DEFAULT_BINDINGS because first save rejected. Second save succeeds on another shortcut.
    failWrite = false;
    const secondEdit = rebind(DEFAULT_BINDINGS, "sidebar", "mod+alt+b");
    assert.ok(secondEdit.ok);
    const persisted = await ctrl.save(secondEdit.bindings, DEFAULT_BINDINGS);
    assert.equal(persisted.sidebar, "mod+alt+b");
    assert.equal(persisted.find, "mod+shift+f", "disk custom binding preserved after earlier setItem failure");
    const parsed = parseShortcutsStorage(stored);
    assert.equal(parsed.status, "ok");
    if (parsed.status === "ok") {
      assert.equal(parsed.bindings.sidebar, "mod+alt+b");
      assert.equal(parsed.bindings.find, "mod+shift+f");
    }
  }
});

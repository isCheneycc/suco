import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkBinding,
  clearBinding,
  DEFAULT_BINDINGS,
  isDefaultBindings,
  normalizeKeystroke,
  parseBindings,
  type PressedKey,
  rebind,
  recordKey,
  resetBinding,
  savedBindings,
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
  assert.deepEqual(check("mod+q"), { kind: "reserved", use: "退出应用" });
  assert.deepEqual(check("cmd+v"), { kind: "reserved", use: "粘贴" });
  assert.deepEqual(check("mod+enter"), { kind: "reserved", use: "发送或插话" });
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
  assert.deepEqual(rebind(DEFAULT_BINDINGS, "newChat", "mod+c", { replace: true }), {
    ok: false,
    problem: { kind: "reserved", use: "复制" },
  });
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

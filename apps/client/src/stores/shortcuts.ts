// The app's keyboard shortcuts and the user's own keys for them (settings › shortcuts): which can be
// changed, what each is by default, how a key pressed while recording reads, and which keys a shortcut may not take
// (Suco's other shortcuts, the system's and the editor's own). Pure (no NSH imports) so node:test covers it; the app
// binds what this gives (`platform/shortcuts.ts`). Keystrokes are written as `nsh` `keymap` takes them
// (`"mod+shift+b"`), always in one order so two spellings of a key are one.

export type ShortcutId =
  | "newChat"
  | "palette"
  | "settings"
  | "quota"
  | "modelMenu"
  | "permission"
  | "focusComposer"
  | "sidebar"
  | "rightPanel"
  | "find"
  | "summon";

export interface ShortcutDef {
  id: ShortcutId;
  label: string;
  /** Its key until the user picks another. */
  defaultKeys: string;
  /** `global`: heard whichever app has the keyboard (the system's global shortcut), not only in Suco's window. */
  global?: boolean;
}

/** The shortcuts the user can change, in the order settings lists them. */
export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: "newChat", label: "新对话", defaultKeys: "mod+n" },
  { id: "palette", label: "搜索与命令", defaultKeys: "mod+k" },
  { id: "settings", label: "设置", defaultKeys: "mod+," },
  { id: "quota", label: "额度", defaultKeys: "mod+u" },
  { id: "modelMenu", label: "切换模型", defaultKeys: "mod+/" },
  { id: "permission", label: "切换权限", defaultKeys: "shift+tab" },
  { id: "focusComposer", label: "聚焦输入框", defaultKeys: "mod+l" },
  { id: "sidebar", label: "侧边栏", defaultKeys: "mod+b" },
  { id: "rightPanel", label: "右侧栏", defaultKeys: "mod+shift+b" },
  { id: "find", label: "会话内查找", defaultKeys: "mod+f" },
  { id: "summon", label: "全局唤起", defaultKeys: "alt+space", global: true },
];

/** Stop (Esc) keeps its key: Escape also closes every menu and dialog, so it is listed but cannot be changed. */
export const FIXED_SHORTCUTS: readonly { label: string; keys: string }[] = [{ label: "停止", keys: "escape" }];

/** Each shortcut's key; `null`: none (the user cleared it). */
export type Bindings = Readonly<Record<ShortcutId, string | null>>;

export const DEFAULT_BINDINGS: Bindings = Object.fromEntries(SHORTCUTS.map((s) => [s.id, s.defaultKeys])) as Record<
  ShortcutId,
  string
>;

export const shortcutDef = (id: ShortcutId): ShortcutDef => SHORTCUTS.find((s) => s.id === id)!;

const MODIFIER_ORDER = ["mod", "ctrl", "alt", "shift"] as const;
type Modifier = (typeof MODIFIER_ORDER)[number];
const MODIFIER_ALIASES: Record<string, Modifier> = {
  mod: "mod",
  cmdorctrl: "mod",
  // Suco runs on macOS, where `mod` is Command: one key, one name.
  cmd: "mod",
  command: "mod",
  meta: "mod",
  super: "mod",
  win: "mod",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  opt: "alt",
  shift: "shift",
};

/** Keys with names (`keymap`'s), besides single characters. */
const NAMED_KEYS = new Set([
  "plus",
  "minus",
  "space",
  "enter",
  "escape",
  "tab",
  "backspace",
  "delete",
  "insert",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  ...Array.from({ length: 24 }, (_, i) => `f${i + 1}`),
]);
/** The characters a key types on the US layout without Shift (`=` and `-` are `plus` and `minus`). */
const CHARACTER_KEYS = new Set("abcdefghijklmnopqrstuvwxyz0123456789`[]\\;',./");

const isFunctionKey = (key: string) => /^f([1-9]|1\d|2[0-4])$/.test(key);

/**
 * `keys` written one way (`"alt+mod+/"` → `"mod+alt+/"`, `"Cmd+K"` → `"mod+k"`), or `null` when it is no keystroke
 * `keymap` takes: no key, two keys, a modifier twice, a key it does not name.
 */
export function normalizeKeystroke(keys: string): string | null {
  const parts = keys.trim().toLowerCase().split("+");
  // `mod++` would be a key named "": not one.
  if (parts.some((p) => p === "")) return null;
  const key = parts.pop()!;
  if (!NAMED_KEYS.has(key) && !CHARACTER_KEYS.has(key)) return null;
  const mods = new Set<Modifier>();
  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part];
    if (!mod || mods.has(mod)) return null;
    mods.add(mod);
  }
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join("+");
}

/** A key's DOM `code` (the physical key) and the name `keymap` gives it. */
const CODE_KEYS: Record<string, string> = {
  Minus: "minus",
  Equal: "plus",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
};
/** The same keys by their DOM `key`, for a source that names no `code`. */
const NAMED_DOM_KEYS: Record<string, string> = {
  " ": "space",
  Enter: "enter",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  "-": "minus",
  "=": "plus",
};
/** Codes and keys of the modifiers themselves: pressed alone they start a keystroke, they are not one. */
const MODIFIER_CODE = /^(Shift|Control|Alt|Meta|OS|Fn|CapsLock)/;

/** A key that went down while recording (`nsh`'s `KeyEvent`, as much of it as is read here). */
export interface PressedKey {
  key: string;
  code: string;
  modifiers: { control: boolean; alt: boolean; shift: boolean; platform: boolean };
}

export type Recorded =
  | { kind: "keys"; keys: string }
  /** A modifier alone: the keystroke is not over yet. */
  | { kind: "modifier" }
  /** A key `keymap` has no name for (a media key, one of another layout). */
  | { kind: "unsupported"; key: string };

/**
 * What a key pressed while recording is as a keystroke: matches NSH's macOS keymap normalization by preferring the
 * layout-produced ASCII letter/digit/punctuation when available (so QWERTZ/AZERTY keep their logical letter), falling
 * back to physical `code` when Option/Alt composes a non-ASCII character (e.g. `⌥/` → `÷`) or for function/named keys.
 */
export function recordKey(e: PressedKey): Recorded {
  if (MODIFIER_CODE.test(e.code) || MODIFIER_CODE.test(e.key)) return { kind: "modifier" };
  let key: string | undefined;
  const code = e.code;
  const lower = e.key.toLowerCase();
  if (/^F\d{1,2}$/.test(code) && isFunctionKey(code.toLowerCase())) key = code.toLowerCase();
  else if (isFunctionKey(lower)) key = lower;
  else if (NAMED_DOM_KEYS[e.key]) key = NAMED_DOM_KEYS[e.key];
  else if (!e.modifiers.alt && e.key.length === 1 && CHARACTER_KEYS.has(lower)) key = lower;
  else if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (code !== "") key = CODE_KEYS[code];
  else if (e.key.length === 1 && CHARACTER_KEYS.has(lower)) key = lower;
  if (!key) return { kind: "unsupported", key: e.key || e.code };
  const mods = [
    e.modifiers.platform && "mod",
    e.modifiers.control && "ctrl",
    e.modifiers.alt && "alt",
    e.modifiers.shift && "shift",
  ].filter((m): m is string => typeof m === "string");
  return { kind: "keys", keys: [...mods, key].join("+") };
}

/**
 * Keys no shortcut takes: the system's (macOS keeps them, `keymap` refuses them), the editor's (copy, paste, undo,
 * select all, pasting as it is) and the composer's own (sending, steering, a new line), with what they are for.
 */
const RESERVED: Readonly<Record<string, string>> = {
  "mod+q": "退出应用",
  "mod+h": "隐藏应用",
  "mod+m": "最小化窗口",
  "mod+w": "关闭窗口",
  "mod+ctrl+f": "全屏",
  "mod+c": "复制",
  "mod+v": "粘贴",
  "mod+x": "剪切",
  "mod+a": "全选",
  "mod+z": "撤销",
  "mod+shift+z": "重做",
  "mod+shift+v": "按原样粘贴",
  "mod+enter": "发送或插话",
  "mod+shift+enter": "插话",
  "shift+enter": "换行",
};

/** Keys that type, move the caret or delete: without ⌘, ⌃ or ⌥ they belong to whatever has the focus. */
const isTypingKey = (key: string) => !isFunctionKey(key);

export type KeyProblem =
  /** It would take a key that types or moves the caret. */
  | { kind: "needsModifier" }
  /** Escape stops and closes: it stays as it is. */
  | { kind: "fixed" }
  | { kind: "reserved"; use: string }
  /** Another shortcut has it. */
  | { kind: "conflict"; with: ShortcutId }
  | { kind: "invalid" };

/** Why `keys` cannot be `id`'s shortcut now, `null` when it can. */
export function checkBinding(bindings: Bindings, id: ShortcutId, keys: string): KeyProblem | null {
  const normal = normalizeKeystroke(keys);
  if (normal === null) return { kind: "invalid" };
  const parts = normal.split("+");
  const key = parts.at(-1)!;
  const mods = parts.slice(0, -1);
  if (key === "escape") return { kind: "fixed" };
  const reserved = RESERVED[normal];
  if (reserved) return { kind: "reserved", use: reserved };
  // ⇧Tab (switching the permission mode's default) moves the focus back only in forms, not in the composer.
  const allowedBare = normal === "shift+tab";
  if (isTypingKey(key) && !allowedBare && !mods.some((m) => m === "mod" || m === "ctrl" || m === "alt")) {
    return { kind: "needsModifier" };
  }
  for (const def of SHORTCUTS) {
    if (def.id !== id && bindings[def.id] === normal) return { kind: "conflict", with: def.id };
  }
  return null;
}

export type RebindResult = { ok: true; bindings: Bindings } | { ok: false; problem: KeyProblem };

/**
 * `id` takes `keys`. A key another shortcut has is refused, unless `replace`: that one is left without a key then
 * (never silently: the caller asked to replace it).
 */
export function rebind(
  bindings: Bindings,
  id: ShortcutId,
  keys: string,
  options: { replace?: boolean } = {},
): RebindResult {
  const problem = checkBinding(bindings, id, keys);
  if (problem && !(problem.kind === "conflict" && options.replace)) return { ok: false, problem };
  const normal = normalizeKeystroke(keys)!;
  const next: Record<ShortcutId, string | null> = { ...bindings, [id]: normal };
  if (problem?.kind === "conflict") next[problem.with] = null;
  return { ok: true, bindings: next };
}

/** `id` back to its default key (refused, or with `replace` taken, as `rebind`). */
export const resetBinding = (bindings: Bindings, id: ShortcutId, options: { replace?: boolean } = {}): RebindResult =>
  rebind(bindings, id, shortcutDef(id).defaultKeys, options);

/** `id` without a key. */
export const clearBinding = (bindings: Bindings, id: ShortcutId): Bindings => ({ ...bindings, [id]: null });

export const isDefaultBinding = (bindings: Bindings, id: ShortcutId) => bindings[id] === shortcutDef(id).defaultKeys;
export const isDefaultBindings = (bindings: Bindings) => SHORTCUTS.every((s) => isDefaultBinding(bindings, s.id));

/** What is saved: the shortcuts whose keys are not the defaults, `null` for one without a key. */
export function savedBindings(bindings: Bindings): Partial<Record<ShortcutId, string | null>> {
  const saved: Partial<Record<ShortcutId, string | null>> = {};
  for (const s of SHORTCUTS) if (!isDefaultBinding(bindings, s.id)) saved[s.id] = bindings[s.id];
  return saved;
}

/**
 * Saved keys read back: each shortcut's saved key where it is one it may take, else its default. Saved keys come
 * first; a default another shortcut's saved key took is left without a key (a newer version's new default, say).
 */
export function parseBindings(value: unknown): Bindings {
  const saved =
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  /** Each shortcut's saved choice: a key, or `null` for none; absent where nothing usable was saved. */
  const chosen = new Map<ShortcutId, string | null>();
  for (const s of SHORTCUTS) {
    if (!Object.hasOwn(saved, s.id)) continue;
    const raw = saved[s.id];
    if (raw === null) chosen.set(s.id, null);
    else if (typeof raw === "string") {
      const normal = normalizeKeystroke(raw);
      if (normal !== null) chosen.set(s.id, normal);
    }
  }
  // Saved keys first, among themselves in list order, then the defaults against them.
  const result = Object.fromEntries(SHORTCUTS.map((s) => [s.id, null])) as Record<ShortcutId, string | null>;
  const fits = (id: ShortcutId, keys: string) => checkBinding(result, id, keys) === null;
  const unsettled: ShortcutDef[] = [];
  for (const s of SHORTCUTS) {
    if (!chosen.has(s.id)) unsettled.push(s);
    else {
      const keys = chosen.get(s.id)!;
      if (keys === null) continue;
      if (fits(s.id, keys)) result[s.id] = keys;
      // One it may not take (a newer version reserved it): the default, below.
      else unsettled.push(s);
    }
  }
  for (const s of unsettled) if (fits(s.id, s.defaultKeys)) result[s.id] = s.defaultKeys;
  return result;
}

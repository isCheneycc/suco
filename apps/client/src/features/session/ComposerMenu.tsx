// The composer's `/` and `@` menus and inline tags: typing a trigger opens a list above the box that
// filters as the user types, ↑↓ choose, Enter or Tab pick, Esc closes. A picked entry becomes an inline tag that
// deletes as one; Suco's own commands act at once instead.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { cleanup, effect, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  defineExtension,
  exitSuggestion,
  replaceSuggestion,
  type RichEditorSession,
  type RichNodeViewProps,
  setSuggestionOpen,
  suggestion,
} from "nsh/base";
import { Button, Icon, MenuRow, PopupMenu, ProviderIcon } from "../../components/index.ts";
import { dismissOnNewModal } from "../../platform/modals.ts";
import type { ProviderSkillPrefix } from "../../stores/providerMeta.ts";
import {
  entryGroup,
  fileEntries,
  filterEntries,
  MENU_LIMIT,
  type MenuEntry,
  type MenuTrigger,
  shouldTriggerAt,
  skillEntries,
  slashEntries,
  TRIGGER_PREFIXES,
  type SucoAction,
  mentionedModelOf,
  mentionModeOf,
  TAG_NODE,
  tagNode,
  withMentionMode,
} from "./composerText.ts";
import type { MentionMode, NativeCommand, ProviderId, RpcParams } from "@suco/protocol";
import { connection, describeFailure } from "../../services/host.ts";
import { t } from "../../platform/i18n.ts";

const TRIGGERS: Record<MenuTrigger, string> = { slash: "/", skill: "$", at: "@" };
/** Models of each provider the `@` list shows before anything is typed, so files still show below them. */
const MODELS_UNFILTERED = 3;
const KINDS = Object.keys(TRIGGERS) as MenuTrigger[];
const VISIBLE = 8;
/** How long typing pauses before the Host is asked for files. */
const FILE_SEARCH_DELAY_MS = 80;

/** What a picked model's tag may be locked to: `auto` leaves it to the conversation's model. */
type TagMode = MentionMode | "auto";
const TAG_MODES: readonly TagMode[] = ["auto", "reply", "delegate"];
export const TAG_MODE_LABELS: Record<TagMode, string> = {
  get auto() {
    return t("composerMenu.tagMode.auto");
  },
  get reply() {
    return t("composerMenu.tagMode.reply");
  },
  get delegate() {
    return t("composerMenu.tagMode.delegate");
  },
};
const TAG_MODE_HINTS: Record<TagMode, string> = {
  get auto() {
    return t("composerMenu.tagModeHint.auto");
  },
  get reply() {
    return t("composerMenu.tagModeHint.reply");
  },
  get delegate() {
    return t("composerMenu.tagModeHint.delegate");
  },
};
const TAG_MODE_ICONS = { auto: "at", reply: "reply", delegate: "delegate" } as const;

function TagTooltip(props: { text: string }) {
  return (
    <View class={`max-w-[360px] rounded-md bg-foreground px-2 py-1 ${uiFont()}`}>
      <Text class={`${uiText("xs")} text-background`}>{props.text}</Text>
    </View>
  );
}

function TagChip(props: RichNodeViewProps) {
  const detail = () => String(props.node.attrs.detail ?? "");
  const text = () => String(props.node.attrs.text ?? "");
  /** A model tag's model, from the marker its text carries (`modelMention`). */
  const model = () => (props.node.attrs.kind === "model" ? mentionedModelOf(text()) : null);
  const label = () => String(props.node.attrs.label ?? "");
  const chip = () => (
    <View
      class={`flex-row items-center gap-1 rounded px-1 ${props.selected ? "bg-primary/25" : "bg-primary/10"}`}
      // A model's logo says its provider; its own menu would sit under the tooltip.
      tooltip={detail() && !model() ? <TagTooltip text={detail()} /> : undefined}
    >
      <If when={model()}>{(m) => <ProviderIcon provider={m().provider} size={13} />}</If>
      <Text class="text-[14px] text-primary">{label()}</Text>
      <If when={model() ? mentionModeOf(text()) : null}>
        {(mode) => <Icon name={TAG_MODE_ICONS[mode()]} size={12} class="text-primary" />}
      </If>
    </View>
  );
  return (
    <If when={model()} else={chip()}>
      {/* A picked model: pressing it locks how the message involves it. */}
      <PopupMenu
        label={t("composerMenu.tagMenuLabel", {
          label: label(),
          mode: TAG_MODE_LABELS[mentionModeOf(text()) ?? "auto"],
        })}
        trigger={chip()}
        placement="top"
        align="start"
        wide
      >
        <Each of={TAG_MODES}>
          {(mode) => (
            <MenuRow
              label={TAG_MODE_LABELS[mode()]}
              description={TAG_MODE_HINTS[mode()]}
              icon={TAG_MODE_ICONS[mode()]}
              radio
              checked={(mentionModeOf(text()) ?? "auto") === mode()}
              onSelect={() =>
                // Set here: the user's own pick again, also for a tag made from a message's text.
                props.updateAttributes({
                  text: withMentionMode(text(), mode() === "auto" ? null : (mode() as MentionMode)),
                  restored: false,
                })
              }
            />
          )}
        </Each>
      </PopupMenu>
    </If>
  );
}

/** Inline tags: atoms, so Backspace takes one whole. */
export const TagExtension = defineExtension({
  name: TAG_NODE,
  node: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    // Every attribute a tag carries must be declared: the editor drops the rest (a conversation tag's id).
    attrs: {
      kind: { default: "file" },
      text: { default: "" },
      label: { default: "" },
      detail: { default: "" },
      threadId: { default: null },
      restored: { default: false },
    },
  },
  addNodeView: () => TagChip,
});

/** Ranked above the composer's own keys, so a list that shows takes Enter, Tab and the arrows first. */
export const MenuTriggers = defineExtension({
  name: "composerMenus",
  priority: 1000,
  addProseMirrorPlugins: () =>
    KINDS.map((key) =>
      suggestion({
        key,
        char: TRIGGERS[key],
        allowedPrefixes: TRIGGER_PREFIXES,
        // `@` right after any character: "让@Sol 去做" names a model mid-sentence.
        anyPrefix: key === "at",
        captureKeys: ["ArrowUp", "ArrowDown", "Enter", "Tab"],
        decorationClass: "text-primary",
      }),
    ),
});

export interface MenuContext {
  provider: () => ProviderId | null;
  skillPrefix: () => ProviderSkillPrefix;
  commands: () => readonly NativeCommand[] | null;
  commandTarget: () => RpcParams<"providers.workspaceCommands"> | null;
  /** Suco's own commands for the current model (`sucoEntries`). */
  suco: () => readonly MenuEntry[];
  searchFiles: (query: string) => Promise<{ paths: string[]; truncated: boolean }>;
  /** `@model` entries (`modelEntries`): listed above the files. */
  models: () => readonly MenuEntry[];
  act: (action: SucoAction) => void;
  /** Why `commands()` is `null`: still being read, or the provider's raw error. */
  commandsError: () => string | null;
  /** Reads the provider's commands again after they failed. */
  retryCommands: () => void;
}

interface MenuState {
  trigger: MenuTrigger;
  query: string;
  entries: MenuEntry[];
  index: number;
  /** Preserve an explicit keyboard selection when late skills reorder the results. */
  navigated?: boolean;
  /** Mode applied when picking a model from the `@` list; resets to `"auto"` when the list closes. */
  modelMode: TagMode;
  /** Files only: the Host's answer is pending, failed, or left files out. */
  loading: boolean;
  error: string | null;
  truncated: boolean;
  /** `/`: the provider's commands are not known yet (`loading`) or could not be read (`error`). */
  commands: "known" | "loading" | "error";
}

const isModelEntry = (entry: MenuEntry | undefined): boolean => entry?.kind === "tag" && entry.tag.kind === "model";

/** Follows the editor's triggers and keeps the list they show; call it once per editor. */
export function attachMenus(editor: RichEditorSession, context: MenuContext) {
  const menu = signal<MenuState | null>(null);
  const seen: Record<string, number> = {};
  let fileTimer: ReturnType<typeof setTimeout> | null = null;
  let fileRequest = 0;

  const open = (state: MenuState | null) => {
    menu.set(state);
    if (state) {
      const shows = state.entries.length > 0 || state.loading || state.error !== null || state.commands !== "known";
      editor.run(setSuggestionOpen(shows, state.trigger));
    }
  };

  const dismissMenu = () => {
    const current = untracked(menu);
    if (fileTimer) {
      clearTimeout(fileTimer);
      fileTimer = null;
    }
    fileRequest++;
    menu.set(null);
    if (current) {
      editor.run(setSuggestionOpen(false, current.trigger));
      editor.run(exitSuggestion(current.trigger));
    }
  };
  dismissOnNewModal(() => menu() !== null, dismissMenu);
  cleanup(() => {
    if (fileTimer) {
      clearTimeout(fileTimer);
      fileTimer = null;
    }
    fileRequest++;
  });

  const cycleModelMode = () => {
    const current = menu();
    if (!current) return;
    const next = TAG_MODES[(TAG_MODES.indexOf(current.modelMode) + 1) % TAG_MODES.length]!;
    menu.set({ ...current, modelMode: next });
  };

  const pick = (state: MenuState, entry: MenuEntry) => {
    if (entry.kind === "suco" && entry.action.type === "goal") {
      // The condition follows: `/goal ` stays as text for the user to go on typing.
      editor.run(replaceSuggestion("/goal ", state.trigger));
    } else if (entry.kind === "suco") {
      editor.run(replaceSuggestion("", state.trigger));
      context.act(entry.action);
    } else {
      const tag =
        entry.tag.kind === "model" && state.modelMode !== "auto"
          ? { ...entry.tag, text: withMentionMode(entry.tag.text, state.modelMode as MentionMode) }
          : entry.tag;
      editor.run(replaceSuggestion([tagNode(tag), { type: "text", text: " " }], state.trigger));
    }
    menu.set(null);
    editor.focus();
  };

  const searchFiles = (query: string) => {
    if (fileTimer) clearTimeout(fileTimer);
    const request = ++fileRequest;
    fileTimer = setTimeout(() => {
      context.searchFiles(query).then(
        (result) => {
          const current = menu();
          if (request !== fileRequest || current?.trigger !== "at") return;
          const nextEntries = [...atEntries(current.query), ...fileEntries(result.paths)];
          open({
            ...current,
            commands: "known",
            entries: nextEntries,
            index: current.index < nextEntries.length ? current.index : 0,
            loading: false,
            error: null,
            truncated: result.truncated,
          });
        },
        (error: unknown) => {
          const current = menu();
          if (request !== fileRequest || current?.trigger !== "at") return;
          const nextEntries = atEntries(current.query);
          const message = error instanceof Error ? error.message : String(error);
          open({
            ...current,
            entries: nextEntries,
            index: current.index < nextEntries.length ? current.index : 0,
            loading: false,
            error: message,
            truncated: false,
          });
        },
      );
    }, FILE_SEARCH_DELAY_MS);
  };

  /** What `@` lists before the Host's files: the models (`@` a conversation is not offered for now). */
  const atEntries = (query: string): MenuEntry[] => {
    const models = filterEntries(context.models(), query);
    if (query) return models;
    const shown: Record<string, number> = {};
    return models.filter((e) => {
      const provider = e.kind === "tag" ? (e.provider ?? "") : "";
      shown[provider] = (shown[provider] ?? 0) + 1;
      return shown[provider] <= MODELS_UNFILTERED;
    });
  };

  // Resolve the provider catalog once per open menu and directory. Query edits only filter it locally.
  const scoped = signal<{ commands: NativeCommand[] | null; error: string | null } | null>(null);
  let activeTarget: string | null = null;
  let request = 0;
  const loadCommands = (retry = false) => {
    const trigger = menu()?.trigger;
    const target = trigger === "slash" || trigger === "skill" ? context.commandTarget() : null;
    const key = target && JSON.stringify(target);
    if (!retry && activeTarget === key) return;
    activeTarget = key;
    const id = ++request;
    if (!target) {
      scoped.set(null);
      return;
    }
    scoped.set({ commands: null, error: null });
    void connection.request("providers.workspaceCommands", target).then(
      (result) => {
        if (id === request) scoped.set(result);
      },
      (error: unknown) => {
        if (id === request) scoped.set({ commands: null, error: describeFailure(error) });
      },
    );
  };
  effect(() => loadCommands());
  cleanup(() => {
    request++;
  });
  const commands = () => {
    const catalog = scoped();
    return catalog ? catalog.commands : context.commands();
  };
  const commandsError = () => {
    const catalog = scoped();
    return catalog ? catalog.error : context.commandsError();
  };

  const entriesFor = (trigger: "slash" | "skill", query: string, atStart: boolean): MenuEntry[] => {
    const provider = context.provider();
    if (!provider) return [];
    const prefix = context.skillPrefix();
    if (trigger === "skill") {
      if (prefix !== "$") return [];
      return filterEntries(skillEntries("$", commands()), query);
    }
    // `/model <name>` for every model would fill the list: they show once something is typed.
    const suco = query ? context.suco() : context.suco().filter((e) => e.kind !== "suco" || e.action.type !== "model");
    return filterEntries(slashEntries(prefix, commands(), { atStart, suco }), query);
  };

  /** The `/` or `$` list for `query`, with whether the provider's commands are known. */
  const commandState = (trigger: "slash" | "skill", query: string, atStart: boolean): MenuState => {
    const known = commands() !== null;
    const status = scoped()?.error ? "error" : known ? "known" : commandsError() !== null ? "error" : "loading";
    const entries = entriesFor(trigger, query, atStart);
    return {
      trigger,
      query,
      entries,
      index: 0,
      modelMode: "auto",
      loading: false,
      error: null,
      truncated: false,
      commands: status,
    };
  };

  // Commands that arrive (or fail) while a `/` or `$` list shows update it.
  effect(() => {
    commands();
    commandsError();
    context.skillPrefix();
    const current = untracked(menu);
    if (!current || current.trigger === "at") return;
    const trigger = current.trigger;
    if (trigger === "skill" && context.skillPrefix() !== "$") {
      untracked(() => {
        editor.run(setSuggestionOpen(false, "skill"));
        menu.set(null);
      });
      return;
    }
    const s = editor.suggestion(trigger);
    if (!s?.active) return;
    untracked(() => {
      const next = commandState(trigger, current.query, s.range.from <= 1);
      if (current.navigated) {
        const key = current.entries[current.index]?.key;
        const index = next.entries.findIndex((entry) => entry.key === key);
        if (index >= 0) {
          next.index = index;
          next.navigated = true;
        }
      }
      open(next);
    });
  });

  editor.on("revision", () => {
    const skillEnabled = context.skillPrefix() === "$";
    if (!skillEnabled && editor.suggestion("skill")?.active) {
      editor.run(setSuggestionOpen(false, "skill"));
    }
    const trigger = KINDS.find((k) => (k !== "skill" || skillEnabled) && editor.suggestion(k)?.active) ?? null;
    if (!trigger) {
      if (menu()) menu.set(null);
      fileRequest++;
      return;
    }
    const s = editor.suggestion(trigger)!;
    const query = s.query ?? "";
    if (trigger === "at") {
      // Check the 1-unit slot directly before `@` first so a preceding inline TagChip atom (`""`) is never skipped
      // over into earlier text; when non-empty, read 2 units to keep surrogate pairs intact as one Unicode character.
      const one = s.range.from > 1 ? editor.textBetween(s.range.from - 1, s.range.from, "\n") : "";
      const prevChar =
        one === "" ? "" : ([...editor.textBetween(Math.max(0, s.range.from - 2), s.range.from, "\n")].at(-1) ?? "");
      if (!shouldTriggerAt(prevChar, query)) {
        if (fileTimer) clearTimeout(fileTimer);
        menu.set(null);
        fileRequest++;
        editor.run(exitSuggestion("at"));
        return;
      }
    }
    let current = menu();
    if (!current || current.trigger !== trigger || current.query !== query) {
      if (trigger === "at") {
        // The last query's files are not this one's: nothing to pick until this answer comes.
        current = {
          trigger,
          query,
          // Models are known right away; files follow from the Host.
          entries: atEntries(query),
          index: 0,
          modelMode: current?.trigger === "at" ? current.modelMode : "auto",
          loading: true,
          error: null,
          truncated: false,
          commands: "known",
        };
        searchFiles(query);
      } else {
        // A provider command only works at the very start of the message (position 1, inside the first paragraph).
        current = commandState(trigger, query, s.range.from <= 1);
      }
      open(current);
      seen[trigger] = s.keyCount;
      return;
    }
    if (s.keyCount <= (seen[trigger] ?? 0)) return;
    seen[trigger] = s.keyCount;
    const n = current.entries.length;
    if (n === 0) return;
    if (s.lastKey === "ArrowDown" || s.lastKey === "ArrowUp") {
      const step = s.lastKey === "ArrowDown" ? 1 : -1;
      menu.set({ ...current, index: (current.index + n + step) % n, navigated: true });
    } else if (s.lastKey === "Tab") {
      if (current.trigger === "at" && isModelEntry(current.entries[current.index])) cycleModelMode();
      else pick(current, current.entries[current.index]!);
    } else if (s.lastKey === "Enter") pick(current, current.entries[current.index]!);
  });

  /** The list above the box while a trigger is active and has something to show. */
  const bubble = () => {
    const state = menu();
    if (
      !state ||
      (state.entries.length === 0 && !state.loading && state.error === null && state.commands === "known")
    ) {
      return undefined;
    }
    const first = Math.max(0, Math.min(state.index - VISIBLE + 1, state.entries.length - VISIBLE));
    const shown = state.entries.slice(first, first + VISIBLE);
    // Models precede files. Keep both headings' space as the visible slice crosses their boundary.
    const reserveHeading =
      state.trigger === "at" &&
      isModelEntry(state.entries[0]) &&
      !isModelEntry(state.entries.at(-1)) &&
      isModelEntry(shown[0]) === isModelEntry(shown.at(-1));
    const headingClass = `px-2 pb-0.5 pt-1.5 ${uiText("xs")} text-faint`;
    return (
      <View class={`w-[320px] gap-0.5 rounded-xl border border-border bg-popover p-1.5 shadow-lg ${uiFont()}`}>
        <Each of={shown} key={(e) => e.key}>
          {(entry, i) => {
            const selected = () => first + i() === state.index;
            const locked = () => state.modelMode !== "auto";
            const description = () => {
              const item = entry();
              return item.kind === "tag" && item.tag.kind === "skill" ? item.tag.detail : "";
            };
            return (
              <View tooltip={description() ? <TagTooltip text={description()} /> : undefined}>
                <If when={i() === 0 || entryGroup(shown[i() - 1]!) !== entryGroup(entry())}>
                  <Text class={headingClass}>{entryGroup(entry())}</Text>
                </If>
                <If
                  when={isModelEntry(entry())}
                  else={
                    <BaseButton
                      // A model's row shows its provider as a logo: the name read out says it.
                      accessibilityLabel={
                        (entry().kind === "tag" && (entry() as { search?: string }).search) || entry().label
                      }
                      onPress={() => {
                        const current = menu();
                        if (current) pick(current, entry());
                      }}
                      class={`flex-row items-center gap-2.5 rounded-lg px-2 py-1.5 ${selected() ? "bg-accent" : ""}`}
                    >
                      <If when={entry().kind === "tag" ? (entry() as { provider?: ProviderId }).provider : undefined}>
                        {(provider) => <ProviderIcon provider={provider()} size={15} />}
                      </If>
                      <Text class={`line-clamp-1 max-w-[220px] shrink-0 ${uiText("sm")} text-foreground`}>
                        {entry().label}
                      </Text>
                      <Text class={`line-clamp-1 flex-1 ${uiText("xs")} text-faint`}>{entry().detail}</Text>
                    </BaseButton>
                  }
                >
                  <View class={`flex-row items-center rounded-lg ${selected() ? "bg-accent" : ""}`}>
                    <BaseButton
                      accessibilityLabel={(entry() as { search?: string }).search || entry().label}
                      onPress={() => {
                        const cur = menu();
                        if (cur) pick(cur, entry());
                      }}
                      class="min-w-0 flex-1 flex-row items-center gap-2.5 px-2 py-1.5"
                    >
                      <If when={entry().kind === "tag" ? (entry() as { provider?: ProviderId }).provider : undefined}>
                        {(provider) => <ProviderIcon provider={provider()} size={15} />}
                      </If>
                      <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{entry().label}</Text>
                    </BaseButton>
                    <If when={selected()}>
                      <BaseButton
                        accessibilityLabel={t("composerMenu.switchModeA11y", {
                          mode: TAG_MODE_LABELS[state.modelMode],
                        })}
                        onPress={() => {
                          cycleModelMode();
                          editor.focus();
                        }}
                        class={`mr-1.5 shrink-0 flex-row items-center gap-1 rounded px-1.5 py-0.5 ${
                          locked() ? "bg-primary/15" : "bg-foreground/10"
                        }`}
                      >
                        <If when={locked()}>
                          <Icon name={TAG_MODE_ICONS[state.modelMode]} size={12} class="text-primary" />
                        </If>
                        <Text class={`${uiText(11)} ${locked() ? "text-primary" : "text-muted-foreground"}`}>
                          {TAG_MODE_LABELS[state.modelMode]}
                        </Text>
                      </BaseButton>
                    </If>
                  </View>
                </If>
                <If when={reserveHeading && i() === shown.length - 1}>
                  <Text class={headingClass}>{"\u00a0"}</Text>
                </If>
              </View>
            );
          }}
        </Each>
        <If when={state.loading && state.entries.length === 0}>
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>{t("composerMenu.searchingFiles")}</Text>
        </If>
        <If when={state.commands === "loading" && state.entries.length === 0}>
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>{t("composerMenu.loadingCommands")}</Text>
        </If>
        <If when={state.commands === "error" ? commandsError() : null}>
          {(error) => (
            <View class="flex-row items-center gap-2 px-2 py-0.5">
              <Text class={`line-clamp-2 flex-1 ${uiText("xs")} text-destructive`}>
                {t("composerMenu.commandsLoadFailed", { error: error() })}
              </Text>
              <Button
                label={t("common.retry")}
                variant="ghost"
                class="min-h-6"
                onPress={() => {
                  if (scoped()) loadCommands(true);
                  else context.retryCommands();
                  editor.focus();
                }}
              />
            </View>
          )}
        </If>
        <If when={state.error}>
          {(error) => (
            <Text class={`px-2 py-1 ${uiText("xs")} text-destructive`}>
              {t("composerMenu.fileSearchFailed", { error: error() })}
            </Text>
          )}
        </If>
        <If when={state.truncated || state.entries.length >= MENU_LIMIT}>
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>{t("composerMenu.truncatedHint")}</Text>
        </If>
        <If when={state.trigger === "at"}>
          <View
            class={`mt-1 flex-row items-center justify-between border-t border-border px-2 pb-0.5 pt-1.5 ${state.entries.length ? "" : "opacity-50"}`}
          >
            <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(11)} text-faint`}>
              {isModelEntry(state.entries[state.index])
                ? t("composerMenu.tabSwitchMode")
                : t("composerMenu.tabInsertFile")}
            </Text>
            <Text class={`shrink-0 ${uiText(11)} text-faint`}>{t("composerMenu.enterSelect")}</Text>
          </View>
        </If>
      </View>
    );
  };

  /** Whether a trigger's list is active (Esc then closes it rather than stopping the turn). */
  const active = () => KINDS.some((k) => editor.suggestion(k)?.active);

  return { bubble, active };
}

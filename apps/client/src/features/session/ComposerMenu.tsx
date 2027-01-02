// The composer's `/` and `@` menus and inline tags: typing a trigger opens a list above the box that
// filters as the user types, ↑↓ choose, Enter or Tab pick, Esc closes. A picked entry becomes an inline tag that
// deletes as one; Suco's own commands act at once instead.
import { mentionEfforts, rememberMentionEffort, openThread } from "../../stores/ui.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { randomUUID } from "crypto";
import { composerInline, inlineTextClass, readingFont, uiFont, uiText } from "../../platform/fonts.ts";
import { cleanup, effect, signal, Text, untracked, View, windowSize } from "nsh";
import {
  Button as BaseButton,
  chain,
  defineExtension,
  exitSuggestion,
  replaceSuggestion,
  type RichEditorSession,
  type RichNodeJSON,
  type RichNodeViewProps,
  setSuggestionOpen,
  setTextSelection,
  suggestion,
} from "nsh/base";
import {
  Button,
  Icon,
  MenuHeader,
  PanelDivider,
  PanelRow,
  PopupPanel,
  ProviderIcon,
  SKILL_DESCRIPTION_MAX_LINES,
  SkillChip,
  SURFACE,
  TooltipText,
} from "../../components/index.ts";
import { dismissOnNewModal } from "../../platform/modals.ts";
import { showToast } from "../../stores/toast.ts";
import type { FavoriteModel } from "../../stores/favoriteModels.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { ensureWorkspaceCommands, getCommandCatalog, skillCatalogState } from "../../stores/workspaceCommands.ts";
import {
  getWorkspaceTrust,
  isLocalDesktopSession,
  isTrustingWorkspace,
  requestWorkspaceTrust,
  syncWorkspaceTrustFromCatalog,
} from "../../stores/workspaceTrust.ts";
import { shouldShowMenuTrustFooter, type WorkspaceTrustResolvedTarget } from "../../stores/workspaceTrustLogic.ts";
import { createTagClipboard } from "./composerClipboard.ts";
import {
  atModelEntriesResult,
  countSkillTags,
  type DocNode,
  entryGroup,
  fileEntries,
  type FilteredMenuEntries,
  filterMenuEntries,
  MENU_LIMIT,
  type MenuEntry,
  type MenuTrigger,
  shouldTriggerAt,
  skillEntries,
  slashEntries,
  TRIGGER_PREFIXES,
  type SucoAction,
  type ComposerTag,
  type TagSurrounding,
  tagInsertionSpaces,
  withMentionEffort,
  TAG_NODE,
  tagNode,
  withMentionMode,
} from "../../stores/composerText.ts";
import { EFFORT_LABELS, EffortSlider, effectiveDefaultFor, modelInfo } from "./Pickers.tsx";
import {
  type Effort,
  effortOverrideKey,
  modelMentionsIn,
  type MentionMode,
  MESSAGE_SKILLS_MAX,
  type ProviderId,
  type RpcParams,
} from "@suco/protocol/client";
import { t } from "../../platform/i18n.ts";

const TRIGGERS: Record<MenuTrigger, string> = { slash: "/", skill: "$", at: "@" };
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

function effortOptions(text: string) {
  const mention = modelMentionsIn(text)[0];
  if (!mention) return null;
  const info = modelInfo(mention);
  if (!info?.efforts.length) return null;
  const key = effortOverrideKey(mention.provider, mention.model);
  const fallback = effectiveDefaultFor(mention.provider, info, mention.model);
  const saved = mentionEfforts()[key];
  const remembered = saved && info.efforts.includes(saved) ? saved : null;
  return { mention, info, key, fallback, remembered, current: remembered ?? fallback.effort };
}

export function tagWithRememberedEffort(tag: ComposerTag): ComposerTag {
  if (tag.kind !== "model") return tag;
  const options = effortOptions(tag.text);
  if (!options || options.mention.effort) return tag;
  return options.remembered ? { ...tag, text: withMentionEffort(tag.text, options.remembered) } : tag;
}

const TEXTBLOCK_PARENTS = new Set(["paragraph", "heading", "codeBlock"]);

interface ResolvedTextblockPos {
  depth: number;
  parent: string;
  start: number;
  end: number;
}

function resolveTextblock(editor: RichEditorSession, pos: number): ResolvedTextblockPos | null {
  if (pos < 1) return null;
  let raw: unknown;
  try {
    raw = editor.resolve(pos);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.depth !== "number" ||
    typeof r.parent !== "string" ||
    !TEXTBLOCK_PARENTS.has(r.parent) ||
    typeof r.start !== "number" ||
    typeof r.end !== "number"
  ) {
    return null;
  }
  return { depth: r.depth, parent: r.parent, start: r.start, end: r.end };
}

/**
 * Reads the single Unicode character (or inline tag atom) immediately before `pos` inside its textblock,
 * returning `{ char: "", isTag: false }` at block/line starts and after non-text leaves such as `hardBreak`.
 */
function readBeforePos(
  editor: RichEditorSession,
  pos: number,
  resolved = resolveTextblock(editor, pos),
): { char: string; isTag: boolean } {
  if (!resolved || pos === resolved.start) return { char: "", isTag: false };
  const prevNode = editor.nodeAt(pos - 1);
  if (prevNode?.type === TAG_NODE) return { char: "", isTag: true };
  if (prevNode && prevNode.type !== "text") return { char: "", isTag: false };
  return { char: editor.textBetween(pos - 1, pos, "\n"), isTag: false };
}

function readTagSurrounding(editor: RichEditorSession, from: number, to: number): TagSurrounding {
  const beforeResolved = resolveTextblock(editor, from);
  if (!beforeResolved || beforeResolved.parent === "codeBlock") {
    return { beforeChar: "", beforeTag: false, afterChar: "" };
  }
  const before = readBeforePos(editor, from, beforeResolved);
  let afterChar = "";
  const afterResolved = to === from ? beforeResolved : resolveTextblock(editor, to);
  const mergesInline =
    afterResolved !== null &&
    (afterResolved.start === beforeResolved.start ||
      (beforeResolved.depth === 1 &&
        afterResolved.depth === 1 &&
        beforeResolved.parent === "paragraph" &&
        afterResolved.parent === "paragraph"));
  if (mergesInline && to < afterResolved.end) {
    const nextNode = editor.nodeAt(to);
    if (!nextNode || nextNode.type === "text") {
      afterChar = editor.textBetween(to, to + 1, "\n");
    }
  }
  return { beforeChar: before.char, beforeTag: before.isTag, afterChar };
}

/**
 * Builds `[leadingSpace?, boundTag, trailingSpace?]` and an optional post-insert caret position (when reusing an
 * existing horizontal space immediately after `range.to`) so tag insertion keeps symmetric spacing on both sides.
 */
export function prepareTagInsertion(
  editor: RichEditorSession,
  boundTag: DocNode,
  range: { from: number; to: number } | null,
): { nodes: RichNodeJSON[]; nextCaret: number | null } {
  const spaces = range
    ? tagInsertionSpaces(readTagSurrounding(editor, range.from, range.to))
    : { leading: false, trailing: true };
  const nodes: DocNode[] = [
    ...(spaces.leading ? [{ type: "text", text: " " }] : []),
    boundTag,
    ...(spaces.trailing ? [{ type: "text", text: " " }] : []),
  ];
  const nextCaret = range && !spaces.trailing ? range.from + (spaces.leading ? 2 : 1) + 1 : null;
  return { nodes: nodes as RichNodeJSON[], nextCaret };
}

function TagChip(props: RichNodeViewProps) {
  const kind = () => String(props.node.attrs.kind ?? "file");
  const detail = () => String(props.node.attrs.detail ?? "");
  const text = () => String(props.node.attrs.text ?? "");
  /** A model tag's model, from the marker its text carries (`modelMention`). */
  const model = () => (kind() === "model" ? modelMentionsIn(text())[0] : null);
  const editEffort = (effort: Effort | null) => {
    const options = effortOptions(text());
    if (!options) return;
    const { provider, model: modelId } = options.mention;
    const explicit = effort === options.fallback.effort ? null : effort;
    props.updateAttributes(
      tagClipboard.bindAttrs({ ...props.node.attrs, text: withMentionEffort(text(), explicit), restored: false }),
    );
    rememberMentionEffort(provider, modelId, explicit);
  };
  const label = () => String(props.node.attrs.label ?? "");
  const chip = () =>
    kind() === "skill" ? (
      <SkillChip name={label()} description={detail() || undefined} selected={props.selected} host="composer" />
    ) : (
      <View
        class={`max-w-[260px] min-w-0 flex-row items-center gap-1 rounded px-1 ${props.selected ? "bg-primary/25" : "bg-primary/10"}`}
        // A model's logo says its provider; its own menu would sit under the tooltip.
        tooltip={detail() && !model() ? <TooltipText text={detail()} /> : undefined}
      >
        <If when={kind() === "thread"}>
          <Icon name="sessionLink" size={composerInline().iconSize} class="shrink-0 text-primary" />
        </If>
        <If when={model()}>
          {(m) => <ProviderIcon provider={m().provider} size={composerInline().providerIconSize} />}
        </If>
        <Text
          class={`line-clamp-1 min-w-0 shrink ${readingFont()} ${inlineTextClass(composerInline().label)} text-primary`}
        >
          {label()}
        </Text>
        <If when={model()?.mode}>
          {(mode) => (
            <Icon name={TAG_MODE_ICONS[mode()]} size={composerInline().iconSize} class="shrink-0 text-primary" />
          )}
        </If>
        <If when={model()?.effort}>
          {(effort) => (
            <Text
              class={`ml-0.5 shrink-0 ${readingFont()} ${inlineTextClass(composerInline().detail)} text-muted-foreground`}
            >
              {EFFORT_LABELS[effort()]}
            </Text>
          )}
        </If>
      </View>
    );
  return (
    <If
      when={model()}
      else={
        <If when={kind() === "thread"} else={chip()}>
          <BaseButton
            accessibilityLabel={label()}
            onPress={() => {
              const id = String(props.node.attrs.threadId);
              if (orchestration().threads.has(id)) openThread(id);
              else showToast(t("errors.reason.session_unavailable"), { tone: "error" });
            }}
          >
            {chip()}
          </BaseButton>
        </If>
      }
    >
      {/* A picked model: pressing it locks how the message involves it. */}
      <PopupPanel
        label={t("composerMenu.tagMenuLabel", {
          label: label(),
          mode: TAG_MODE_LABELS[model()?.mode ?? "auto"],
        })}
        trigger={chip()}
        placement="top"
        align="start"
        wide
      >
        <MenuHeader text={label()} />
        <Each of={TAG_MODES}>
          {(mode) => (
            <PanelRow
              label={TAG_MODE_LABELS[mode()]}
              description={TAG_MODE_HINTS[mode()]}
              icon={TAG_MODE_ICONS[mode()]}
              radio
              checked={(model()?.mode ?? "auto") === mode()}
              onSelect={() =>
                // Set here: the user's own pick again, also for a tag made from a message's text.
                props.updateAttributes(
                  tagClipboard.bindAttrs({
                    ...props.node.attrs,
                    text: withMentionMode(text(), mode() === "auto" ? null : (mode() as MentionMode)),
                    restored: false,
                  }),
                )
              }
            />
          )}
        </Each>
        <If when={effortOptions(text())}>
          {(options) => (
            <View>
              <PanelDivider />
              <EffortSlider
                model={options().info}
                modelKey={options().key}
                effort={options().mention.effort ?? null}
                defaultEffort={options().fallback.effort}
                defaultEffortSource={options().fallback.source}
                onChoose={(next) => {
                  editEffort(next);
                  return Promise.resolve("applied" as const);
                }}
                onReset={() => editEffort(null)}
              />
            </View>
          )}
        </If>
      </PopupPanel>
    </If>
  );
}

export const tagClipboard = createTagClipboard(randomUUID);

// NSH also serializes attributes under their own names unless explicitly disabled.
const privateAttr = (value: unknown = null) => ({
  default: value,
  rendered: false,
  renderHTML: false,
  parseHTML: false,
});

export const TagExtension = defineExtension({
  name: TAG_NODE,
  node: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: {
      kind: { default: "", renderHTML: "data-kind", parseHTML: "data-kind" },
      text: { default: "", renderHTML: "data-text", parseHTML: "data-text" },
      label: { default: "", renderHTML: "data-label", parseHTML: "data-label" },
      clipboardRef: { default: null, renderHTML: "data-suco-ref", parseHTML: "data-suco-ref" },
      detail: privateAttr(""),
      threadId: privateAttr(),
      restored: privateAttr(false),
      skillName: privateAttr(),
      skillSource: privateAttr(),
      skillIdentity: privateAttr(),
      skillWorkspace: privateAttr(),
      pastedSkill: privateAttr(false),
    },
    renderText: "{text}",
    toDOM: [
      "span",
      {
        "data-suco-tag": "1",
        "data-suco-ref": { attr: "clipboardRef" },
        "data-kind": { attr: "kind" },
        "data-text": { attr: "text" },
        "data-label": { attr: "label" },
      },
    ],
    parseDOM: [
      {
        tag: "span[data-suco-tag]",
        getAttrs: { clipboardRef: "data-suco-ref", kind: "data-kind", text: "data-text", label: "data-label" },
      },
    ],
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
  workspaceKey: () => string;
  provider: () => ProviderId | null;
  commandTarget: () => RpcParams<"providers.workspaceCommands"> | null;
  trustTarget: () => WorkspaceTrustResolvedTarget | null;
  disabledProviders: () => readonly ProviderId[];
  /** Suco's own commands for the current model (`sucoEntries`). */
  suco: () => readonly MenuEntry[];
  searchFiles: (query: string) => Promise<{ paths: string[]; truncated: boolean }>;
  /** `@model` entries (`modelEntries`): listed above the files. */
  models: () => readonly MenuEntry[];
  /** User-starred models prioritized at the top of the `@` list. */
  favorites: () => readonly FavoriteModel[];
  act: (action: SucoAction) => void;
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
  effortMenu?: { key: string; index: number };
  /** Files only: the Host's answer is pending, failed, or left files out. */
  loading: boolean;
  error: string | null;
  truncated: boolean;
  /** `/` / `$`: catalog state (`ready` | `loading` | `unauthorized` | `error`). */
  commands: "ready" | "loading" | "unauthorized" | "error";
  commandsError: string | null;
  unsupportedReason?: string | null;
  emptySkillLabel?: string;
}

const isModelEntry = (entry: MenuEntry | undefined): boolean => entry?.kind === "tag" && entry.tag.kind === "model";

function entryEffort(entry: MenuEntry | undefined) {
  return entry?.kind === "tag" && entry.tag.kind === "model" ? effortOptions(entry.tag.text) : null;
}

function effortChoices(options: NonNullable<ReturnType<typeof entryEffort>>): readonly (Effort | null)[] {
  return options.fallback.effort === null ? [null, ...options.info.efforts] : options.info.efforts;
}

/** Follows the editor's triggers and keeps the list they show; call it once per editor. */
export function attachMenus(editor: RichEditorSession, context: MenuContext) {
  const menu = signal<MenuState | null>(null);
  const seen: Record<string, number> = {};
  let fileTimer: ReturnType<typeof setTimeout> | null = null;
  let fileRequest = 0;

  const open = (state: MenuState | null) => {
    menu.set(state);
    if (state) {
      // Empty skill status bubbles have nothing to select. Let the editor handle Enter normally.
      const takesKeys =
        state.entries.length > 0 ||
        (state.trigger !== "skill" && (state.loading || state.error !== null || state.commands !== "ready"));
      editor.run(setSuggestionOpen(takesKeys, state.trigger));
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
      return;
    }
    for (const trigger of KINDS) {
      if (editor.suggestion(trigger)?.active) {
        editor.run(setSuggestionOpen(false, trigger));
        editor.run(exitSuggestion(trigger));
      }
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
      const base = tagWithRememberedEffort(entry.tag);
      const tag =
        base.kind === "model" && state.modelMode !== "auto"
          ? { ...base, text: withMentionMode(base.text, state.modelMode) }
          : base;
      if (tag.kind === "skill" && countSkillTags(editor.getJSON() as DocNode) >= MESSAGE_SKILLS_MAX) {
        showToast(t("composer.skillLimitReached", { max: MESSAGE_SKILLS_MAX }), { tone: "error" });
        dismissMenu();
        editor.focus();
        return;
      }
      const activeSuggestion = editor.suggestion(state.trigger);
      const { nodes, nextCaret } = prepareTagInsertion(
        editor,
        tagClipboard.bind(tagNode(tag), context.workspaceKey()),
        activeSuggestion?.active ? activeSuggestion.range : null,
      );
      const replace = replaceSuggestion(nodes, state.trigger);
      editor.run(nextCaret !== null ? chain([replace, setTextSelection(nextCaret)]) : replace);
    }
    menu.set(null);
    editor.focus();
  };

  const selectedEffort = () => {
    const state = menu();
    return state ? entryEffort(state.entries[state.index]) : null;
  };
  const openEffort = (row?: number) => {
    const state = menu();
    if (!state || (row === undefined && state.effortMenu)) return;
    const index = row ?? state.index;
    const options = entryEffort(state.entries[index]);
    if (!options) return;
    menu.set({
      ...state,
      index,
      effortMenu: { key: options.key, index: effortChoices(options).indexOf(options.current) },
    });
    editor.focus();
  };
  const closeEffort = () => {
    const state = menu();
    if (state) menu.set({ ...state, effortMenu: undefined });
    editor.focus();
  };
  const chooseEffort = (choice: Effort | null) => {
    const state = menu();
    const options = selectedEffort();
    if (!state || !options || state.effortMenu?.key !== options.key || !effortChoices(options).includes(choice)) return;
    rememberMentionEffort(
      options.mention.provider,
      options.mention.model,
      choice === options.fallback.effort ? null : choice,
    );
    pick(state, state.entries[state.index]!);
  };

  const searchFiles = (query: string) => {
    if (fileTimer) clearTimeout(fileTimer);
    const request = ++fileRequest;
    fileTimer = setTimeout(() => {
      context.searchFiles(query).then(
        (result) => {
          const current = menu();
          if (request !== fileRequest || current?.trigger !== "at") return;
          const models = atEntries(current.query);
          const paths = result.paths.slice(0, MENU_LIMIT);
          const nextEntries = [...models.entries, ...fileEntries(paths)];
          open({
            ...current,
            commands: "ready",
            commandsError: null,
            entries: nextEntries,
            index: current.index < nextEntries.length ? current.index : 0,
            loading: false,
            error: null,
            truncated: models.truncated || result.truncated || result.paths.length > MENU_LIMIT,
          });
        },
        (error: unknown) => {
          const current = menu();
          if (request !== fileRequest || current?.trigger !== "at") return;
          const models = atEntries(current.query);
          const message = error instanceof Error ? error.message : String(error);
          open({
            ...current,
            entries: models.entries,
            index: current.index < models.entries.length ? current.index : 0,
            loading: false,
            error: message,
            truncated: models.truncated,
          });
        },
      );
    }, FILE_SEARCH_DELAY_MS);
  };

  /** What `@` lists before the Host's files: the models (`@` a conversation is not offered for now). */
  const atEntries = (query: string): FilteredMenuEntries =>
    atModelEntriesResult(context.models(), context.favorites(), query);

  // Resolve the provider catalog via the shared reactive workspace-commands cache.
  // Reopening `/` or `$` refreshes the workspace catalog once in the background (stale-while-revalidate)
  // while query edits only filter locally; late responses are discarded inside `workspaceCommands.ts`.
  let refreshedMenuSessionKey: string | null = null;
  effect(() => {
    const trigger = menu()?.trigger;
    if (trigger !== "slash" && trigger !== "skill") {
      refreshedMenuSessionKey = null;
      return;
    }
    const target = context.commandTarget();
    if (!target) {
      refreshedMenuSessionKey = null;
      return;
    }
    const sessionKey = JSON.stringify(target);
    const shouldRefresh = refreshedMenuSessionKey !== sessionKey;
    refreshedMenuSessionKey = sessionKey;
    void ensureWorkspaceCommands(target, {
      refresh: shouldRefresh,
      disabledProviders: context.disabledProviders(),
    });
  });

  const catalog = () =>
    getCommandCatalog(context.provider(), context.commandTarget(), {
      disabledProviders: context.disabledProviders(),
    });

  const entriesFor = (trigger: "slash" | "skill", query: string, atStart: boolean): FilteredMenuEntries => {
    const provider = context.provider();
    if (!provider) return { entries: [], truncated: false };
    const list = catalog()?.commands ?? null;
    if (trigger === "skill") {
      return filterMenuEntries(skillEntries(list), query);
    }
    // `/model <name>` for every model would fill the list: they show once something is typed.
    const suco = query ? context.suco() : context.suco().filter((e) => e.kind !== "suco" || e.action.type !== "model");
    return filterMenuEntries(slashEntries(list, { atStart, suco }), query);
  };

  /** The `/` or `$` list for `query`, with whether the provider's commands are known. */
  const commandState = (trigger: "slash" | "skill", query: string, from: number): MenuState => {
    const cat = trigger === "skill" ? skillCatalogState(catalog()) : catalog();
    const status: MenuState["commands"] =
      !cat || cat.status === "loading"
        ? "loading"
        : cat.status === "unauthorized"
          ? "unauthorized"
          : cat.status === "error" || cat.status === "unavailable"
            ? "error"
            : "ready";
    const atStart = from <= 1;
    const { entries, truncated } = entriesFor(trigger, query, atStart);
    const unsupportedReason = cat?.status === "ready" ? cat.unsupportedReason?.trim() || null : null;
    return {
      trigger,
      query,
      entries,
      index: 0,
      modelMode: "auto",
      loading: false,
      error: null,
      truncated,
      commands: status,
      unsupportedReason,
      emptySkillLabel: unsupportedReason
        ? unsupportedReason
        : cat?.status === "ready" && cat.pendingSession && !cat.commands.length
          ? t("composerMenu.pendingSkills")
          : cat?.commands?.some((c) => c.kind === "skill")
            ? t("composerMenu.noMatchingSkills")
            : t("composerMenu.emptySkills"),
      // A ready catalog can include diagnostics for skipped skills. Only show failures of the catalog itself.
      commandsError: status === "ready" ? null : (cat?.error ?? null),
    };
  };

  // Commands that arrive (or fail) while a `/` or `$` list shows update it.
  effect(() => {
    const cat = catalog();
    const trustTarget = context.trustTarget();
    if (trustTarget && cat?.status === "ready" && cat.workspaceTrust) {
      untracked(() => syncWorkspaceTrustFromCatalog(trustTarget, cat.workspaceTrust!));
    }
    const current = untracked(menu);
    if (!current || current.trigger === "at") return;
    const trigger = current.trigger;
    const s = editor.suggestion(trigger);
    if (!s?.active) return;
    untracked(() => {
      const next = commandState(trigger, current.query, s.range.from);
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
    const trigger = KINDS.find((k) => editor.suggestion(k)?.active) ?? null;
    if (!trigger) {
      if (menu()) menu.set(null);
      fileRequest++;
      return;
    }
    const s = editor.suggestion(trigger)!;
    const query = s.query ?? "";
    if (trigger === "at") {
      const prevChar = readBeforePos(editor, s.range.from).char;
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
        const models = atEntries(query);
        current = {
          trigger,
          query,
          // Models are known right away; files follow from the Host.
          entries: models.entries,
          index: 0,
          modelMode: current?.trigger === "at" ? current.modelMode : "auto",
          loading: true,
          error: null,
          truncated: models.truncated,
          commands: "ready",
          commandsError: null,
        };
        searchFiles(query);
      } else {
        // A provider command only works at the very start of the message (position 1, inside the first paragraph).
        current = commandState(trigger, query, s.range.from);
      }
      open(current);
      seen[trigger] = s.keyCount;
      return;
    }
    if (s.keyCount <= (seen[trigger] ?? 0)) return;
    seen[trigger] = s.keyCount;
    const sub = current.effortMenu;
    const options = sub ? entryEffort(current.entries[current.index]) : null;
    if (sub && options && sub.key === options.key) {
      const choices = effortChoices(options);
      if (s.lastKey === "Enter") {
        const choice = choices[sub.index];
        if (choice !== undefined) chooseEffort(choice);
      } else if (s.lastKey === "Tab") cycleModelMode();
      else if (s.lastKey === "ArrowDown" || s.lastKey === "ArrowUp") {
        const step = s.lastKey === "ArrowDown" ? 1 : -1;
        menu.set({ ...current, effortMenu: { ...sub, index: (sub.index + choices.length + step) % choices.length } });
      }
      return;
    }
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
    const trustTarget = state && state.trigger !== "at" ? context.trustTarget() : null;
    const trustEntry = trustTarget ? getWorkspaceTrust(trustTarget) : null;
    const showTrustFooter =
      state !== null &&
      state.trigger !== "at" &&
      shouldShowMenuTrustFooter({
        isLocalDesktop: isLocalDesktopSession(),
        provider: context.provider(),
        hasWorkspaceTarget: trustTarget !== null,
        entry: trustEntry,
      });
    const showUnsupportedEmpty =
      state !== null &&
      state.trigger !== "at" &&
      state.commands === "ready" &&
      state.entries.length === 0 &&
      Boolean(state.unsupportedReason);
    if (
      !state ||
      (state.entries.length === 0 &&
        !state.loading &&
        state.error === null &&
        state.commands === "ready" &&
        state.trigger !== "skill" &&
        !showUnsupportedEmpty &&
        !showTrustFooter)
    ) {
      return undefined;
    }
    const options = entryEffort(state.entries[state.index]);
    const sub = options && state.effortMenu?.key === options.key ? state.effortMenu : null;
    const narrow = windowSize().width < 640;
    const detail =
      sub && options ? (
        <View class={`${narrow ? "w-[320px]" : "w-[208px]"} gap-0.5 ${SURFACE.menuPopup} p-1 ${uiFont()}`}>
          <Each of={effortChoices(options).map((value) => ({ value }))}>
            {(item, i) => {
              const value = () => item().value;
              const name = () => (value() === null ? t("composerMenu.modelDecides") : EFFORT_LABELS[value()!]);
              return (
                <BaseButton
                  role="menuitemradio"
                  selected={value() === options.current}
                  accessibilityLabel={name()}
                  class={`flex-row items-center gap-2 ${SURFACE.menuItem} px-2 py-1.5 ${sub.index === i() ? "bg-accent" : ""}`}
                  onPress={() => chooseEffort(value())}
                >
                  <Text class={`flex-1 ${uiText("sm")} text-foreground`}>{name()}</Text>
                  <If when={value() !== null && value() === options.fallback.effort}>
                    <Text class={`${uiText(11)} text-muted-foreground`}>{t("picker.default")}</Text>
                  </If>
                  <View class="w-4">
                    <If when={value() === options.current}>
                      <Icon name="check" size={14} class="text-primary" />
                    </If>
                  </View>
                </BaseButton>
              );
            }}
          </Each>
          <If when={narrow}>
            <BaseButton
              class="mt-1 flex-row items-center gap-1 border-t border-border px-2 py-1.5 hover:bg-accent"
              accessibilityLabel={t("composerMenu.backToModels")}
              onPress={closeEffort}
            >
              <Icon name="chevronLeft" size={12} class="text-muted-foreground" />
              <Text class={`${uiText("xs")} text-muted-foreground`}>{t("composerMenu.backToModels")}</Text>
            </BaseButton>
          </If>
        </View>
      ) : undefined;
    if (detail && narrow) return detail;
    const first = Math.max(0, Math.min(state.index - VISIBLE + 1, state.entries.length - VISIBLE));
    const shown = state.entries.slice(first, first + VISIBLE);
    // Models precede files. Keep both headings' space as the visible slice crosses their boundary.
    const reserveHeading =
      state.trigger === "at" &&
      isModelEntry(state.entries[0]) &&
      !isModelEntry(state.entries.at(-1)) &&
      isModelEntry(shown[0]) === isModelEntry(shown.at(-1));
    const headingClass = `px-2 pb-0.5 pt-1.5 ${uiText("xs")} text-faint`;
    const list = (
      <View class={`w-[320px] gap-0.5 ${SURFACE.menuPopup} p-1 ${uiFont()}`}>
        <Each of={shown} key={(e) => e.key}>
          {(entry, i) => {
            const selected = () => first + i() === state.index;
            const locked = () => state.modelMode !== "auto";
            const description = () => {
              const item = entry();
              return item.kind === "tag" && item.tag.kind === "skill" ? (item.tag.detail?.trim() ?? "") : "";
            };
            return (
              <View
                tooltip={
                  description() ? (
                    <TooltipText text={description()} maxLines={SKILL_DESCRIPTION_MAX_LINES} />
                  ) : undefined
                }
              >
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
                      class={`flex-row items-center gap-2.5 ${SURFACE.menuItem} px-2 py-1.5 ${selected() ? "bg-accent" : ""}`}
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
                  <View class={`flex-row items-center ${SURFACE.menuItem} ${selected() ? "bg-accent" : ""}`}>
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
                        class="mr-1.5 shrink-0 flex-row items-center gap-1 rounded px-1.5 py-0.5"
                      >
                        <If when={locked()}>
                          <Icon name={TAG_MODE_ICONS[state.modelMode]} size={12} class="text-primary" />
                        </If>
                        <Text class={`${uiText(11)} ${locked() ? "text-primary" : "text-muted-foreground"}`}>
                          {TAG_MODE_LABELS[state.modelMode]}
                        </Text>
                      </BaseButton>
                    </If>
                    <If when={entryEffort(entry())}>
                      {(settings) => {
                        const value = () => settings().current;
                        const name = () => (value() ? EFFORT_LABELS[value()!] : t("picker.default"));
                        return (
                          <BaseButton
                            accessibilityLabel={t("composerMenu.chooseEffort", {
                              model: entry().label,
                              effort: name(),
                            })}
                            class="shrink-0 flex-row items-center gap-1 rounded pr-2 py-1.5 hover:bg-accent"
                            onPress={() => openEffort(first + i())}
                          >
                            <If when={selected()}>
                              <View class="mr-1 h-3 w-px bg-border" />
                            </If>
                            <Text
                              class={`${uiText(12)} ${selected() ? "text-popover-foreground" : "text-muted-foreground"}`}
                            >
                              {name()}
                            </Text>
                            <If when={selected()}>
                              <Icon name="chevronRight" size={12} class="text-muted-foreground" />
                            </If>
                          </BaseButton>
                        );
                      }}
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
        <If when={state.commands === "loading"}>
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>
            {state.trigger === "skill" ? t("composerMenu.loadingSkills") : t("composerMenu.loadingCommands")}
          </Text>
        </If>
        <If
          when={
            state.commands === "ready" &&
            state.entries.length === 0 &&
            (state.trigger === "skill" || Boolean(state.unsupportedReason))
          }
        >
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>
            {state.trigger === "skill" ? state.emptySkillLabel : state.unsupportedReason}
          </Text>
        </If>
        <If when={state.commands === "unauthorized" ? state.commandsError : null}>
          {(error) => (
            <Text class={`px-2 py-1 ${uiText("xs")} text-destructive`}>
              {t("composerMenu.commandsUnauthorized", { error: error() })}
            </Text>
          )}
        </If>
        <If when={state.commands === "error" ? state.commandsError : null}>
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
                  const target = context.commandTarget();
                  if (target) {
                    void ensureWorkspaceCommands(target, {
                      force: true,
                      disabledProviders: context.disabledProviders(),
                    });
                  } else {
                    context.retryCommands();
                  }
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
        <If when={state.truncated}>
          <Text class={`px-2 py-1 ${uiText("xs")} text-faint`}>{t("composerMenu.truncatedHint")}</Text>
        </If>
        <If when={showTrustFooter ? trustTarget : null}>
          {(target) => {
            const providerName = () => providerDisplayName(target().provider, providers());
            const trusting = () => isTrustingWorkspace(target().provider, target().workspaceKey);
            return (
              <View class="mt-1 flex-row items-center gap-2 border-t border-border px-2 pb-0.5 pt-1.5">
                <Icon name="shield" size={12} class="shrink-0 text-warning" />
                <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("xs")} text-muted-foreground`}>
                  {t("composerMenu.untrustedFolder", { provider: providerName() })}
                </Text>
                <Button
                  size="sm"
                  compact
                  variant="secondary"
                  label={t("workspaceTrust.trustAction")}
                  busy={trusting()}
                  class="min-h-6 px-2"
                  onPress={() => {
                    const currentTarget = target();
                    const outcome = requestWorkspaceTrust(
                      currentTarget,
                      untracked(() => getWorkspaceTrust(currentTarget)),
                      {
                        commandTarget: untracked(context.commandTarget),
                        disabledProviders: untracked(context.disabledProviders),
                      },
                    );
                    if (outcome === "granting") editor.focus();
                  }}
                />
              </View>
            );
          }}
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
            <If when={options}>
              <Text class={`mr-4 ${uiText(11)} text-faint`}>
                {sub ? "←" : "→"} {t("picker.reasoningEffort")}
              </Text>
            </If>
            <Text class={`shrink-0 ${uiText(11)} text-faint`}>{t("composerMenu.enterSelect")}</Text>
          </View>
        </If>
      </View>
    );
    return detail ? (
      <View class="flex-row items-start gap-1">
        {list}
        {detail}
      </View>
    ) : (
      list
    );
  };

  /** Whether a trigger's list is active (Esc then closes it rather than stopping the turn). */
  const active = () => KINDS.some((k) => editor.suggestion(k)?.active);

  return {
    bubble,
    active,
    dismiss: dismissMenu,
    openEffort,
    closeEffort,
    canOpenEffort: () => !!selectedEffort(),
    canCloseEffort: () => !!menu()?.effortMenu,
  };
}

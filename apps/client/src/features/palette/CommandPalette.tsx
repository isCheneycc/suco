import { browseFiles } from "../workbench/openFile.ts";
import { closeTabs } from "../workbench/WorkbenchTabBar.tsx";
import { visibleConversation, workbench, panel } from "../../stores/workbenchState.ts";
// ⌘K "搜索与命令": one field over the open conversation's delegations (by
// `#N`), the conversations, every conversation's messages (the Host searches them), the models to hand the message
// to, the app's actions and the settings. `stores/commandPalette.ts` decides what it lists; this shows it and runs
// the choice. `nsh/base`'s Command draws the list and moves the highlight (↑↓, Enter, the pointer); it does not
// filter (`filterable={false}`): the query is matched here, fuzzily.
import { uiEmphasis, uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { computed, effect, keymap, signal, Text, untracked, View, type ViewStyle, windowSize } from "nsh";
import { openReleaseNotes } from "../../platform/updates.ts";
import { shortcuts } from "../../platform/shortcuts.ts";
import { Command, type CommandEntry, type CommandItem, type CommandRef, Dialog } from "nsh/base";
import type { ProviderId } from "@suco/protocol/client";
import { Icon, type IconName, ProviderIcon, SURFACE, Tag } from "../../components/index.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  createMessageSearcher,
  type MessageSearch,
  type ModelChoice,
  PALETTE_GROUPS,
  type PaletteAction,
  type PaletteCommand,
  type PaletteEntry,
  type PaletteRow,
  paletteEntries,
} from "../../stores/commandPalette.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { resolveOwnerSideChatAvailability } from "../../stores/sideChat.ts";
import { tasksUnder } from "../../stores/sidebarModel.ts";
import { showToast } from "../../stores/toast.ts";
import {
  appearance,
  expandGroup,
  favoriteModels,
  mainView,
  openArchived,
  openHome,
  openThread,
  rowDensity,
  setAppearance,
  setSidebarMode,
  sidebarMode,
} from "../../stores/ui.ts";
import {
  overviewFloatingShown,
  compact,
  showTab,
  sidebarShown,
  toggleRightPanel,
  toggleSidebar,
} from "../../layouts/panels.ts";
import { locateMessage, locateTask } from "../delegations/locate.ts";
import { openDelegation } from "../side/side.ts";
import { currentPane, focusPane } from "../session/panes.ts";
import { quotaOpen } from "../quota/QuotaButton.tsx";
import { openAddProject } from "../projects/actions.ts";
import { openSettings } from "../settings/actions.ts";
import { modelEntries } from "../../stores/composerText.ts";
import { openSideChat } from "../side/sideChat.ts";
import { canNameModels, focusComposer, insertModelTag, mentionableProviders } from "../../stores/composerPort.ts";
import { taskModelLabel } from "../../stores/modelNames.ts";
import { openNewGroup } from "../threads/actions.ts";
import { revealRow } from "../threads/ThreadList.tsx";
import { openFork } from "../session/rewindActions.ts";
import { closePalette, paletteOpen } from "./actions.ts";

/** How long typing pauses before the Host searches the messages. */
const SEARCH_DELAY_MS = 80;

const currentThread = () => {
  const view = mainView();
  return view.kind === "thread" ? orchestration().threads.get(view.threadId) : undefined;
};

/**
 * The conversation whose composer "交给模型" puts a tag in: the side panel's while it has the keys (`currentPane`),
 * else the main view's.
 */
const composerThread = () => {
  if (currentPane() === "workbench") return undefined;
  const side = visibleConversation();
  if (side && currentPane() === "side") return orchestration().threads.get(side.threadId);
  return currentThread();
};

/** The models the open composer can name: none on the archive page, nor in a conversation at the nesting limit. */
function modelChoices(): ModelChoice[] | null {
  const view = mainView();
  if (view.kind === "archived") return null;
  const thread = composerThread() ?? null;
  if (view.kind === "thread" && (!thread || !canNameModels(thread))) return null;
  return mentionableProviders().flatMap((p) =>
    p.models.map((m) => ({
      key: `model:${p.provider}:${m.id}`,
      provider: p.provider,
      providerName: p.name,
      label: m.label,
      full: `${p.name} ${m.label}`,
      id: m.id,
    })),
  );
}

/** The sidebar listed `mode`'s way, and shown when it was hidden. */
function showSidebarAs(mode: "grouped" | "byProject" | "revealProject") {
  setSidebarMode(mode);
  if (!sidebarShown()) toggleSidebar();
}

const COMMANDS: Record<PaletteCommand, () => void> = {
  newChat: openHome,
  addProject: () => openAddProject(),
  archived: openArchived,
  quota: () => quotaOpen.set(true),
  toggleSidebar,
  toggleRight: toggleRightPanel,
  tabOverview: () => showTab("overview"),
  tabDelegations: () => showTab("delegations"),
  tabChanges: () => showTab("changes"),
  browseFiles: () => {
    const thread = currentThread();
    if (thread) browseFiles(thread.id);
  },
  closeOthers: () => {
    const s = workbench();
    if (s) closeTabs(s.tabs.filter((tab) => tab.id !== s.activeTabId));
  },
  closeAll: () => closeTabs(workbench()?.tabs ?? []),
  fork: () => {
    const thread = currentThread();
    if (thread) openFork(thread.id);
  },
  openSide: () => {
    const thread = currentThread();
    if (thread && thread.origin !== "side") void openSideChat(thread.id);
  },
  newGroup: () => openNewGroup(),
  sidebarGrouped: () => showSidebarAs("grouped"),
  sidebarByProject: () => showSidebarAs("byProject"),
  appearanceSystem: () => void changeAppearance("system"),
  appearanceLight: () => void changeAppearance("light"),
  appearanceDark: () => void changeAppearance("dark"),
  releaseNotes: openReleaseNotes,
};

function changeAppearance(value: "system" | "light" | "dark") {
  return setAppearance(value).catch((error: unknown) =>
    showToast(t("settings.appearance.appearanceSwitchedUnsaved", { error: describeFailure(error) }), { tone: "error" }),
  );
}

// ⌘K is opened all day from the keyboard, so it shows and goes at once (`none`). NSH 0.9.0 lays a new dialog out at
// the core's initial viewport before macOS reports the window's size, so both the backdrop and the centering frame
// take `windowSize()` directly on frame 1 instead of jumping on the next commit.
function boxSize(): ViewStyle {
  const { width, height } = windowSize();
  return width > 0 && height > 0 ? { width, height } : {};
}

export function CommandPalette() {
  let palette: CommandRef | undefined;
  const query = signal("");
  const messages = signal<MessageSearch>({ phase: "idle" });
  const searcher = createMessageSearcher({
    delayMs: SEARCH_DELAY_MS,
    request: (q) => connection.request("threads.search", { query: q }),
    classify: (error) => ({
      forbidden: error instanceof RequestError && error.code === "forbidden",
      message: describeFailure(error),
    }),
    onChange: (state) => messages.set(state),
  });
  /** The composer to give the focus back to once the palette has gone (a model's tag was put in it). */
  let refocus: { threadId: string | null } | null = null;
  /** A delegation opened in the side panel: its composer takes the focus once the palette has gone. */
  let refocusSide = false;

  const entries = computed((): PaletteEntry[] => {
    if (!paletteOpen()) return [];
    const q = query();
    const hasQuery = q.trim() !== "";
    const state = orchestration();
    const view = mainView();
    const thread = currentThread();
    const tasks =
      hasQuery && thread
        ? tasksUnder(state, thread.rootThreadId).map((task) => ({
            task,
            model: taskModelLabel(task),
            childExists: state.threads.has(task.childThreadId),
          }))
        : [];
    return paletteEntries({
      query: q,
      view: thread ? { kind: "thread", thread } : view.kind === "archived" ? { kind: "archived" } : { kind: "home" },
      threads: [...state.threads.values()],
      projects: state.projects,
      workspaces: state.workspaces,
      tasks,
      models: hasQuery ? modelChoices() : null,
      favorites: favoriteModels(),
      messages: messages(),
      appearance: appearance(),
      rightPanel: thread !== undefined,
      tabCount: workbench()?.tabs.length,
      rightShown: panel().expanded || panel().dockedOverview || overviewFloatingShown(),
      fork: thread !== undefined,
      side:
        thread !== undefined &&
        resolveOwnerSideChatAvailability(thread, state.threads, providers()).kind !== "unavailable",
      shortcuts: shortcuts(),
      sidebarMode: sidebarMode(),
    });
  });
  /** Rows by id, for `renderItem` (which gets the item's id and label alone). */
  let byId = new Map<string, PaletteEntry>();
  const items = computed((): CommandItem[] => {
    const list = entries();
    byId = new Map(list.map((e) => [e.id, e]));
    return list.map((e) => ({
      id: e.id,
      label: e.label,
      group: PALETTE_GROUPS[e.group],
      ...(e.shortcut ? { shortcut: e.shortcut } : {}),
      ...(e.disabled ? { disabled: true } : {}),
      ...(e.checked ? { checked: true } : {}),
    }));
  });

  // Each opening starts from an empty query; closing drops any search still on its way.
  effect(() => {
    paletteOpen();
    untracked(() => {
      query.set("");
      searcher.reset();
    });
  });

  // Esc closes at once, the query or not: the search field keeps Escape to itself (it clears the query first), and the
  // composer binds it for the whole window (it stops a turn). Newer and over the focused field, this one wins.
  let unbindEscape: (() => void) | null = null;
  effect(() => {
    const open = paletteOpen();
    untracked(() => {
      unbindEscape?.();
      unbindEscape = open ? keymap.bind("escape", closePalette, { when: "always", overFocused: true }) : null;
    });
  });

  // The messages come after the rest: when they arrive, the row the user moved to stays highlighted (a new query
  // highlights the first row, as `Command` does by itself).
  let highlighted: string | null = null;
  let highlightedQuery = "";
  effect(() => {
    items();
    const keep = highlighted;
    const q = untracked(query);
    if (keep === null || highlightedQuery !== q) return;
    if (!byId.has(keep) || byId.get(keep)?.disabled) return;
    /** The row `Command` highlights by itself for new items. */
    const first = [...byId.values()].find((e) => !e.disabled)?.id ?? null;
    setTimeout(() => {
      // Only if nothing moved since: the same query, and the highlight where it was or where the new items put it.
      if (!untracked(paletteOpen) || untracked(query) !== q || (highlighted !== keep && highlighted !== first)) return;
      if (byId.get(keep) && !byId.get(keep)?.disabled) palette?.highlight(keep);
    }, 0);
  });

  const run = (action: PaletteAction) => {
    switch (action.kind) {
      case "openThread":
        return openThread(action.threadId);
      case "openTask": {
        const task = orchestration().tasks.get(action.taskId);
        if (!task) return showToast(t("search.taskMissing"), { tone: "error" });
        openDelegation(task);
        // The dialog gives the focus back to where it was as it goes: the side panel takes it (and the keys) again.
        refocusSide = true;
        return;
      }
      case "locateTask": {
        const task = orchestration().tasks.get(action.taskId);
        if (!task) return showToast(t("search.taskMissing"), { tone: "error" });
        locateTask(task);
        // On a narrow window the drawer would immediately cover the location again.
        if (!compact()) showTab("delegations");
        return;
      }
      case "revealProject": {
        // A project removed while the palette was open: nothing to show.
        if (!orchestration().projects.has(action.projectId)) return;
        showSidebarAs("revealProject");
        expandGroup(action.projectId);
        revealRow.set(`header:${action.projectId}`);
        return;
      }
      case "openMessage":
        return locateMessage(action.threadId, action.itemId, action.ordinal);
      case "mentionModel": {
        const entry = modelEntries(mentionableProviders()).find((e) => e.key === action.key);
        const threadId = composerThread()?.id ?? null;
        if (!entry || entry.kind !== "tag" || !insertModelTag(threadId, entry.tag)) {
          return showToast(t("search.mentionInsertFailed"), { tone: "error" });
        }
        refocus = { threadId };
        return;
      }
      case "command":
        return COMMANDS[action.command]();
      case "settings":
        return openSettings(action.section);
      case "retrySearch":
      case "none":
        return;
    }
  };

  const choose = (id: string) => {
    const entry = byId.get(id);
    if (!entry || entry.disabled) return;
    // Trying again keeps the palette open, on the same query.
    if (entry.action.kind === "retrySearch") return searcher.retry();
    closePalette();
    run(entry.action);
  };

  return (
    <>
      <If when={paletteOpen()}>
        <ModalMark onClose={closePalette} />
      </If>
      <Dialog
        open={paletteOpen()}
        animation="none"
        accessibilityLabel={t("search.title")}
        onOpenChange={({ open }) => {
          if (!open) closePalette();
        }}
        onClose={() => {
          // The dialog may hand the focus back to where it was as it goes: the composer that got a tag takes it again.
          if (refocus) focusComposer(refocus.threadId);
          else if (refocusSide && visibleConversation()) focusPane("side");
          refocus = null;
          refocusSide = false;
        }}
        backdropClass={SURFACE.backdrop}
        backdropStyle={boxSize()}
        class={`h-full w-full items-center justify-center ${uiFont()}`}
        style={{ ...boxSize(), pointerEvents: "box-none" }}
      >
        <View class={`max-h-[84%] w-[620px] max-w-[92%] overflow-hidden ${SURFACE.menuPopup}`}>
          <Command
            ref={(r) => (palette = r)}
            items={items()}
            filterable={false}
            query={query()}
            placeholder={t("search.placeholder")}
            accessibilityLabel={t("search.title")}
            searchAccessibilityLabel={t("search.searchLabel")}
            autoFocus
            onQueryChange={({ query: q }) => {
              query.set(q);
              searcher.update(q);
            }}
            onHighlightChange={({ highlighted: h }) => {
              highlighted = h;
              highlightedQuery = untracked(query);
            }}
            onCancel={closePalette}
            onSelect={({ id }) => choose(id)}
            class="min-h-0 shrink"
            searchBarClass="h-12 flex-row items-center gap-2.5 border-b border-border px-4"
            searchClass={`h-12 flex-1 ${uiText(15)} text-foreground`}
            searchPrefix={<Icon name="search" size={16} class="text-muted-foreground" />}
            listClass="max-h-[420px] min-h-0 shrink px-1"
            listStyle={{ paddingVertical: 4 - rowDensity("list").inset }}
            groupClass={`px-2.5 pb-1 pt-2 ${uiText("xs", 500)} text-muted-foreground`}
            separatorClass="mx-1 my-1 h-px bg-border"
            itemClass={`group flex-row items-center ${SURFACE.menuItem} px-2.5 focus:bg-accent disabled:opacity-100`}
            itemStyle={{ ...rowDensity("list").style, paddingVertical: rowDensity("list").padding }}
            empty={<Text class={`py-8 text-center ${uiText("sm")} text-muted-foreground`}>{t("search.empty")}</Text>}
            renderGroup={(g) => <Text class={`${uiText("xs", 500)} text-muted-foreground`}>{g.heading}</Text>}
            renderItem={(e) => <PaletteRowView entry={e} row={byId.get(e.id)?.row ?? { title: e.label }} />}
          />
        </View>
      </Dialog>
    </>
  );
}

const STATUS_TEXT: Record<NonNullable<PaletteRow["status"]>, string> = {
  loading: "text-muted-foreground",
  empty: "text-muted-foreground",
  more: "text-faint",
  forbidden: "text-muted-foreground",
  failed: "text-destructive",
};

/** The query's match in a snippet, set apart. */
function MatchedText(props: { text: string; match: { start: number; length: number } }) {
  const { start, length } = props.match;
  return (
    <Text class={`line-clamp-2 min-w-0 ${uiText("sm")} text-foreground`}>
      {props.text.slice(0, start)}
      <Text class={`${uiEmphasis(600)} text-foreground`}>{props.text.slice(start, start + length)}</Text>
      {props.text.slice(start + length)}
    </Text>
  );
}

function RowIcon(props: { icon?: string; provider?: ProviderId; status?: PaletteRow["status"] }) {
  return (
    <View class="h-5 w-5 items-center justify-center">
      <If
        when={props.provider}
        else={
          <Icon
            name={(props.icon ?? "chevronRight") as IconName}
            size={16}
            class={props.status === "failed" ? "text-destructive" : "text-muted-foreground group-focus:text-foreground"}
          />
        }
      >
        {(provider) => <ProviderIcon provider={provider()} size={15} />}
      </If>
    </View>
  );
}

/** One row: its icon, `#N`, title (a message's snippet over two lines), what it belongs to, and a tag or its keys. */
function PaletteRowView(props: { entry: CommandEntry; row: PaletteRow }) {
  const row = props.row;
  if (row.status) {
    return (
      <View class="w-full min-w-0 flex-1 flex-row items-center gap-2.5">
        <RowIcon icon={row.icon} status={row.status} />
        <Text class={`line-clamp-2 min-w-0 flex-1 ${uiText("sm")} ${STATUS_TEXT[row.status]}`}>{row.title}</Text>
        <If when={row.tag}>{(tag) => <Text class={`${uiText("xs", 500)} text-foreground`}>{tag()}</Text>}</If>
      </View>
    );
  }
  if (row.match !== undefined) {
    // A message: its snippet, the conversation it is in below.
    return (
      <View class="w-full min-w-0 flex-1 flex-row items-start gap-2.5">
        <View class="pt-px">
          <RowIcon icon={row.icon} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <If
            when={row.match}
            else={<Text class={`line-clamp-2 min-w-0 ${uiText("sm")} text-foreground`}>{row.title}</Text>}
          >
            {(match) => <MatchedText text={row.title} match={match()} />}
          </If>
          <View class="flex-row items-center gap-2">
            <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-muted-foreground`}>{row.detail ?? ""}</Text>
            <If when={row.tag}>{(tag) => <Tag label={tag()} />}</If>
          </View>
        </View>
      </View>
    );
  }
  return (
    <View class="w-full min-w-0 flex-1 flex-row items-center gap-2.5">
      <RowIcon icon={row.icon} provider={row.provider} />
      <If when={row.number !== undefined}>
        <Text class={`${uiText("xs")} tabular-nums text-faint`}>{`#${row.number}`}</Text>
      </If>
      <Text class={`line-clamp-1 min-w-0 shrink ${uiText("sm")} text-foreground`}>{row.title}</Text>
      <If when={row.detail}>
        {(detail) => (
          <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-muted-foreground`}>{detail()}</Text>
        )}
      </If>
      <View class="flex-1" />
      <If when={row.tag}>{(tag) => <Tag label={tag()} />}</If>
      <If when={props.entry.checked}>
        <Icon name="check" size={16} class="text-foreground" />
      </If>
      <If when={props.entry.shortcutLabel}>{(keys) => <Text class={`${uiText("xs")} text-faint`}>{keys()}</Text>}</If>
    </View>
  );
}

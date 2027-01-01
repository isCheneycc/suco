import { cleanup, computed, effect, type InputRef, type JSX, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button as BaseButton, DiffView, type DiffLineRange, type DiffViewRef, Input } from "nsh/base";
import type { ChangedFile, GitFileDiff, Thread } from "@suco/protocol/client";
import {
  Button,
  Hint,
  Icon,
  IconButton,
  IconMenuButton,
  MenuRow,
  RADIUS,
  TooltipText,
} from "../../components/index.ts";
import { codeFamily, codeStyle, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { modalOpen } from "../../platform/modals.ts";
import { bindShortcuts, withShortcut } from "../../platform/shortcuts.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { describeFailure } from "../../services/host.ts";
import { diffRows, patchLines, quoteLines, sameDiffTarget } from "../../stores/changes.ts";
import type { DiffQuery } from "../../stores/diffData.ts";
import {
  clearNotes,
  type DiffNote,
  type NoteEditor,
  finishEditor,
  noteLocation,
  notesOf,
  startEditor,
  writeEditor,
} from "../../stores/diffNotes.ts";
import { diffSidePaths, findDiffMatches } from "../../stores/diffSearch.ts";
import { fontSmoothingClass } from "../../stores/ui.ts";
import { currentPane } from "../session/panes.ts";
import { FileFindBar } from "../workbench/FileFindBar.tsx";
import { contentFileQuery, diffData, noteState, readFailure } from "./data.ts";
import { watchWorkspaceContent } from "./workspaceContent.ts";

let noteCount = 0;
const nextNoteId = () => `note-${++noteCount}`;

function begin(
  threadId: string,
  target: Pick<DiffNote, "path" | "side" | "start" | "end" | "code">,
  editing?: DiffNote,
) {
  noteState.set(
    startEditor(noteState(), {
      ...target,
      threadId,
      editing: editing ? { id: editing.id, revision: editing.revision } : null,
      body: editing?.body ?? "",
      id: nextNoteId(),
      revision: 1,
    }),
  );
}

type DiffLoad =
  | { status: "loading" }
  | { status: "ready"; query: DiffQuery; diff: GitFileDiff }
  | ReturnType<typeof readFailure>;

/** The same file renderer and in-memory editors are used in list rows and standalone file views. */
export function PatchView(props: {
  thread: Thread;
  file: ChangedFile;
  current?: boolean;
  onReveal?: () => void;
  maxHeight?: number;
  onAnnotate?: () => void;
}) {
  const visible = contentVisible();
  watchWorkspaceContent(() => (visible() ? props.thread : null));
  const threadId = () => props.thread.id;
  const path = () => props.file.path;
  const state = signal<DiffLoad>({ status: "loading" });
  const retry = signal(0);
  const query = computed(() => {
    const q = contentFileQuery(props.thread, path());
    return q && { ...q, oldPath: props.file.oldPath };
  });
  const key = computed(() => JSON.stringify(query()));
  let loadedKey: string | null = null;
  let loadedRetry = -1;
  effect(() => {
    if (!visible()) return;
    const nextKey = key();
    const nextRetry = retry();
    if (nextKey === loadedKey && nextRetry === loadedRetry) return;
    const q = untracked(query);
    if (!q) {
      loadedKey = nextKey;
      loadedRetry = nextRetry;
      state.set({ status: "loading" });
      return;
    }
    const current = untracked(state);
    const previous = current.status === "ready" && sameDiffTarget(current.query, q) ? current.diff : null;
    if (!previous) state.set({ status: "loading" });
    let active = true;
    let settled = false;
    cleanup(() => {
      active = false;
      if (!settled) {
        loadedKey = null;
        loadedRetry = -1;
      }
    });
    void diffData.diff(q).then(
      (diff) => {
        if (!active) return;
        settled = true;
        loadedKey = nextKey;
        loadedRetry = nextRetry;
        if (previous?.patch === diff.patch && previous.binary === diff.binary && previous.truncated === diff.truncated)
          return;
        state.set({ status: "ready", query: q, diff });
      },
      (error: unknown) => {
        if (!active) return;
        settled = true;
        loadedKey = nextKey;
        loadedRetry = nextRetry;
        state.set(readFailure(error));
      },
    );
  });
  const ready = () => {
    const s = state();
    return s.status === "ready" ? s.diff : null;
  };
  const failed = () => {
    const s = state();
    return s.status === "failed" ? s : null;
  };
  const editors = computed(() =>
    [...noteState().editors.values()].filter((d) => d.threadId === threadId() && d.path === path()),
  );
  const fileNotes = computed(() =>
    notesOf(noteState().drafts, threadId()).filter(
      (n) => n.path === path() && !editors().some((e) => e.editing?.id === n.id),
    ),
  );
  const wholeFileNotes = () => fileNotes().filter((n) => n.start === null);
  const wholeEditors = () => editors().filter((d) => d.start === null);
  const addNote = () => (
    <If when={!wholeEditors().some((d) => d.editing === null)}>
      <BaseButton
        accessibilityLabel={t("changes.addNote")}
        onPress={() => {
          props.onAnnotate?.();
          begin(threadId(), { path: path(), side: null, start: null, end: null, code: null });
        }}
        class="group -mx-1.5 flex-row items-center gap-1 self-start rounded-md corner-squircle px-1.5 py-0.5 hover:bg-accent"
      >
        <Icon name="plus" size={12} class="text-faint group-hover:text-foreground" />
        <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{t("changes.addNote")}</Text>
      </BaseButton>
    </If>
  );
  return (
    <View class="min-w-0 gap-1.5 overflow-hidden">
      <If when={state().status === "loading"}>
        <Hint text={t("changes.loadingDiff")} class={uiText("xs")} />
      </If>
      <If when={failed()}>
        {(error) => (
          <View class="flex-row items-center gap-2">
            <Text class={`min-w-0 flex-1 ${uiText("xs")} text-destructive`}>
              {error().forbidden
                ? t("changes.forbidden")
                : t("changes.fileDiffFailed", { error: describeFailure(error().error) })}
            </Text>
            <If when={!error().forbidden}>
              <Button label={t("common.retry")} variant="ghost" onPress={() => retry.set(retry() + 1)} />
            </If>
          </View>
        )}
      </If>
      <If when={ready()}>
        {(diff) => (
          <View class="gap-1.5">
            <If when={diff().binary}>
              <Hint text={t("changes.binaryCannotDisplay")} class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch === "" && diff().truncated}>
              <Hint text={t("changes.diffTooLargeEditor")} class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch === "" && !diff().truncated}>
              <Hint text={t("changes.noChangesInFile")} class={uiText("xs")} />
            </If>
            <If when={!diff().binary && diff().patch !== ""}>
              <PatchLinesView
                thread={props.thread}
                path={path()}
                patch={diff().patch}
                notes={fileNotes()}
                editors={editors()}
                onAnnotate={props.onAnnotate}
                maxHeight={props.maxHeight ?? 420}
                current={props.current ?? true}
                onReveal={props.onReveal}
              >
                {addNote()}
              </PatchLinesView>
              <If when={diff().truncated}>
                <Hint text={t("changes.diffTruncated")} class={uiText("xs")} />
              </If>
            </If>
          </View>
        )}
      </If>
      <Each of={wholeFileNotes()} key={(n) => n.id}>
        {(note) => <NoteCard threadId={threadId()} note={note()} />}
      </Each>
      <Each of={wholeEditors()} key={(d) => d.id}>
        {(d) => <NoteForm editor={d()} />}
      </Each>
      <If when={ready()?.binary || ready()?.patch === ""}>{addNote()}</If>
    </View>
  );
}

/** The diff itself (unified, the code's face and size), with notes under their lines and a `+` to add one. */
function PatchLinesView(props: {
  thread: Thread;
  path: string;
  patch: string;
  children: JSX.Element;
  current: boolean;
  onReveal?: () => void;
  notes: readonly DiffNote[];
  editors: readonly NoteEditor[];
  maxHeight: number;
  onAnnotate?: () => void;
}) {
  const threadId = () => props.thread.id;
  /** As tall as its rows (notes included, once laid out) up to the cap. */
  const measured = signal<number | null>(null);
  const height = () => {
    const { rowHeight } = codeStyle();
    return Math.min(props.maxHeight, Math.max(rowHeight * 2, measured() ?? diffRows(props.patch) * rowHeight + 4));
  };
  const patch = computed(() => props.patch);
  const lines = computed(() => patchLines(patch()));
  const annotated = computed(() =>
    [...props.notes, ...props.editors].flatMap((note) => {
      const { side, start, end } = note;
      if (!side || start === null) return [];
      const number = end ?? start;
      const line = lines().numbers[side].indexOf(number);
      return line < 0 ? [] : [{ note, side, number, line }];
    }),
  );
  const lineNotes = computed(() => annotated().filter(({ note }) => !("threadId" in note)));
  const visible = contentVisible();
  const active = () => props.current && visible() && currentPane() === "workbench" && !modalOpen();
  let root: ViewRef | undefined;
  const view = signal<DiffViewRef>();
  let input: InputRef | undefined;
  // Read the native paths after the patch binding updates, including any prefix outside the project folder.
  const paths = signal<ReturnType<typeof diffSidePaths>>(null);
  effect(() => {
    patch();
    const ref = view();
    if (!ref) return;
    paths.set(null);
    let current = true;
    cleanup(() => {
      current = false;
    });
    void ref.files().then(
      (files) => {
        if (current) paths.set(diffSidePaths(files));
      },
      (error: unknown) => {
        if (current) console.warn("DiffView.files", props.path, error);
      },
    );
  });
  const search = signal<string | null>(null);
  const index = signal(0);
  const matches = computed(() => {
    const query = search();
    return query ? findDiffMatches(lines(), query) : [];
  });
  effect(() => {
    const last = Math.max(0, matches().length - 1);
    if (untracked(index) > last) index.set(last);
  });
  const reveal = () => {
    if (props.onReveal) props.onReveal();
    else root?.reveal({ vertical: "start", animated: false });
  };
  const jump = (side: "old" | "new", line: number) => {
    const path = paths()?.[side];
    if (path === undefined) return;
    reveal();
    view()?.revealLine(side, line, { path, vertical: "center", animated: false });
  };
  const open = () => {
    if (search() === null) search.set("");
    else input?.focus();
    reveal();
  };
  bindShortcuts({ find: open }, { when: "always", overFocused: true }, active);
  const select = (next: number) => {
    const all = matches();
    if (!all.length) return;
    const current = (next + all.length) % all.length;
    index.set(current);
    const match = all[current]!;
    jump(match.side, match.line);
  };
  const decorations = computed(() => {
    const all = matches();
    const files = paths();
    if (!files) return [];
    // Keep the native decoration payload bounded even for a one-character query in a large patch.
    const first = Math.max(0, index() - 64);
    return all.slice(first, first + 128).map(({ side, line, start, end }, offset) => ({
      side,
      path: files[side],
      range: { start: { line, column: start }, end: { line, column: end } },
      class: first + offset === index() ? "bg-warning/60" : "bg-warning/25",
    }));
  });
  // Gutter ranges index each side's joined patch text, unlike revealLine and decorations.
  const start = (range: DiffLineRange) => {
    const numbers = lines().numbers[range.side];
    const from = numbers[range.start];
    const to = numbers[range.end];
    if (from === undefined || to === undefined) return;
    props.onAnnotate?.();
    begin(threadId(), {
      path: props.path,
      side: range.side,
      start: from,
      end: to,
      code: quoteLines(lines(), range.side, from, to),
    });
  };
  return (
    <View ref={(node) => (root = node)} class="min-w-0 gap-1">
      <If when={search() !== null}>
        <FileFindBar
          label={t("changes.findInDiff")}
          active={active()}
          fieldRef={(r) => (input = r)}
          query={search() ?? ""}
          count={matches().length ? `${index() + 1}/${matches().length}` : search() ? "0" : ""}
          onChange={(value) => {
            search.set(value);
            select(0);
          }}
          onStep={(delta) => select(index() + delta)}
          onClose={() => search.set(null)}
        />
      </If>
      <DiffView
        ref={view.set}
        patch={patch()}
        decorations={decorations()}
        softWrap={search() !== null}
        layout="unified"
        fontFamily={codeFamily()}
        fontSize={codeStyle().size}
        lineHeight={codeStyle().rowHeight}
        annotations={annotated().map(({ note, side, line }) => ({ id: note.id, side, line }))}
        renderAnnotation={(a) => (
          <If
            when={props.editors.find((d) => d.id === a.id)}
            else={
              <If when={props.notes.find((n) => n.id === a.id)}>
                {(note) => <NoteCard threadId={threadId()} note={note()} inline />}
              </If>
            }
          >
            {(editor) => <NoteForm editor={editor()} inline />}
          </If>
        )}
        renderAddAnnotation={(range) => (
          <BaseButton
            accessibilityLabel={t("changes.addNote")}
            tooltip={<TooltipText text={t("changes.addNote")} />}
            onPress={() => start(range)}
            class="h-4 w-4 items-center justify-center rounded bg-action hover:bg-action-hover"
          >
            <Icon name="plus" size={12} class="text-action-foreground" />
          </BaseButton>
        )}
        onScroll={({ contentSize }) => measured.set(contentSize.height + 2)}
        class={`w-full min-w-0 self-stretch overflow-hidden rounded-lg corner-squircle border border-border font-[${codeStyle().weight}] ${fontSmoothingClass()}`}
        style={{ height: height() }}
      />
      <If when={search() === null}>
        <View class="min-h-6 flex-row items-center gap-1">
          {props.children}
          <View class="flex-1" />
          <If when={lineNotes().length > 0}>
            <IconMenuButton icon="chat" size="xs" label={t("changes.jumpToNote")} tooltip align="end">
              <Each of={lineNotes()} key={(entry) => entry.note.id}>
                {(entry) => (
                  <MenuRow
                    label={entry().note.body}
                    value={noteLocation(entry().note)}
                    onSelect={() => jump(entry().side, entry().number - 1)}
                  />
                )}
              </Each>
            </IconMenuButton>
          </If>
          <IconButton
            icon="search"
            size="xs"
            label={t("changes.findInDiff")}
            tooltip={withShortcut(t("changes.findInDiff"), "find")}
            onPress={open}
          />
        </View>
      </If>
    </View>
  );
}

/** A note as written, with editing and removing it. */
function NoteCard(props: { threadId: string; note: DiffNote; inline?: boolean }) {
  return (
    <View
      class={`flex-row items-start gap-2 rounded-md corner-squircle border border-border bg-card px-2.5 py-1.5 ${props.inline ? "mx-2 my-1" : ""}`}
    >
      <Icon name="chat" size={12} class="mt-0.5 text-muted-foreground" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiText("xs")} text-faint`}>{noteLocation(props.note)}</Text>
        <View selectable>
          <Text class={`${uiText(13)} text-foreground`}>{props.note.body}</Text>
        </View>
      </View>
      <IconButton
        icon="edit"
        label={t("changes.editNote")}
        size="xs"
        tooltip
        onPress={() => begin(props.threadId, props.note, props.note)}
      />
      <IconButton
        icon="trash"
        label={t("changes.deleteNote")}
        size="xs"
        tooltip
        onPress={() =>
          noteState.set({ ...noteState(), drafts: clearNotes(noteState().drafts, props.threadId, [props.note]) })
        }
      />
    </View>
  );
}

function NoteForm(props: { editor: NoteEditor; inline?: boolean }) {
  const d = () => props.editor;
  const finish = (action: "save" | "cancel") => noteState.set(finishEditor(noteState(), d(), action));
  return (
    <View class={`gap-1.5 ${RADIUS["2xl"]} border border-border bg-card p-2 ${props.inline ? "mx-2 my-1" : ""}`}>
      <Text class={`${uiText("xs")} text-faint`}>{noteLocation(d())}</Text>
      <Input
        accessibilityLabel={t("changes.noteInputLabel")}
        placeholder={t("changes.noteInputPlaceholder")}
        value={d().body}
        multiline
        autoFocus
        onChange={({ value }) => {
          noteState.set(writeEditor(noteState(), d(), value));
        }}
        class={`min-h-14 ${RADIUS.lg} border border-input bg-background px-2 py-1.5 ${uiText(13)} text-foreground`}
      />
      <View class="flex-row justify-end gap-1.5">
        <Button label={t("common.cancel")} variant="secondary" onPress={() => finish("cancel")} />
        <Button
          label={t("changes.saveNote")}
          variant="primary"
          disabled={d().body.trim() === ""}
          onPress={() => finish("save")}
        />
      </View>
    </View>
  );
}

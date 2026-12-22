import {
  cleanup,
  computed,
  effect,
  type InputRef,
  keymap,
  Overlay,
  Scroll,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  type Bounds,
} from "nsh";
import { DataTable, Editor, type EditorRef, type EditorSelection, Input, TextView } from "nsh/base";
import { Hint, IconButton, PressSurface } from "../../components/index.ts";
import { codeFamily, codeStyle, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { bindShortcuts } from "../../platform/shortcuts.ts";
import { modalOpen } from "../../platform/modals.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { insertInComposer } from "../../stores/composerPort.ts";
import { parseCsv } from "../../stores/csv.ts";
import { formatQuote, markdownQuote, type Quote } from "../../stores/fileQuote.ts";
import { orchestration } from "../../stores/host.ts";
import { markdownCopyText } from "../../stores/mentions.ts";
import { isRichTextPreviewKind, tableDelimiterFor, type PreviewContentKind } from "../../stores/surfaceSpecs.ts";
import { matchesSide, sideOwner } from "../../stores/workbench.ts";
import { getSurfaceState, saveMarkdownScrollY } from "../../stores/workbenchSurfaceState.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { showToast } from "../../stores/toast.ts";
import { revealMain } from "../../layouts/panels.ts";
import { cachedMarkdownDocument, markdownClasses } from "../markdown/index.ts";
import { currentPane } from "../session/panes.ts";
import { openDelegation, taskOfChild } from "../side/side.ts";
import { openSideChat } from "../side/sideChat.ts";

interface ViewerProps {
  text: string;
  path: string;
  threadId: string;
  pin: () => void;
  line?: number;
}
export type Selection = Quote & { bounds: Bounds };

export function QuoteCapsule(props: {
  selection: Selection;
  viewer: Pick<ViewerProps, "path" | "threadId" | "pin">;
  dismiss: () => void;
}) {
  const source = () => orchestration().threads.get(props.viewer.threadId);
  const child = () =>
    taskOfChild(source()?.origin === "side" ? (source()?.parentThreadId ?? "") : props.viewer.threadId);
  async function insert(target: "main" | "child" | "side") {
    const owner = ownerId();
    if (!owner) return;
    const message = formatQuote(props.viewer.path, props.selection);
    const task = child();
    const origin = source();
    props.viewer.pin();
    props.dismiss();
    if (target === "main") {
      insertInComposer(owner, message);
      revealMain();
    } else if (target === "child" && task) {
      insertInComposer(task.childThreadId, message);
      openDelegation(task);
    } else if (target === "side" && origin) {
      const parent = sideOwner(origin);
      if (!parent) return;
      const result = await openSideChat(parent);
      if (!result.opened || ownerId() !== owner) return;
      const threads = orchestration().threads;
      if (
        threads.get(origin.id)?.createdAt !== origin.createdAt ||
        (origin.origin === "side" && result.sideThreadId !== origin.id)
      )
        return;
      if (matchesSide(parent, result.sideThreadId, threads.get(result.sideThreadId)))
        insertInComposer(result.sideThreadId, message);
    }
  }
  const targets = () => [
    { id: "main" as const, label: t("workbench.quoteToSession") },
    ...(child() && child()!.childThreadId !== ownerId()
      ? [{ id: "child" as const, label: t("workbench.quoteToDelegation", { number: child()!.number }) }]
      : []),
    { id: "side" as const, label: t("workbench.quoteToSideChat") },
  ];
  return (
    <Overlay
      anchor={props.selection.bounds}
      placement="top"
      align="end"
      offset={6}
      margin={8}
      onCancel={props.dismiss}
      onPressOutside={props.dismiss}
    >
      <View class="flex-row items-center gap-0.5 rounded-xl corner-squircle border border-border bg-card p-1 shadow-md">
        <Each of={targets()} key={(item) => item.id}>
          {(item) => (
            <PressSurface
              accessibilityLabel={item().label}
              class="h-6 justify-center rounded-lg corner-squircle px-2"
              onPress={() => void insert(item().id)}
            >
              <Text class={`${uiText(12, 500)} text-foreground`}>{item().label}</Text>
            </PressSurface>
          )}
        </Each>
      </View>
    </Overlay>
  );
}

export function SourceViewer(props: ViewerProps) {
  const shown = contentVisible();
  const active = () => shown() && currentPane() === "workbench" && !modalOpen();
  let editor: EditorRef | undefined;
  let input: InputRef | undefined;
  let generation = 0;
  const selection = signal<Selection | null>(null);
  const search = signal<string | null>(null);
  const count = signal("");
  const line = computed(() => Math.max(0, Math.min((props.line ?? 1) - 1, props.text.split("\n").length - 1)));
  const dismiss = () => {
    generation++;
    selection.set(null);
  };
  cleanup(() => {
    generation++;
  });
  async function select(s: EditorSelection | undefined) {
    dismiss();
    const request = generation;
    if (!s || !editor || search() !== null) return;
    const { anchor, head } = s;
    const forward = anchor.line < head.line || (anchor.line === head.line && anchor.column < head.column);
    const [start, end] = forward ? [anchor, head] : [head, anchor];
    if (start.line === end.line && start.column === end.column) return;
    try {
      const [text, visible] = await Promise.all([editor.selectedText(), editor.visibleRange()]);
      if (request !== generation || !text.trim()) return;
      const last = Math.min(end.line, visible.end.line);
      if (last < start.line || last < visible.start.line) return;
      const point = end.line === last ? end : visible.end;
      const boxes = await editor.rangeBounds({ start: point, end: point });
      const bounds = boxes.at(-1)?.pageBounds;
      if (request === generation && bounds)
        selection.set({ text, start: start.line + 1, end: end.line + (end.column > 0 ? 1 : 0), bounds });
    } catch (error) {
      if (request === generation) showToast(String(error), { tone: "error" });
    }
  }
  const close = () => {
    search.set(null);
    editor?.focus();
  };
  const keys = { when: "always", overFocused: true } as const;
  bindShortcuts(
    {
      find: () => {
        dismiss();
        if (search() === null) search.set("");
        else input?.focus();
      },
    },
    keys,
    active,
  );
  effect(() => {
    if (!shown()) dismiss();
  });
  effect(() => {
    if (active() && search() !== null) cleanup(keymap.bind("escape", close, keys));
  });
  const fileId = computed(() => `${props.threadId}\0${props.path}`);
  let lastFileId = untracked(fileId);
  effect(() => {
    const nextFileId = fileId();
    if (nextFileId === lastFileId) return;
    lastFileId = nextFileId;
    search.set(null);
    count.set("");
    dismiss();
    editor?.revealPosition({ line: untracked(() => (props.line ? line() : 0)), column: 0 }, true);
  });
  let lastContentThread = untracked(() => props.threadId);
  let lastContentPath = untracked(() => props.path);
  let lastContentText = untracked(() => props.text);
  effect(() => {
    const nextThread = props.threadId;
    const nextPath = props.path;
    const nextText = props.text;
    if (nextThread === lastContentThread && nextPath === lastContentPath && nextText === lastContentText) return;
    lastContentThread = nextThread;
    lastContentPath = nextPath;
    lastContentText = nextText;
    dismiss();
  });
  let lastLineThread = untracked(() => props.threadId);
  let lastLinePath = untracked(() => props.path);
  let lastLine = untracked(() => props.line);
  effect(() => {
    const nextThread = props.threadId;
    const nextPath = props.path;
    const nextLine = props.line;
    if (nextThread === lastLineThread && nextPath === lastLinePath && nextLine === lastLine) return;
    lastLineThread = nextThread;
    lastLinePath = nextPath;
    lastLine = nextLine;
    if (nextLine) editor?.revealPosition({ line: untracked(line), column: 0 }, true);
  });
  return (
    <View class="flex-1">
      <If when={search() !== null}>
        <View class="h-8 flex-row items-center gap-1 border-b border-border px-2">
          <Input
            ref={(r) => (input = r)}
            autoFocus
            accessibilityLabel={t("workbench.find")}
            placeholder={t("workbench.find")}
            class="min-w-0 flex-1 text-xs text-foreground"
            value={search() ?? ""}
            onChange={({ value }) => search.set(value)}
            returnKeyType="search"
            onSubmit={() => editor?.run("findNext")}
          />
          <Text class="text-xs text-faint">{count()}</Text>
          <IconButton
            icon="arrowUp"
            label={t("workbench.findPrev")}
            size="xs"
            onPress={() => editor?.run("findPrevious")}
          />
          <IconButton
            icon="arrowDown"
            label={t("workbench.findNext")}
            size="xs"
            onPress={() => editor?.run("findNext")}
          />
          <IconButton icon="close" label={t("workbench.closeFind")} size="xs" onPress={close} />
        </View>
      </If>
      <Editor
        ref={(r) => {
          editor = r;
          if (props.line) r.revealPosition({ line: line(), column: 0 }, true);
        }}
        class="flex-1"
        value={props.text}
        language={props.path.split("/").at(-1)}
        readOnly
        lineNumbers
        highlighting
        fontFamily={codeFamily()}
        fontSize={codeStyle().size}
        decorations={
          props.line
            ? [
                {
                  range: { start: { line: line(), column: 0 }, end: { line: line(), column: 1 } },
                  lineClass: "bg-primary/10",
                },
              ]
            : []
        }
        search={search() === null ? null : { query: search() ?? "" }}
        onSearchChange={({ result }) =>
          count.set(result.current == null ? String(result.count) : `${result.current + 1}/${result.count}`)
        }
        onScroll={dismiss}
        onSelectionChange={({ selections }) => void select(selections.at(-1))}
      />
      <If when={selection()}>{(s) => <QuoteCapsule selection={s()} viewer={props} dismiss={dismiss} />}</If>
    </View>
  );
}

export function MarkdownViewer(props: ViewerProps & { stateKey: string }) {
  const shown = contentVisible();
  let scroll: ScrollRef | undefined;
  let restoring = false;
  let restoreFrame: number | undefined;
  const selection = signal<Selection | null>(null);
  const dismiss = () => selection.set(null);
  effect(() => {
    if (!shown()) dismiss();
  });
  const stateKey = () => props.stateKey;
  const document = computed(() => cachedMarkdownDocument(props.text, false));
  const copied = computed(() => markdownCopyText(document()));
  const restoreScrollFor = (key: string) => {
    const targetY = getSurfaceState(key)?.markdownScrollY ?? 0;
    restoring = true;
    scroll?.scrollTo({ y: targetY, animated: false });
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame);
    restoreFrame = requestAnimationFrame(() => {
      restoreFrame = undefined;
      if (untracked(stateKey) === key) scroll?.scrollTo({ y: targetY, animated: false });
      restoring = false;
    });
  };
  cleanup(() => {
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame);
  });
  let lastContentThread = untracked(() => props.threadId);
  let lastContentPath = untracked(() => props.path);
  let lastContentText = untracked(() => props.text);
  effect(() => {
    const nextThread = props.threadId;
    const nextPath = props.path;
    const nextText = props.text;
    if (nextThread === lastContentThread && nextPath === lastContentPath && nextText === lastContentText) return;
    lastContentThread = nextThread;
    lastContentPath = nextPath;
    lastContentText = nextText;
    dismiss();
  });
  let lastStateKey = untracked(stateKey);
  effect(() => {
    const nextKey = stateKey();
    if (nextKey === lastStateKey) return;
    lastStateKey = nextKey;
    restoreScrollFor(nextKey);
  });
  return (
    <Scroll
      ref={(node) => {
        scroll = node;
        const saved = getSurfaceState(untracked(stateKey))?.markdownScrollY;
        if (saved && saved > 0) restoreScrollFor(untracked(stateKey));
      }}
      class="flex-1"
      contentClass="p-4"
      onScroll={(e) => {
        dismiss();
        if (!restoring) saveMarkdownScrollY(untracked(stateKey), e.offset.y);
      }}
    >
      <View
        selectable
        onSelectionChange={({ text, start, pageBounds, dragging }) => {
          if (!text.trim() || !pageBounds || dragging) return dismiss();
          selection.set({ ...markdownQuote(props.text, text, start, copied()), bounds: pageBounds });
        }}
      >
        <TextView document={document()} selectable links="report" classes={markdownClasses()} class="text-foreground" />
      </View>
      <If when={selection()}>{(s) => <QuoteCapsule selection={s()} viewer={props} dismiss={dismiss} />}</If>
    </Scroll>
  );
}

export function TableViewer(props: { path: string; text: string; mime?: string | null }) {
  const table = computed(() => parseCsv(props.text, tableDelimiterFor(props.path, props.mime)));
  return (
    <View class="flex-1">
      <If when={table().truncated}>
        <Hint text={t("workbench.tableTruncated")} class="px-2 py-1" />
      </If>
      <DataTable
        class="flex-1"
        columns={table().headers.map((title, i) => ({ key: String(i), title }))}
        data={table().rows}
        stripe
        cellSelectable
        rowHeight={26}
        fontSize={12}
      />
    </View>
  );
}

/** Shared text/Markdown/table renderer used by both `FileArea` and `MediaViewer` (single source of preview dispatch). */
export function RichTextViewer(props: {
  contentKind: PreviewContentKind;
  mode: "preview" | "source";
  text: string;
  path: string;
  mime?: string | null;
  threadId: string;
  stateKey: string;
  line?: number;
  truncated?: boolean;
  pin: () => void;
}) {
  return (
    <>
      <If when={props.truncated}>
        <Hint text={t("workbench.fileTruncated512")} class="px-2 py-1" />
      </If>
      <If when={props.text !== ""} else={<Hint text={t("workbench.fileEmpty")} class="py-6 text-center" />}>
        <If
          when={props.mode === "preview" && isRichTextPreviewKind(props.contentKind)}
          else={
            <SourceViewer
              text={props.text}
              path={props.path}
              line={props.line}
              threadId={props.threadId}
              pin={props.pin}
            />
          }
        >
          <If
            when={props.contentKind === "markdown"}
            else={<TableViewer text={props.text} path={props.path} mime={props.mime} />}
          >
            <MarkdownViewer
              text={props.text}
              path={props.path}
              threadId={props.threadId}
              stateKey={props.stateKey}
              pin={props.pin}
            />
          </If>
        </If>
      </If>
    </>
  );
}

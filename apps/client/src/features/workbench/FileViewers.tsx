import {
  cleanup,
  computed,
  effect,
  type InputRef,
  keymap,
  Overlay,
  Scroll,
  signal,
  Text,
  View,
  type Bounds,
} from "nsh";
import { DataTable, Editor, type EditorRef, type EditorSelection, Input, TextView } from "nsh/base";
import { Hint, IconButton, PressSurface } from "../../components/index.ts";
import { codeFamily, codeStyle, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { bindShortcuts } from "../../platform/shortcuts.ts";
import { modalOpen } from "../../platform/modals.ts";
import { parseCsv } from "../../stores/csv.ts";
import { formatQuote, markdownQuote, type Quote } from "../../stores/fileQuote.ts";
import { orchestration } from "../../stores/host.ts";
import { matchesSide, sideOwner } from "../../stores/workbench.ts";
import { ownerId } from "../../stores/workbenchState.ts";
import { showToast } from "../../stores/toast.ts";
import { revealMain } from "../../layouts/panels.ts";
import { currentPane } from "../session/panes.ts";
import { markdownCopyText } from "../session/mentions.ts";
import { insertInComposer } from "../session/Composer.tsx";
import { cachedMarkdownDocument, markdownClasses, markdownStyles } from "../session/Message.tsx";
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
      <View class="flex-row items-center gap-0.5 rounded-lg border border-border bg-card p-1 shadow-md">
        <Each of={targets()} key={(item) => item.id}>
          {(item) => (
            <PressSurface
              accessibilityLabel={item().label}
              class="h-6 justify-center rounded-md px-2"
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

const active = () => currentPane() === "workbench" && !modalOpen();
export function SourceViewer(props: ViewerProps) {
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
    if (active() && search() !== null) cleanup(keymap.bind("escape", close, keys));
  });
  effect(() => {
    void props.text;
    dismiss();
    if (props.line) editor?.revealPosition({ line: line(), column: 0 }, true);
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

export function MarkdownViewer(props: ViewerProps) {
  const selection = signal<Selection | null>(null);
  const dismiss = () => selection.set(null);
  const document = computed(() => cachedMarkdownDocument(props.text, false));
  const copied = computed(() => markdownCopyText(document()));
  effect(() => {
    void props.text;
    dismiss();
  });
  return (
    <Scroll class="flex-1" contentClass="p-4" onScroll={dismiss}>
      <View
        selectable
        onSelectionChange={({ text, start, pageBounds, dragging }) => {
          if (!text.trim() || !pageBounds || dragging) return dismiss();
          selection.set({ ...markdownQuote(props.text, text, start, copied()), bounds: pageBounds });
        }}
      >
        <TextView
          document={document()}
          selectable
          links="report"
          classes={markdownClasses()}
          styles={markdownStyles()}
          class="text-foreground"
        />
      </View>
      <If when={selection()}>{(s) => <QuoteCapsule selection={s()} viewer={props} dismiss={dismiss} />}</If>
    </Scroll>
  );
}

export function TableViewer(props: { path: string; text: string }) {
  const table = computed(() => parseCsv(props.text, /\.tsv$/i.test(props.path) ? "\t" : ","));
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

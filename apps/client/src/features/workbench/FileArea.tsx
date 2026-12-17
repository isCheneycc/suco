import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  ATTACHMENT_MAX_BYTES,
  type ChangedFile,
  type RpcResult,
  type Thread,
  type WorkspaceFileRef,
} from "@suco/protocol";
import { ErrorState, Hint, IconButton, PressSurface, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { pinTab, saveFileMode, type Tab } from "../../stores/workbench.ts";
import { fileTreePlacement } from "../../stores/workbenchLayout.ts";
import { ownerId, panel, updateWorkbench, workbench } from "../../stores/workbenchState.ts";
import { changesOf, diffData, fileQuery, loadChanges, readFailure, watchChanges } from "../changes/data.ts";
import { PatchView } from "../changes/PatchView.tsx";
import { NotesBar } from "../changes/ChangesPanel.tsx";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { openDelegation, taskOfChild } from "../side/side.ts";
import { MediaViewer } from "./MediaViewer.tsx";
import { FileTree } from "./FileTree.tsx";
import { MarkdownViewer, SourceViewer, TableViewer } from "./FileViewers.tsx";
import { fileFocus } from "./openFile.ts";
import type { ViewContext } from "./registry.ts";

type Body = Extract<RpcResult<"files.read">, { revision: string }>;
type Failure = ReturnType<typeof readFailure>;
type Load = { status: "loading" | "missing" } | Failure | { status: "ready"; body: Body };
// A small cache of bytes, never views. Even on a hit, a new mount must revalidate
// against its own authenticated session before it may display the old bytes.
const cache = new Map<string, { identity: object; body: Body }>();
deviceCache.onClear(() => cache.clear());

function useFile(thread: () => Thread, path: string, refresh: () => number) {
  const state = signal<Load>({ status: "loading" });
  const revision = computed(() => {
    const l = changesOf(thread().id);
    return l?.status === "ready" ? l.revision : 0;
  });
  const key = computed(() => JSON.stringify([thread().id, thread().createdAt, thread().workspaceId, path]));
  effect(() => {
    const id = key();
    const threadId = untracked(thread).id;
    const session = connection.resourceSession();
    if (!session || connection.status().phase !== "ready") {
      state.set({ status: "failed", error: deferredError("resources.disabledOffline"), forbidden: false });
      return;
    }
    revision();
    refresh();
    fileFocus();
    const cached = cache.get(id);
    const previous = cached?.identity === session.identity ? cached.body : undefined;
    let current = true;
    cleanup(() => {
      current = false;
    });
    void connection
      .request("files.read", { threadId, path, ...(previous ? { ifRevision: previous.revision } : {}) })
      .then(
        (result) => {
          if (!current || connection.resourceSession()?.identity !== session.identity) return;
          cache.delete(id);
          if ("missing" in result) {
            state.set({ status: "missing" });
            return;
          }
          const body = "notModified" in result ? previous : result;
          if (!body) {
            state.set({ status: "failed", error: deferredError("workbench.fileUnavailable"), forbidden: false });
            return;
          }
          cache.set(id, { identity: session.identity, body });
          if (cache.size > 8) cache.delete(cache.keys().next().value!);
          const old = untracked(state);
          if (old.status !== "ready" || old.body !== body) state.set({ status: "ready", body });
        },
        (error: unknown) => {
          if (current) {
            cache.delete(id);
            state.set(readFailure(error));
          }
        },
      );
  });
  return state;
}

function useChange(thread: () => Thread, path: string) {
  const file = signal<ChangedFile | null>(null);
  const error = signal<Failure | null>(null);
  const query = computed(() => fileQuery(thread(), path));
  const key = computed(() => JSON.stringify(query()));
  effect(() => {
    key();
    const q = untracked(query);
    error.set(null);
    if (!q) {
      file.set(null);
      return;
    }
    let active = true;
    cleanup(() => {
      active = false;
    });
    void diffData.change(q).then(
      (value) => {
        if (active) file.set(value);
      },
      (reason: unknown) => {
        if (active) {
          file.set(null);
          error.set(readFailure(reason));
        }
      },
    );
  });
  return {
    file,
    error: () => {
      const l = changesOf(thread().id);
      return l?.status === "failed" ? l : error();
    },
  };
}

export function renderFileArea({ tab }: ViewContext) {
  if (tab.kind === "external")
    return <MediaViewer standalone tab={tab} source={{ kind: "external", previewSessionId: tab.previewSessionId }} />;
  if ("key" in tab && tab.liveRevision && tab.key.resource.kind === "workspace_file" && !tab.key.resource.digest)
    return (
      <MediaViewer
        standalone
        tab={tab}
        source={{
          kind: "workspace",
          path: tab.key.resource.repoPath,
          workspaceId: tab.key.resource.workspaceId,
          revision: tab.liveRevision,
        }}
      />
    );
  if ("key" in tab && (tab.key.resource.kind !== "workspace_file" || tab.key.resource.digest))
    return <MediaViewer standalone tab={tab} source={{ kind: "resource", resource: tab.key.resource }} />;
  return (
    <If when={orchestration().threads.get(tab.sourceThreadId)}>
      {(thread) => (
        <If
          when={tab.kind === "folder"}
          else={
            <If
              when={
                tab.kind === "file" &&
                tab.key.resource.kind === "workspace_file" &&
                tab.key.workspaceId === thread().workspaceId
                  ? tab.key.resource
                  : null
              }
            >
              {(resource) => <FileArea thread={thread()} tab={tab} resource={resource()} />}
            </If>
          }
        >
          <Folder thread={thread()} />
        </If>
      )}
    </If>
  );
}

function Folder(props: { thread: Thread }) {
  watchChanges(() => props.thread);
  const context = signal<"loading" | "ready" | Failure>("loading");
  const retry = signal(0);
  effect(() => {
    retry();
    fileFocus();
    const threadId = untracked(() => props.thread.id);
    let active = true;
    cleanup(() => {
      active = false;
    });
    void connection.request("files.context", { threadId }).then(
      () => {
        if (active) context.set("ready");
      },
      (error: unknown) => {
        if (active) context.set(readFailure(error));
      },
    );
  });
  const failure = () => {
    const c = context();
    return typeof c === "string" ? null : c;
  };
  return (
    <If
      when={context() === "ready"}
      else={
        <If when={failure()} else={<Hint text={t("common.loading")} />}>
          {(f) => (
            <ErrorState
              title={
                f().forbidden ? t("resources.reasons.resource_revoked") : t("resources.reasons.workspace_unavailable")
              }
              error={describeFailure(f().error)}
              onRetry={() => retry.set(retry() + 1)}
            />
          )}
        </If>
      }
    >
      <FileTree thread={props.thread} path="" placement="folder" />
    </If>
  );
}

const tree = () => workbench()?.treeOpen ?? false;
const toggle = () => updateWorkbench((s) => ({ ...s, treeOpen: !s.treeOpen }));
function FileArea(props: { thread: Thread; tab: Tab; resource: WorkspaceFileRef }) {
  watchChanges(() => props.thread);
  const path = props.resource.repoPath;
  const threadId = props.thread.id;
  const id = props.tab.id;
  const width = signal(0);
  const height = signal(420);
  const placement = () => fileTreePlacement(panel(), width());
  const pin = () => updateWorkbench((s) => pinTab(s, id));
  const trigger = signal(0);
  const refresh = () => {
    trigger.set(trigger() + 1);
    void loadChanges(threadId, true);
  };
  const state = useFile(() => props.thread, path, trigger);
  const change = useChange(() => props.thread, path);
  const body = () => {
    const s = state();
    return s.status === "ready" ? s.body : null;
  };
  const media = () => {
    const data = body();
    return data && (data.mime === "application/pdf" || data.mime.startsWith("image/")) ? data : null;
  };
  const text = () => {
    const data = body();
    return data && !media() && !data.binary ? data : null;
  };
  const failure = () => {
    const s = state();
    return s.status === "failed" ? s : null;
  };
  const markdown = /\.(md|markdown)$/i.test(path);
  const table = /\.[ct]sv$/i.test(path);
  const line = "key" in props.tab ? props.tab.line : undefined;
  const defaultMode = (markdown || table) && !line ? "preview" : "source";
  const mode = signal<"preview" | "source" | "diff">(
    ("key" in props.tab && (props.tab.manualMode ?? props.tab.mode)) || defaultMode,
  );
  const diff = () => (mode() === "diff" ? change.file() : null);
  const from = () =>
    threadId !== ownerId() && !workbench()?.tabs.some((tab) => tab.kind === "child" && tab.targetThreadId === threadId)
      ? taskOfChild(threadId)
      : null;
  const segments = computed(() => [
    ...(markdown || table
      ? [{ id: "preview" as const, label: markdown ? t("workbench.preview") : t("workbench.table") }]
      : []),
    { id: "source" as const, label: media() ? t("workbench.preview") : t("workbench.source") },
    ...(change.file() ? [{ id: "diff" as const, label: t("workbench.diff") }] : []),
  ]);
  const content = () => (
    <View class="min-w-0 flex-1" onLayout={({ bounds }) => height.set(bounds.size.height)}>
      <If when={change.error()}>
        {(e) => (
          <Hint
            text={
              e().forbidden
                ? t("changes.forbidden")
                : t("workbench.changesLoadFailed", { error: describeFailure(e().error) })
            }
            class="px-2 py-1 text-destructive"
          />
        )}
      </If>
      <If
        when={diff()}
        else={
          <>
            <If when={state().status === "loading"}>
              <Hint text={t("common.loading")} class="py-6 text-center" />
            </If>
            <If when={failure()}>
              {(e) => (
                <ErrorState
                  title={e().forbidden ? t("resources.reasons.resource_revoked") : t("workbench.fileLoadFailed")}
                  error={describeFailure(e().error)}
                  onRetry={refresh}
                />
              )}
            </If>
            <If when={state().status === "missing"}>
              <Hint text={t("resources.reasons.resource_missing")} class="py-6 text-center" />
            </If>
            <If when={media()}>
              {(data) => (
                <MediaViewer
                  tab={props.tab}
                  source={{ kind: "workspace", workspaceId: props.thread.workspaceId, path, revision: data().revision }}
                />
              )}
            </If>
            <If when={!media() && body()?.binary}>
              <Hint text={t("workbench.binaryUnsupported")} class="py-6 text-center" />
            </If>
            <If when={text()}>
              {(data) => (
                <>
                  <If when={data().truncated}>
                    <Hint text={t("workbench.fileTruncated512")} class="px-2 py-1" />
                  </If>
                  <If
                    when={data().text !== ""}
                    else={<Hint text={t("workbench.fileEmpty")} class="py-6 text-center" />}
                  >
                    <If
                      when={mode() === "preview"}
                      else={<SourceViewer text={data().text} path={path} line={line} threadId={threadId} pin={pin} />}
                    >
                      <If when={markdown} else={<TableViewer text={data().text} path={path} />}>
                        <MarkdownViewer text={data().text} path={path} threadId={threadId} pin={pin} />
                      </If>
                    </If>
                  </If>
                </>
              )}
            </If>
          </>
        }
      >
        {(file) => (
          <>
            <Scroll class="flex-1" contentClass="p-2">
              <PatchView
                thread={props.thread}
                file={file()}
                maxHeight={Math.max(180, height() - 50)}
                onAnnotate={pin}
              />
            </Scroll>
            <NotesBar threadId={threadId} />
          </>
        )}
      </If>
    </View>
  );
  return (
    <View class="flex-1" onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <View class="h-8 shrink-0 flex-row items-center gap-1 border-b border-border px-1.5">
        <IconButton
          icon="sidebar"
          size="xs"
          tooltip
          label={tree() ? t("workbench.hideFolderTree") : t("workbench.showFolderTree")}
          onPress={toggle}
        />
        <If when={from()}>
          {(task) => (
            <PressSurface
              accessibilityLabel={t("workbench.backToDelegation", { number: task().number })}
              onPress={() => openDelegation(task())}
              class="rounded-md px-1"
            >
              <Text class="text-xs text-foreground">{`‹ #${task().number}`}</Text>
            </PressSurface>
          )}
        </If>
        <View class="min-w-0 flex-1" tooltip={<TooltipText text={path} />}>
          <Text class={`line-clamp-1 ${uiText(12)} text-muted-foreground`}>{path}</Text>
        </View>
        <If when={segments().length > 1}>
          <View class="flex-row rounded-md bg-muted p-0.5">
            <Each of={segments()} key={(s) => s.id}>
              {(s) => (
                <PressSurface
                  selected={s().id === (mode() === "diff" && !diff() ? "source" : mode())}
                  accessibilityLabel={s().label}
                  onPress={() => {
                    mode.set(s().id);
                    updateWorkbench((w) => saveFileMode(w, id, s().id));
                  }}
                  class="h-5 justify-center rounded px-1.5 selected:bg-card"
                >
                  <Text class={`${uiText(12)} text-foreground`}>{s().label}</Text>
                </PressSurface>
              )}
            </Each>
          </View>
        </If>
        <IconButton icon="refresh" label={t("workbench.refreshFile")} size="xs" tooltip onPress={refresh} />
        <ResourceActionMenu
          resource={props.resource}
          surface="changes_list"
          live={body() && body()!.size <= ATTACHMENT_MAX_BYTES ? { threadId, revision: body()!.revision } : undefined}
          deleted={state().status === "missing"}
        />
      </View>
      <View class="relative flex-1 flex-row overflow-hidden">
        <If when={tree() && placement() === "split"}>
          <View class="w-[184px] border-r border-border">
            <FileTree thread={props.thread} path={path} placement="split" />
          </View>
        </If>
        {content()}
        <If when={tree() && placement() === "drawer"}>
          <View class="absolute inset-0 flex-row">
            <View class="w-[220px] border-r border-border shadow-lg">
              <FileTree thread={props.thread} path={path} placement="drawer" />
            </View>
            <View class="flex-1 bg-foreground/10" onPress={toggle} />
          </View>
        </If>
      </View>
    </View>
  );
}

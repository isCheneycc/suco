import { batch, cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import {
  ATTACHMENT_MAX_BYTES,
  type ChangedFile,
  type RpcResult,
  type Thread,
  type WorkspaceFileRef,
} from "@suco/protocol/client";
import { ErrorState, Hint, IconButton, PressSurface, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import {
  ByteBudgetLruCache,
  FILE_CACHE_MAX_BYTES,
  FILE_CACHE_MAX_ENTRIES,
  FILE_CACHE_MAX_ITEM_BYTES,
} from "../../stores/boundedCache.ts";
import { isTransientChangesError, resolveFreshInventoryFile } from "../../stores/changes.ts";
import { orchestration } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { pinTab, saveFileMode, type Tab } from "../../stores/workbench.ts";
import { fileTreePlacement } from "../../stores/workbenchLayout.ts";
import {
  type ArtifactTab,
  classifyPreviewContent,
  defaultFileModeForKind,
  fileModeSegments,
  isHtmlArtifactTab,
  isLiveWorkspaceFileTab,
  isMediaPreviewKind,
} from "../../stores/surfaceSpecs.ts";
import { reportWorkbenchTabKind, surfaceStateKey } from "../../stores/workbenchSurfaceState.ts";
import { ownerId, panel, updateWorkbench, workbenchOf } from "../../stores/workbenchState.ts";
import {
  changesOf,
  diffData,
  hasActiveChanges,
  isChangesPendingForContent,
  readFailure,
  refreshActiveChanges,
} from "../changes/data.ts";
import {
  bumpWorkspaceContent,
  contentVersionOf,
  threadAccessFailure,
  threadBindingKey,
  watchWorkspaceContent,
  workspaceWatchOf,
} from "../changes/workspaceContent.ts";
import { PatchView } from "../changes/PatchView.tsx";
import { NotesBar } from "../changes/ChangesPanel.tsx";
import { ResourceActionMenu } from "../resources/ResourceActionMenu.tsx";
import { openDelegation, taskOfChild } from "../side/side.ts";
import { HtmlSandboxSurface } from "./HtmlSandboxSurface.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import { FileTree } from "./FileTree.tsx";
import { RichTextViewer } from "./FileViewers.tsx";
import { fileFocus } from "./openFile.ts";
import type { ViewContext } from "./registry.ts";
import { WorkbenchSegmentedControl, WorkbenchSubBar } from "./WorkbenchSubBar.tsx";

type Body = Extract<RpcResult<"files.read">, { revision: string }>;
type Failure = ReturnType<typeof readFailure>;
type Load = { status: "loading" | "missing" } | Failure | { status: "ready"; body: Body };
// A byte-budgeted cache bound to the current authenticated resource session (cleared on disconnect/reset).
// Same-session hits render immediately so tab/thread switches avoid a loading flash, while oversized files
// bypass caching and every mount or change still revalidates immediately via `files.read({ ifRevision })`.
const cache = new ByteBudgetLruCache<{ identity: object; body: Body }>({
  maxEntries: FILE_CACHE_MAX_ENTRIES,
  maxBytes: FILE_CACHE_MAX_BYTES,
  maxItemBytes: FILE_CACHE_MAX_ITEM_BYTES,
});
registerManagedCache({
  name: "workbench.fileArea",
  estimatedBytes: () => cache.totalBytes,
  onThreadDeleted(threadId) {
    const prefix = `[${JSON.stringify(threadId)},`;
    cache.deleteWhere((key) => key.startsWith(prefix));
  },
  onReset: () => cache.clear(),
  onClear: () => cache.clear(),
  trim(level) {
    if (level === "critical") {
      cache.clear();
    } else if (level === "high") {
      cache.trimTo(
        Math.max(1, Math.floor(FILE_CACHE_MAX_ENTRIES / 2)),
        Math.max(1, Math.floor(FILE_CACHE_MAX_BYTES / 2)),
      );
    }
  },
});

function estimateFileBodyBytes(body: Body): number {
  return body.binary ? 256 : 256 + body.text.length * 2;
}

function cachedBodyFor(id: string): Body | undefined {
  const session = connection.resourceSession();
  if (!session || connection.status().phase !== "ready") return undefined;
  const cached = cache.get(id);
  return cached?.identity === session.identity ? cached.body : undefined;
}

function useFile(thread: () => Thread, path: () => string, refresh: () => number) {
  const visible = contentVisible();
  const revision = computed(() => contentVersionOf(thread().id));
  const key = computed(() => JSON.stringify([thread().id, thread().createdAt, thread().workspaceId, path()]));
  const initialSession = untracked(() =>
    connection.status().phase === "ready" ? (connection.resourceSession()?.identity ?? null) : null,
  );
  const state = signal<Load>(
    untracked(() => {
      const hit = cachedBodyFor(key());
      return hit ? { status: "ready", body: hit } : { status: "loading" };
    }),
  );
  let lastId = untracked(key);
  let lastSessionIdentity: object | null = initialSession;
  // Drop any retained body immediately when the authenticated resource session disconnects or rotates,
  // even while this viewer sits hidden in a retained workbench slot.
  effect(() => {
    const session = connection.resourceSession();
    const ready = connection.status().phase === "ready";
    const nextIdentity = ready && session ? session.identity : null;
    if (nextIdentity === lastSessionIdentity) return;
    lastSessionIdentity = nextIdentity;
    if (untracked(state).status !== "loading") state.set({ status: "loading" });
  });
  effect(() => {
    if (!visible()) return;
    const id = key();
    const threadId = untracked(thread).id;
    const targetPath = untracked(path);
    const session = connection.resourceSession();
    if (!session || connection.status().phase !== "ready") {
      lastId = id;
      state.set({ status: "failed", error: deferredError("resources.disabledOffline"), forbidden: false });
      return;
    }
    revision();
    refresh();
    fileFocus();
    const cached = cache.get(id);
    const previous = cached?.identity === session.identity ? cached.body : undefined;
    if (id !== lastId) {
      lastId = id;
      state.set(previous ? { status: "ready", body: previous } : { status: "loading" });
    } else if (previous && untracked(state).status === "loading") {
      state.set({ status: "ready", body: previous });
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    void connection
      .request("files.read", { threadId, path: targetPath, ...(previous ? { ifRevision: previous.revision } : {}) })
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
          cache.set(id, { identity: session.identity, body }, estimateFileBodyBytes(body));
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

function useChange(thread: () => Thread, path: () => string, refresh: () => number) {
  const visible = contentVisible();
  const fetched = signal<{ targetKey: string; value: ChangedFile | null } | null>(null);
  const fetchError = signal<Failure | null>(null);
  const bindingKey = computed(() => threadBindingKey(orchestration(), thread().id));
  const blocked = computed(() => threadAccessFailure(orchestration(), thread().id));
  const contentVersion = computed(() => contentVersionOf(thread().id));
  const watchSnap = computed(() => workspaceWatchOf(thread().workspaceId));
  const activeInventory = computed(() => hasActiveChanges(thread().id));
  const freshLookup = computed(() => {
    const currentThread = thread();
    const key = bindingKey();
    const cv = contentVersion();
    if (currentThread.projectId === null || key === null) return { kind: "hit" as const, file: null };
    return resolveFreshInventoryFile({
      load: changesOf(currentThread.id),
      bindingKey: key,
      path: path(),
      contentVersion: cv,
      activeInventory: activeInventory(),
      pendingForContent: isChangesPendingForContent(currentThread.id, cv),
    });
  });

  let lastTargetKey: string | null = null;
  effect(() => {
    if (!visible()) return;
    const currentThread = thread();
    const key = bindingKey();
    const targetPath = path();
    const targetKey = key ? JSON.stringify([key, targetPath]) : null;
    const cv = contentVersion();
    refresh();
    if (targetKey !== lastTargetKey) {
      lastTargetKey = targetKey;
      fetched.set(null);
      fetchError.set(null);
    }
    const denied = blocked();
    if (denied || !targetKey) {
      fetched.set(null);
      fetchError.set(denied);
      return;
    }
    if (currentThread.projectId === null) {
      fetched.set(null);
      fetchError.set(null);
      return;
    }
    const lookup = freshLookup();
    if (lookup.kind === "hit") {
      fetchError.set(null);
      fetched.set({ targetKey, value: lookup.file });
      return;
    }
    if (lookup.kind === "wait") {
      fetchError.set(null);
      return;
    }
    const snap = watchSnap();
    if (!snap || (snap.top === undefined && !snap.failed) || cv <= 0) return;
    if (snap.top === null) {
      fetched.set(null);
      fetchError.set(null);
      return;
    }
    if (snap.failed) {
      const fail = readFailure(snap.error);
      if (fail.forbidden) {
        fetched.set(null);
        fetchError.set(fail);
        return;
      }
    }

    const q = { threadId: currentThread.id, workspaceId: currentThread.workspaceId, path: targetPath, revision: cv };
    let active = true;
    cleanup(() => {
      active = false;
    });
    void diffData.change(q).then(
      (value) => {
        if (!active) return;
        fetchError.set(null);
        fetched.set({ targetKey, value });
      },
      (reason: unknown) => {
        if (!active) return;
        const fail = readFailure(reason);
        if (fail.forbidden || !isTransientChangesError(reason)) fetched.set(null);
        fetchError.set(fail);
      },
    );
  });

  const targetKey = () => {
    const key = bindingKey();
    return key ? JSON.stringify([key, path()]) : null;
  };
  return {
    file: (): ChangedFile | null => {
      if (blocked() || thread().projectId === null) return null;
      const lookup = freshLookup();
      if (lookup.kind === "hit") return lookup.file;
      const current = fetched();
      const key = targetKey();
      if (current && key && current.targetKey === key) return current.value;
      if (lookup.kind === "wait") {
        const load = changesOf(thread().id);
        if (load?.status === "ready" && load.changes.state === "ready") {
          return load.changes.files.find((f) => f.path === path()) ?? null;
        }
      }
      return null;
    },
    error: (): Failure | null => {
      const denied = blocked();
      if (denied) return denied;
      if (activeInventory()) {
        const l = changesOf(thread().id);
        if (l?.status === "failed") return l;
      }
      return fetchError();
    },
  };
}

export function renderFileArea({ tab, owner }: ViewContext) {
  const initial = untracked(tab);
  const initialOwnerId = untracked(owner).id;
  if (initial.kind === "external")
    return (
      <MediaViewer
        standalone
        ownerId={initialOwnerId}
        tab={initial}
        source={{ kind: "external", previewSessionId: initial.previewSessionId }}
      />
    );
  if (isHtmlArtifactTab(initial)) {
    // Its other versions stay in this slot. Any other resource gets a slot of its own.
    const current = computed<ArtifactTab>((previous) => {
      const next = tab();
      return isHtmlArtifactTab(next) ? next : (previous ?? initial);
    });
    return <HtmlSandboxSurface ownerId={initialOwnerId} tab={current()} />;
  }
  if (
    "key" in initial &&
    initial.liveRevision &&
    initial.key.resource.kind === "workspace_file" &&
    !initial.key.resource.digest
  )
    return (
      <MediaViewer
        standalone
        ownerId={initialOwnerId}
        tab={initial}
        source={{
          kind: "workspace",
          path: initial.key.resource.repoPath,
          workspaceId: initial.key.resource.workspaceId,
          revision: initial.liveRevision,
        }}
      />
    );
  if ("key" in initial && (initial.key.resource.kind !== "workspace_file" || initial.key.resource.digest))
    return (
      <MediaViewer
        standalone
        ownerId={initialOwnerId}
        tab={initial}
        source={{ kind: "resource", resource: initial.key.resource }}
      />
    );
  if (initial.kind === "folder") {
    return (
      <If when={orchestration().threads.get(initial.sourceThreadId)}>{(thread) => <Folder thread={thread()} />}</If>
    );
  }
  type ActiveFile = { thread: Thread; tab: Tab; resource: WorkspaceFileRef };
  const activeFile = computed<ActiveFile | null>((previous) => {
    const current = tab();
    const thread = orchestration().threads.get(current.sourceThreadId);
    if (!thread || !isLiveWorkspaceFileTab(current) || current.key.workspaceId !== thread.workspaceId) {
      return null;
    }
    const resource = current.key.resource;
    if (previous && previous.thread === thread && previous.tab === current && previous.resource === resource) {
      return previous;
    }
    return { thread, tab: current, resource };
  });
  return (
    <If when={activeFile()}>
      {(entry) => (
        <FileArea thread={entry().thread} ownerId={owner().id} tab={entry().tab} resource={entry().resource} />
      )}
    </If>
  );
}

function Folder(props: { thread: Thread }) {
  watchWorkspaceContent(() => props.thread);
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

const toggle = () => updateWorkbench((s) => ({ ...s, treeOpen: !s.treeOpen }));
function FileArea(props: { thread: Thread; ownerId: string; tab: Tab; resource: WorkspaceFileRef }) {
  const visible = contentVisible();
  const tree = () => workbenchOf(props.ownerId)?.treeOpen ?? false;
  watchWorkspaceContent(() => (visible() ? props.thread : null));
  const path = () => props.resource.repoPath;
  const threadId = () => props.thread.id;
  const id = () => props.tab.id;
  const width = signal(0);
  const height = signal(420);
  const placement = computed(() => fileTreePlacement(panel(), width()));
  const pin = () => updateWorkbench((s) => pinTab(s, id()));
  const trigger = signal(0);
  const refresh = () => {
    batch(() => {
      bumpWorkspaceContent(threadId());
      trigger.set(untracked(trigger) + 1);
      void refreshActiveChanges(threadId(), "background");
    });
  };
  const state = useFile(() => props.thread, path, trigger);
  const change = useChange(() => props.thread, path, trigger);
  const body = () => {
    const s = state();
    return s.status === "ready" ? s.body : null;
  };
  const contentKind = computed(() => {
    const data = body();
    return classifyPreviewContent({
      name: path(),
      mime: data?.mime ?? props.resource.mime,
      resource: props.resource,
      binary: data?.binary,
      tabKind: props.tab.kind,
    });
  });
  const media = () => {
    const data = body();
    return data && isMediaPreviewKind(contentKind()) ? data : null;
  };
  effect(() => {
    const data = body();
    if (!data) return;
    const kind = contentKind();
    reportWorkbenchTabKind(
      props.ownerId,
      props.tab,
      isMediaPreviewKind(kind) ? "media" : kind === "binary" ? "binary" : "text",
    );
  });
  const text = () => {
    const data = body();
    return data && !media() && !data.binary ? data : null;
  };
  const failure = () => {
    const s = state();
    return s.status === "failed" ? s : null;
  };
  const line = () => ("key" in props.tab ? props.tab.line : undefined);
  const defaultMode = () => defaultFileModeForKind(contentKind(), line());
  const initialMode = () => ("key" in props.tab && (props.tab.manualMode ?? props.tab.mode)) || defaultMode();
  const mode = signal<"preview" | "source" | "diff">(untracked(initialMode));
  const modeKey = computed(() =>
    JSON.stringify([
      threadId(),
      id(),
      path(),
      contentKind(),
      "key" in props.tab ? (props.tab.manualMode ?? null) : null,
      "key" in props.tab ? (props.tab.mode ?? null) : null,
      line() ?? null,
    ]),
  );
  let lastModeKey = untracked(modeKey);
  effect(() => {
    const nextKey = modeKey();
    if (nextKey === lastModeKey) return;
    lastModeKey = nextKey;
    mode.set(untracked(initialMode));
  });
  const diff = () => (mode() === "diff" ? change.file() : null);
  const from = () => {
    const tid = threadId();
    const owner = ownerId() ?? props.ownerId;
    return tid !== owner && !workbenchOf(owner)?.tabs.some((tab) => tab.kind === "child" && tab.targetThreadId === tid)
      ? taskOfChild(tid)
      : null;
  };
  const segments = computed(() =>
    fileModeSegments(contentKind(), { hasDiff: Boolean(change.file()), isMedia: Boolean(media()) }).map((item) => ({
      id: item.id,
      label: t(item.labelKey),
    })),
  );
  const viewerStateKey = computed(() => surfaceStateKey(props.ownerId, id(), JSON.stringify([threadId(), path()])));
  const treeKey = () => `${threadId()}\0${props.thread.workspaceId}`;
  const content = () => (
    <View class="min-w-0 flex-1">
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
                <Each of={[`${threadId()}\0${id()}\0${path()}`]} key={(k) => k}>
                  {() => (
                    <MediaViewer
                      ownerId={props.ownerId}
                      tab={props.tab}
                      source={{
                        kind: "workspace",
                        workspaceId: props.thread.workspaceId,
                        path: path(),
                        revision: data().revision,
                      }}
                    />
                  )}
                </Each>
              )}
            </If>
            <If when={!media() && body()?.binary}>
              <Hint text={t("workbench.binaryUnsupported")} class="py-6 text-center" />
            </If>
            <If when={text()}>
              {(data) => (
                <RichTextViewer
                  contentKind={contentKind()}
                  mode={mode() === "preview" ? "preview" : "source"}
                  text={data().text}
                  path={path()}
                  mime={data().mime || props.resource.mime}
                  threadId={threadId()}
                  stateKey={viewerStateKey()}
                  line={line()}
                  lineRequestId={line() ? props.tab.lineRequestId : undefined}
                  truncated={data().truncated}
                  pin={pin}
                />
              )}
            </If>
          </>
        }
      >
        {(file) => (
          <>
            <Scroll
              class="flex-1"
              contentClass="p-2"
              onLayout={({ bounds }) => {
                if (bounds.size.height > 0) height.set(bounds.size.height);
              }}
            >
              <PatchView
                thread={props.thread}
                file={file()}
                maxHeight={Math.max(120, height() - 52)}
                onAnnotate={pin}
              />
            </Scroll>
            <NotesBar threadId={threadId()} />
          </>
        )}
      </If>
    </View>
  );
  return (
    <View
      class="flex-1"
      onLayout={({ bounds }) => {
        if (bounds.size.width > 0) width.set(bounds.size.width);
      }}
    >
      <WorkbenchSubBar class="gap-1.5">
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
              class="rounded-md corner-squircle px-1"
            >
              <Text class="text-xs text-foreground">{`‹ #${task().number}`}</Text>
            </PressSurface>
          )}
        </If>
        <View class="min-w-0 flex-1" tooltip={<TooltipText text={path()} />}>
          <Text class={`line-clamp-1 ${uiText(12)} text-muted-foreground`}>{path()}</Text>
        </View>
        <If when={segments().length > 1}>
          <WorkbenchSegmentedControl
            items={segments()}
            value={mode() === "diff" && !diff() ? "source" : mode()}
            onChange={(next) => {
              mode.set(next);
              updateWorkbench((w) => saveFileMode(w, id(), next));
            }}
          />
        </If>
        <IconButton icon="refresh" label={t("workbench.refreshFile")} size="xs" tooltip onPress={refresh} />
        <ResourceActionMenu
          resource={props.resource}
          surface="changes_list"
          live={
            body() && body()!.size <= ATTACHMENT_MAX_BYTES
              ? { threadId: threadId(), revision: body()!.revision }
              : undefined
          }
          deleted={state().status === "missing"}
        />
      </WorkbenchSubBar>
      <View class="relative flex-1 flex-row overflow-hidden">
        <If when={tree() && placement() === "split"}>
          <View class="w-[184px] border-r border-border">
            <Each of={[treeKey()]} key={(k) => k}>
              {() => <FileTree thread={props.thread} path={path()} placement="split" />}
            </Each>
          </View>
        </If>
        {content()}
        <If when={tree() && placement() === "drawer"}>
          <View class="absolute inset-0 flex-row">
            <View class="w-[220px] border-r border-border shadow-lg">
              <Each of={[treeKey()]} key={(k) => k}>
                {() => <FileTree thread={props.thread} path={path()} placement="drawer" />}
              </Each>
            </View>
            <View class="flex-1 bg-foreground/10" onPress={toggle} />
          </View>
        </If>
      </View>
    </View>
  );
}

import { batch, cleanup, Clipboard, computed, effect, List, type ListRef, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { Menu as DesktopMenu } from "nsh/desktop";
import type { Thread } from "@suco/protocol";
import { Chevron, Hint, Icon, PressSurface, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deferredError } from "../../stores/errors.ts";
import { orchestration } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import {
  appendPage,
  initialTree,
  revealFile,
  revealPage,
  toggleDirectory,
  treeRows,
  type Page,
  type Pages,
  type TreeView,
} from "../../stores/fileTree.ts";
import { rowDensity } from "../../stores/ui.ts";
import { afterTreeSelection, type TreePlacement } from "../../stores/workbenchLayout.ts";
import { panel, workbench, updateWorkbench } from "../../stores/workbenchState.ts";
import { changesOf, readFailure } from "../changes/data.ts";
import { workspaceAbsolutePath } from "../resources/registry.ts";
import { FILE_CATEGORY_META, fileCategory } from "../session/fileLinks.ts";
import { fileFocus, openFile } from "./openFile.ts";

function failure(error: unknown): unknown {
  const failed = readFailure(error);
  return failed.forbidden ? deferredError("resources.reasons.resource_revoked") : failed.error;
}

function copyTreePath(value: string, relative: boolean) {
  void Clipboard.writeText(value).then(
    (result) => {
      if (result === "failed") showToast(t("resources.copyFailed"), { tone: "error" });
      else showToast(relative ? t("resources.copiedRelativePath") : t("resources.copiedPath"));
    },
    () => showToast(t("resources.copyFailed"), { tone: "error" }),
  );
}

const tree = () => rowDensity("tree");

export function FileTree(props: { thread: Thread; path: string; placement: TreePlacement }) {
  const visible = contentVisible();
  const { workspaceId, id: threadId } = props.thread;
  const initial = initialTree();
  const view = computed(() => workbench()?.trees.get(workspaceId) ?? initial);
  function update(fn: (old: TreeView) => TreeView) {
    updateWorkbench((s) => ({
      ...s,
      trees: new Map(s.trees).set(workspaceId, fn(s.trees.get(workspaceId) ?? initial)),
    }));
  }
  const pages = signal<Pages>(new Map());
  const search = signal<{ paths: string[]; error?: unknown; truncated?: boolean } | null>(null);
  const query = computed(() => view().filter.trim());
  const revision = computed(() => {
    const changes = changesOf(threadId);
    return changes?.status === "ready" ? changes.revision : 0;
  });
  const retry = signal(0);
  const rows = computed(() => treeRows(view(), pages(), search()?.paths));
  let generation = 0;
  let locatedPath: string | null = null;
  const put = (dir: string, page: Page) => pages.set(new Map(untracked(pages)).set(dir, page));
  function load(dir: string) {
    const before = untracked(pages).get(dir);
    if (before?.pending) return;
    const token = generation;
    const page = before ?? { entries: [], cursor: 0 };
    put(dir, { ...page, pending: true });
    void connection.request("files.listDir", { threadId, dir, cursor: page.cursor ?? 0 }).then(
      (result) => {
        if (token === generation) put(dir, appendPage(before, result));
      },
      (error: unknown) => {
        if (token === generation) put(dir, { ...page, error: failure(error) });
      },
    );
  }
  let lastPagesRefresh: string | null = null;
  effect(() => {
    if (!visible()) return;
    const nextRefresh = `${revision()}:${fileFocus()}`;
    if (nextRefresh === lastPagesRefresh) return;
    lastPagesRefresh = nextRefresh;
    generation++;
    locatedPath = null;
    pages.set(new Map());
  });
  cleanup(() => {
    generation++;
  });
  let lastQuery = "";
  let lastScope = `${threadId}:${workspaceId}`;
  let lastRefreshKey = "";
  effect(() => {
    if (!visible()) return;
    const term = query();
    const scope = `${threadId}:${workspaceId}`;
    const refreshKey = `${fileFocus()}:${revision()}:${retry()}`;
    const queryChanged = term !== lastQuery || scope !== lastScope;
    const isRefresh = !queryChanged && lastRefreshKey !== "" && refreshKey !== lastRefreshKey;
    if (!queryChanged && lastRefreshKey === refreshKey) return;
    lastQuery = term;
    lastScope = scope;
    lastRefreshKey = refreshKey;
    if (!term) {
      search.set(null);
      return;
    }
    // Keep existing results visible during external refresh (focus/revision/retry) to avoid flicker; clear on term/scope change.
    if (queryChanged) search.set(null);
    let active = true;
    let settled = false;
    const delayMs = isRefresh ? 0 : 80;
    const timer = setTimeout(() => {
      void connection
        .request("files.search", {
          threadId,
          projectId: null,
          query: term,
          limit: 200,
          ...(isRefresh ? { fresh: true } : {}),
        })
        .then(
          (result) => {
            if (!active) return;
            settled = true;
            search.set(result);
          },
          (error: unknown) => {
            if (!active) return;
            settled = true;
            search.set({ paths: [], error: failure(error) });
          },
        );
    }, delayMs);
    cleanup(() => {
      active = false;
      clearTimeout(timer);
      if (!settled) lastRefreshKey = "";
    });
  });
  let list: ListRef | undefined;
  effect(() => {
    if (!visible()) return;
    if (query()) {
      locatedPath = null;
      return;
    }
    const targetPath = props.path;
    const data = pages();
    const visibleRows = rows();
    const missing = visibleRows.find((row) => row.kind === "pending" && !data.has(row.path));
    if (missing) {
      load(missing.path);
      return;
    }
    if (!targetPath || locatedPath === targetPath) return;
    const next = revealPage(targetPath, data, view());
    if (next !== null) {
      load(next);
      return;
    }
    const index = visibleRows.findIndex((r) => r.kind === "file" && r.path === targetPath);
    if (index >= 0) {
      const timer = setTimeout(() => {
        if (list && untracked(visible) && props.path === targetPath) {
          locatedPath = targetPath;
          list.scrollToIndex({ index, viewPosition: 0.4 });
        }
      }, 0);
      cleanup(() => clearTimeout(timer));
    }
  });
  return (
    <View class="flex-1 bg-background">
      <View class="mx-2 my-1.5 min-h-7 flex-row items-center gap-1.5 rounded-md bg-muted px-2">
        <Icon name="search" size={12} class="text-faint" />
        <Input
          accessibilityLabel={t("workbench.filterFiles")}
          placeholder={t("workbench.filterFilesPlaceholder")}
          value={view().filter}
          onChange={({ value }) =>
            update((v) => {
              const next = { ...v, filter: value.slice(0, 500) };
              return !next.filter.trim() && props.path ? revealFile(next, props.path) : next;
            })
          }
          class={`min-h-7 flex-1 ${uiText("xs")} text-foreground`}
        />
      </View>
      <If when={query() && rows().length === 0}>
        <If
          when={search()?.error}
          else={
            <Hint
              text={search() ? t("workbench.noMatchingFiles") : t("common.loading")}
              class="px-2 py-3 text-center"
            />
          }
        >
          {(error) => (
            <PressSurface accessibilityLabel={t("common.retry")} onPress={() => retry.set(retry() + 1)} class="p-2">
              <Text class="text-xs text-destructive">{describeFailure(error())}</Text>
            </PressSurface>
          )}
        </If>
      </If>
      <List
        ref={(r) => (list = r)}
        each={rows()}
        keyExtractor={(row) => row.kind + ":" + row.path}
        estimatedItemSize={tree().itemSize}
        style={{ flex: 1 }}
      >
        {(row) => (
          <View
            style={{ paddingVertical: tree().inset }}
            onContextMenu={(e) => {
              const item = row();
              if (item.kind !== "file" && item.kind !== "directory") return;
              const abs = workspaceAbsolutePath(orchestration().workspaces.get(workspaceId)?.path, item.path);
              void DesktopMenu.popup(
                [
                  {
                    label: t("message.copyPath"),
                    disabled: !abs,
                    onSelect: () => {
                      if (abs) copyTreePath(abs, false);
                    },
                  },
                  {
                    label: t("message.copyRelativePath"),
                    onSelect: () => copyTreePath(item.path, true),
                  },
                ],
                e.pagePosition,
              );
            }}
          >
            <PressSurface
              accessibilityLabel={row().label}
              tooltip={<TooltipText text={row().kind === "error" ? row().label : row().path} />}
              selected={row().kind === "file" && props.path === row().path}
              disabled={row().kind === "pending" || row().kind === "empty" || row().symlink}
              onPress={(event) => {
                const item = row();
                if (item.kind === "directory") update((v) => toggleDirectory(v, item.path));
                else if (item.kind === "file") {
                  // Commit the selection and any drawer dismissal before the keyed file view mounts.
                  batch(() => {
                    if (!openFile(threadId, item.path, event) || event.modifiers.alt) return;
                    updateWorkbench((s) => afterTreeSelection(s, props.placement, panel()));
                  });
                } else load(item.path);
              }}
              class={`mx-1 min-h-[${tree().minHeight}px] flex-row items-center rounded-md px-1`}
            >
              <View class="items-end justify-center" style={{ width: 14 + Math.min(row().depth, 10) * 12 }}>
                <If when={row().kind === "directory"}>
                  <Chevron open={view().expanded.has(row().path)} size={12} />
                </If>
              </View>
              <If when={row().kind === "file" || row().kind === "directory"}>
                <Icon
                  name={row().kind === "directory" ? "folder" : FILE_CATEGORY_META[fileCategory(row().path)].icon}
                  size={12}
                  class="text-muted-foreground"
                />
              </If>
              <Text
                class={`ml-1 min-w-0 flex-1 line-clamp-1 ${uiText(12)} ${row().kind === "error" ? "text-destructive" : "text-foreground"}`}
              >
                {row().label}
              </Text>
            </PressSurface>
          </View>
        )}
      </List>
      <If when={query() && search()?.truncated}>
        <Hint text={t("workbench.partialFilesShown")} class="px-2 py-1" />
      </If>
    </View>
  );
}

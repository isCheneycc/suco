import { randomUUID } from "crypto";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import type { WorktreeStatus } from "@suco/protocol/client";
import { Button, Icon, IconButton, Tag, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  deviceCache,
  onGitChanged,
  onOrchestrationEvent,
  orchestration,
  onOrchestrationReset,
} from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import {
  attemptDelivery,
  blockMessage,
  createWorktreeList,
  deliveryLabels,
  deliveryMessage,
  onlyUnmerged,
  removalReasons,
  worktreeActions,
  worktreeSummary,
  worktreeInputs,
  worktreeGitChanged,
  type WorktreeLoad,
} from "../../stores/worktrees.ts";
import { Section } from "../overview/parts.tsx";
import { access, failureMessage } from "./access.ts";
import { WorktreeDialog, type Confirmation, type Operation } from "./WorktreeDialog.tsx";

// A floating overview can disappear and reopen while its command is still running.
const pending = signal<ReadonlySet<string>>(new Set());
deviceCache.onClear(() => pending.set(new Set()));

export function WorktreeSection(props: { projectId: string; workspaceId: string; refreshGit: () => void }) {
  // The parent keys this panel by project. The projection tells us whether to show
  // loading/error states without flashing an empty section in ordinary projects.
  const projectId = props.projectId;
  const known = computed(() =>
    [...orchestration().workspaces.values()].some(
      (w) => w.projectId === projectId && w.kind === "worktree" && (w.managed || w.id === props.workspaceId),
    ),
  );
  const state = signal<WorktreeLoad>({ status: "loading" });
  const rows = () => {
    const load = state();
    return load.status === "ready" ? load.rows : [];
  };
  const notice = () => {
    const load = state();
    switch (load.status) {
      case "loading":
        return t("common.loading");
      case "forbidden":
        return load.error !== undefined && load.error !== null && load.error !== ""
          ? t("worktrees.forbiddenWithError", { error: describeFailure(load.error) })
          : t("worktrees.forbidden");
      case "failed":
        return describeFailure(load.error);
      case "ready":
        return load.rows.length ? null : t("worktrees.empty");
    }
  };
  const list = createWorktreeList(
    deviceCache,
    (value) => state.set(value),
    (id) => connection.request("worktree.list", { projectId: id }),
    (error) => ({
      status: error instanceof RequestError && error.code === "forbidden" ? "forbidden" : "failed",
      error,
    }),
  );
  const confirmation = signal<Confirmation | null>(null);
  const conflicts = signal<string[] | null>(null);
  const close = () => {
    confirmation.set(null);
    conflicts.set(null);
  };
  let disposed = false;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelRefresh = () => {
    cancelAnimationFrame(frame);
    frame = undefined;
    clearTimeout(timer);
    timer = undefined;
  };
  const refresh = () => {
    cancelRefresh();
    if (!disposed && known()) void list.load(projectId, access());
  };
  const schedule = () => {
    if (!known() || frame !== undefined) return;
    // A fixed coalescing window also makes progress during sustained activity.
    timer ??= setTimeout(() => {
      timer = undefined;
      if (!disposed && known()) void list.load(projectId, access(), true);
    }, 350);
  };
  const permission = computed(access);
  effect(() => {
    const grant = permission();
    const visible = known();
    untracked(() => {
      cancelRefresh();
      list.reset();
      if (!visible || grant === "forbidden" || grant === "read") close();
      if (!visible) return;
      if (grant === "forbidden" || grant === "unknown") return refresh();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(refresh);
      });
    });
  });
  let inputs = worktreeInputs(untracked(orchestration), projectId);
  const refreshIfChanged = () => {
    const next = worktreeInputs(untracked(orchestration), projectId);
    if (next === inputs) return;
    inputs = next;
    schedule();
  };
  const offReset = onOrchestrationReset(refreshIfChanged);
  const offEvents = onOrchestrationEvent((event) => {
    switch (event.type) {
      case "workspace.created":
      case "workspace.updated":
      case "workspace.removed":
      case "thread.deleted":
      case "thread.created":
      case "thread.sideOpened":
      case "thread.forked":
      case "turn.requested":
      case "turn.completed":
      case "task.created":
      case "task.changed":
        refreshIfChanged();
    }
  });
  const offGit = onGitChanged((top) => {
    if (known() && worktreeGitChanged(untracked(orchestration), projectId, top)) schedule();
  });
  const offClear = deviceCache.onClear(() => {
    cancelRefresh();
    close();
  });
  cleanup(() => {
    disposed = true;
    cancelRefresh();
    list.dispose();
    offEvents();
    offGit();
    offReset();
    offClear();
  });

  const actions = (row: WorktreeStatus) => worktreeActions(row, permission(), pending().has(row.workspace.id));
  const execute = async (workspaceId: string, op: Operation) => {
    const row = rows().find((r) => r.workspace.id === workspaceId);
    if (
      !row ||
      !actions(row)[op.kind] ||
      row.workspace.projectId !== projectId ||
      row.workspace.environmentId !== connection.environmentId ||
      disposed
    )
      return;
    if (op.kind === "remove" && op.allowUnmerged !== onlyUnmerged(row)) return;
    if (op.kind === "deliver" && op.removeAfter && !actions(row).removeAfter) return;
    const current = deviceCache.capture();
    const params = { workspaceId, commandId: randomUUID() };
    pending.set(new Set(pending()).add(workspaceId));
    try {
      if (op.kind === "deliver") {
        const dialog = confirmation();
        const result = await attemptDelivery(
          () =>
            connection.request("worktree.deliver", {
              ...params,
              strategy: op.strategy,
              removeAfter: op.removeAfter,
            }),
          (paths) => {
            if (current() && !disposed && dialog === confirmation()) conflicts.set(paths);
          },
        );
        if (!current()) return;
        if (result.status === "conflict") {
          if (disposed)
            showToast(deliveryMessage(result) + (result.conflicts ?? []).join(t("changes.listSeparator")), {
              tone: "error",
            });
          return;
        }
        const blocked = result.cleanupBlockedReasons?.map(blockMessage).join(" · ");
        showToast(deliveryMessage(result) + (blocked ? ` · ${blocked}` : ""));
      } else if (op.kind === "retain") {
        await connection.request("worktree.retain", params);
        if (!current()) return;
        showToast(t("worktrees.retainedToast"));
      } else {
        await connection.request("worktree.remove", {
          ...params,
          ...(op.allowUnmerged ? { allowUnmerged: true } : {}),
        });
        if (!current()) return;
        showToast(t("worktrees.removedToast"));
      }
      if (!disposed && op.kind !== "retain") close();
    } catch (error) {
      if (current()) showToast(failureMessage(error), { tone: "error" });
    } finally {
      if (current()) {
        const next = new Set(pending());
        next.delete(workspaceId);
        pending.set(next);
        if (!disposed) {
          refresh();
          if (op.kind !== "retain") props.refreshGit();
        }
      }
    }
  };
  return (
    <>
      <If when={known() || rows().length > 0}>
        <Section
          title={t("worktrees.sectionTitle")}
          action={
            <If when={state().status !== "forbidden"}>
              <IconButton
                size="sm"
                icon="refresh"
                label={state().status === "failed" ? t("common.retry") : t("worktrees.refresh")}
                tooltip
                disabled={state().status === "loading"}
                onPress={refresh}
              />
            </If>
          }
        >
          <If when={notice()}>
            {(text) => (
              <Text
                class={`${uiText("sm")} ${state().status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
              >
                {text()}
              </Text>
            )}
          </If>
          <Each of={rows()} key={(row) => row.workspace.id}>
            {(row) => (
              <View class="gap-1 py-1">
                <View class="min-h-6 flex-row items-center gap-2" tooltip={<TooltipText text={row().branch} />}>
                  <Icon name="branch" size={12} class="text-muted-foreground" />
                  <Text class={`min-w-0 flex-1 line-clamp-1 font-mono ${uiText("sm")} text-foreground`}>
                    {row().branch}
                  </Text>
                  <Tag
                    label={deliveryLabels[row().workspace.deliveryState]}
                    tone={row().workspace.deliveryState === "delivered" ? "success" : "neutral"}
                  />
                </View>
                <If when={worktreeSummary(row())}>
                  {(summary) => <Text class={`${uiText("xs")} text-muted-foreground`}>{summary()}</Text>}
                </If>
                <If when={removalReasons(row())}>
                  {(reason) => <Text class={`${uiText("xs")} text-warning`}>{reason()}</Text>}
                </If>
                <View class="flex-row flex-wrap items-center gap-1">
                  <Button
                    size="sm"
                    compact
                    label={t("worktrees.deliverAction")}
                    disabled={!actions(row()).deliver}
                    onPress={() => confirmation.set({ kind: "deliver", row: row() })}
                  />
                  <Button
                    size="sm"
                    compact
                    variant="ghost"
                    label={t("worktrees.retainAction")}
                    disabled={!actions(row()).retain}
                    onPress={() => void execute(row().workspace.id, { kind: "retain" })}
                  />
                  <Button
                    size="sm"
                    compact
                    variant="ghost-destructive"
                    label={t("worktrees.removeAction")}
                    disabled={!actions(row()).remove}
                    onPress={() => confirmation.set({ kind: "remove", row: row() })}
                  />
                </View>
              </View>
            )}
          </Each>
        </Section>
      </If>
      <If when={confirmation()}>
        {(confirm) => (
          <WorktreeDialog
            confirmation={confirm()}
            busy={pending().has(confirm().row.workspace.id)}
            row={rows().find((r) => r.workspace.id === confirm().row.workspace.id)}
            conflicts={conflicts()}
            close={close}
            submit={(op) => void execute(confirm().row.workspace.id, op)}
          />
        )}
      </If>
    </>
  );
}

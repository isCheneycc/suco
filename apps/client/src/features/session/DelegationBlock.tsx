// A delegation block: who works on what, its state, and the result once it is back. The top header band
// opens the child thread in the side panel, in place; a running task can be stopped from here.
import { contentVisible } from "../../platform/visibility.ts";
import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, DiffView } from "nsh/base";
import type { ModelSelection, RpcResult, Task } from "@suco/protocol/client";
import { codeFamily, codeStyle, uiText } from "../../platform/fonts.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  PressSurface,
  Button,
  Chevron,
  Icon,
  ProviderIcon,
  Tag,
  type TagTone,
  ThinkingOrb,
} from "../../components/index.ts";
import { conversations, prefetchConversation } from "../../stores/conversations.ts";
import { speedIconFor } from "./SpeedControl.tsx";
import {
  taskSelection,
  childWasMade,
  taskElapsedMs,
  taskErrorProvider,
  taskSummaryBinding,
} from "../../stores/delegations.ts";
import { formatTurnError } from "../../stores/errors.ts";
import { formatElapsed } from "../../stores/episodes.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { providerAccent, providerDisplayName } from "../../stores/providerMeta.ts";
import { fontSmoothingClass } from "../../stores/ui.ts";
import { openDelegation } from "../side/side.ts";
import { cancelTask } from "./actions.ts";
import { Markdown } from "./Message.tsx";
import { isDelegationExpanded, setToggled } from "./expanded.ts";
import { t, tp } from "../../platform/i18n.ts";

export const TASK_STATUS: Record<Task["status"], { readonly label: string; tone: TagTone }> = {
  pending_approval: {
    get label() {
      return t("delegationBlock.status.pending_approval");
    },
    tone: "warning",
  },
  running: {
    get label() {
      return t("delegationBlock.status.running");
    },
    tone: "neutral",
  },
  completed: {
    get label() {
      return t("delegationBlock.status.completed");
    },
    tone: "success",
  },
  failed: {
    get label() {
      return t("delegationBlock.status.failed");
    },
    tone: "danger",
  },
  interrupted: {
    get label() {
      return t("delegationBlock.status.interrupted");
    },
    tone: "neutral",
  },
  cancelled: {
    get label() {
      return t("delegationBlock.status.cancelled");
    },
    tone: "neutral",
  },
  denied: {
    get label() {
      return t("delegationBlock.status.denied");
    },
    tone: "neutral",
  },
};

/** A model's name as its provider lists it (remembered from an earlier start until the catalog comes; its id when
 * neither has it). */
export function modelLabelOf(selection: ModelSelection): string {
  return modelDisplayName(selection);
}

/** A model's name after its provider's. */
export function modelName(selection: ModelSelection): string {
  return `${providerDisplayName(selection.provider, providers())} ${modelLabelOf(selection)}`;
}

/** The task's model, after its provider. */
export function taskModelLabel(task: Task): string {
  return modelName(taskModel(task));
}

export const taskModel = (task: Task) => taskSelection(orchestration(), task);
export function TaskSpeed(props: { selection: ModelSelection }) {
  const selection = () => props.selection;
  const icon = () => speedIconFor(selection().speed ?? "");
  const label = () => {
    const { provider, model, speed } = selection();
    return (
      providers()
        ?.find((p) => p.provider === provider)
        ?.models?.find((m) => m.id === model)
        ?.speeds.find((tier) => tier.id === speed)?.label ?? speed
    );
  };
  return (
    <If when={selection().speed}>
      <If
        when={icon()}
        else={<Text class={`line-clamp-1 max-w-24 ${uiText("xs")} text-muted-foreground`}>{label()}</Text>}
      >
        {(name) => <Icon name={name()} size={12} class="shrink-0 text-primary" />}
      </If>
    </If>
  );
}

export function DelegationBlock(props: { task: Task; superseded?: boolean }) {
  const task = () => props.task;
  const showOutcome = () => props.superseded !== true;
  const selection = () => (showOutcome() ? taskModel(task()) : task().target);
  const binding = computed(() => taskSummaryBinding(orchestration(), task()));
  const active = () => showOutcome() && (task().status === "running" || task().status === "pending_approval");
  const childExists = () => orchestration().threads.has(task().childThreadId);
  // Open unless the user folds it so the result stays in view. Kept by task,
  // so it stays folded while the list recycles its row.
  const hasChanges = () => showOutcome() && task().projectId !== null && childExists();
  const folded = () => !isDelegationExpanded(task().id);
  const hasBody = () =>
    Boolean(
      (showOutcome() && (task().summary || task().writeScope || task().error)) ||
      (!childExists() && childWasMade(task())) ||
      hasChanges() ||
      active(),
    );
  const showBody = () => !folded() && hasBody();
  // Ticks while it actively runs, for the timer in the header.
  const now = signal(Date.now());
  const visible = contentVisible();
  effect(() => {
    if (!visible() || !showOutcome() || task().status !== "running" || task().startedAt === null) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });
  const time = computed(() => {
    if (!showOutcome()) return null;
    const ms = taskElapsedMs(task(), now());
    return ms === null ? null : formatElapsed(ms);
  });
  const hovered = signal(false);
  let lastChildId = untracked(() => task().childThreadId);
  effect(() => {
    const nextChildId = task().childThreadId;
    if (nextChildId === lastChildId) return;
    lastChildId = nextChildId;
    if (untracked(hovered)) hovered.set(false);
  });
  const hoverTarget = computed(() => (hovered() && childExists() ? task().childThreadId : null));
  effect(() => {
    const id = hoverTarget();
    if (!id) return;
    const timer = setTimeout(() => prefetchConversation(id), 75);
    cleanup(() => clearTimeout(timer));
  });
  const status = () => TASK_STATUS[task().status];
  // "提到侧边栏" is in the side panel's "⋯", the delegations Tab and the child's own top bar, not on the block.
  return (
    <View class="overflow-hidden rounded-xl corner-squircle border border-border">
      <View class="relative">
        <PressSurface
          accessibilityLabel={t("session.openChildSession", { title: task().title })}
          disabled={!childExists()}
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
          onPressDown={() => {
            if (childExists()) prefetchConversation(task().childThreadId);
          }}
          onPress={(event) => openDelegation(task(), event.modifiers.shift)}
          class={`w-full gap-1 pl-3.5 pr-[46px] pt-2.5 focus-visible:-outline-offset-2 ${
            showBody() ? "rounded-t-xl corner-squircle pb-2.5" : "rounded-xl corner-squircle pb-3"
          } ${
            childExists()
              ? "hover:bg-accent/60 active:bg-accent"
              : "cursor-default hover:bg-transparent active:bg-transparent"
          }`}
        >
          <View class="min-h-6 flex-row items-center gap-2">
            <ProviderIcon provider={selection().provider} size={16} />
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <Text
                class={`line-clamp-1 ${uiText("sm", 500)} ${providerAccent(selection().provider, providers()) === "primary" ? "text-primary" : "text-foreground"}`}
              >
                {modelLabelOf(selection())}
              </Text>
              <TaskSpeed selection={selection()} />
              <Text class={`line-clamp-1 ${uiText(13)} text-faint`}>
                {task().source === "user" ? t("delegations.sourceUser") : t("delegations.sourceAgent")}
              </Text>
            </View>
            {/* Its stable number in the task tree (the delegations Tab's `#N`), ahead of its state so the icon lines up
                with the title and the text under it; 0: from before numbers, deleted since. */}
            <If when={task().number > 0}>
              <Text class={`shrink-0 ${uiText(13)} tabular-nums text-faint`}>{`#${task().number}`}</Text>
            </If>
            <If when={showOutcome()}>
              <If
                when={task().status === "running"}
                else={
                  <If when={task().status === "completed"} else={<Tag tone={status().tone} label={status().label} />}>
                    <Icon name="check" size={16} class="text-success" />
                  </If>
                }
              >
                <ThinkingOrb size={16} />
              </If>
            </If>
            <If when={time()}>
              {(duration) => (
                <Text
                  class={`shrink-0 ${uiText(13)} tabular-nums ${task().status === "completed" ? "text-success" : "text-faint"}`}
                >
                  {duration()}
                </Text>
              )}
            </If>
          </View>
          <Text class={`line-clamp-2 ${uiText("sm", 500)} text-foreground`}>{task().title}</Text>
        </PressSurface>
        <If when={hasBody()}>
          <BaseButton
            accessibilityLabel={folded() ? t("delegationBlock.expandBlock") : t("delegationBlock.collapseBlock")}
            expanded={!folded()}
            onPress={() => setToggled(`delegation:${task().id}`, !folded())}
            class="group absolute right-3.5 top-2.5 h-6 w-6 items-center justify-center rounded-md corner-squircle hover:bg-accent"
          >
            <Chevron open={!folded()} size={12} tint="text-faint group-hover:text-foreground" />
          </BaseButton>
        </If>
      </View>
      <If when={showBody()}>
        <View class="gap-1.5 px-3.5 pb-3">
          <If when={showOutcome() ? task().summary : null}>
            {(summary) => (
              <View class="max-h-60 overflow-hidden">
                <Markdown
                  text={summary()}
                  threadId={binding().threadId}
                  turnId={binding().threadId ? (task().resultTurnId ?? undefined) : undefined}
                  previewThreadId={task().requesterThreadId}
                  recordedOnly={binding().recordedOnly}
                  assetWorkspaceId={binding().assetWorkspaceId}
                  workspacePath={binding().workspacePath}
                  folder={binding().folder}
                  resources={task().resources}
                  inCard
                />
              </View>
            )}
          </If>
          <If when={showOutcome() ? task().writeScope : null}>
            {(scope) => (
              <Text class={`line-clamp-2 ${uiText("xs")} text-faint`}>
                {t("delegationBlock.writeScope", { paths: scope().join(t("delegationBlock.scopeJoiner")) })}
              </Text>
            )}
          </If>
          <If when={showOutcome() ? task().error : null}>
            {(error) => {
              const tsk = task();
              const childLoad = conversations().get(tsk.childThreadId);
              const resultTurnProvider =
                tsk.resultTurnId && childLoad?.status === "ready"
                  ? childLoad.state.turns.get(tsk.resultTurnId)?.model.provider
                  : undefined;
              const childProvider = orchestration().threads.get(tsk.childThreadId)?.model.provider;
              const provider = taskErrorProvider(tsk, childProvider, resultTurnProvider);
              return (
                <Text class={`${uiText("sm")} text-destructive`}>{formatTurnError(error(), provider) ?? error()}</Text>
              );
            }}
          </If>
          <If when={!childExists() && childWasMade(task())}>
            <Text class={`${uiText("xs")} text-faint`}>{t("delegations.childDeleted")}</Text>
          </If>
          <If when={hasChanges() && task().writeScope}>
            <ScopeCheck task={task()} />
          </If>
          <If when={hasChanges() || active()}>
            <TaskChanges taskId={task().id} generation={task().generation} available={hasChanges()} active={active()} />
          </If>
        </View>
      </If>
    </View>
  );
}

/**
 * What a task with a write scope changed outside it, as the Host checked each of its turns once it ended,
 * gathered over the whole task. Nothing shows before the first check or when there is nothing.
 */
export function ScopeCheck(props: { task: Task }) {
  const check = () => props.task.scopeCheck;
  const outside = () => {
    const c = check();
    return c && c.paths.length > 0 ? c : null;
  };
  return (
    <>
      <If when={check()?.error}>
        {(error) => (
          <Text class={`${uiText("xs")} text-faint`}>{t("delegationBlock.scopeCheckError", { error: error() })}</Text>
        )}
      </If>
      <If when={outside()}>
        {(o) => (
          <View selectable>
            <Text class={`line-clamp-3 ${uiText("xs")} text-warning`}>
              {t("delegationBlock.outsideChanges", {
                count: o().paths.length,
                more: o().more ? "+" : "",
                paths: o().paths.join(t("delegationBlock.scopeJoiner")),
              })}
            </Text>
          </View>
        )}
      </If>
    </>
  );
}

type ChangesState =
  | { status: "closed" }
  | { status: "loading" }
  | { status: "failed"; error: unknown }
  | { status: "ready"; changes: RpcResult<"task.changes"> };

const note = (status: RpcResult<"task.changes">["status"]) =>
  status === "complete" ? "" : t(`delegationBlock.changesNote.${status}`);

/**
 * Confirmed patches for task turns only. An incomplete capture cannot prove an empty diff.
 */
function TaskChanges(props: { taskId: string; generation: number; available: boolean; active: boolean }) {
  const state = signal<ChangesState>({ status: "closed" });
  let request = 0;
  let lastTaskId = untracked(() => props.taskId);
  effect(() => {
    const nextTaskId = props.taskId;
    if (nextTaskId === lastTaskId) return;
    lastTaskId = nextTaskId;
    request++;
    if (untracked(state).status !== "closed") state.set({ status: "closed" });
  });
  cleanup(() => {
    request++;
  });
  const load = async () => {
    const mine = ++request;
    state.set({ status: "loading" });
    try {
      const changes = await connection.request("task.changes", { taskId: props.taskId });
      if (mine === request) state.set({ status: "ready", changes });
    } catch (error) {
      if (mine === request) state.set({ status: "failed", error });
    }
  };
  const open = () => state().status !== "closed";
  const failed = () => {
    const s = state();
    return s.status === "failed" ? s : null;
  };
  const ready = () => {
    const s = state();
    return s.status === "ready" ? s.changes : null;
  };
  return (
    <View class="gap-1.5 border-t border-border/70 pt-1.5">
      <View class="flex-row items-center justify-end gap-2">
        <If when={props.available}>
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <BaseButton
              accessibilityLabel={open() ? t("delegationBlock.collapseChanges") : t("delegationBlock.viewChanges")}
              expanded={open()}
              onPress={() => {
                if (open()) {
                  request++;
                  state.set({ status: "closed" });
                } else void load();
              }}
              class="group h-7 cursor-pointer flex-row items-center gap-1"
            >
              <Chevron open={open()} size={12} tint="text-faint group-hover:text-foreground" />
              <Text class={`${uiText(12)} text-muted-foreground group-hover:text-foreground`}>
                {t("delegationBlock.changes")}
              </Text>
            </BaseButton>
            <If when={state().status === "ready" || state().status === "failed"}>
              <BaseButton
                accessibilityLabel={t("delegationBlock.refreshChanges")}
                onPress={() => void load()}
                class="group h-7 w-6 cursor-pointer items-center justify-center"
              >
                <Icon name="refresh" size={12} class="text-faint group-hover:text-foreground" />
              </BaseButton>
            </If>
          </View>
        </If>
        <If when={props.active}>
          <Button
            label={t("delegationBlock.stopTask")}
            size="sm"
            variant="ghost-destructive"
            icon="stop"
            onPress={() => void cancelTask(props.taskId, props.generation)}
          />
        </If>
      </View>
      <If when={props.available}>
        <If when={state().status === "loading"}>
          <Text class={`${uiText("xs")} text-faint`}>{t("delegationBlock.loadingChanges")}</Text>
        </If>
        <If when={failed()}>
          {(f) => (
            <Text class={`${uiText("xs")} text-destructive`}>
              {t("delegationBlock.changesLoadFailed", { error: describeFailure(f().error) })}
            </Text>
          )}
        </If>
        <If when={ready()}>
          {(changes) => (
            <If
              when={changes().files > 0}
              else={
                <Text class={`${uiText("xs")} text-faint`}>
                  {note(changes().status) || t("delegationBlock.noChanges")}
                </Text>
              }
            >
              <View class="gap-1">
                <Text class={`${uiText("xs")} text-faint`}>
                  {note(changes().status) ? note(changes().status) + " · " : ""}
                  {changes().truncated
                    ? t("delegationBlock.filesTruncated", { count: changes().files })
                    : tp("delegationBlock.filesCount.one", "delegationBlock.filesCount.other", changes().files)}
                </Text>
                <DiffView
                  patch={changes().patch}
                  layout="unified"
                  fontFamily={codeFamily()}
                  // Code's size as picked; rows as the view's own are to its 13pt (20pt).
                  fontSize={codeStyle().size}
                  lineHeight={codeStyle().rowHeight}
                  // The weight goes on the view: its rows take their text's style from it.
                  class={`h-80 overflow-hidden border-t border-border/70 font-[${codeStyle().weight}] ${fontSmoothingClass()}`}
                />
              </View>
            </If>
          )}
        </If>
      </If>
    </View>
  );
}

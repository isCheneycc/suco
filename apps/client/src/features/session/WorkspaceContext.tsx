import { randomUUID } from "crypto";
import { lifecycle, cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Dialog, Input } from "nsh/base";
import type { RpcResult, Thread } from "@suco/protocol/client";
import {
  Button,
  Icon,
  IconButton,
  PanelRow,
  PopupPanel,
  RADIUS,
  SURFACE,
  TooltipText,
} from "../../components/index.ts";
import { ModalMark } from "../../platform/modals.ts";
import { activeHomeDraftId, registerHomeDraftRuntime } from "../../platform/homeDrafts.ts";
import { contentVisible } from "../../platform/visibility.ts";
import { uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deviceCache, orchestration, onGitChanged } from "../../stores/host.ts";
import { showToast } from "../../stores/toast.ts";
import { createWorktreeIntent, deliveryLabels, type WorktreeIntent } from "../../stores/worktrees.ts";
import { suggestedSlug, validSlug } from "../../stores/worktreeNaming.ts";
import { access, canCreate } from "../worktrees/access.ts";
import { homeProjectId } from "../projects/actions.ts";
import { ProjectPicker } from "../projects/ProjectPicker.tsx";
import { changesOf, loadChanges, readFailure, watchChanges, type ReadFailure } from "../changes/data.ts";
import { showTab } from "../../layouts/panels.ts";

type Branch = NonNullable<RpcResult<"git.branchInfo">>;
type Load = { status: "loading" } | ReadFailure | { status: "ready"; info: Branch | null };
const source = (info: Branch) => info.branch ?? t("overview.detachedAt", { head: info.head?.slice(0, 7) ?? "?" });

// Unsent Home drafts survive navigation between Home and sessions; each draft keeps its own worktree intent.
const homeIsolations = signal<ReadonlyMap<string, WorktreeIntent>>(new Map());
deviceCache.onClear(() => homeIsolations.set(new Map()));

export function homeIsolationOf(draftId: string): WorktreeIntent | null {
  return homeIsolations().get(draftId) ?? null;
}

export function setHomeIsolation(draftId: string, intent: WorktreeIntent | null): void {
  const current = untracked(homeIsolations);
  if (intent === null) {
    if (!current.has(draftId)) return;
    const next = new Map(current);
    next.delete(draftId);
    homeIsolations.set(next);
    return;
  }
  if (current.get(draftId) === intent) return;
  const next = new Map(current);
  next.set(draftId, intent);
  homeIsolations.set(next);
}

registerHomeDraftRuntime({
  detachIsolation: (draftId) => {
    const current = untracked(() => homeIsolationOf(draftId));
    setHomeIsolation(draftId, null);
    return current;
  },
  reattachIsolation: (draftId, snapshot) => {
    if (snapshot) setHomeIsolation(draftId, snapshot as WorktreeIntent);
  },
  clearIsolation: (draftId) => setHomeIsolation(draftId, null),
});

export function useComposerBranch(thread: () => Thread | null, busy: () => boolean) {
  const visible = contentVisible();
  const isHome = untracked(thread) === null;
  const draft = signal("");
  const open = signal(false);
  const naming = signal(false);
  const manual = signal(false);
  const name = signal("");
  const home = signal<Load>({ status: "loading" });
  const project = computed(() => {
    const currentThread = thread();
    return currentThread ? currentThread.projectId : homeProjectId(activeHomeDraftId());
  });
  const intent = () => (thread() ? null : homeIsolationOf(activeHomeDraftId()));
  const permission = computed(access);
  let revision = 0;
  const refresh = async (quiet = false) => {
    const id = project();
    if (!id) return;
    const currentThread = untracked(thread);
    if (currentThread) return loadChanges(currentThread.id, quiet);
    const seq = ++revision;
    if (permission() === "forbidden") return home.set({ status: "failed", forbidden: true, error: null });
    if (!quiet) home.set({ status: "loading" });
    if (permission() === "unknown") return;
    const current = deviceCache.capture();
    try {
      const info = await connection.request("git.branchInfo", { projectId: id });
      if (current() && seq === revision && project() === id) home.set({ status: "ready", info });
    } catch (error) {
      if (current() && seq === revision && project() === id) home.set(readFailure(error));
    }
  };
  effect(() => {
    void thread()?.id;
    const shown = visible();
    if (!shown || !isHome) {
      untracked(() => {
        open.set(false);
        naming.set(false);
      });
    }
  });
  if (!isHome) {
    watchChanges(() => {
      if (!visible()) return null;
      const currentThread = thread();
      return currentThread?.projectId ? currentThread : null;
    });
  } else {
    effect(() => {
      const currentDraftId = activeHomeDraftId();
      const id = project();
      untracked(() => {
        open.set(false);
        naming.set(false);
        const currentIntent = homeIsolationOf(currentDraftId);
        if (currentIntent && id !== currentIntent.projectId) {
          setHomeIsolation(currentDraftId, null);
          showToast(t("branchPicker.switched"));
        }
      });
    });
    effect(() => {
      project();
      permission();
      untracked(() => void refresh());
    });
    let active = lifecycle() === "active";
    effect(() => {
      const now = lifecycle() === "active";
      if (now && !active) untracked(() => void refresh(true));
      active = now;
    });
    cleanup(
      onGitChanged((top) => {
        const id = project();
        const p = id ? orchestration().projects.get(id) : null;
        if (p && orchestration().workspaces.get(p.defaultWorkspaceId)?.path === top) void refresh(true);
      }),
    );
  }
  cleanup(() => {
    revision++;
  });

  const load = (): Load => {
    const currentThread = thread();
    if (!currentThread) return home();
    const entry = changesOf(currentThread.id);
    if (!entry) return { status: "loading" };
    if (entry.status !== "ready") return entry;
    const g = entry.changes;
    return { status: "ready", info: g.state === "ready" ? { branch: g.branch, head: g.head, atRoot: true } : null };
  };
  const info = () => {
    const l = load();
    return l.status === "ready" ? l.info : null;
  };
  const enabled = () => !thread() && !busy() && !!project() && !!info()?.head && !!info()?.atRoot && canCreate();
  const locked = () => busy() || !!intent()?.locked();
  const select = (custom: string | null) => {
    const id = project(),
      git = info();
    if (!id || !git?.head || !enabled() || locked()) return false;
    setHomeIsolation(
      untracked(activeHomeDraftId),
      createWorktreeIntent(id, {
        custom,
        seed: intent()?.choice?.seed ?? randomUUID().slice(0, 8),
        head: git.head,
        source: git.branch,
      }),
    );
    return true;
  };
  const cancel = () => {
    if (!busy()) {
      setHomeIsolation(untracked(activeHomeDraftId), null);
      naming.set(false);
      open.set(false);
    }
  };
  const toggle = () => {
    if (thread() || busy()) return;
    if (intent()) cancel();
    else if (!select(null)) showToast(t("branchPicker.unavailable"), { tone: "error" });
  };
  const changeOpen = (next: boolean) => {
    if (next) {
      const chosen = intent()?.choice?.custom;
      manual.set(chosen != null);
      name.set(chosen ?? intent()?.preview(draft())?.slice(5) ?? "");
      if (!thread()) void refresh(true);
    }
    if (next && intent()) naming.set(true);
    open.set(next && !intent());
  };
  return {
    thread,
    draft,
    project,
    intent,
    open,
    naming,
    manual,
    name,
    refresh,
    changeOpen,
    select,
    cancel,
    toggle,
    load,
    info,
    enabled,
    locked,
    busy,
  };
}

type Control = ReturnType<typeof useComposerBranch>;

function Naming(props: { control: Control; intent: WorktreeIntent }) {
  const c = props.control;
  const auto = () => suggestedSlug(c.draft(), props.intent.choice!.seed);
  const valid = () => !c.manual() || validSlug(c.name());
  const close = () => c.naming.set(false);
  const save = () => {
    if (valid() && c.select(c.manual() ? c.name() : null)) close();
  };
  return (
    <>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel={t("branchPicker.new")}
        onOpenChange={({ open }) => {
          if (!open) close();
        }}
        backdropClass={SURFACE.backdrop}
        class={`w-[380px] gap-3 my-auto self-center ${SURFACE.dialog} p-5 ${uiFont()}`}
      >
        <View class="flex-row items-center gap-2">
          <Icon name="branch" size={16} class="text-primary" />
          <Text class={`${uiText("sm", 600)} text-foreground`}>{t("branchPicker.new")}</Text>
          <Text class={`line-clamp-1 flex-1 text-right ${uiText("xs")} text-muted-foreground`}>
            {t("branchPicker.base", {
              branch:
                !c.locked() && c.info()
                  ? source(c.info()!)
                  : source({ branch: props.intent.choice!.source, head: props.intent.choice!.head, atRoot: true }),
            })}
          </Text>
        </View>
        <If when={!c.locked()}>
          <View class={`${SURFACE.segmentTrack} gap-1`}>
            <Each of={[false, true]}>
              {(manual) => (
                <BaseButton
                  accessibilityLabel={manual() ? t("branchPicker.custom") : t("branchPicker.auto")}
                  selected={manual() === c.manual()}
                  class={`min-h-7 flex-1 items-center justify-center ${SURFACE.segmentItem} ${manual() === c.manual() ? "bg-control-active shadow-sm" : "hover:bg-accent"}`}
                  onPress={() => c.manual.set(manual())}
                >
                  <Text
                    class={`${uiText("xs", 500)} ${manual() === c.manual() ? "text-foreground" : "text-muted-foreground"}`}
                  >
                    {manual() ? t("branchPicker.custom") : t("branchPicker.auto")}
                  </Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
        <View class={`min-h-9 flex-row items-center ${RADIUS.md} border border-input bg-muted/40 px-2`}>
          <Text class={`font-mono ${uiText("xs")} text-muted-foreground`}>suco/</Text>
          <If
            when={c.manual() && !c.locked()}
            else={
              <Text class={`min-w-0 flex-1 font-mono ${uiText("xs")} text-foreground`}>
                {c.locked() ? props.intent.preview(c.draft())?.slice(5) : auto()}
              </Text>
            }
          >
            <Input
              accessibilityLabel={t("branchPicker.name")}
              class={`h-9 min-w-0 flex-1 font-mono ${uiText("sm")} text-foreground`}
              spellCheck={false}
              value={c.name()}
              onChange={({ value }) => c.name.set(value)}
              onSubmit={save}
            />
          </If>
        </View>
        <Text class={`${uiText("xs")} ${valid() ? "text-muted-foreground" : "text-destructive"}`}>
          {c.locked()
            ? t("branchPicker.uncertain")
            : !valid()
              ? t("branchPicker.invalid")
              : !c.enabled()
                ? t("branchPicker.unavailable")
                : c.manual()
                  ? t("branchPicker.manualHint")
                  : t("branchPicker.autoHint")}
        </Text>
        <View class="flex-row items-center justify-between">
          <Button variant="ghost" size="sm" disabled={c.busy()} label={t("branchPicker.cancel")} onPress={c.cancel} />
          <Button
            variant="primary"
            size="sm"
            disabled={!c.locked() && (!valid() || !c.enabled())}
            label={t("branchPicker.done")}
            onPress={() => (c.locked() ? close() : save())}
          />
        </View>
      </Dialog>
    </>
  );
}

export function WorkspaceContext(props: { control: Control }) {
  const c = props.control;
  const project = () => orchestration().projects.get(c.project() ?? "");
  const workspace = () => {
    const currentThread = c.thread();
    return currentThread ? orchestration().workspaces.get(currentThread.workspaceId) : null;
  };
  const managed = () => workspace()?.kind === "worktree";
  const label = () => {
    c.busy();
    const l = c.load();
    if (c.intent()) return t("branchPicker.pending") + " · " + c.intent()!.preview(c.draft())!;
    if (l.status === "loading") return t("common.loading");
    if (l.status === "failed") return l.forbidden ? t("branchPicker.noRead") : t("overview.gitUnavailable");
    return l.info ? source(l.info) : "";
  };
  const failure = () => {
    const l = c.load();
    return l.status === "failed" ? l : null;
  };
  const show = () => !!c.project() && (!!c.intent() || c.load().status !== "ready" || !!c.info());
  return (
    <View class="min-w-0 flex-1 flex-row items-center gap-1">
      <View class={`min-w-0 shrink-0 flex-row items-center ${show() ? "max-w-[55%]" : ""}`}>
        <If
          when={!c.thread()}
          else={
            <View
              class="min-w-0 max-w-40 shrink flex-row items-center gap-1 px-2"
              tooltip={<TooltipText text={workspace()?.path ?? t("common.noProject")} placement="top" />}
            >
              <Icon name="folder" size={12} class="shrink-0 text-muted-foreground" />
              <Text class={`min-w-0 shrink line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
                {project()?.name ?? t("common.noProject")}
              </Text>
            </View>
          }
        >
          <ProjectPicker placement="bottom" busy={c.busy()} />
        </If>
      </View>
      <If when={show()}>
        <View
          class={`min-w-0 shrink flex-row items-center ${RADIUS.lg} ${c.intent() || managed() ? "bg-primary/10" : ""}`}
        >
          <PopupPanel
            wide
            placement={c.thread() ? "top" : "bottom"}
            preferredHeight={130}
            label={label()}
            open={c.open()}
            onOpenChange={c.changeOpen}
            trigger={(bind) => (
              <View
                ref={(node) => bind(node)}
                class={`min-h-7 min-w-0 shrink flex-row items-center gap-1 ${RADIUS.lg} px-2 hover:bg-accent`}
              >
                <Icon
                  name="branch"
                  size={12}
                  class={`shrink-0 ${c.intent() || managed() ? "text-primary" : "text-muted-foreground"}`}
                />
                <Text
                  class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} ${c.intent() || managed() ? "text-primary" : "text-muted-foreground"}`}
                >
                  {label()}
                </Text>
                <Icon name="chevronDown" size={12} class="shrink-0 text-faint" />
              </View>
            )}
          >
            <View class="gap-1">
              <If when={failure()}>
                {(e) => (
                  <View class="gap-2 p-2">
                    <Text class={`${uiText("xs")} text-destructive`}>
                      {e().error ? describeFailure(e().error) : label()}
                    </Text>
                    <Button size="sm" label={t("common.retry")} onPress={() => void c.refresh()} />
                  </View>
                )}
              </If>
              <If when={!failure()}>
                <View class="gap-1 p-2">
                  <Text class={`${uiText("xs")} text-muted-foreground`}>
                    {managed() ? t("picker.isolatedWorktree") : t("branchPicker.current")}
                  </Text>
                  <Text class={`${uiText("sm", 500)} font-mono text-foreground`}>{label()}</Text>
                </View>
                <If when={!c.thread() && c.info()}>
                  <PanelRow
                    label={t("branchPicker.new")}
                    icon="plus"
                    disabled={!c.enabled()}
                    description={
                      !c.info()?.head
                        ? t("branchPicker.unborn")
                        : !c.info()?.atRoot
                          ? t("branchPicker.nested")
                          : !canCreate()
                            ? t("session.noCreateOrSendPermission")
                            : t("branchPicker.desc")
                    }
                    onSelect={() => {
                      if (c.select(null)) {
                        c.changeOpen(true);
                      }
                    }}
                  />
                </If>
                <If when={managed() && c.thread()?.origin !== "side"}>
                  <PanelRow
                    label={t("branchPicker.manage")}
                    description={deliveryLabels[workspace()!.deliveryState]}
                    onSelect={() => {
                      c.open.set(false);
                      showTab("overview");
                    }}
                  />
                </If>
              </If>
            </View>
          </PopupPanel>
          <If when={c.naming() ? c.intent() : null}>{(i) => <Naming control={c} intent={i()} />}</If>
          <If when={c.intent()}>
            <IconButton
              icon="close"
              size="sm"
              label={t("branchPicker.cancel")}
              disabled={c.busy()}
              onPress={c.cancel}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

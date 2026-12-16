// Docked precision confirmation cards (Scheme 1) rendered in ComposerDock Layer 4 for `tool_approval`,
// `plan_approval`, and `delegation_approval`, plus shared dock shell/action primitives and compact settled
// timeline cards (`SettledPlanCard`, `SettledDelegationApprovalCard`).
import { uiText } from "../../../platform/fonts.ts";
import { cleanup, effect, type JSX, keymap, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { RuntimeAnswer, RuntimeRequest, RuntimeRequestRecord } from "@suco/protocol";
import { Button, Icon, type IconName, ProviderIcon, TooltipText } from "../../../components/index.ts";
import { modalOpen } from "../../../platform/modals.ts";
import { orchestration, promptSessions } from "../../../stores/host.ts";
import { modelDisplayName } from "../../../stores/modelNames.ts";
import { type DockAction, questionBodyMaxHeight } from "../../../stores/promptDock.ts";
import { showToast } from "../../../stores/toast.ts";
import { respond } from "../actions.ts";
import { isToggled, setToggled } from "../expanded.ts";
import { markdownSummary } from "../fileLinks.ts";
import { cachedMarkdownDocument, Markdown } from "../Message.tsx";
import { ownsKeys, type Pane, paneFindOpen } from "../panes.ts";
import { PERMISSION_LABELS } from "../Pickers.tsx";
import { closedLabel, deliveryTone } from "../requests.ts";
import { t } from "../../../platform/i18n.ts";

type ToolApprovalRequest = Extract<RuntimeRequest, { kind: "tool_approval" }>;
type PlanApprovalRequest = Extract<RuntimeRequest, { kind: "plan_approval" }>;
type DelegationApprovalRequest = Extract<RuntimeRequest, { kind: "delegation_approval" }>;

export interface ApprovalDockProps<R extends RuntimeRequest> {
  record: RuntimeRequestRecord;
  request: R;
  pane: Pane;
  hasOtherDockLayers: boolean;
}

interface DockLayout {
  compact: () => boolean;
}

function dockKeysActive(pane: Pane) {
  return ownsKeys(pane) && !modalOpen() && !paneFindOpen(pane);
}

/** Shared docked confirmation card shell (Scheme 1), aligned with `QuestionDock`. */
export function PromptDockShell(props: {
  icon: IconName;
  tone: "warning" | "link";
  title: string;
  meta?: string | null;
  pane: Pane;
  hasOtherDockLayers: boolean;
  footerLeft: (layout: DockLayout) => JSX.Element;
  footerRight: (layout: DockLayout) => JSX.Element;
  children: JSX.Element;
}) {
  const bodyMaxHeight = () => questionBodyMaxHeight(props.pane, windowSize().height, props.hasOtherDockLayers);
  const width = signal(0);
  const layout = { compact: () => width() < 224 };

  return (
    <>
      <View class="min-h-9 flex-row items-center gap-1.5 px-3 pt-2.5 pb-1">
        <Icon name={props.icon} size={16} class={props.tone === "link" ? "text-link" : "text-warning"} />
        <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(13, 500)} text-foreground`}>{props.title}</Text>
        <If when={props.meta}>
          {(meta) => (
            <View class="max-w-[40%]" tooltip={<TooltipText text={meta()} />}>
              <Text class={`line-clamp-1 ${uiText(11.5)} text-muted-foreground`}>{meta()}</Text>
            </View>
          )}
        </If>
      </View>

      <Scroll style={{ maxHeight: bodyMaxHeight() }} contentClass="px-3 py-2.5 gap-2">
        {props.children}
      </Scroll>

      <View
        class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border/70 pl-3 pr-2.5 py-2.5"
        onLayout={({ bounds }) => width.set(bounds.size.width)}
      >
        {/* Align the first label with the header and body, retaining the button's full hit area. */}
        <View class={`shrink-0 flex-row items-center gap-1 ${layout.compact() ? "-ml-1.5" : "-ml-2.5"}`}>
          {props.footerLeft(layout)}
        </View>
        <View class="min-w-0 flex-1 flex-row flex-wrap justify-end items-center gap-1.5">
          {props.footerRight(layout)}
        </View>
      </View>
    </>
  );
}

/** Compact 28pt action button matching Scheme 1 footer proportions. */
export function DockActionButton(props: {
  label: string;
  variant: "primary" | "secondary" | "ghost-danger";
  layout?: DockLayout;
  shortcut?: "Esc" | "Enter";
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      size="sm"
      compact={props.layout?.compact()}
      label={props.label}
      variant={
        props.variant === "primary" ? "primary" : props.variant === "ghost-danger" ? "ghost-destructive" : "ghost"
      }
      tooltip={
        props.shortcut ? (
          <TooltipText text={t("dock.shortcutTooltip", { label: props.label, shortcut: props.shortcut })} />
        ) : undefined
      }
      disabled={props.disabled}
      busy={props.busy}
      onPress={props.onPress}
    />
  );
}

/** Safe non-editing `Enter` / `Esc` bindings for dock cards (never intercepts editor or modal/find input). */
export function bindDockKeys(opts: {
  pane: () => Pane;
  busy: () => boolean;
  onEnter: () => void;
  onEscape: () => void;
}): void {
  effect(() => {
    const pane = opts.pane();
    const active = dockKeysActive(pane) && !opts.busy();
    if (!active) return;
    cleanup(
      keymap.bind(
        {
          enter: () => {
            if (dockKeysActive(pane) && !untracked(opts.busy)) opts.onEnter();
          },
          escape: () => {
            if (dockKeysActive(pane) && !untracked(opts.busy)) opts.onEscape();
          },
        },
        { when: "notEditing" },
      ),
    );
  });
}

/** Single-line or multi-line display text for a tool approval (also reused by settled `RequestCard` lines). */
export function toolDisplayText(request: ToolApprovalRequest): string {
  const tool = request.tool;
  switch (tool.kind) {
    case "command":
      return tool.command;
    case "file_change":
      return tool.changes.map((c) => c.path).join("\n");
    case "mcp":
      return `${tool.server}.${tool.tool}`;
    case "web_search":
      return tool.query;
    case "other":
      return tool.name;
  }
}

function threadProjectName(threadId: string): string | null {
  const state = orchestration();
  const projectId = state.threads.get(threadId)?.projectId ?? null;
  if (projectId === null) return null;
  return state.projects.get(projectId)?.name ?? null;
}

function toolApprovalIcon(tool: ToolApprovalRequest["tool"]): IconName {
  switch (tool.kind) {
    case "command":
      return "terminal";
    case "file_change":
      return "edit";
    case "web_search":
      return "globe";
    case "mcp":
    case "other":
      return "tool";
  }
}

function toolApprovalTitle(tool: ToolApprovalRequest["tool"]): string {
  switch (tool.kind) {
    case "command":
      return t("dock.toolApproval.command");
    case "file_change":
      return tool.changes.length > 1
        ? t("dock.toolApproval.fileChangeMany", { count: tool.changes.length })
        : t("dock.toolApproval.fileChangeOne");
    case "mcp":
      return t("dock.toolApproval.mcp");
    case "web_search":
      return t("dock.toolApproval.webSearch");
    case "other":
      return t("dock.toolApproval.other");
  }
}

const FILE_CHANGE_MARK: Record<"add" | "modify" | "delete" | "rename", { glyph: string; tone: string } | null> = {
  add: { glyph: "+", tone: "text-success" },
  modify: null,
  delete: { glyph: "−", tone: "text-destructive" },
  rename: { glyph: "→", tone: "text-warning" },
};

/** Shared by every representation of a request. Only the original thread receives the response. */
export function dockResponder(record: RuntimeRequestRecord) {
  const session = promptSessions.get(record.id);
  const send = (action: DockAction, value: RuntimeAnswer) => {
    const pending = untracked(orchestration).pendingRequests.get(record.threadId);
    if (
      !pending?.some(
        (r) =>
          r.id === record.id &&
          r.pendingVersion === record.pendingVersion &&
          r.runtimeInstanceId === record.runtimeInstanceId &&
          r.status === "pending",
      )
    )
      return Promise.resolve(false);
    return session.submit(action, () => respond(record, value));
  };
  return { session, busy: session.busy, pendingAction: session.pendingAction, send };
}

export function ToolApprovalDock(props: ApprovalDockProps<ToolApprovalRequest>) {
  const { busy, pendingAction, send } = dockResponder(props.record);
  const approveOnce = () => void send("once", { kind: "approve", scope: "once" });
  const approveSession = () => void send("session", { kind: "approve", scope: "session" });
  const deny = () => void send("deny", { kind: "deny", message: null });

  bindDockKeys({
    pane: () => props.pane,
    busy,
    onEnter: approveOnce,
    onEscape: deny,
  });

  const tool = () => props.request.tool;
  const meta = () => {
    const current = tool();
    return current.kind === "mcp" ? current.server : threadProjectName(props.record.threadId);
  };
  const fileChanges = () => {
    const current = tool();
    return current.kind === "file_change" ? current.changes.map((c, idx) => ({ ...c, key: `${idx}:${c.path}` })) : null;
  };

  return (
    <PromptDockShell
      icon={toolApprovalIcon(tool())}
      tone="warning"
      title={toolApprovalTitle(tool())}
      meta={meta()}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      footerLeft={(layout) => (
        <DockActionButton
          layout={layout}
          label={t("dock.deny")}
          variant="ghost-danger"
          shortcut="Esc"
          disabled={busy()}
          busy={pendingAction() === "deny"}
          onPress={deny}
        />
      )}
      footerRight={(layout) => (
        <>
          <If when={props.request.allowForSession}>
            <DockActionButton
              layout={layout}
              label={t("dock.allowForSession")}
              variant="secondary"
              disabled={busy()}
              busy={pendingAction() === "session"}
              onPress={approveSession}
            />
          </If>
          <DockActionButton
            layout={layout}
            label={t("dock.allow")}
            variant="primary"
            shortcut="Enter"
            disabled={busy()}
            busy={pendingAction() === "once"}
            onPress={approveOnce}
          />
        </>
      )}
    >
      <View class="flex-row items-start gap-2">
        <If when={tool().kind === "command"}>
          <Text class="shrink-0 font-mono text-[12.5px] leading-[18px] text-muted-foreground">$</Text>
        </If>
        <If when={tool().kind === "file_change"}>
          <View class="mt-[3px] shrink-0">
            <Icon name="edit" size={12} class="text-warning/85" />
          </View>
        </If>
        <If
          when={fileChanges()}
          else={
            <View selectable class="min-w-0 flex-1">
              <Text class="font-mono text-[12.5px] leading-[18px] text-foreground">
                {toolDisplayText(props.request)}
              </Text>
            </View>
          }
        >
          {(changes) => (
            <View selectable class="min-w-0 flex-1 gap-0.5">
              <Each of={changes()} key={(c) => c.key}>
                {(change) => {
                  const mark = () => FILE_CHANGE_MARK[change().change];
                  return (
                    <View class="flex-row items-start gap-1.5">
                      <If when={mark()}>
                        {(m) => (
                          <Text class={`shrink-0 font-mono text-[12.5px] font-semibold leading-[18px] ${m().tone}`}>
                            {m().glyph}
                          </Text>
                        )}
                      </If>
                      <Text class="min-w-0 flex-1 font-mono text-[12.5px] leading-[18px] text-foreground">
                        {change().path}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          )}
        </If>
      </View>
      <If when={props.request.reason}>
        {(reason) => <Text class={`px-0.5 ${uiText("xs", 400, 17)} text-muted-foreground`}>{reason()}</Text>}
      </If>
    </PromptDockShell>
  );
}

export function PlanApprovalDock(props: ApprovalDockProps<PlanApprovalRequest>) {
  const { busy, pendingAction, send } = dockResponder(props.record);
  const approve = () => void send("once", { kind: "approve", scope: "once" });
  const revise = () => {
    void send("deny", { kind: "deny", message: null }).then((ok) => {
      if (ok) showToast(t("dock.planReviseToast"));
    });
  };

  bindDockKeys({
    pane: () => props.pane,
    busy,
    onEnter: approve,
    onEscape: revise,
  });

  return (
    <PromptDockShell
      icon="list"
      tone="warning"
      title={t("dock.confirmPlanTitle")}
      meta={threadProjectName(props.record.threadId)}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      footerLeft={(layout) => (
        <DockActionButton
          layout={layout}
          label={t("dock.revisePlan")}
          variant="secondary"
          shortcut="Esc"
          disabled={busy()}
          busy={pendingAction() === "deny"}
          onPress={revise}
        />
      )}
      footerRight={(layout) => (
        <DockActionButton
          layout={layout}
          label={t("dock.executePlan")}
          variant="primary"
          shortcut="Enter"
          disabled={busy()}
          busy={pendingAction() === "once"}
          onPress={approve}
        />
      )}
    >
      <Markdown inCard text={props.request.plan} threadId={props.record.threadId} owner={props.record.id} />
    </PromptDockShell>
  );
}

function ExpandableTaskWell(props: { id: string; text: string; clampLines?: number; disabled?: boolean }) {
  const full = () => isToggled(`request:${props.id}`);
  const limit = () => props.clampLines ?? 4;
  const long = () => props.text.split("\n").length > limit() || props.text.length > 280;
  return (
    <View class="gap-1.5">
      <View selectable>
        <Text class={`${uiText(12.5, 400, 18)} text-foreground ${long() && !full() ? "line-clamp-4" : ""}`}>
          {props.text}
        </Text>
      </View>
      <If when={long()}>
        <BaseButton
          disabled={props.disabled}
          accessibilityLabel={full() ? t("dock.collapseTaskText") : t("dock.expandTaskText")}
          onPress={() => setToggled(`request:${props.id}`, !full())}
          class="self-start rounded-md px-1.5 py-0.5 hover:bg-accent"
        >
          <Text class={`${uiText("xs")} text-muted-foreground`}>
            {full() ? t("overview.collapse") : t("dock.expandFull")}
          </Text>
        </BaseButton>
      </If>
    </View>
  );
}

export function DelegationApprovalDock(props: ApprovalDockProps<DelegationApprovalRequest>) {
  const { busy, pendingAction, send } = dockResponder(props.record);
  const approve = () => void send("once", { kind: "approve", scope: "once" });
  const deny = () => void send("deny", { kind: "deny", message: null });

  bindDockKeys({
    pane: () => props.pane,
    busy,
    onEnter: approve,
    onEscape: deny,
  });

  const meta = () => {
    const pid = props.request.projectId;
    return pid === null ? null : (orchestration().projects.get(pid)?.name ?? null);
  };

  return (
    <PromptDockShell
      icon="shield"
      tone="warning"
      title={props.request.followup ? t("dock.delegationFollowupTitle") : t("dock.delegationTitle")}
      meta={meta()}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      footerLeft={(layout) => (
        <DockActionButton
          layout={layout}
          label={t("dock.deny")}
          variant="ghost-danger"
          shortcut="Esc"
          disabled={busy()}
          busy={pendingAction() === "deny"}
          onPress={deny}
        />
      )}
      footerRight={(layout) => (
        <DockActionButton
          layout={layout}
          label={t("dock.allow")}
          variant="primary"
          shortcut="Enter"
          disabled={busy()}
          busy={pendingAction() === "once"}
          onPress={approve}
        />
      )}
    >
      <View class="gap-1.5">
        <View class="flex-row items-center gap-1.5">
          <ProviderIcon provider={props.request.target.provider} size={14} />
          <Text class={`shrink-0 ${uiText(12.5, 500)} text-foreground`}>{modelDisplayName(props.request.target)}</Text>
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(12.5)} text-muted-foreground`}>{props.request.title}</Text>
        </View>
        <PermissionLine request={props.request} />
      </View>
      <ExpandableTaskWell disabled={busy()} id={props.record.id} text={props.request.task} />
    </PromptDockShell>
  );
}

function PermissionLine(props: { request: DelegationApprovalRequest }) {
  return (
    <View class="flex-row items-center gap-1">
      <Text class={`${uiText(11.5)} text-muted-foreground`}>
        {t("dock.permissionFrom", { mode: PERMISSION_LABELS[props.request.requesterMode] })}
      </Text>
      <Text class={`${uiText(11.5)} text-faint`}>→</Text>
      <Text class={`${uiText(11.5, 500)} text-warning`}>{PERMISSION_LABELS[props.request.permissionMode]}</Text>
    </View>
  );
}

export function SettledStatus(props: { record: RuntimeRequestRecord }) {
  return <Text class={`shrink-0 ${uiText("xs")} ${deliveryTone(props.record)}`}>{closedLabel(props.record)}</Text>;
}

/** Compact settled history card for a resolved `plan_approval` in the message timeline. */
export function SettledPlanCard(props: { record: RuntimeRequestRecord }) {
  const req = () => (props.record.request.kind === "plan_approval" ? props.record.request : null);
  const full = () => isToggled(`request:${props.record.id}`);
  return (
    <If when={req()}>
      {(r) => {
        const long = () => r().plan.split("\n").length > 6 || r().plan.length > 320;
        return (
          <View class="gap-2 rounded-xl border border-border/80 bg-card/90 px-3.5 py-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <Icon name="list" size={12} class="text-muted-foreground" />
                <Text class={`${uiText(13, 500)} text-foreground`}>{t("dock.executionPlan")}</Text>
              </View>
              <SettledStatus record={props.record} />
            </View>
            <If
              when={long() && !full()}
              else={<Markdown inCard text={r().plan} threadId={props.record.threadId} owner={props.record.id} />}
            >
              <View selectable>
                <Text class={`line-clamp-4 ${uiText(12.5, 400, 18)} text-muted-foreground`}>
                  {markdownSummary(cachedMarkdownDocument(r().plan, false))}
                </Text>
              </View>
            </If>
            <If when={long()}>
              <BaseButton
                accessibilityLabel={full() ? t("dock.collapsePlanText") : t("dock.expandPlanText")}
                onPress={() => setToggled(`request:${props.record.id}`, !full())}
                class="self-start py-0.5 hover:opacity-75"
              >
                <Text class={`${uiText("xs")} text-muted-foreground`}>
                  {full() ? t("overview.collapse") : t("dock.expandFull")}
                </Text>
              </BaseButton>
            </If>
          </View>
        );
      }}
    </If>
  );
}

/** Compact settled history card for a resolved `delegation_approval` in the message timeline. */
export function SettledDelegationApprovalCard(props: { record: RuntimeRequestRecord }) {
  const req = () => (props.record.request.kind === "delegation_approval" ? props.record.request : null);
  return (
    <If when={req()}>
      {(r) => (
        <View class="gap-1.5 rounded-xl border border-border/80 bg-card/90 px-3.5 py-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Icon name="shield" size={12} class="shrink-0 text-muted-foreground" />
              <Text class={`line-clamp-1 ${uiText(13, 500)} text-foreground`}>
                {r().followup ? t("dock.delegationFollowupTitle") : t("dock.delegationTitle")}
              </Text>
            </View>
            <SettledStatus record={props.record} />
          </View>
          <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <View class="flex-row items-center gap-1">
              <ProviderIcon provider={r().target.provider} size={13} />
              <Text class={`${uiText("xs", 500)} text-foreground`}>{modelDisplayName(r().target)}</Text>
            </View>
            <Text class={`line-clamp-1 min-w-0 ${uiText("xs")} text-muted-foreground`}>{r().title}</Text>
          </View>
          <PermissionLine request={r()} />
          <ExpandableTaskWell id={props.record.id} text={r().task} />
        </View>
      )}
    </If>
  );
}

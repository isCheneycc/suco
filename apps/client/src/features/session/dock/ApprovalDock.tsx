// Docked precision confirmation cards (Scheme 1) rendered in ComposerDock Layer 4 for `tool_approval`,
// `plan_approval`, and `delegation_approval`, plus shared dock shell/action primitives and compact settled
// timeline cards (`SettledPlanCard`, `SettledDelegationApprovalCard`).
import { codeFont, uiText } from "../../../platform/fonts.ts";
import { cleanup, effect, type JSX, keymap, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { RuntimeAnswer, RuntimeRequest, RuntimeRequestRecord, Task } from "@suco/protocol/client";
import {
  Button,
  Icon,
  IconButton,
  type IconName,
  PressSurface,
  ProviderIcon,
  RADIUS,
  SURFACE,
  TooltipText,
} from "../../../components/index.ts";
import { modalOpen } from "../../../platform/modals.ts";
import { prefetchConversation } from "../../../stores/conversations.ts";
import { orchestration, promptSessions } from "../../../stores/host.ts";
import { modelDisplayName } from "../../../stores/modelNames.ts";
import {
  delegationApprovalTitle,
  type DockAction,
  type PromptCollapsedSummary,
  promptCollapsedSummary,
  questionBodyMaxHeight,
} from "../../../stores/promptDock.ts";
import { showToast } from "../../../stores/toast.ts";
import { openDelegation } from "../../side/side.ts";
import { respond } from "../actions.ts";
import { isToggled, setToggled } from "../expanded.ts";
import { markdownSummary } from "../../../stores/fileLinks.ts";
import { cachedMarkdownDocument, Markdown } from "../../markdown/index.ts";
import { ownsKeys, type Pane, paneFindOpen } from "../panes.ts";
import { PERMISSION_LABELS } from "../Pickers.tsx";
import { closedLabel, deliveryTone } from "../requests.ts";
import type { PromptQueueNav } from "./promptRegistry.tsx";
import { t } from "../../../platform/i18n.ts";

type ToolApprovalRequest = Extract<RuntimeRequest, { kind: "tool_approval" }>;
type PlanApprovalRequest = Extract<RuntimeRequest, { kind: "plan_approval" }>;
type DelegationApprovalRequest = Extract<RuntimeRequest, { kind: "delegation_approval" }>;

export interface ApprovalDockProps<R extends RuntimeRequest> {
  record: RuntimeRequestRecord;
  request: R;
  pane: Pane;
  hasOtherDockLayers: boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
}

interface DockLayout {
  compact: () => boolean;
}

function dockKeysActive(pane: Pane) {
  return ownsKeys(pane) && !modalOpen() && !paneFindOpen(pane);
}

const COLLAPSED_TONE = {
  primary: { dot: "bg-primary", pill: "bg-primary/15", text: "text-primary" },
  warning: { dot: "bg-warning", pill: "bg-warning/15", text: "text-warning" },
  link: { dot: "bg-link", pill: "bg-link/15", text: "text-link" },
} as const;

/** Delegated-task provenance link rendered at the top of an expanded Layer 4 dock card. */
export function PromptSourceBanner(props: { task: Task; busy: boolean }) {
  const label = () =>
    props.task.number > 0
      ? t("dock.fromTaskNumber", { number: props.task.number, title: props.task.title })
      : t("dock.fromDelegation", { title: props.task.title });
  return (
    <PressSurface
      accessibilityLabel={label()}
      tooltip={<TooltipText text={label()} />}
      onPressDown={() => {
        if (orchestration().threads.has(props.task.childThreadId)) prefetchConversation(props.task.childThreadId);
      }}
      onPress={(event) => openDelegation(props.task, event.modifiers.shift)}
      disabled={props.busy}
      class="group min-w-0 flex-row items-center gap-1.5 px-3 pt-2 cursor-pointer"
    >
      <ProviderIcon provider={props.task.target.provider} size={14} />
      <Text class={`line-clamp-1 min-w-0 shrink ${uiText(12)} text-muted-foreground group-hover:text-foreground`}>
        {label()}
      </Text>
    </PressSurface>
  );
}

/** Inline queue switcher (`1/2 < >`) and temporary collapse trigger shared across all Layer 4 headers. */
export function PromptHeaderControls(props: { queueNav?: PromptQueueNav; busy: boolean; onCollapse: () => void }) {
  return (
    <View class="shrink-0 flex-row items-center gap-0.5">
      <If when={props.queueNav && props.queueNav.total() > 1}>
        <View class="flex-row items-center gap-0.5 pr-1">
          <Text class={`${uiText(11.5)} tabular-nums text-muted-foreground`}>
            {`${props.queueNav!.current()}/${props.queueNav!.total()}`}
          </Text>
          <IconButton
            icon="chevronLeft"
            label={t("dock.previousPending")}
            size="2xs"
            iconSize={12}
            disabled={props.queueNav!.disabled()}
            onPress={props.queueNav!.onPrev}
          />
          <IconButton
            icon="chevronRight"
            label={t("dock.nextPending")}
            size="2xs"
            iconSize={12}
            disabled={props.queueNav!.disabled()}
            onPress={props.queueNav!.onNext}
          />
          <View class="ml-0.5 h-3.5 w-px bg-border/70" />
        </View>
      </If>
      <IconButton
        icon="chevronDown"
        label={t("dock.collapsePrompt")}
        size="xs"
        iconSize={12}
        tooltip
        tooltipPlacement="top"
        tooltipAlign="end"
        disabled={props.busy}
        onPress={props.onCollapse}
      />
    </View>
  );
}

/** High-visibility attached top cap shown when the user temporarily collapses a Layer 4 dock card. */
export function CollapsedPromptBar(props: {
  record?: RuntimeRequestRecord;
  summary?: PromptCollapsedSummary;
  questionStepIndex?: number;
  extraMeta?: string | null;
  source?: () => Task | undefined;
  queueNav?: PromptQueueNav;
  busy: boolean;
  onExpand: () => void;
}) {
  const summary = () => props.summary ?? promptCollapsedSummary(props.record!, props.questionStepIndex ?? 0);
  const tone = () => COLLAPSED_TONE[summary().tone];
  const queueText = () =>
    props.queueNav && props.queueNav.total() > 1 ? `${props.queueNav.current()}/${props.queueNav.total()}` : null;
  const a11yLabel = () =>
    [summary().badge, summary().title, props.extraMeta, queueText(), t("dock.expandPrompt")]
      .filter(Boolean)
      .join(t("checklist.listJoiner"));
  return (
    <BaseButton
      accessibilityLabel={a11yLabel()}
      expanded={false}
      disabled={props.busy}
      onPress={props.onExpand}
      class="group min-h-9 w-full flex-row items-center gap-2 bg-card px-3 hover:bg-accent/60 disabled:opacity-60"
    >
      <View class={`size-[7px] shrink-0 rounded-full ${tone().dot}`} />
      <View class={`shrink-0 rounded-full px-1.5 py-[1px] ${tone().pill}`}>
        <Text class={`${uiText(11, 500)} ${tone().text}`}>{summary().badge}</Text>
      </View>
      <If when={props.source?.()}>{(task) => <ProviderIcon provider={task().target.provider} size={13} />}</If>
      <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(12.5, 500)} text-foreground`}>{summary().title}</Text>
      <If when={props.extraMeta}>
        {(meta) => <Text class={`shrink-0 ${uiText(11.5)} tabular-nums text-faint`}>{meta()}</Text>}
      </If>
      <If when={queueText()}>
        {(counter) => <Text class={`shrink-0 ${uiText(11.5)} tabular-nums text-muted-foreground`}>{counter()}</Text>}
      </If>
      <View class="shrink-0" style={{ transform: [{ rotate: "180deg" }] }}>
        <Icon name="chevronDown" size={12} class="text-muted-foreground group-hover:text-foreground" />
      </View>
    </BaseButton>
  );
}

/** Shared docked confirmation card shell inside the unified attached drawer, aligned with `QuestionDock`. */
export function PromptDockShell(props: {
  record: RuntimeRequestRecord;
  icon: IconName;
  tone: "warning" | "link";
  title: string;
  meta?: string | null;
  pane: Pane;
  hasOtherDockLayers: boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
  busy: boolean;
  footerLeft: (layout: DockLayout) => JSX.Element;
  footerRight: (layout: DockLayout) => JSX.Element;
  children: JSX.Element;
}) {
  const bodyMaxHeight = () => questionBodyMaxHeight(props.pane, windowSize().height, props.hasOtherDockLayers);
  const width = signal(0);
  const layout = { compact: () => width() < 224 };

  return (
    <If
      when={!props.collapsed()}
      else={
        <CollapsedPromptBar
          record={props.record}
          source={props.source}
          queueNav={props.queueNav}
          busy={props.busy}
          onExpand={props.onToggleCollapse}
        />
      }
    >
      <If when={props.source?.()}>{(task) => <PromptSourceBanner task={task()} busy={props.busy} />}</If>
      <View class="min-h-9 flex-row items-center gap-1.5 border-b border-border/70 pl-3 pr-2 py-1.5">
        <Icon name={props.icon} size={16} class={props.tone === "link" ? "text-link" : "text-warning"} />
        <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText(13, 500)} text-foreground`}>{props.title}</Text>
        <If when={props.meta}>
          {(meta) => (
            <View class="max-w-[36%]" tooltip={<TooltipText text={meta()} />}>
              <Text class={`line-clamp-1 ${uiText(11.5)} text-muted-foreground`}>{meta()}</Text>
            </View>
          )}
        </If>
        <PromptHeaderControls queueNav={props.queueNav} busy={props.busy} onCollapse={props.onToggleCollapse} />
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
    </If>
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

/** Safe non-editing `Enter` / `Esc` bindings for dock cards (never fires while collapsed, editing, or in modal/find). */
export function bindDockKeys(opts: {
  pane: () => Pane;
  busy: () => boolean;
  collapsed?: () => boolean;
  onEnter: () => void;
  onEscape: () => void;
}): void {
  effect(() => {
    const pane = opts.pane();
    const active = dockKeysActive(pane) && !opts.busy() && !opts.collapsed?.();
    if (!active) return;
    cleanup(
      keymap.bind(
        {
          enter: () => {
            if (dockKeysActive(pane) && !untracked(opts.busy) && !opts.collapsed?.()) opts.onEnter();
          },
          escape: () => {
            if (dockKeysActive(pane) && !untracked(opts.busy) && !opts.collapsed?.()) opts.onEscape();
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
    collapsed: props.collapsed,
    onEnter: approveOnce,
    onEscape: deny,
  });

  const tool = () => props.request.tool;
  const meta = () => {
    const current = tool();
    const origin = current.kind === "mcp" ? current.server : threadProjectName(props.record.threadId);
    const mode = props.request.effectivePermissionMode;
    if (mode === undefined) return origin;
    const permission = t("dock.permissionAtRequest", {
      mode: mode === null ? t("dock.unknownPermission") : PERMISSION_LABELS[mode],
    });
    return origin ? permission + " · " + origin : permission;
  };
  const fileChanges = () => {
    const current = tool();
    return current.kind === "file_change" ? current.changes.map((c, idx) => ({ ...c, key: `${idx}:${c.path}` })) : null;
  };

  return (
    <PromptDockShell
      record={props.record}
      icon={toolApprovalIcon(tool())}
      tone="warning"
      title={toolApprovalTitle(tool())}
      meta={meta()}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      source={props.source}
      collapsed={props.collapsed}
      onToggleCollapse={props.onToggleCollapse}
      queueNav={props.queueNav}
      busy={busy()}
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
          <Text class={`shrink-0 ${codeFont()} ${uiText(12.5, 400, 18)} text-muted-foreground`}>$</Text>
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
              <Text class={`${codeFont()} ${uiText(12.5, 400, 18)} text-foreground`}>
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
                          <Text class={`shrink-0 ${codeFont()} ${uiText(12.5, 600, 18)} ${m().tone}`}>{m().glyph}</Text>
                        )}
                      </If>
                      <Text class={`min-w-0 flex-1 ${codeFont()} ${uiText(12.5, 400, 18)} text-foreground`}>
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
    collapsed: props.collapsed,
    onEnter: approve,
    onEscape: revise,
  });

  return (
    <PromptDockShell
      record={props.record}
      icon="list"
      tone="warning"
      title={t("dock.confirmPlanTitle")}
      meta={threadProjectName(props.record.threadId)}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      source={props.source}
      collapsed={props.collapsed}
      onToggleCollapse={props.onToggleCollapse}
      queueNav={props.queueNav}
      busy={busy()}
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

function ExpandableTaskWell(props: {
  id: string;
  threadId?: string;
  text: string;
  clampLines?: number;
  disabled?: boolean;
}) {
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
          onPress={() => setToggled(`request:${props.id}`, !full(), props.threadId)}
          class={`self-start ${RADIUS.md} px-1.5 py-0.5 hover:bg-accent`}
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
    collapsed: props.collapsed,
    onEnter: approve,
    onEscape: deny,
  });

  const meta = () => {
    const pid = props.request.projectId;
    return pid === null ? null : (orchestration().projects.get(pid)?.name ?? null);
  };

  return (
    <PromptDockShell
      record={props.record}
      icon="shield"
      tone="warning"
      title={delegationApprovalTitle(props.request)}
      meta={meta()}
      pane={props.pane}
      hasOtherDockLayers={props.hasOtherDockLayers}
      source={props.source}
      collapsed={props.collapsed}
      onToggleCollapse={props.onToggleCollapse}
      queueNav={props.queueNav}
      busy={busy()}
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
        <DelegationTerms request={props.request} />
      </View>
      <ExpandableTaskWell
        disabled={busy()}
        id={props.record.id}
        threadId={props.record.threadId}
        text={props.request.task}
      />
    </PromptDockShell>
  );
}

function DelegationTerms(props: { request: DelegationApprovalRequest }) {
  return (
    <View class="gap-1">
      <If when={props.request.extraBillingSpeed}>
        {(label) => (
          <Text class={`${uiText("xs", 500)} text-warning`}>
            {props.request.followup
              ? t("dock.followupBillingDetail", { label: label() })
              : t("dock.delegationBillingDetail", { label: label() })}
          </Text>
        )}
      </If>
      <View class="flex-row items-center gap-1">
        <Text class={`${uiText(11.5)} text-muted-foreground`}>
          {t("dock.permissionFrom", { mode: PERMISSION_LABELS[props.request.requesterMode] })}
        </Text>
        <If when={props.request.permissionMode !== props.request.requesterMode}>
          <Text class={`${uiText(11.5)} text-faint`}>→</Text>
          <Text class={`${uiText(11.5, 500)} text-warning`}>{PERMISSION_LABELS[props.request.permissionMode]}</Text>
        </If>
      </View>
      <If when={props.request.inputResources?.length ? props.request.inputResources : undefined}>
        {(files) => (
          <View selectable class="gap-0.5">
            <Text class={`${uiText(11.5, 500)} text-muted-foreground`}>
              {t("dock.delegatedInputs", { count: files().length })}
            </Text>
            <Text class={`${uiText(11.5)} text-foreground`}>
              {files()
                .map((file, index) => `${index + 1}. ${file.name}  ·  ${file.size} B`)
                .join("\n")}
            </Text>
          </View>
        )}
      </If>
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
          <View class={`gap-2 ${SURFACE.card} border border-border/80 bg-card/90 px-3.5 py-2.5`}>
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
                onPress={() => setToggled(`request:${props.record.id}`, !full(), props.record.threadId)}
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
        <View class={`gap-1.5 ${SURFACE.card} border border-border/80 bg-card/90 px-3.5 py-2.5`}>
          <View class="flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Icon name="shield" size={12} class="shrink-0 text-muted-foreground" />
              <Text class={`line-clamp-1 ${uiText(13, 500)} text-foreground`}>{delegationApprovalTitle(r())}</Text>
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
          <DelegationTerms request={r()} />
          <ExpandableTaskWell id={props.record.id} threadId={props.record.threadId} text={r().task} />
        </View>
      )}
    </If>
  );
}

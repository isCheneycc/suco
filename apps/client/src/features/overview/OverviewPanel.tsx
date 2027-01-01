// The right panel's overview (models, context, environment and Git, the provider's own sub-agents,
// plus MCP servers and plugins). Models, context and sub-agents come from the loaded conversation; Git is asked of
// the Host and asked again when a turn of the thread ends or the repository's `.git` changes.
import { uiFont, uiIconSize, uiLabelText, uiText } from "../../platform/fonts.ts";
import {
  cleanup,
  Clipboard,
  colorScheme,
  computed,
  effect,
  openUrl,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { AlertDialog, Button as BaseButton, MenuItem } from "nsh/base";
import {
  resolveEffectiveDefaultEffort,
  type Effort,
  type McpServer,
  type ModelSelection,
  type Task,
  type Thread,
  type Turn,
} from "@suco/protocol/client";
import {
  Button,
  Chevron,
  DotMatrix,
  Icon,
  type IconName,
  MenuDivider,
  PopupMenu,
  SURFACE,
  ProviderIcon,
  Tag,
  TooltipText,
} from "../../components/index.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { conversations } from "../../stores/conversations.ts";
import { taskElapsedMs } from "../../stores/delegations.ts";
import { formatElapsed } from "../../stores/episodes.ts";
import { liveSessions, orchestration, providers, sessionPlugins } from "../../stores/host.ts";
import { modelDisplayName, modelLabelOf, modelName } from "../../stores/modelNames.ts";
import { pluginsFor } from "../../stores/sessionPlugins.ts";
import { showToast } from "../../stores/toast.ts";
import {
  type ContextGroup,
  type ContextUsage,
  contextUsage,
  formatParticipatingEffort,
  type NativeAgent,
  nativeAgents,
  orderOverviewAgents,
  type ParticipatingModel,
  mergeSameModels,
  modelChildTasks,
  sameModelKey,
  participatingModels,
  withDelegatedModels,
  writableScope,
} from "../../stores/overview.ts";
import { browseFiles } from "../workbench/openFile.ts";
import { LocalServices } from "../localServices/LocalServices.tsx";
import { WorktreeSection } from "../worktrees/WorktreeSection.tsx";
import { changesOf, clearOverlapScope, refreshChanges, watchChanges } from "../changes/data.ts";
import { overviewFocusRequest, showWorkbenchTab } from "../../layouts/panels.ts";
import { OverviewConflictHint } from "../changes/ConflictNotice.tsx";
import { exactTime } from "../home/time.ts";
import { OutputsSection } from "./OutputsSection.tsx";
import { Line, Section, tokens } from "./parts.tsx";
import { openDelegation } from "../side/side.ts";
import { sendMessage } from "../session/actions.ts";
import { EFFORT_LABELS } from "../session/Pickers.tsx";
import {
  describeMcpServer,
  providerDisplayName,
  providerMcpStatusCapability,
  type McpAuthGuide,
  type ProviderMcpStatusCapability,
} from "../../stores/providerMeta.ts";
import {
  ensureWorkspaceTrust,
  getWorkspaceTrust,
  isLocalDesktopSession,
  isTrustingWorkspace,
  requestWorkspaceTrust,
  workspaceTrustTargetFor,
} from "../../stores/workspaceTrust.ts";
import { shouldShowOverviewTrustRow } from "../../stores/workspaceTrustLogic.ts";
import { t, tp } from "../../platform/i18n.ts";

/** Keeps slash commands like `/mcp` together so CoreText does not split `/` onto the previous line. */
const preventSlashBreak = (text: string) => text.replace(/\/(?=[A-Za-z0-9_-])/g, "/\u2060");

/** How many native sub-agents show before folding behind "查看全部". */
const AGENT_PREVIEW_LIMIT = 3;
/** How many plugins or configured MCP servers show before folding the rest behind "查看更多". */
const LIST_PREVIEW_LIMIT = 5;

const MCP_STATE_TONES: Record<McpServer["state"], string> = {
  connected: "text-success",
  starting: "text-muted-foreground",
  failed: "text-destructive",
  needs_auth: "text-warning",
  disabled: "text-faint",
  unknown: "text-faint",
};

export function OverviewPanel(props: {
  thread: Thread;
  /** Floating: as tall as its content up to this, then it scrolls (docked, it fills the column). */
  maxHeight?: number;
  /** A jump away from it: the floating overview closes first. */
  onNavigate?: () => void;
}) {
  const thread = computed(() => props.thread);
  const current = computed(() => conversations().get(thread().id));
  const state = computed(() => {
    const load = current();
    return load?.status === "ready" ? load.state : null;
  });
  /** Why the conversation's records cannot be counted yet, kept apart from an empty one. */
  const unavailable = () => {
    const load = current();
    if (!load || load.status === "loading") return t("overview.loading");
    if (load.status === "failed") {
      return load.forbidden
        ? t("overview.forbidden")
        : t("overview.loadFailed", { error: describeFailure(load.error) });
    }
    return null;
  };
  /** Older pages not loaded yet: the totals cover what is loaded. */
  const partial = () => state()?.hasMore === true;
  const running = computed(() =>
    [...(state()?.turns.values() ?? [])].some((turn) => turn.status === "pending" || turn.status === "running"),
  );
  // Delegation events can change the child summary without changing any turn of the owner.
  const base = computed(() => participatingModels(state(), thread()));
  const tasks = computed(() => orchestration().tasks);
  const threads = computed(() => orchestration().threads);
  const models = computed(() => {
    const withDel = withDelegatedModels({
      models: base(),
      threadId: thread().id,
      tasks: tasks().values(),
      hasThread: (id) => threads().has(id),
      childTurns: childTurnsOf,
      resolveFallback: resolveOverviewEffort,
    });
    return mergeSameModels(withDel, sameModelName, thread().model);
  });
  const context = computed(() => contextUsage(state(), thread()));
  const agents = computed(() => orderOverviewAgents(nativeAgents(state(), thread())));
  const goal = () => {
    const g = liveSessions().get(thread().id)?.goal ?? null;
    return g && g.provider === thread().model.provider ? g : null;
  };
  const project = () => {
    const id = thread().projectId;
    return id === null ? undefined : orchestration().projects.get(id);
  };
  const workspace = () => orchestration().workspaces.get(thread().workspaceId);
  const directoryName = () => {
    const name = project()?.name;
    if (!name) return t("overview.sessionFolder");
    return workspace()?.kind === "worktree" ? t("overview.worktreeDirectory", { name }) : name;
  };

  watchChanges(thread);
  const agentsExpanded = signal(false);
  const pluginsExpanded = signal(false);
  const subagentsFlash = signal(false);
  const subagentsEl = signal<ViewRef | undefined>(undefined);
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  const threadId = computed(() => thread().id);
  let lastThreadId = untracked(threadId);
  effect(() => {
    const nextId = threadId();
    if (nextId === lastThreadId) return;
    lastThreadId = nextId;
    agentsExpanded.set(false);
    pluginsExpanded.set(false);
    subagentsFlash.set(false);
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
  });
  cleanup(() => {
    if (flashTimer !== null) clearTimeout(flashTimer);
  });
  effect(() => {
    if (unavailable() === null && agents().length === 0) subagentsEl.set(undefined);
  });
  effect(() => {
    const req = overviewFocusRequest();
    const el = subagentsEl();
    if (!req || req.section !== "subagents" || req.threadId !== threadId() || agents().length === 0 || !el) return;
    overviewFocusRequest.set(null);
    el.reveal({ vertical: "center", animated: !reduceMotion() });
    subagentsFlash.set(true);
    if (flashTimer !== null) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = null;
      subagentsFlash.set(false);
    }, 1200);
  });

  const scope = () => {
    const active = orchestration().activeTurns.get(thread().id);
    const s = writableScope(thread(), liveSession(), active, providers());
    if (s === "unconfirmed") return t("overview.scopeUnconfirmed");
    if (s === "provider_policy") {
      const name = providerDisplayName(active?.status === "running" ? active.model.provider : provider(), providers());
      return t("overview.scopeProviderPolicy", { name });
    }
    if (s === "computer") return t("overview.scopeComputer");
    if (s === "none") return t("overview.scopeReadOnly");
    return directoryName();
  };

  const provider = () => thread().model.provider;
  const snapshot = () => providers()?.find((p) => p.provider === provider());
  const trustTarget = computed(() =>
    workspaceTrustTargetFor(provider(), {
      threadId: thread().id,
      projectId: thread().projectId,
    }),
  );
  effect(() => {
    const target = trustTarget();
    if (target) void ensureWorkspaceTrust(target);
  });
  const trustEntry = computed(() => {
    const target = trustTarget();
    return target ? getWorkspaceTrust(target) : null;
  });
  const showTrustRow = computed(() =>
    shouldShowOverviewTrustRow({
      isLocalDesktop: isLocalDesktopSession(),
      hasWorkspaceTarget: trustTarget() !== null,
      entry: trustEntry(),
    }),
  );
  const liveSession = () => liveSessions().get(thread().id);
  const mcpCapability = computed(() =>
    providerMcpStatusCapability(provider(), providers(), liveSession(), orchestration().settings.disabledProviders),
  );
  const configuredMcp = computed(() => {
    const cap = mcpCapability();
    return cap.state === "configured" ? cap : null;
  });
  const mcpFallbackText = () => {
    const cap = mcpCapability();
    return cap.state === "unsupported" ? preventSlashBreak(cap.hint) : t("overview.loading");
  };
  const servers = () => liveSession()?.mcpServers ?? null;
  // What the thread's last session of its provider loaded, else what the
  // provider reported.
  const plugins = () => pluginsFor(sessionPlugins(), thread().id, provider(), snapshot()?.plugins ?? null);
  const checkingThreadId = signal<string | null>(null);
  const mcpChecking = () => checkingThreadId() === thread().id;
  const checkMcp = async () => {
    if (untracked(mcpCapability).state !== "supported") return;
    const id = untracked(thread).id;
    if (untracked(checkingThreadId) === id) return;
    checkingThreadId.set(id);
    try {
      await connection.request("mcp.status", { threadId: id });
    } catch (error) {
      showToast(t("overview.mcpCheckFailed", { error: describeFailure(error) }), { tone: "error" });
    } finally {
      if (untracked(checkingThreadId) === id) checkingThreadId.set(null);
    }
  };

  return (
    <Scroll
      class={props.maxHeight === undefined ? "flex-1" : "shrink"}
      style={props.maxHeight === undefined ? undefined : { maxHeight: props.maxHeight }}
      contentClass="pb-4"
    >
      <If when={goal()}>
        {(g) => (
          // The goal while there is one: the line over the composer has the same, cut to one line.
          <Section
            title={t("overview.goalSection")}
            detail={g().iterations > 0 ? t("overview.goalRound", { count: g().iterations }) : undefined}
          >
            <Text class={`${uiText("sm", 400, 20)} text-foreground`}>{g().condition}</Text>
            <If when={g().lastReason}>
              {(reason) => (
                <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>
                  {t("overview.goalLastCheck", { reason: reason() })}
                </Text>
              )}
            </If>
          </Section>
        )}
      </If>
      {/* A single model still needs an entry point when it also worked in a child session. */}
      <If when={unavailable() === null && (models().length > 1 || Boolean(models()[0]?.tasks?.length))}>
        <Section title={t("overview.modelsSection")} hint={partial() ? t("overview.partialHistoryNote") : undefined}>
          <View class="flex-row flex-wrap gap-2 pt-0.5">
            <Each of={models()} key={(m) => `${threadId()}:${m.selection.provider}:${sameModelName(m.selection)}`}>
              {(m) => (
                <ModelAvatar model={m()} floating={props.maxHeight !== undefined} onNavigate={props.onNavigate} />
              )}
            </Each>
          </View>
        </Section>
      </If>

      <Section
        title={t("overview.contextSection")}
        action={
          <If when={context() !== null}>
            <BaseButton
              accessibilityLabel={t("overview.compactAction")}
              disabled={running()}
              onPress={() => void sendMessage(thread().id, "/compact")}
              class="group -mr-1.5 h-6 shrink-0 flex-row items-center rounded-md corner-squircle px-1.5 hover:bg-accent disabled:opacity-40"
            >
              <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
                {t("overview.compactAction")}
              </Text>
            </BaseButton>
          </If>
        }
      >
        <If
          when={context()}
          else={
            <Text class={`${uiText("sm")} text-muted-foreground`}>
              {unavailable() ?? t("overview.contextAfterTurn")}
            </Text>
          }
        >
          {(c) => (
            <View class="gap-1.5">
              <Line
                label={
                  c().window
                    ? t("overview.contextUsedPercent", { percent: Math.round((c().used / c().window!) * 100) })
                    : t("overview.contextUsed")
                }
                value={c().window ? `${tokens(c().used)} / ${tokens(c().window!)}` : tokens(c().used)}
              />
              <If when={c().window}>
                {(w) => (
                  <If
                    when={c().parts.length > 0}
                    else={
                      <View class="h-1.5 overflow-hidden rounded-full bg-muted">
                        <View
                          class="h-full bg-foreground/60"
                          style={{ width: `${Math.min(100, (c().used / w()) * 100)}%` }}
                        />
                      </View>
                    }
                  >
                    <ContextParts usage={c()} window={w()} />
                  </If>
                )}
              </If>
            </View>
          )}
        </If>
      </Section>

      <OutputsSection threadId={threadId()} onNavigate={props.onNavigate} />
      <Section title={t("overview.environmentSection")}>
        <BaseButton
          accessibilityLabel={t("overview.browseFiles")}
          class="-mx-1.5 rounded-md corner-squircle px-1.5 hover:bg-accent"
          onPress={() => {
            const id = thread().id;
            props.onNavigate?.();
            browseFiles(id);
          }}
        >
          <Line
            icon="folder"
            label={t("overview.workingDirectory")}
            value={directoryName()}
            tooltip={workspace()?.path}
          />
        </BaseButton>
        <If when={project()}>
          <GitLine threadId={thread().id} onNavigate={props.onNavigate} />
          <OverviewConflictHint threadId={thread().id} onNavigate={props.onNavigate} />
        </If>
        <Line icon="folderWrite" label={t("overview.writableScope")} value={scope()} />
        <If when={showTrustRow() ? trustTarget() : null}>
          {(target) => {
            const trusting = () => isTrustingWorkspace(target().provider, target().workspaceKey);
            const path = () => trustEntry()?.targetPath ?? target().workspacePath;
            return (
              <View
                class="min-h-7 flex-row items-center gap-2"
                tooltip={path() ? <TooltipText text={path()} /> : undefined}
              >
                <Icon name="shield" size={uiIconSize(16)} class="shrink-0 text-warning" />
                <Text class={`shrink-0 ${uiLabelText()} text-foreground`}>{t("overview.folderTrust")}</Text>
                <Text class={`line-clamp-1 min-w-0 flex-1 text-right ${uiLabelText()} text-warning`}>
                  {t("overview.folderUntrusted")}
                </Text>
                <BaseButton
                  accessibilityLabel={t("overview.trustFolderA11y", {
                    provider: providerDisplayName(target().provider, providers()),
                  })}
                  busy={trusting()}
                  disabled={trusting()}
                  onPress={() => {
                    requestWorkspaceTrust(target(), untracked(trustEntry), {
                      disabledProviders: untracked(orchestration).settings.disabledProviders,
                    });
                  }}
                  class={`relative shrink-0 items-center justify-center rounded-md corner-squircle bg-warning/15 px-2 py-0.5 hover:bg-warning/25 ${trusting() ? "disabled:opacity-80" : "disabled:opacity-50"}`}
                >
                  <Text class={`${uiText("xs", 500)} text-warning ${trusting() ? "opacity-0" : ""}`}>
                    {t("workspaceTrust.trustAction")}
                  </Text>
                  <If when={trusting()}>
                    <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
                      <DotMatrix size={11} token="warning" />
                    </View>
                  </If>
                </BaseButton>
              </View>
            );
          }}
        </If>
        <LocalServices threadId={thread().id} />
      </Section>

      <Each of={thread().projectId ? [thread().projectId!] : []} key={(id) => id}>
        {(id) => (
          <WorktreeSection
            projectId={id()}
            workspaceId={thread().workspaceId}
            refreshGit={() => void refreshChanges(thread().id, "background", { bumpContent: true })}
          />
        )}
      </Each>

      {/* Only while there are some, or the records load or fail: no section that only says there are none. */}
      <If when={unavailable() !== null || agents().length > 0}>
        <View
          ref={(el) => {
            subagentsEl.set(el);
          }}
          class={subagentsFlash() ? "bg-primary/10" : undefined}
        >
          <Section
            title={t("overview.subAgentsSection")}
            action={
              agents().length > 0 ? (
                <View class="min-w-3 shrink-0 items-center">
                  <Text class={`${uiText("xs")} tabular-nums text-faint`}>{String(agents().length)}</Text>
                </View>
              ) : undefined
            }
            hint={partial() && agents().length > 0 ? t("overview.partialHistoryNote") : undefined}
          >
            <If
              when={agents().length > 0}
              else={<Text class={`${uiText("sm")} text-muted-foreground`}>{unavailable()}</Text>}
            >
              <>
                <Each of={agentsExpanded() ? agents() : agents().slice(0, AGENT_PREVIEW_LIMIT)} key={(a) => a.itemId}>
                  {(a) => <AgentRow agent={a()} />}
                </Each>
                <If when={agents().length > AGENT_PREVIEW_LIMIT}>
                  <BaseButton
                    accessibilityLabel={
                      agentsExpanded()
                        ? t("overview.collapseSubAgents")
                        : t("overview.expandSubAgents", { count: agents().length })
                    }
                    expanded={agentsExpanded()}
                    onPress={() => agentsExpanded.set(!agentsExpanded())}
                    class="group -ml-1.5 mt-0.5 h-6 self-start flex-row items-center rounded-md corner-squircle px-1.5 hover:bg-accent"
                  >
                    <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
                      {agentsExpanded()
                        ? t("overview.collapse")
                        : t("overview.showAllCount", { count: agents().length })}
                    </Text>
                  </BaseButton>
                </If>
              </>
            </If>
          </Section>
        </View>
      </If>

      <Section
        title={t("overview.mcpSection")}
        action={
          <If
            when={configuredMcp()}
            else={
              <If when={mcpCapability().state === "supported"}>
                <BaseButton
                  accessibilityLabel={t("overview.mcpRefreshA11y")}
                  tooltip={<TooltipText text={t("overview.mcpRefreshA11y")} placement="left" />}
                  busy={mcpChecking()}
                  disabled={mcpChecking()}
                  onPress={() => void checkMcp()}
                  class={`group -mr-1.5 h-6 shrink-0 flex-row items-center justify-center rounded-md corner-squircle hover:bg-accent disabled:opacity-50 ${servers() === null ? "gap-1 px-1.5" : "w-6"}`}
                >
                  <Icon name="refresh" size={12} class="text-muted-foreground group-hover:text-foreground" />
                  <If when={servers() === null}>
                    <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
                      {t("overview.checkStatus")}
                    </Text>
                  </If>
                </BaseButton>
              </If>
            }
          >
            {(cfg) => (
              <View class="shrink-0 flex-row items-center gap-1">
                <Text class={`${uiText("xs")} text-faint`}>{t("overview.mcpGlobalConfig")}</Text>
                <If when={cfg().authGuide}>
                  {(guide) => (
                    <BaseButton
                      accessibilityLabel={t("overview.mcpHowToAuth")}
                      onPress={() => void showMcpAuthGuide(guide())}
                      class="group -mr-1.5 h-6 shrink-0 flex-row items-center rounded-md corner-squircle px-1.5 hover:bg-accent"
                    >
                      <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
                        {t("overview.mcpHowToAuth")}
                      </Text>
                    </BaseButton>
                  )}
                </If>
              </View>
            )}
          </If>
        }
      >
        <If
          when={configuredMcp()}
          else={
            <If
              when={mcpCapability().state === "supported"}
              else={<Text class={`${uiText("sm", 400, 20)} text-muted-foreground`}>{mcpFallbackText()}</Text>}
            >
              <If
                when={servers()}
                else={<Text class={`${uiText("sm")} text-muted-foreground`}>{t("overview.mcpAfterStart")}</Text>}
              >
                {(list) => (
                  <If
                    when={list().length > 0}
                    else={<Text class={`${uiText("sm")} text-muted-foreground`}>{t("overview.none")}</Text>}
                  >
                    <Each of={list()} key={(s) => s.name}>
                      {(server) => <McpRow server={server()} threadId={thread().id} />}
                    </Each>
                  </If>
                )}
              </If>
            </If>
          }
        >
          {(cfg) => <ConfiguredMcpBody threadId={thread().id} view={cfg()} />}
        </If>
      </Section>

      {/* No section for none: one while they are not read yet, or once there are some. */}
      <If when={plugins()?.length !== 0}>
        <Section title={t("overview.pluginsSection")}>
          <If
            when={plugins()}
            else={<Text class={`${uiText("sm")} text-muted-foreground`}>{t("overview.notLoadedYet")}</Text>}
          >
            {(list) => (
              <>
                <Each of={pluginsExpanded() ? list() : list().slice(0, LIST_PREVIEW_LIMIT)}>
                  {(plugin) => (
                    <View class="min-h-6 flex-row items-center gap-2">
                      <Text class={`line-clamp-1 flex-1 ${uiText("sm")} text-foreground`}>{plugin().name}</Text>
                      <If when={plugin().version}>{(v) => <Tag label={v()} />}</If>
                    </View>
                  )}
                </Each>
                <If when={list().length > LIST_PREVIEW_LIMIT}>
                  <ListToggleButton
                    expanded={pluginsExpanded()}
                    count={list().length}
                    expandLabel={t("overview.expandPlugins", { count: list().length })}
                    collapseLabel={t("overview.collapsePlugins")}
                    onPress={() => pluginsExpanded.set(!pluginsExpanded())}
                  />
                </If>
              </>
            )}
          </If>
        </Section>
      </If>
    </Scroll>
  );
}

/**
 * Signs in to an MCP server: open the provider page and return the redirect URL if requested. The end comes on the live stream (`onMcpLogin`).
 */
async function signIn(threadId: string, server: string): Promise<void> {
  let start;
  try {
    start = await connection.request("mcp.login", { threadId, server });
  } catch (error) {
    showToast(t("overview.mcpSignInFailed", { server, error: describeFailure(error) }), { tone: "error" });
    return;
  }
  if (start.authorizationUrl) {
    const opened = await openUrl(start.authorizationUrl).then(
      (result) => result.opened,
      (error: unknown) => {
        showToast(t("overview.mcpOpenLoginFailed", { error: error instanceof Error ? error.message : String(error) }), {
          tone: "error",
        });
        return null;
      },
    );
    if (opened === false) showToast(t("overview.mcpOpenLoginNoApp"), { tone: "error" });
  }
  if (!start.callbackExpected) return;
  const { action, value } = await AlertDialog.show({
    title: t("overview.mcpSignInTitle", { server }),
    description: t("overview.mcpSignInDesc"),
    input: { placeholder: "http://localhost:…", required: true },
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "submit", label: t("overview.mcpFinishSignIn") },
    ],
    closeOnEscape: true,
  });
  const callbackUrl = value?.trim() ?? "";
  if (action !== "submit" || callbackUrl === "") return;
  try {
    await connection.request("mcp.submitCallback", { threadId, server, callbackUrl });
  } catch (error) {
    showToast(t("overview.mcpSignInFailed", { server, error: describeFailure(error) }), { tone: "error" });
  }
}

async function showMcpAuthGuide(guide: McpAuthGuide): Promise<void> {
  const { action } = await AlertDialog.show({
    title: guide.title,
    description: guide.description,
    actions: [
      { id: "copy", label: t("overview.mcpCopyCommand", { command: guide.copyCommand }) },
      { id: "close", label: t("common.close"), role: "cancel" },
    ],
    closeOnEscape: true,
    closeOnBackdropPress: true,
  });
  if (action !== "copy") return;
  try {
    const result = await Clipboard.writeText(guide.copyCommand);
    if (result === "failed") {
      showToast(t("common.copyFailed", { error: t("common.unknownReason") }), { tone: "error" });
      return;
    }
    showToast(t("overview.mcpCopiedCommand", { command: guide.copyCommand }));
  } catch (error) {
    showToast(t("common.copyFailed", { error: describeFailure(error) }), { tone: "error" });
  }
}

type ConfiguredMcpView = Extract<ProviderMcpStatusCapability, { state: "configured" }>;

function configuredMcpStatusText(state: ConfiguredMcpView["config"]["state"]): string {
  if (state === "error") return t("overview.mcpConfiguredError");
  if (state === "loading") return t("overview.loading");
  if (state === "unread") return t("overview.notLoadedYet");
  return t("overview.mcpConfiguredUnavailable");
}

function ListToggleButton(props: {
  expanded: boolean;
  count: number;
  expandLabel: string;
  collapseLabel: string;
  onPress: () => void;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.expanded ? props.collapseLabel : props.expandLabel}
      expanded={props.expanded}
      onPress={props.onPress}
      class="group -ml-1.5 mt-0.5 h-6 self-start flex-row items-center rounded-md corner-squircle px-1.5 hover:bg-accent"
    >
      <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
        {props.expanded ? t("overview.collapse") : t("overview.showMoreCount", { count: props.count })}
      </Text>
    </BaseButton>
  );
}

function ConfiguredMcpBody(props: { threadId: string; view: ConfiguredMcpView }) {
  const expandedFor = signal<string | null>(null);
  const expanded = () => expandedFor() === props.threadId;
  const okServers = computed(() => (props.view.config.state === "ok" ? props.view.config.servers : null));
  return (
    <>
      <If
        when={okServers()}
        else={
          <Text class={`${uiText("sm", 400, 20)} text-muted-foreground`}>
            {configuredMcpStatusText(props.view.config.state)}
          </Text>
        }
      >
        {(list) => (
          <If
            when={list().length > 0}
            else={<Text class={`${uiText("sm")} text-muted-foreground`}>{t("overview.mcpConfiguredEmpty")}</Text>}
          >
            <>
              <Each of={expanded() ? list() : list().slice(0, LIST_PREVIEW_LIMIT)} key={(s) => s.name}>
                {(server) => (
                  <View class="min-h-6 flex-row items-center gap-2">
                    <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{server().name}</Text>
                    <Text
                      class={`shrink-0 ${uiText("xs")} ${server().enabled ? "text-muted-foreground" : "text-faint"}`}
                    >
                      {server().enabled ? t("overview.mcpConfiguredEnabled") : t("overview.mcpConfiguredDisabled")}
                    </Text>
                  </View>
                )}
              </Each>
              <If when={list().length > LIST_PREVIEW_LIMIT}>
                <ListToggleButton
                  expanded={expanded()}
                  count={list().length}
                  expandLabel={t("overview.expandMcp", { count: list().length })}
                  collapseLabel={t("overview.collapseMcp")}
                  onPress={() => expandedFor.set(expanded() ? null : props.threadId)}
                />
              </If>
            </>
          </If>
        )}
      </If>
    </>
  );
}

function McpRow(props: { server: McpServer; threadId: string }) {
  const view = computed(() => describeMcpServer(props.server));
  const signingInThreadId = signal<string | null>(null);
  const signingIn = () => view().login === "pending" || signingInThreadId() === props.threadId;
  const startSignIn = async () => {
    const id = props.threadId;
    if (untracked(view).login !== "sign_in" || untracked(signingInThreadId) === id) return;
    signingInThreadId.set(id);
    try {
      await signIn(id, props.server.name);
    } finally {
      if (untracked(signingInThreadId) === id) signingInThreadId.set(null);
    }
  };
  const rowTooltip = () => {
    const tip = view().tooltip;
    return tip ? <TooltipText text={tip.text} detail={tip.detail ?? undefined} /> : undefined;
  };
  const tooltipDescription = () => {
    const tip = view().tooltip;
    return tip ? (tip.detail ? `${tip.text} · ${tip.detail}` : tip.text) : undefined;
  };
  const stateTone = () =>
    view().login === "refresh_failed" && !view().note ? "text-muted-foreground" : MCP_STATE_TONES[props.server.state];
  const noteTone = () => (view().login === "refresh_failed" ? "text-muted-foreground" : "text-warning");
  return (
    <View class="gap-0.5">
      <View class="min-h-6 flex-row items-center gap-2" tooltip={rowTooltip()}>
        <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("sm")} text-foreground`}>{props.server.name}</Text>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={view().stateLabel}>
            {(label) => (
              <Text accessibilityDescription={tooltipDescription()} class={`shrink-0 ${uiText("xs")} ${stateTone()}`}>
                {label()}
              </Text>
            )}
          </If>
          <If when={view().login === "sign_in" || view().login === "pending"}>
            <BaseButton
              accessibilityLabel={t("overview.mcpSignInTitle", { server: props.server.name })}
              accessibilityDescription={tooltipDescription()}
              busy={signingIn()}
              disabled={signingIn()}
              onPress={() => void startSignIn()}
              class="rounded-md corner-squircle bg-warning/15 px-2 py-0.5 hover:bg-warning/25 disabled:opacity-50"
            >
              <Text class={`${uiText("xs", 500)} text-warning`}>
                {signingIn() ? t("overview.mcpSigningInButton") : t("overview.mcpSignInButton")}
              </Text>
            </BaseButton>
          </If>
        </View>
      </View>
      <If when={view().error}>{(e) => <Text class={`line-clamp-2 ${uiText("xs")} text-destructive`}>{e()}</Text>}</If>
      <If when={view().toolsError}>{(e) => <Text class={`line-clamp-2 ${uiText("xs")} text-warning`}>{e()}</Text>}</If>
      <If when={view().note}>{(n) => <Text class={`line-clamp-2 ${uiText("xs")} ${noteTone()}`}>{n()}</Text>}</If>
    </View>
  );
}

function GitLine(props: { threadId: string; onNavigate?: () => void }) {
  const load = () => changesOf(props.threadId);
  const ready = () => {
    const l = load();
    return l?.status === "ready" && l.changes.state === "ready" ? l.changes : null;
  };
  const backgroundError = () => {
    const l = load();
    return l?.status === "ready" ? l.backgroundError : null;
  };
  const manualRefreshing = () => {
    const l = load();
    return l?.status === "ready" && l.manualRefreshing;
  };
  const failure = () => {
    const l = load();
    return l?.status === "failed" ? l : null;
  };
  const open = () => {
    const sourceThreadId = props.threadId;
    clearOverlapScope(sourceThreadId);
    if (untracked(backgroundError)) void refreshChanges(sourceThreadId, "manual");
    props.onNavigate?.();
    showWorkbenchTab({ kind: "changes", sourceThreadId });
  };
  return (
    <View class="gap-0.5">
      <BaseButton
        accessibilityLabel={
          backgroundError() ? `${t("overview.viewChanges")}, ${t("changes.staleResult")}` : t("overview.viewChanges")
        }
        onPress={open}
        class="-mx-1.5 min-h-7 flex-row items-center gap-2 rounded-md corner-squircle px-1.5 hover:bg-accent"
      >
        <Icon name="branch" size={uiIconSize(16)} class="shrink-0 text-muted-foreground" />
        <Text class={`line-clamp-1 min-w-0 flex-1 font-mono ${uiLabelText()} text-foreground`}>
          {(() => {
            const l = load();
            if (!l || l.status === "loading") return t("overview.loading");
            if (l.status === "failed") return l.forbidden ? t("overview.gitForbidden") : t("overview.gitUnavailable");
            if (l.changes.state !== "ready") return t("overview.notGitRepo");
            return l.changes.branch ?? t("overview.detachedAt", { head: l.changes.head ?? "?" });
          })()}
        </Text>
        <If when={ready()?.summary}>
          {(g) => (
            <If
              when={g().total > 0}
              else={<Text class={`${uiLabelText()} text-muted-foreground`}>{t("overview.noChanges")}</Text>}
            >
              <View class="flex-row gap-1.5">
                <If when={g().added !== null && g().removed !== null}>
                  <Text class={`${uiLabelText()} text-success`}>{`+${g().added}`}</Text>
                  <Text class={`${uiLabelText()} text-destructive`}>{`−${g().removed}`}</Text>
                </If>
                <Text class={`${uiLabelText()} text-muted-foreground`}>
                  {tp("overview.changedFilesCount.one", "overview.changedFilesCount.other", g().total)}
                </Text>
              </View>
            </If>
          )}
        </If>
        <If when={failure()}>
          {(e) => (
            <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-destructive`}>
              {describeFailure(e().error)}
            </Text>
          )}
        </If>
        <Icon name="chevronRight" size={uiIconSize(12)} class="shrink-0 text-faint" />
      </BaseButton>
      <If when={backgroundError()}>
        {(bgError) => (
          <View
            class="flex-row items-center gap-1.5 pl-6"
            tooltip={<TooltipText text={describeFailure(bgError().error)} />}
          >
            <Icon name="warning" size={12} class="shrink-0 text-warning" />
            <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-warning`}>{t("changes.staleResult")}</Text>
            <Button
              label={t("common.retry")}
              variant="ghost"
              size="sm"
              compact
              disabled={manualRefreshing()}
              onPress={() => void refreshChanges(props.threadId, "manual")}
            />
          </View>
        )}
      </If>
    </View>
  );
}

function agentStatusIcon(status: NativeAgent["status"]): { name: IconName; tone: string } {
  switch (status) {
    case "running":
      return { name: "inProgress", tone: "text-primary" };
    case "launched":
      return { name: "clock", tone: "text-faint" };
    case "completed":
      return { name: "check", tone: "text-success" };
    case "failed":
      return { name: "warning", tone: "text-destructive" };
    case "declined":
    case "interrupted":
    case "unknown":
      return { name: "info", tone: "text-faint" };
  }
}

function AgentRow(props: { agent: NativeAgent }) {
  const agent = () => props.agent;
  const expanded = signal(false);
  const fullText = signal(false);
  const overflow = signal(false);

  const statusText = () => {
    const a = agent();
    switch (a.status) {
      case "running":
        return t("overview.agentRunning");
      case "launched":
        return t("overview.agentLaunched");
      case "completed":
        return a.endedAt !== null
          ? t("overview.agentCompleted", { elapsed: formatElapsed(a.endedAt - a.startedAt) })
          : t("overview.agentCompletedNoElapsed");
      case "failed":
        return t("overview.agentFailed");
      case "declined":
        return t("overview.agentDeclined");
      case "interrupted":
        return t("overview.agentInterrupted");
      case "unknown":
        return t("overview.agentUnknown");
    }
  };

  const statusMark = () => agentStatusIcon(agent().status);

  const modelLabel = () => {
    const a = agent();
    if (a.provider && a.model) return modelDisplayName({ provider: a.provider, model: a.model });
    if (a.model) return a.model;
    if (a.provider) return providerDisplayName(a.provider, providers());
    return a.type;
  };

  const effortLabel = () => {
    const e = agent().effort;
    return e !== null ? EFFORT_LABELS[e] : null;
  };

  const detailKind = (): "output" | "error" | "task" | "empty" => {
    const a = agent();
    if (a.output !== null && a.output.trim() !== "") return a.status === "failed" ? "error" : "output";
    if (a.prompt !== null && a.prompt.trim() !== "") return "task";
    return "empty";
  };

  const detailLabel = () => {
    switch (detailKind()) {
      case "error":
        return t("overview.agentErrorLabel");
      case "output":
        return t("overview.agentOutputLabel");
      case "task":
        return t("overview.agentTaskLabel");
      case "empty":
        return null;
    }
  };

  const detailText = () => {
    const a = agent();
    const kind = detailKind();
    if (kind === "output" || kind === "error") return a.output!;
    if (kind === "task") return a.prompt!;
    return a.status === "running" ? t("overview.agentRunningOutput") : t("overview.agentNoOutput");
  };

  effect(() => {
    detailText();
    fullText.set(false);
    overflow.set(false);
  });

  effect(() => {
    if (!expanded()) overflow.set(false);
  });

  const footerLine = () => {
    const started = t("overview.agentStartedAt", { time: exactTime(agent().startedAt, Date.now()) });
    return `${statusText()} · ${started}`;
  };

  return (
    <View class="gap-1">
      <BaseButton
        accessibilityLabel={t("overview.agentA11y", { name: agent().name, status: statusText() })}
        expanded={expanded()}
        onPress={() => expanded.set(!expanded())}
        class="-mx-2 min-h-7 flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 hover:bg-accent"
      >
        <View class="self-start pt-1">
          <Chevron open={expanded()} size={12} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`line-clamp-1 ${uiText("sm")} text-foreground`}>{agent().name}</Text>
          <If when={modelLabel() || agent().provider}>
            <View class="flex-row items-center gap-1.5">
              <If when={agent().provider}>{(p) => <ProviderIcon provider={p()} size={12} />}</If>
              <If when={modelLabel()}>
                {(m) => <Text class={`line-clamp-1 min-w-0 shrink ${uiText("xs")} text-muted-foreground`}>{m()}</Text>}
              </If>
              <If when={effortLabel()}>{(e) => <Text class={`shrink-0 ${uiText("xs")} text-faint`}>{e()}</Text>}</If>
            </View>
          </If>
        </View>
        <View
          class="h-4 w-3 shrink-0 items-center justify-center"
          tooltip={<TooltipText text={statusText()} placement="left" />}
        >
          <Icon name={statusMark().name} size={12} class={statusMark().tone} />
        </View>
      </BaseButton>
      <If when={expanded()}>
        <View class="ml-5 gap-1.5 rounded-md corner-squircle bg-muted px-2.5 py-2">
          <If when={detailLabel()}>{(lbl) => <Text class={`${uiText(11, 500)} text-faint`}>{lbl()}</Text>}</If>
          <View selectable>
            <Text
              class={`${fullText() ? "" : "line-clamp-3 "}${uiText("xs", 400, 18)} text-foreground`}
              onTextLayout={({ lines }) => {
                if (lines.length === 0) return;
                if (fullText()) {
                  overflow.set(lines.length > 3);
                  return;
                }
                const covered = lines.reduce((sum, l) => sum + l.text.length, 0);
                overflow.set(covered < detailText().trimEnd().length);
              }}
            >
              {detailText()}
            </Text>
          </View>
          <If when={fullText() || overflow()}>
            <BaseButton
              accessibilityLabel={fullText() ? t("overview.collapse") : t("overview.expandAll")}
              onPress={() => fullText.set(!fullText())}
              class="-ml-1 h-5 self-start flex-row items-center rounded px-1 hover:bg-accent"
            >
              <Text class={`${uiText(11.5)} text-link`}>
                {fullText() ? t("overview.collapse") : t("overview.expandAll")}
              </Text>
            </BaseButton>
          </If>
          <View class="gap-0.5 border-t border-border/70 pt-1.5">
            <Text class={`${uiText(11.5)} tabular-nums text-muted-foreground`}>{footerLine()}</Text>
            <If when={agent().noFollowUpStatus}>
              <Text class={`${uiText(11)} text-faint`}>{t("overview.agentNoFollowUpHint")}</Text>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

function catalogModelFor(selection: ModelSelection) {
  return providers()
    ?.find((p) => p.provider === selection.provider)
    ?.models?.find((m) => m.id === selection.model);
}

function resolveOverviewEffort(selection: ModelSelection): Effort | null {
  if (selection.effort !== null) return selection.effort;
  const info = catalogModelFor(selection);
  return resolveEffectiveDefaultEffort({
    provider: selection.provider,
    model: info?.id ?? selection.model,
    resolvedModel: info?.resolvedModel,
    modelKnown: info !== undefined,
    efforts: info?.efforts ?? [],
    defaultEffort: info?.defaultEffort ?? null,
    defaultEffortSource: info?.defaultEffortSource ?? null,
    overrides: orchestration().settings.effortOverrides,
  }).effort;
}

function childTurnsOf(childThreadId: string): Turn[] {
  const byId = new Map<string, Turn>();
  const load = conversations().get(childThreadId);
  if (load?.status === "ready") {
    for (const turn of load.state.turns.values()) byId.set(turn.id, turn);
  }
  const active = orchestration().activeTurns.get(childThreadId);
  if (active) byId.set(active.id, active);
  return [...byId.values()].toSorted((a, b) => a.ordinal - b.ordinal);
}

/**
 * What tells two ids of one model apart from two models (`sameModelKey`): the model an alias resolves to, else the
 * catalog's name (an alias and its full id share either).
 */
function sameModelName(selection: ModelSelection): string {
  const models = providers()?.find((p) => p.provider === selection.provider)?.models ?? [];
  return sameModelKey(selection.model, models);
}

/** Subtle elevated surface for the active model avatar, distinct from muted past participants. */
const currentAvatarShadow = () =>
  colorScheme() === "dark"
    ? "inset 0 0 0 1px rgba(255, 255, 255, 0.18), 0 1px 3px rgba(0, 0, 0, 0.35)"
    : "inset 0 0 0 1px rgba(28, 28, 28, 0.14), 0 1px 2px rgba(0, 0, 0, 0.06)";

/** One model as a round logo: the current one elevated as a card, a running one marked by a bottom-right cutout
 * micro-ring (`DotMatrix`); details on hover. */
function ModelAvatar(props: { model: ParticipatingModel; floating?: boolean; onNavigate?: () => void }) {
  const m = () => props.model;
  const state = () =>
    m().running
      ? t("overview.modelRunning")
      : m().current
        ? t("overview.modelCurrent")
        : m().delegated
          ? t("overview.modelDelegated")
          : t("overview.modelParticipated");
  const effortText = () => {
    const info = catalogModelFor(m().selection);
    const supportsEfforts = info
      ? info.efforts.length > 0
      : (m().efforts?.length ?? 0) > 0 || m().selection.effort !== null;
    return formatParticipatingEffort({
      model: m(),
      supportsEfforts,
      fallbackEffort: null,
      effortLabel: (e) => EFFORT_LABELS[e],
      formatSingle: (effort) => t("overview.modelEffort", { effort }),
      multipleLabel: t("overview.modelEffortMultiple"),
      defaultLabel: t("overview.modelEffortDefault"),
    });
  };
  const tasks = computed(() => modelChildTasks(m()));
  // Only the open picker needs a live elapsed time, shared by all its rows.
  const menuOpen = signal(false);
  effect(() => {
    if (tasks().length < 2) menuOpen.set(false);
  });
  const now = signal(Date.now());
  const ticking = computed(() => menuOpen() && tasks().some((task) => task.status === "running"));
  effect(() => {
    if (!ticking()) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });
  const count = () => tp("overview.modelChildCount.one", "overview.modelChildCount.other", tasks().length);
  const action = () => {
    const first = tasks()[0];
    if (!first) return null;
    if (tasks().length > 1) return t("overview.viewModelChildren", { sessions: count() });
    return first.number > 0
      ? t("overview.openModelChild", { number: first.number })
      : t("overview.openUnnumberedChild");
  };
  const label = () =>
    [t("overview.modelA11y", { name: modelName(m().selection), state: state() }), action()]
      .filter(Boolean)
      .join(t("checklist.listJoiner"));
  const open = (task: Task) => {
    props.onNavigate?.();
    openDelegation(task);
  };
  const tooltip = () => (
    <View class={`gap-0.5 rounded-lg corner-squircle bg-foreground px-2.5 py-1.5 ${uiFont()}`}>
      <Text class={`${uiText("xs", 500)} text-background`}>{modelName(m().selection)}</Text>
      <Text class={`${uiText("xs")} text-background/70`}>
        {[effortText(), state(), m().turns > 0 ? `${tokens(m().tokens)} tokens` : null]
          .filter(Boolean)
          .join(t("checklist.listJoiner"))}
      </Text>
      <If when={action()}>{(hint) => <Text class={`${uiText("xs")} text-background/70`}>{hint()}</Text>}</If>
    </View>
  );
  const face = () => (
    <>
      <ProviderIcon provider={m().selection.provider} size={20} />
      <If when={m().running}>
        <View
          class={`absolute -bottom-[2px] -right-[2px] h-4 w-4 items-center justify-center rounded-full ${props.floating ? "bg-popover" : "bg-background"}`}
          style={{ pointerEvents: "none" }}
        >
          <DotMatrix size={12} />
        </View>
      </If>
    </>
  );
  const surface = () =>
    `h-9 w-9 items-center justify-center rounded-full ${m().current ? "bg-card" : "bg-muted"} ${tasks().length ? "cursor-pointer hover:bg-accent active:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-ring" : ""}`;
  const shadow = () => (m().current ? { boxShadow: currentAvatarShadow() } : undefined);
  return (
    <If
      when={tasks().length > 1}
      else={
        <If
          when={tasks()[0]}
          else={
            <View accessibilityLabel={label()} tooltip={tooltip()} class={surface()} style={shadow()}>
              {face()}
            </View>
          }
        >
          {(task) => (
            <BaseButton
              accessibilityLabel={label()}
              tooltip={tooltip()}
              class={surface()}
              style={shadow()}
              onPress={() => open(task())}
            >
              {face()}
            </BaseButton>
          )}
        </If>
      }
    >
      <PopupMenu
        label={label()}
        open={menuOpen()}
        onOpenChange={menuOpen.set}
        wide
        trigger={
          <View tooltip={menuOpen() ? undefined : tooltip()} class={surface()} style={shadow()}>
            {face()}
          </View>
        }
      >
        <View class="flex-row items-center gap-2 px-2.5 py-2">
          <ProviderIcon provider={m().selection.provider} size={14} />
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs", 500)} text-muted-foreground`}>
            {modelLabelOf(m().selection)}
          </Text>
          <Text class={`${uiText("xs")} text-muted-foreground`}>{count()}</Text>
        </View>
        <MenuDivider />
        <Scroll class="max-h-80">
          <Each of={tasks()} key={(task) => task.childThreadId}>
            {(task) => <ModelChildRow task={task()} now={now()} onSelect={() => open(task())} />}
          </Each>
        </Scroll>
      </PopupMenu>
    </If>
  );
}

function ModelChildRow(props: { task: Task; now: number; onSelect: () => void }) {
  const task = () => props.task;
  const number = () => (task().number > 0 ? `#${task().number}` : "");
  const status = () => {
    const label = t(`delegationBlock.status.${task().status}`);
    const ms = taskElapsedMs(task(), props.now);
    return ms === null ? label : `${label} · ${formatElapsed(ms)}`;
  };
  return (
    <MenuItem
      accessibilityLabel={`${number()} ${task().title}`}
      accessibilityDescription={status()}
      indicatorClass="hidden"
      onSelect={props.onSelect}
      class={`${SURFACE.menuItem} flex-row items-center gap-2 px-2.5 py-2 hover:bg-accent focus:bg-accent`}
    >
      <View class="min-w-0 flex-1 flex-row gap-2">
        <If when={number()}>{(n) => <Text class={`${uiText("xs", 400, 20)} tabular-nums text-faint`}>{n()}</Text>}</If>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`line-clamp-2 ${uiText(13, 400, 20)} text-popover-foreground`}>{task().title}</Text>
          <View class="flex-row items-center gap-1.5">
            <If when={task().status === "running"}>
              <DotMatrix size={12} />
            </If>
            <If when={task().status === "completed"}>
              <Icon name="checkCircle" size={12} class="text-success" />
            </If>
            <Text class={`${uiText("xs")} text-muted-foreground`}>{status()}</Text>
          </View>
        </View>
      </View>
      <Icon name="chevronRight" size={12} class="text-faint" />
    </MenuItem>
  );
}

/** Context breakdown categories, ordered darkest first for the bar and legend. */
const CONTEXT_GROUP_SHADES: Record<ContextGroup, string> = {
  conversation: "bg-foreground/70",
  tools: "bg-foreground/50",
  system: "bg-foreground/30",
  other: "bg-foreground/20",
};

/** Context by kind: one bar of the window, then a line per kind with its share of the window. */
function ContextParts(props: { usage: ContextUsage; window: number }) {
  const share = (n: number) => (n / props.window) * 100;
  return (
    <View class="gap-0.5">
      <View class="mb-1.5 h-1.5 flex-row gap-0.5 overflow-hidden rounded-full bg-muted">
        <Each of={props.usage.parts}>
          {(part) => (
            <View
              class={`h-full ${CONTEXT_GROUP_SHADES[part().group]}`}
              style={{ width: `${Math.min(100, share(part().tokens))}%` }}
            />
          )}
        </Each>
      </View>
      <Each of={props.usage.parts}>
        {(part) => (
          <View class="min-h-6 flex-row items-center gap-2">
            <View class={`h-2 w-2 rounded-sm ${CONTEXT_GROUP_SHADES[part().group]}`} />
            <Text class={`flex-1 ${uiText(13)} text-foreground`}>{t(`overview.contextGroup.${part().group}`)}</Text>
            <Text class={`${uiText(13)} text-muted-foreground`}>{tokens(part().tokens)}</Text>
            <Text class={`min-w-11 text-right ${uiText(13)} text-faint`}>{`${share(part().tokens).toFixed(1)}%`}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

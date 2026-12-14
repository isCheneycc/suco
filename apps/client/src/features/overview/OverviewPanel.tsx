// The right panel's overview (models, context, environment and Git, the provider's own sub-agents,
// plus MCP servers and plugins). Models, context and sub-agents come from the loaded conversation; Git is asked of
// the Host and asked again when a turn of the thread ends or the repository's `.git` changes.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { cleanup, computed, effect, openUrl, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import type { GitStatus, McpServer, ModelSelection, Thread } from "@suco/protocol";
import { Chevron, Icon, ProviderIcon, Tag } from "../../components/index.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { conversations } from "../../stores/conversations.ts";
import { formatElapsed } from "../../stores/episodes.ts";
import {
  liveSessions,
  onGitChanged,
  onOrchestrationEvent,
  orchestration,
  providers,
  sessionPlugins,
} from "../../stores/host.ts";
import { pluginsFor } from "../../stores/sessionPlugins.ts";
import { showToast } from "../../stores/toast.ts";
import {
  type ContextGroup,
  type ContextUsage,
  contextUsage,
  type NativeAgent,
  nativeAgents,
  type ParticipatingModel,
  mergeSameModels,
  sameModelKey,
  participatingModels,
  writableScope,
} from "../../stores/overview.ts";
import { WorktreeSection } from "../worktrees/WorktreeSection.tsx";
import { OverviewConflictHint } from "../changes/ConflictNotice.tsx";
import { Line, Section, tokens } from "./parts.tsx";
import { sendMessage } from "../session/actions.ts";
import { modelLabelOf } from "../session/DelegationBlock.tsx";
import { EFFORT_LABELS } from "../session/Pickers.tsx";
import { providerDisplayName, providerMcpStatusCapability } from "../../stores/providerMeta.ts";

/** Keeps slash commands like `/mcp` together so CoreText does not split `/` onto the previous line. */
const preventSlashBreak = (text: string) => text.replace(/\/(?=[A-Za-z0-9_-])/g, "/\u2060");

/** How many plugins show before folding the rest behind "查看更多". */
const PLUGIN_PREVIEW_LIMIT = 5;

const MCP_STATES: Record<McpServer["state"], { label: string; tone: string }> = {
  connected: { label: "已连接", tone: "text-success" },
  starting: { label: "连接中", tone: "text-muted-foreground" },
  failed: { label: "连接失败", tone: "text-destructive" },
  needs_auth: { label: "需要登录", tone: "text-warning" },
  disabled: { label: "已停用", tone: "text-faint" },
  unknown: { label: "状态未知", tone: "text-faint" },
};

type GitLoad = { status: "loading" } | { status: "ready"; git: GitStatus | null } | { status: "failed"; error: string };

export function OverviewPanel(props: {
  thread: Thread;
  /** Floating: as tall as its content up to this, then it scrolls (docked, it fills the column). */
  maxHeight?: number;
  /** A jump away from it (to the changes Tab): the floating overview closes first. */
  onNavigate?: () => void;
}) {
  const thread = () => props.thread;
  const state = () => {
    const load = conversations().get(thread().id);
    return load?.status === "ready" ? load.state : null;
  };
  /** Why the conversation's records cannot be counted yet, kept apart from an empty one. */
  const unavailable = () => {
    const load = conversations().get(thread().id);
    if (!load || load.status === "loading") return "读取中…";
    if (load.status === "failed") return load.forbidden ? "无权查看这个会话的记录" : `读不到会话记录：${load.error}`;
    return null;
  };
  /** Older pages not loaded yet: the totals cover what is loaded. */
  const partial = () => state()?.hasMore === true;
  const running = () =>
    [...(state()?.turns.values() ?? [])].some((t) => t.status === "pending" || t.status === "running");
  const models = computed(() =>
    mergeSameModels(withDelegated(participatingModels(state(), thread()), thread().id), sameModelName, thread().model),
  );
  const context = computed(() => contextUsage(state(), thread()));
  const agents = computed(() => nativeAgents(state()));
  const mode = () => liveSessions().get(thread().id)?.appliedPermissionMode ?? thread().permissionMode;
  const goal = () => {
    const g = liveSessions().get(thread().id)?.goal ?? null;
    return g && g.provider === thread().model.provider ? g : null;
  };
  const project = () => {
    const id = thread().projectId;
    return id === null ? undefined : orchestration().projects.get(id);
  };

  const git = signal<GitLoad>({ status: "loading" });
  let asked = 0;
  const refresh = async (threadId: string, quiet = false) => {
    const ask = ++asked;
    if (!quiet) git.set({ status: "loading" });
    try {
      const status = await connection.request("git.status", { threadId });
      if (ask === asked) git.set({ status: "ready", git: status });
    } catch (error) {
      if (ask === asked) git.set({ status: "failed", error: describeFailure(error) });
    }
  };
  const pluginsExpanded = signal(false);
  effect(() => {
    const id = thread().id;
    untracked(() => {
      pluginsExpanded.set(false);
      void refresh(id);
    });
  });
  const offEvents = onOrchestrationEvent((event) => {
    if (event.type === "turn.completed" && event.payload.threadId === untracked(thread).id)
      void refresh(event.payload.threadId, true);
  });
  const offGit = onGitChanged((top) => {
    const now = untracked(git);
    if (now.status === "ready" && now.git?.top === top) void refresh(untracked(thread).id, true);
  });
  cleanup(() => {
    offEvents();
    offGit();
  });

  const scope = () => {
    const s = writableScope(mode());
    if (s === "computer") return "整台电脑";
    if (s === "none") return "只读";
    return project()?.name ?? "会话文件夹";
  };

  const provider = () => thread().model.provider;
  const snapshot = () => providers()?.find((p) => p.provider === provider());
  const mcpCapability = () => providerMcpStatusCapability(provider(), providers());
  const servers = () => liveSessions().get(thread().id)?.mcpServers ?? null;
  // What the thread's last session of its provider loaded (Claude follows the project's settings), else what the
  // provider reported.
  const plugins = () => pluginsFor(sessionPlugins(), thread().id, provider(), snapshot()?.plugins ?? null);
  const checkingThreadId = signal<string | null>(null);
  const mcpChecking = () => checkingThreadId() === thread().id;
  const checkMcp = async () => {
    if (untracked(mcpCapability).state !== "supported") return;
    const id = untracked(thread).id;
    checkingThreadId.set(id);
    try {
      await connection.request("mcp.status", { threadId: id });
    } catch (error) {
      showToast(`读取 MCP 状态失败：${describeFailure(error)}`, { tone: "error" });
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
      <OverviewConflictHint threadId={thread().id} onNavigate={props.onNavigate} />
      <If when={goal()}>
        {(g) => (
          // The goal while there is one: the line over the composer has the same, cut to one line.
          <Section title="目标" detail={g().iterations > 0 ? `第 ${g().iterations} 轮` : undefined}>
            <Text class={`${uiText("sm", 400, 20)} text-foreground`}>{g().condition}</Text>
            <If when={g().lastReason}>
              {(reason) => (
                <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{`上次检查：${reason()}`}</Text>
              )}
            </If>
          </Section>
        )}
      </If>
      {/* Only when more than one model took part: a lone model is the composer's already, and while the records
          load or fail the context section says so. */}
      <If when={unavailable() === null && models().length > 1}>
        <Section title="模型">
          <View class="flex-row flex-wrap gap-2 pt-0.5">
            <Each of={models()}>{(m) => <ModelAvatar model={m()} />}</Each>
          </View>
          <If when={partial()}>
            <Text class={`${uiText("xs")} text-faint`}>较早的记录还没加载，未计入</Text>
          </If>
        </Section>
      </If>

      <Section
        title="上下文"
        action={
          <If when={context() !== null}>
            <BaseButton
              accessibilityLabel="压缩会话"
              disabled={running()}
              onPress={() => void sendMessage(thread().id, "/compact")}
              class="group -mr-1.5 h-6 shrink-0 flex-row items-center rounded-md px-1.5 hover:bg-accent disabled:opacity-40"
            >
              <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>压缩会话</Text>
            </BaseButton>
          </If>
        }
      >
        <If
          when={context()}
          else={<Text class={`${uiText("sm")} text-muted-foreground`}>{unavailable() ?? "回合结束后显示"}</Text>}
        >
          {(c) => (
            <View class="gap-1.5">
              <Line
                label={c().window ? `已用 ${Math.round((c().used / c().window!) * 100)}%` : "已用"}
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

      <Section title="环境">
        <Line
          icon="laptop"
          label="本机"
          value={project()?.name ?? "会话文件夹"}
          tooltip={orchestration().workspaces.get(thread().workspaceId)?.path}
        />
        <If when={project()}>
          <GitLine load={git()} />
        </If>
        <Line icon="folder" label="可写范围" value={scope()} />
      </Section>

      <Each of={thread().projectId ? [thread().projectId!] : []} key={(id) => id}>
        {(id) => (
          <WorktreeSection
            projectId={id()}
            workspaceId={thread().workspaceId}
            refreshGit={() => void refresh(thread().id, true)}
          />
        )}
      </Each>

      {/* Only while there are some, or the records load or fail: no section that only says there are none. */}
      <If when={unavailable() !== null || agents().length > 0}>
        <Section title="子 Agent">
          <If
            when={agents().length > 0}
            else={<Text class={`${uiText("sm")} text-muted-foreground`}>{unavailable()}</Text>}
          >
            <Each of={agents()}>{(a) => <AgentRow agent={a()} />}</Each>
          </If>
        </Section>
      </If>

      <Section
        title="MCP"
        action={
          <If when={mcpCapability().state === "supported" && servers() === null}>
            <BaseButton
              accessibilityLabel="检查状态"
              busy={mcpChecking()}
              disabled={mcpChecking()}
              onPress={() => void checkMcp()}
              class="group -mr-1.5 h-6 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-accent disabled:opacity-50"
            >
              <Icon name="refresh" size={12} class="text-muted-foreground group-hover:text-foreground" />
              <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>检查状态</Text>
            </BaseButton>
          </If>
        }
      >
        <If
          when={mcpCapability().state === "supported"}
          else={
            <Text class={`${uiText("sm", 400, 20)} text-muted-foreground`}>
              {(() => {
                const cap = mcpCapability();
                return cap.state === "unsupported" ? preventSlashBreak(cap.hint) : "读取中…";
              })()}
            </Text>
          }
        >
          <If when={servers()} else={<Text class={`${uiText("sm")} text-muted-foreground`}>会话开始运行后显示</Text>}>
            {(list) => (
              <If when={list().length > 0} else={<Text class={`${uiText("sm")} text-muted-foreground`}>暂无</Text>}>
                <Each of={list()} key={(s) => s.name}>
                  {(server) => <McpRow server={server()} threadId={thread().id} />}
                </Each>
              </If>
            )}
          </If>
        </If>
      </Section>

      {/* No section for none: one while they are not read yet, or once there are some. */}
      <If when={plugins()?.length !== 0}>
        <Section title="插件">
          <If when={plugins()} else={<Text class={`${uiText("sm")} text-muted-foreground`}>暂未读取</Text>}>
            {(list) => (
              <>
                <Each of={pluginsExpanded() ? list() : list().slice(0, PLUGIN_PREVIEW_LIMIT)}>
                  {(plugin) => (
                    <View class="min-h-6 flex-row items-center gap-2">
                      <Text class={`line-clamp-1 flex-1 ${uiText("sm")} text-foreground`}>{plugin().name}</Text>
                      <If when={plugin().version}>{(v) => <Tag label={v()} />}</If>
                    </View>
                  )}
                </Each>
                <If when={list().length > PLUGIN_PREVIEW_LIMIT}>
                  <BaseButton
                    accessibilityLabel={pluginsExpanded() ? "收起插件列表" : `查看更多插件（共 ${list().length} 个）`}
                    expanded={pluginsExpanded()}
                    onPress={() => pluginsExpanded.set(!pluginsExpanded())}
                    class="group -ml-1.5 mt-0.5 h-6 self-start flex-row items-center rounded-md px-1.5 hover:bg-accent"
                  >
                    <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
                      {pluginsExpanded() ? "收起" : `查看更多（共 ${list().length} 个）`}
                    </Text>
                  </BaseButton>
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
 * Signs in to an MCP server: the provider gives a page to open in the browser; Claude then wants
 * the address the browser lands on pasted back. The end comes on the live stream (`onMcpLogin`).
 */
async function signIn(threadId: string, server: string): Promise<void> {
  let start;
  try {
    start = await connection.request("mcp.login", { threadId, server });
  } catch (error) {
    showToast(`登录 ${server} 失败：${describeFailure(error)}`, { tone: "error" });
    return;
  }
  if (start.authorizationUrl) {
    const opened = await openUrl(start.authorizationUrl).then(
      (result) => result.opened,
      (error: unknown) => {
        showToast(`打不开登录页：${error instanceof Error ? error.message : String(error)}`, { tone: "error" });
        return null;
      },
    );
    if (opened === false) showToast("打不开登录页：没有可以打开它的应用", { tone: "error" });
  }
  if (!start.callbackExpected) return;
  const { action, value } = await AlertDialog.show({
    title: `登录 ${server}`,
    description: "在浏览器完成登录后，把最终跳转的地址粘贴到这里。",
    input: { placeholder: "http://localhost:…", required: true },
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "submit", label: "完成登录" },
    ],
    closeOnEscape: true,
  });
  const callbackUrl = value?.trim() ?? "";
  if (action !== "submit" || callbackUrl === "") return;
  try {
    await connection.request("mcp.submitCallback", { threadId, server, callbackUrl });
  } catch (error) {
    showToast(`登录 ${server} 失败：${describeFailure(error)}`, { tone: "error" });
  }
}

function McpRow(props: { server: McpServer; threadId: string }) {
  const state = () => MCP_STATES[props.server.state];
  return (
    <View class="gap-0.5">
      <View class="min-h-6 flex-row items-center gap-2">
        <Text class={`line-clamp-1 flex-1 ${uiText("sm")} text-foreground`}>{props.server.name}</Text>
        <If when={props.server.toolCount !== null && props.server.state === "connected"}>
          <Text class={`${uiText("xs")} text-faint`}>{`${props.server.toolCount} 个工具`}</Text>
        </If>
        <If
          when={props.server.state === "needs_auth"}
          else={<Text class={`${uiText("xs")} ${state().tone}`}>{state().label}</Text>}
        >
          <BaseButton
            accessibilityLabel={`登录 ${props.server.name}`}
            onPress={() => void signIn(props.threadId, props.server.name)}
            class="rounded-md px-1.5 py-0.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-warning`}>登录</Text>
          </BaseButton>
        </If>
      </View>
      <If when={props.server.error}>
        {(e) => <Text class={`line-clamp-2 ${uiText("xs")} text-destructive`}>{e()}</Text>}
      </If>
    </View>
  );
}

function GitLine(props: { load: GitLoad }) {
  const load = () => props.load;
  const ready = () => {
    const l = load();
    return l.status === "ready" ? l.git : null;
  };
  const failure = () => {
    const l = load();
    return l.status === "failed" ? l.error : null;
  };
  return (
    <View class="min-h-7 flex-row items-center gap-2">
      <Icon name="branch" size={16} class="text-muted-foreground" />
      <Text class={`line-clamp-1 flex-1 font-mono ${uiText("sm")} text-foreground`}>
        {(() => {
          const l = load();
          if (l.status === "loading") return "读取中…";
          if (l.status === "failed") return "读不到 Git 状态";
          if (l.git === null) return "不是 Git 仓库";
          return l.git.branch ?? `分离于 ${l.git.head ?? "?"}`;
        })()}
      </Text>
      <If when={ready()}>
        {(g) => (
          <If when={g().files > 0} else={<Text class={`${uiText("sm")} text-muted-foreground`}>没有改动</Text>}>
            <View class="flex-row gap-1.5">
              <Text class={`${uiText("sm")} text-success`}>{`+${g().added}`}</Text>
              <Text class={`${uiText("sm")} text-destructive`}>{`−${g().removed}`}</Text>
              <Text class={`${uiText("sm")} text-muted-foreground`}>{`${g().files} 个文件`}</Text>
            </View>
          </If>
        )}
      </If>
      <If when={failure()}>{(e) => <Text class={`line-clamp-1 ${uiText("xs")} text-destructive`}>{e()}</Text>}</If>
    </View>
  );
}

function AgentRow(props: { agent: NativeAgent }) {
  const agent = () => props.agent;
  const expanded = signal(false);
  const now = signal(Date.now());
  const timer = setInterval(() => {
    if (agent().endedAt === null) now.set(Date.now());
  }, 1000);
  cleanup(() => clearInterval(timer));
  const status = () => {
    const a = agent();
    switch (a.status) {
      case "running":
        return `运行中 ${formatElapsed(now() - a.startedAt)}`;
      case "completed":
        return `完成 ${formatElapsed((a.endedAt ?? a.startedAt) - a.startedAt)}`;
      case "failed":
        return "失败";
      case "declined":
        return "已拒绝";
      case "interrupted":
        return "已中断";
      case "unknown":
        return "状态未知";
    }
  };
  return (
    <View class="gap-1">
      <BaseButton
        accessibilityLabel={`${agent().name}，${status()}`}
        onPress={() => expanded.set(!expanded())}
        class="-mx-2 min-h-7 flex-row items-center gap-2 rounded-md px-2 py-1 hover:bg-accent"
      >
        <Chevron open={expanded()} size={12} />
        <View class="flex-1">
          <Text class={`line-clamp-1 ${uiText("sm")} text-foreground`}>{agent().name}</Text>
          <View class="flex-row gap-2">
            <If when={agent().type}>
              {(type) => <Text class={`line-clamp-1 shrink ${uiText("xs")} text-muted-foreground`}>{type()}</Text>}
            </If>
            <Text class={`line-clamp-1 ${uiText("xs")} tabular-nums text-muted-foreground`}>{status()}</Text>
          </View>
        </View>
      </BaseButton>
      <If when={expanded()}>
        <View class="ml-5 rounded-md bg-muted px-2.5 py-2">
          <View selectable>
            <Text class={`${uiText("xs")} text-muted-foreground`}>
              {agent().output ?? (agent().status === "running" ? "还在运行，结束后显示结果" : "没有输出")}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}

/** The models of the tasks this conversation delegated, after the ones that worked in it. */
function withDelegated(models: ParticipatingModel[], threadId: string): ParticipatingModel[] {
  const out = models.map((m) => ({ ...m }));
  for (const task of orchestration().tasks.values()) {
    // The child conversation is made when the task first runs (at once, or once allowed) and stays through
    // follow-ups: a task never run (waiting for approval, turned down or stopped before) has none and is no
    // participant, one that ran stays one whatever follows (a follow-up waiting for approval, or turned down).
    // `startedAt` cannot tell: a follow-up waiting for approval clears it.
    if (task.requesterThreadId !== threadId || !orchestration().threads.has(task.childThreadId)) continue;
    const running = task.status === "running";
    const known = out.find(
      (m) => m.selection.provider === task.target.provider && m.selection.model === task.target.model,
    );
    if (known) known.running ||= running;
    else out.push({ selection: task.target, turns: 0, tokens: 0, running, current: false, delegated: true });
  }
  return out;
}

/**
 * What tells two ids of one model apart from two models (`sameModelKey`): the model an alias resolves to, else the
 * catalog's name (an alias and its full id share either).
 */
function sameModelName(selection: ModelSelection): string {
  const models = providers()?.find((p) => p.provider === selection.provider)?.models ?? [];
  return sameModelKey(selection.model, models);
}

const avatarName = (s: ModelSelection) => `${providerDisplayName(s.provider, providers())} ${modelLabelOf(s)}`;

/** One model as a round logo: the current one ringed, a running one circled by a turning dashed ring; details on
 * hover. */
function ModelAvatar(props: { model: ParticipatingModel }) {
  const m = () => props.model;
  const state = () => (m().running ? "运行中" : m().current ? "当前模型" : m().delegated ? "已委派" : "参与过");
  return (
    <View
      accessibilityLabel={`${avatarName(m().selection)}，${state()}`}
      tooltip={
        <View class={`gap-0.5 rounded-lg bg-foreground px-2.5 py-1.5 ${uiFont()}`}>
          <Text class={`${uiText("xs", 500)} text-background`}>{avatarName(m().selection)}</Text>
          <Text class={`${uiText("xs")} text-background/70`}>
            {[
              m().selection.effort ? `推理强度 ${EFFORT_LABELS[m().selection.effort!]}` : null,
              state(),
              m().turns > 0 ? `${tokens(m().tokens)} tokens` : null,
            ]
              .filter(Boolean)
              .join("，")}
          </Text>
        </View>
      }
      class="h-9 w-9 items-center justify-center rounded-full bg-muted"
      style={m().current ? { boxShadow: "inset 0 0 0 1.5px rgba(127, 127, 127, 0.55)" } : undefined}
    >
      <ProviderIcon provider={m().selection.provider} size={20} />
      <If when={m().running}>
        <View
          class="absolute -inset-[3px] rounded-full border-[1.5px] border-primary"
          // With reduced motion the dashed ring stands still: it still says the model is at work.
          style={
            reduceMotion()
              ? { borderStyle: "dashed" }
              : {
                  borderStyle: "dashed",
                  animationName: "spin",
                  animationDuration: "3s",
                  animationIterationCount: "infinite",
                }
          }
        />
      </If>
    </View>
  );
}

/** Context breakdown categories, ordered darkest first for the bar and legend. */
const CONTEXT_GROUP_STYLE: Record<ContextGroup, { label: string; shade: string }> = {
  conversation: { label: "对话", shade: "bg-foreground/70" },
  tools: { label: "工具与 Skills", shade: "bg-foreground/50" },
  system: { label: "系统提示与规则", shade: "bg-foreground/30" },
  other: { label: "其他", shade: "bg-foreground/20" },
};

/** Claude's context by kind: one bar of the window, then a line per kind with its share of the window. */
function ContextParts(props: { usage: ContextUsage; window: number }) {
  const share = (n: number) => (n / props.window) * 100;
  return (
    <View class="gap-0.5">
      <View class="mb-1.5 h-1.5 flex-row gap-0.5 overflow-hidden rounded-full bg-muted">
        <Each of={props.usage.parts}>
          {(part) => (
            <View
              class={`h-full ${CONTEXT_GROUP_STYLE[part().group].shade}`}
              style={{ width: `${Math.min(100, share(part().tokens))}%` }}
            />
          )}
        </Each>
      </View>
      <Each of={props.usage.parts}>
        {(part) => (
          <View class="min-h-6 flex-row items-center gap-2">
            <View class={`h-2 w-2 rounded-sm ${CONTEXT_GROUP_STYLE[part().group].shade}`} />
            <Text class={`flex-1 ${uiText(13)} text-foreground`}>{CONTEXT_GROUP_STYLE[part().group].label}</Text>
            <Text class={`${uiText(13)} text-muted-foreground`}>{tokens(part().tokens)}</Text>
            <Text class={`min-w-11 text-right ${uiText(13)} text-faint`}>{`${share(part().tokens).toFixed(1)}%`}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

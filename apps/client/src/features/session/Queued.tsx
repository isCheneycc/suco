// Queued messages, invitations and system notices at the end of the conversation.
import { uiText } from "../../platform/fonts.ts";
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { QueueEntry } from "@suco/protocol";
import { HOVER_REVEAL, Icon, IconButton, ProviderIcon } from "../../components/index.ts";
import { queuedSystemNotice } from "../../stores/childNotice.ts";
import type { QueuedStatus } from "../../stores/conversation.ts";
import { orchestration } from "../../stores/host.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { showToast } from "../../stores/toast.ts";
import { removeQueued, restoreQueued, resumeQueue, sendQueuedNow } from "./actions.ts";
import { editQueuedInComposer } from "./Composer.tsx";
import { isSlashCommand } from "./composerText.ts";
import { ACTION_ICON, childNotice, UserMessage } from "./Message.tsx";

/** The model working in the thread now, by name (the one a steer goes to). */
function workingModel(threadId: string): string | null {
  const turn = orchestration().activeTurns.get(threadId);
  return turn ? modelDisplayName(turn.model) : null;
}

function QueuedNotice(props: { entry: QueueEntry; status: QueuedStatus }) {
  const notice = () => {
    const { text, references, taskId } = props.entry;
    const task = taskId === null ? undefined : orchestration().tasks.get(taskId);
    return queuedSystemNotice(props.status, task, taskId === null ? childNotice(text, references) : null);
  };
  return (
    <View class="w-full min-w-0 flex-row items-start gap-2 py-1">
      <View class="h-[17px] w-4 shrink-0 items-center justify-center">
        <Icon name="back" size={12} class="text-muted-foreground" />
      </View>
      <Text class={`min-w-0 flex-1 ${uiText("xs", 400, 17)} text-muted-foreground`}>{notice()}</Text>
    </View>
  );
}

function withdraw(entry: QueueEntry) {
  void removeQueued(entry.threadId, entry.id).then((removed) => {
    if (removed) {
      showToast("已撤回", { action: { label: "撤销", run: () => void restoreQueued(entry.threadId, [entry]) } });
    }
  });
}

const STATUS_TEXT: Record<Exclude<QueuedStatus, "steering">, string> = {
  next: "这一轮结束后发送",
  waiting: "排队中",
  paused: "已暂停",
};

/** A model the agent handed the floor (`invite_reply`), waiting its turn: a line, not a message of the user's. */
function QueuedInvite(props: {
  entry: QueueEntry;
  model: NonNullable<QueueEntry["guest"]>["model"];
  status: QueuedStatus;
}) {
  return (
    <View class="min-h-[26px] flex-row items-center justify-end gap-1.5 pr-1">
      <Icon name="clock" size={12} class="text-faint" />
      <ProviderIcon provider={props.model.provider} size={13} />
      <Text class={`${uiText(12.5)} text-faint`}>{`等待 ${modelDisplayName(props.model)} 直接回复`}</Text>
      <If when={props.status === "paused"}>
        <Text class={`${uiText(12.5)} text-faint`}>{STATUS_TEXT.paused}</Text>
      </If>
    </View>
  );
}

export function QueuedMessage(props: { entry: QueueEntry; status: QueuedStatus }) {
  return (
    <If
      when={props.entry.guest?.invitedBy === "agent" ? props.entry.guest : null}
      else={
        <If when={props.entry.origin === "system"} else={<QueuedBubble entry={props.entry} status={props.status} />}>
          <QueuedNotice entry={props.entry} status={props.status} />
        </If>
      }
    >
      {(guest) => <QueuedInvite entry={props.entry} model={guest().model} status={props.status} />}
    </If>
  );
}

function QueuedBubble(props: { entry: QueueEntry; status: QueuedStatus }) {
  const entry = () => props.entry;
  /** Sent to another model for one turn ("本轮 → X"). */
  const guestModel = () => (entry().guest?.invitedBy === "user" ? entry().guest!.model : null);
  const mine = () => entry().origin === "user";
  const model = () => workingModel(entry().threadId);
  const steering = () => props.status === "steering";
  const status = () =>
    props.status === "steering" ? `${model() ?? "模型"} 下一步操作前会看到` : STATUS_TEXT[props.status];
  return (
    <View class="group w-full min-w-0 gap-2">
      <UserMessage
        id={entry().id}
        threadId={entry().threadId}
        text={entry().text}
        fromParent={entry().origin === "agent"}
        references={mine() ? entry().references : []}
        resources={entry().resources}
        provider={guestModel()?.provider ?? orchestration().threads.get(entry().threadId)?.model.provider}
        waiting
      />
      <View class="w-full min-w-0 min-h-[26px] flex-row flex-wrap items-center justify-end gap-1.5 pr-1">
        <If when={mine() && !steering()}>
          <View
            class={`shrink-0 flex-row gap-1.5 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}
            focusWithinStyle={{ opacity: 1 }}
          >
            <IconButton
              icon="pencil"
              label="编辑"
              size="xs"
              iconSize={ACTION_ICON}
              tooltip
              onPress={() => void editQueuedInComposer(entry())}
            />
            <IconButton
              icon="back"
              label="撤回"
              size="xs"
              iconSize={ACTION_ICON}
              tooltip
              onPress={() => withdraw(entry())}
            />
          </View>
        </If>
        <If when={guestModel()}>
          {(m) => (
            <View class="max-w-full flex-row items-center gap-1">
              <ProviderIcon provider={m().provider} size={13} />
              <Text class={`${uiText(12.5)} text-muted-foreground`}>{`本轮 → ${modelDisplayName(m())}`}</Text>
            </View>
          )}
        </If>
        <View class="max-w-full flex-row items-center gap-1.5">
          <Icon name={steering() ? "steer" : "clock"} size={12} class="text-faint" />
          <Text class={`min-w-0 shrink ${uiText(12.5)} text-faint`}>{status()}</Text>
        </View>
        <If when={mine() && !steering() && !isSlashCommand(entry().text) && model()}>
          {(name) => (
            <BaseButton
              accessibilityLabel={`引导 ${name()}`}
              tooltip={`引导 ${name()}`}
              onPress={() => void sendQueuedNow(entry().threadId, entry().id)}
              class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
            >
              <Text class={`${uiText(12.5)} text-muted-foreground`}>引导</Text>
            </BaseButton>
          )}
        </If>
      </View>
    </View>
  );
}

/**
 * The queue held after a stop or a Host restart: go on, or clear the held messages the user queued (undoable:
 * they come back held). A held task message stays; stopping its task withdraws it.
 */
export function QueueHeld(props: { threadId: string; held: readonly QueueEntry[] }) {
  const clearable = () => props.held.filter((e) => e.origin === "user");
  const clear = async () => {
    const removed: QueueEntry[] = [];
    for (const e of clearable()) if (await removeQueued(props.threadId, e.id)) removed.push(e);
    if (removed.length === 0) return;
    showToast(`已清空 ${removed.length} 条排队消息`, {
      action: { label: "撤销", run: () => void restoreQueued(props.threadId, removed) },
    });
  };
  return (
    <View class="flex-row flex-wrap items-center justify-center gap-1 py-1">
      <Text class={`${uiText("xs")} text-faint`}>{`排队已暂停，${props.held.length} 条没有发送`}</Text>
      <BaseButton
        accessibilityLabel="继续发送"
        onPress={() => void resumeQueue(props.threadId)}
        class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
      >
        <Text class={`${uiText("xs")} text-muted-foreground`}>继续发送</Text>
      </BaseButton>
      <If when={clearable().length > 0}>
        <BaseButton
          accessibilityLabel="清空"
          onPress={() => void clear()}
          class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
        >
          <Text class={`${uiText("xs")} text-muted-foreground`}>清空</Text>
        </BaseButton>
      </If>
    </View>
  );
}

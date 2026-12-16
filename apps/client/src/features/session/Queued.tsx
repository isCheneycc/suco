// Queued messages, invitations and system notices at the end of the conversation.
import { uiText } from "../../platform/fonts.ts";
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { QueueEntry } from "@suco/protocol";
import { HOVER_REVEAL, Icon, IconButton, ProviderIcon } from "../../components/index.ts";
import { queuedSystemNotice } from "../../stores/childNotice.ts";
import { classifyHeldQueue, isQueueEntrySkillMismatch, type QueuedStatus } from "../../stores/conversation.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import { removeQueued, restoreQueued, resumeQueue, sendQueuedNow } from "./actions.ts";
import { editQueuedInComposer } from "./Composer.tsx";
import { isSlashCommand } from "./composerText.ts";
import { ACTION_ICON, childNotice, UserMessage } from "./Message.tsx";
import { t, tp } from "../../platform/i18n.ts";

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
      showToast(t("queued.withdrawn"), {
        action: { label: t("queued.undo"), run: () => void restoreQueued(entry.threadId, [entry]) },
      });
    }
  });
}

const statusText = (status: Exclude<QueuedStatus, "steering">) => t(`queued.status.${status}`);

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
      <Text class={`${uiText(12.5)} text-faint`}>
        {t("queued.waitingDirectReply", { model: modelDisplayName(props.model) })}
      </Text>
      <If when={props.status === "paused"}>
        <Text class={`${uiText(12.5)} text-faint`}>{statusText("paused")}</Text>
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
  const archived = () => (orchestration().threads.get(entry().threadId)?.archivedAt ?? null) !== null;
  const model = () => workingModel(entry().threadId);
  const threadProvider = () => orchestration().threads.get(entry().threadId)?.model.provider;
  const activeTurn = () => orchestration().activeTurns.get(entry().threadId);
  const skillMismatch = () => isQueueEntrySkillMismatch(entry(), threadProvider());
  const canSteerActiveTurn = () => {
    const turn = activeTurn();
    if (!turn) return false;
    const guest = entry().guest;
    if (turn.guest === null || guest === null) {
      if (turn.guest !== null || guest !== null) return false;
    } else if (turn.guest.model.provider !== guest.model.provider || turn.guest.model.model !== guest.model.model) {
      return false;
    }
    return !isQueueEntrySkillMismatch(entry(), turn.model.provider);
  };
  const steering = () => props.status === "steering";
  const status = () =>
    props.status === "steering"
      ? t("queued.steeringNotice", { model: model() ?? t("queued.modelFallback") })
      : props.status === "paused" && skillMismatch()
        ? t("queued.pausedSkillProviderChanged")
        : statusText(props.status);
  return (
    <View class="group w-full min-w-0 gap-2">
      <UserMessage
        id={entry().id}
        threadId={entry().threadId}
        text={entry().text}
        fromParent={entry().origin === "agent"}
        references={mine() ? entry().references : []}
        resources={entry().resources}
        skills={mine() ? entry().skills : undefined}
        provider={guestModel()?.provider ?? threadProvider()}
        waiting
      />
      <View class="w-full min-w-0 min-h-[26px] flex-row flex-wrap items-center justify-end gap-1.5 pr-1">
        <If when={mine() && !steering() && !archived()}>
          <View
            class={`shrink-0 flex-row gap-1.5 ${
              props.status === "paused" && skillMismatch()
                ? "opacity-100"
                : `opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`
            }`}
            focusWithinStyle={{ opacity: 1 }}
          >
            <IconButton
              icon="pencil"
              label={t("queued.edit")}
              size="xs"
              iconSize={ACTION_ICON}
              tooltip
              onPress={() => void editQueuedInComposer(entry())}
            />
            <IconButton
              icon="back"
              label={t("queued.withdraw")}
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
              <Text class={`${uiText(12.5)} text-muted-foreground`}>
                {t("queued.thisTurnModel", { model: modelDisplayName(m()) })}
              </Text>
            </View>
          )}
        </If>
        <View class="max-w-full flex-row items-center gap-1.5">
          <Icon name={steering() ? "steer" : "clock"} size={12} class="text-faint" />
          <Text class={`min-w-0 shrink ${uiText(12.5)} text-faint`}>{status()}</Text>
        </View>
        <If
          when={
            mine() && !steering() && !archived() && canSteerActiveTurn() && !isSlashCommand(entry().text)
              ? model()
              : null
          }
        >
          {(name) => (
            <BaseButton
              accessibilityLabel={t("queued.steerModel", { model: name() })}
              tooltip={t("queued.steerModel", { model: name() })}
              onPress={() => void sendQueuedNow(entry().threadId, entry().id)}
              class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
            >
              <Text class={`${uiText(12.5)} text-muted-foreground`}>{t("queued.steer")}</Text>
            </BaseButton>
          )}
        </If>
      </View>
    </View>
  );
}

/**
 * The queue held after a stop, a Host restart, or a skill-provider switch: go on when resumable entries exist,
 * guide the user to switch back or edit when entries are blocked by `skill_provider_changed`, or clear the held
 * messages the user queued (undoable: they come back held). A held task message stays; stopping its task withdraws it.
 */
export function QueueHeld(props: { threadId: string; held: readonly QueueEntry[] }) {
  const thread = () => orchestration().threads.get(props.threadId);
  const archived = () => (thread()?.archivedAt ?? null) !== null;
  const clearable = () => props.held.filter((e) => e.origin === "user");
  const heldInfo = () => classifyHeldQueue(props.held, thread()?.model.provider, thread()?.permissionMode);
  const firstBlockedUserEntry = () => heldInfo().skillBlocked.find((e) => e.origin === "user") ?? null;
  const clear = async () => {
    const removed: QueueEntry[] = [];
    for (const e of clearable()) if (await removeQueued(props.threadId, e.id)) removed.push(e);
    if (removed.length === 0) return;
    showToast(tp("queued.clearedCount.one", "queued.clearedCount.other", removed.length), {
      action: { label: t("queued.undo"), run: () => void restoreQueued(props.threadId, removed) },
    });
  };
  const heldText = () => {
    const info = heldInfo();
    if (info.skillBlocked.length > 0 && info.resumable.length === 0) {
      if (info.blockedProvider) {
        return tp(
          "queued.heldSkillProviderChangedNamed.one",
          "queued.heldSkillProviderChangedNamed.other",
          info.skillBlocked.length,
          { provider: providerDisplayName(info.blockedProvider, providers()) },
        );
      }
      return tp(
        "queued.heldSkillProviderChanged.one",
        "queued.heldSkillProviderChanged.other",
        info.skillBlocked.length,
      );
    }
    if (info.permissionChanged) {
      return tp("queued.heldPermissionChanged.one", "queued.heldPermissionChanged.other", props.held.length);
    }
    if (info.skillBlocked.length > 0) {
      if (info.blockedProvider) {
        return tp(
          "queued.heldSkillProviderChangedNamed.one",
          "queued.heldSkillProviderChangedNamed.other",
          info.skillBlocked.length,
          { provider: providerDisplayName(info.blockedProvider, providers()) },
        );
      }
      return tp(
        "queued.heldSkillProviderChanged.one",
        "queued.heldSkillProviderChanged.other",
        info.skillBlocked.length,
      );
    }
    return tp("queued.heldCount.one", "queued.heldCount.other", props.held.length);
  };
  return (
    <View class="flex-row flex-wrap items-center justify-center gap-1 py-1">
      <Text class={`${uiText("xs")} text-faint`}>{heldText()}</Text>
      <If when={!archived()}>
        <If when={heldInfo().resumable.length > 0}>
          <BaseButton
            accessibilityLabel={t("queued.resumeSending")}
            onPress={() => void resumeQueue(props.threadId)}
            class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.resumeSending")}</Text>
          </BaseButton>
        </If>
        <If when={heldInfo().resumable.length === 0 ? firstBlockedUserEntry() : null}>
          {(blocked) => (
            <BaseButton
              accessibilityLabel={t("queued.edit")}
              onPress={() => void editQueuedInComposer(blocked())}
              class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
            >
              <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.edit")}</Text>
            </BaseButton>
          )}
        </If>
        <If when={clearable().length > 0}>
          <BaseButton
            accessibilityLabel={t("queued.clear")}
            onPress={() => void clear()}
            class="min-h-[26px] justify-center rounded-md px-1.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.clear")}</Text>
          </BaseButton>
        </If>
      </If>
    </View>
  );
}

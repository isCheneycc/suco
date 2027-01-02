// Queued messages, invitations and system notices at the end of the conversation.
import { uiText } from "../../platform/fonts.ts";
import { computed, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { canSteerInto, displayReferences, isQuestionReplyEntry, type QueueEntry } from "@suco/protocol/client";
import { HOVER_REVEAL, Icon, IconButton, ProviderIcon, TooltipText } from "../../components/index.ts";
import { queuedSystemNotice } from "../../stores/childNotice.ts";
import { classifyHeldQueue, isProviderChangedPause, type QueuedStatus } from "../../stores/conversation.ts";
import { orchestration } from "../../stores/host.ts";
import { modelDisplayName } from "../../stores/modelNames.ts";
import { showToast } from "../../stores/toast.ts";
import {
  dismissUncertainQuestionReply,
  removeQueued,
  restoreQueued,
  resumeQueue,
  sendQueuedNow,
  withdrawQueued,
} from "./actions.ts";
import { editQueuedInComposer } from "../../stores/composerPort.ts";
import { isSlashCommand } from "../../stores/composerText.ts";
import type { FlightRow } from "./SendFlightOverlay.tsx";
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
  void withdrawQueued([entry]).then((removed) => {
    if (removed.length) {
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

function QueuedQuestionReply(props: { entry: QueueEntry; status: QueuedStatus }) {
  const entry = () => props.entry;
  const archived = () => (orchestration().threads.get(entry().threadId)?.archivedAt ?? null) !== null;
  const model = () => workingModel(entry().threadId);
  const guestModel = () => (entry().guest?.invitedBy === "user" ? entry().guest!.model : null);
  const threadProvider = () => orchestration().threads.get(entry().threadId)?.model.provider;
  const steering = () => entry().steering || props.status === "steering";
  const dismissing = signal(false);

  const dismiss = async () => {
    if (untracked(dismissing)) return;
    dismissing.set(true);
    try {
      await dismissUncertainQuestionReply(entry().threadId, entry().id);
    } finally {
      dismissing.set(false);
    }
  };

  return (
    <View class="w-full min-w-0 gap-1">
      <UserMessage
        id={entry().id}
        threadId={entry().threadId}
        text={entry().text}
        questionReply={entry().questionReply}
        references={[]}
        resources={entry().resources}
        inlineAssets={entry().inlineAssets}
        failedAssets={entry().failedAssets}
        assetBindingTruncated={entry().assetBindingTruncated}
        provider={guestModel()?.provider ?? threadProvider()}
        waiting
      />
      <View class="w-full min-w-0 min-h-[26px] flex-row flex-wrap items-center justify-end gap-1.5 pr-1">
        <If
          when={steering()}
          else={
            <>
              <View class="max-w-full flex-row items-center gap-1.5">
                <Icon name="warning" size={12} class="shrink-0 text-warning" />
                <Text class={`min-w-0 shrink ${uiText(12.5)} text-warning`}>{t("queued.questionReplyUncertain")}</Text>
              </View>
              <If when={!archived()}>
                <BaseButton
                  accessibilityLabel={t("queued.dismissUncertain")}
                  disabled={dismissing()}
                  busy={dismissing()}
                  onPress={() => void dismiss()}
                  class="min-h-[26px] justify-center rounded-md corner-squircle px-2 hover:bg-accent disabled:opacity-60"
                >
                  <Text class={`${uiText(12.5, 500)} text-foreground`}>{t("queued.dismissUncertain")}</Text>
                </BaseButton>
              </If>
            </>
          }
        >
          <View class="max-w-full flex-row items-center gap-1.5">
            <Icon name="steer" size={12} class="shrink-0 text-faint" />
            <Text class={`min-w-0 shrink ${uiText(12.5)} text-faint`}>
              {t("queued.questionReplySteering", { model: model() ?? t("queued.modelFallback") })}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

export function QueuedMessage(props: { flightRow?: FlightRow; entry: QueueEntry; status: QueuedStatus }) {
  return (
    <If
      when={isQuestionReplyEntry(props.entry)}
      else={
        <If
          when={props.entry.guest?.invitedBy === "agent" ? props.entry.guest : null}
          else={
            <If
              when={props.entry.origin === "system"}
              else={<QueuedBubble flightRow={props.flightRow} entry={props.entry} status={props.status} />}
            >
              <QueuedNotice entry={props.entry} status={props.status} />
            </If>
          }
        >
          {(guest) => <QueuedInvite entry={props.entry} model={guest().model} status={props.status} />}
        </If>
      }
    >
      <QueuedQuestionReply entry={props.entry} status={props.status} />
    </If>
  );
}

function QueuedBubble(props: { flightRow?: FlightRow; entry: QueueEntry; status: QueuedStatus }) {
  const entry = () => props.entry;
  const inFlight = computed(() => props.flightRow?.scope.match(entry().threadId, entry().id, true) != null);
  /** Sent to another model for one turn ("本轮 → X"). */
  const guestModel = () => (entry().guest?.invitedBy === "user" ? entry().guest!.model : null);
  const mine = () => entry().origin === "user";
  const archived = () => (orchestration().threads.get(entry().threadId)?.archivedAt ?? null) !== null;
  const model = () => workingModel(entry().threadId);
  const threadProvider = () => orchestration().threads.get(entry().threadId)?.model.provider;
  const activeTurn = () => orchestration().activeTurns.get(entry().threadId);
  const providerChanged = () => isProviderChangedPause(entry().pauseReason);
  const skillUnavailable = () => entry().pauseReason === "skill_unavailable";
  const skillCheckFailed = () => entry().pauseReason === "skill_check_failed";
  const canSteerActiveTurn = () => canSteerInto(activeTurn(), entry().guest);
  const steering = () => props.status === "steering";
  const preparing = () => props.status === "preparing";
  const status = () =>
    entry().pauseReason === "awaiting_release"
      ? t("queued.awaitingRelease")
      : props.status === "steering"
        ? t("queued.steeringNotice", { model: model() ?? t("queued.modelFallback") })
        : props.status === "paused" && providerChanged()
          ? t("queued.pausedProviderChanged")
          : props.status === "paused" && skillUnavailable()
            ? t("queued.pausedSkillUnavailable")
            : props.status === "paused" && skillCheckFailed()
              ? t("queued.pausedSkillCheckFailed")
              : statusText(props.status);
  return (
    <View class="group w-full min-w-0 gap-1">
      <UserMessage
        id={entry().id}
        threadId={entry().threadId}
        text={entry().text}
        flightRow={props.flightRow}
        session={entry().session}
        fromParent={entry().origin === "agent" && !entry().session}
        references={mine() ? displayReferences(entry()) : []}
        resources={entry().resources}
        inlineAssets={entry().inlineAssets}
        failedAssets={entry().failedAssets}
        assetBindingTruncated={entry().assetBindingTruncated}
        skills={mine() ? entry().skills : undefined}
        provider={guestModel()?.provider ?? threadProvider()}
        waiting
      />
      <View
        class={`w-full min-w-0 min-h-[26px] flex-row flex-wrap items-center justify-end gap-1.5 pr-1 ${
          inFlight()
            ? "pointer-events-none opacity-0"
            : "opacity-100 transition-opacity duration-120 ease-out-strong motion-reduce:transition-none"
        }`}
        disabled={inFlight()}
        accessibilityElementsHidden={inFlight()}
      >
        <If when={entry().session?.kind === "incoming" && !archived()}>
          <If when={entry().pauseReason === "awaiting_release"}>
            <BaseButton
              class="min-h-[26px] justify-center rounded-md px-2 hover:bg-accent"
              onPress={() =>
                void resumeQueue(entry().threadId, {
                  entryIds: [entry().id],
                  releaseMessageId: entry().id,
                  expectedPermissionMode: orchestration().threads.get(entry().threadId)?.permissionMode,
                })
              }
            >
              <Text class={uiText(12.5) + " text-primary"}>{t("queued.releaseMessage")}</Text>
            </BaseButton>
          </If>
          <IconButton
            icon="trash"
            label={t("queued.cancelIncoming")}
            size="xs"
            onPress={() => void removeQueued(entry().threadId, entry().id)}
          />
        </If>
        <If when={mine() && !steering() && !preparing() && !archived()}>
          <View
            class={`shrink-0 flex-row gap-1.5 ${
              props.status === "paused" && skillUnavailable()
                ? "opacity-100"
                : `opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`
            }`}
            focusWithinStyle={{ opacity: 1 }}
          >
            <If when={!entry().uiAction}>
              <IconButton
                icon="pencil"
                label={t("queued.edit")}
                size="xs"
                iconSize={ACTION_ICON}
                tooltip
                onPress={() => void editQueuedInComposer(entry())}
              />
            </If>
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
            mine() &&
            !steering() &&
            !preparing() &&
            !archived() &&
            canSteerActiveTurn() &&
            !isSlashCommand(entry().text)
              ? model()
              : null
          }
        >
          {(name) => (
            <BaseButton
              accessibilityLabel={t("queued.steerModel", { model: name() })}
              tooltip={<TooltipText text={t("queued.steerModel", { model: name() })} />}
              onPress={() => void sendQueuedNow(entry().threadId, entry().id)}
              class="min-h-[26px] justify-center rounded-md corner-squircle px-1.5 hover:bg-accent"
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
 * The queue held after a stop, a Host restart, or an unavailable skill: go on when resumable entries exist,
 * guide the user to edit or switch models when entries paused for `skill_unavailable`, or clear the held
 * messages the user queued (undoable: they come back held). A held task message stays; stopping its task withdraws it.
 */
export function QueueHeld(props: { threadId: string; held: readonly QueueEntry[] }) {
  const thread = () => orchestration().threads.get(props.threadId);
  const archived = () => (thread()?.archivedAt ?? null) !== null;
  const clearable = () => props.held.filter((e) => e.origin === "user");
  const heldInfo = () => classifyHeldQueue(props.held, thread()?.permissionMode);
  const firstSkillUnavailableUserEntry = () =>
    heldInfo().skillUnavailable.find((e) => e.origin === "user" && !e.uiAction) ?? null;
  const clear = async () => {
    const threadId = props.threadId;
    const removed = await withdrawQueued(clearable());
    if (removed.length === 0) return;
    showToast(tp("queued.clearedCount.one", "queued.clearedCount.other", removed.length), {
      action: { label: t("queued.undo"), run: () => void restoreQueued(threadId, removed) },
    });
  };
  const heldText = () => {
    const info = heldInfo();
    if (info.providerChanged.length > 0) {
      if (info.permissionChanged) {
        return tp(
          "queued.heldProviderAndPermissionChanged.one",
          "queued.heldProviderAndPermissionChanged.other",
          info.resumable.length,
        );
      }
      return tp("queued.heldProviderChanged.one", "queued.heldProviderChanged.other", info.resumable.length);
    }
    if (info.permissionChanged) {
      return tp("queued.heldPermissionChanged.one", "queued.heldPermissionChanged.other", props.held.length);
    }
    if (info.skillUnavailable.length > 0) {
      return tp("queued.heldSkillUnavailable.one", "queued.heldSkillUnavailable.other", info.skillUnavailable.length);
    }
    if (info.skillCheckFailed.length > 0) {
      return tp("queued.heldSkillCheckFailed.one", "queued.heldSkillCheckFailed.other", info.skillCheckFailed.length);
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
            class="min-h-[26px] justify-center rounded-md corner-squircle px-1.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.resumeSending")}</Text>
          </BaseButton>
        </If>
        <If when={firstSkillUnavailableUserEntry()}>
          {(blocked) => (
            <If when={!blocked().uiAction}>
              <BaseButton
                accessibilityLabel={t("queued.edit")}
                onPress={() => void editQueuedInComposer(blocked())}
                class="min-h-[26px] justify-center rounded-md corner-squircle px-1.5 hover:bg-accent"
              >
                <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.edit")}</Text>
              </BaseButton>
            </If>
          )}
        </If>
        <If when={clearable().length > 0}>
          <BaseButton
            accessibilityLabel={t("queued.clear")}
            onPress={() => void clear()}
            class="min-h-[26px] justify-center rounded-md corner-squircle px-1.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-muted-foreground`}>{t("queued.clear")}</Text>
          </BaseButton>
        </If>
      </If>
    </View>
  );
}

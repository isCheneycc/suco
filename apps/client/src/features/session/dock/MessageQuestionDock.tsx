// Non-blocking message-attached structured question responder rendered in ComposerDock Layer 4
// (`source: "ephemeral"`, strictly lower priority than every `RuntimeRequest`).
// Reuses `QuestionFields`, `QuestionStepperHeader`, `CollapsedPromptBar`, and `QuestionDraft` pure helpers
// while keeping its own narrow transport (`thread.replyMessageQuestion` / `queue.remove`),
// never stealing focus or non-editing pane shortcuts.
import {
  cleanup,
  computed,
  effect,
  type InputRef,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
} from "nsh";
import { MESSAGE_QUESTION_ANSWER_MAX_LENGTH, type Task } from "@suco/protocol/client";
import { Icon } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { liveSessions, messageQuestionSessions, orchestration } from "../../../stores/host.ts";
import {
  buildMessageQuestionAnswers,
  deriveMessageQuestionStates,
  isMessageQuestionDraftEdited,
  messageQuestionToUserInputQuestion,
  nextMessageQuestionAdvanceIndex,
  resolveMessageQuestionStep,
} from "../../../stores/messageQuestions.ts";
import {
  EMPTY_QUESTION_DRAFT,
  type EphemeralMessageQuestionDockItem,
  promptCollapsedSummaryForItem,
  questionBodyMaxHeight,
  type QuestionDraft,
  selectSingleOption,
  selectSingleOther,
  setFreeText,
  setOtherText,
} from "../../../stores/promptDock.ts";
import { dismissUncertainQuestionReply, replyMessageQuestion } from "../actions.ts";
import { ownsKeys, type Pane } from "../panes.ts";
import { CollapsedPromptBar, DockActionButton, PromptHeaderControls, PromptSourceBanner } from "./ApprovalDock.tsx";
import type { PromptQueueNav } from "./promptRegistry.tsx";
import { QuestionFields, QuestionStepperHeader } from "./QuestionDock.tsx";

export interface MessageQuestionDockProps {
  item: () => EphemeralMessageQuestionDockItem;
  pane: Pane;
  hasOtherDockLayers: () => boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
}

export function MessageQuestionDock(props: MessageQuestionDockProps) {
  const inputFocused = signal(false);
  const composing = signal(false);
  const pendingFocusQuestionIndex = signal<number | null>(null);
  const dismissingId = signal<string | null>(null);
  let activeInputRef: InputRef | undefined;
  let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;

  const clearPendingFocus = () => {
    if (pendingFocusTimer !== null) {
      clearTimeout(pendingFocusTimer);
      pendingFocusTimer = null;
    }
    pendingFocusQuestionIndex.set(null);
  };

  cleanup(() => {
    unmounted = true;
    clearPendingFocus();
  });

  const liveGroup = computed(() => {
    const it = props.item();
    return liveSessions()
      .get(it.threadId)
      ?.messageQuestions?.find((g) => g.sourceItemId === it.sourceItemId);
  });

  const storedDraft = computed(() => {
    const it = props.item();
    return messageQuestionSessions.draftOf(it.threadId, it.sourceItemId);
  });

  const derived = computed(() => {
    const it = props.item();
    return deriveMessageQuestionStates({
      threadId: it.threadId,
      sourceItemId: it.sourceItemId,
      questionCount: it.questions.length,
      liveGroup: liveGroup(),
      queue: orchestration().queues.get(it.threadId),
      dispatching: messageQuestionSessions.dispatching(),
      confirmedAnswered: messageQuestionSessions.confirmedAnswered(),
    });
  });

  const getDraft = (questionIndex: number): QuestionDraft => {
    const map = storedDraft()?.byIndex;
    return map && Object.hasOwn(map, questionIndex) ? map[questionIndex]! : EMPTY_QUESTION_DRAFT;
  };

  const visibleIndices = () => derived().visible;

  const activeQuestionIndex = computed(() => {
    const preferred = storedDraft()?.stepIndex ?? 0;
    return resolveMessageQuestionStep(visibleIndices(), preferred, derived().open);
  });

  const activePosition = computed(() => {
    const idx = visibleIndices().indexOf(activeQuestionIndex());
    return idx >= 0 ? idx : 0;
  });

  const groupMeta = () => {
    const it = props.item();
    return {
      threadId: it.threadId,
      sourceItemId: it.sourceItemId,
      turnId: it.turnId,
      ordinal: it.ordinal,
      questions: it.questions,
    };
  };

  const setActiveQuestionIndex = (questionIndex: number) => {
    messageQuestionSessions.setStepIndex(groupMeta(), questionIndex);
  };

  const built = computed(() => {
    const it = props.item();
    return buildMessageQuestionAnswers(it.questions, derived().open, getDraft);
  });

  const currentIsInFlight = () => derived().inFlight.has(activeQuestionIndex());
  const currentUncertainEntry = () => derived().uncertain.get(activeQuestionIndex()) ?? null;
  const currentLocked = () => currentIsInFlight() || currentUncertainEntry() !== null;
  const currentTooLong = () => built().tooLongIndices.includes(activeQuestionIndex());
  const anyTooLong = () => built().tooLongIndices.length > 0;
  const anyInFlight = () => derived().inFlight.size > 0;
  const canSubmit = () => built().answers.length > 0 && !anyTooLong();

  const sourceThread = () => orchestration().threads.get(props.item().threadId);
  const sourceArchived = () => (sourceThread()?.archivedAt ?? null) !== null;

  const focusOtherInput = (questionIndex: number) => {
    clearPendingFocus();
    pendingFocusQuestionIndex.set(questionIndex);
    pendingFocusTimer = setTimeout(() => {
      pendingFocusTimer = null;
      if (unmounted || untracked(props.collapsed)) return;
      if (untracked(activeQuestionIndex) !== questionIndex) return;
      if (!untracked(inputFocused)) activeInputRef?.focus();
      pendingFocusQuestionIndex.set(null);
    }, 0);
  };

  const updateCurrentDraft = (questionIndex: number, updater: (prev: QuestionDraft) => QuestionDraft) => {
    if (unmounted) return;
    const state = untracked(derived);
    if (!state.open.includes(questionIndex)) return;
    messageQuestionSessions.updateDraft(groupMeta(), questionIndex, updater);
  };

  const chooseOption = (questionIndex: number, optionId: string) => {
    if (unmounted) return;
    const state = untracked(derived);
    if (!state.open.includes(questionIndex)) return;
    updateCurrentDraft(questionIndex, (d) => selectSingleOption(d, optionId));
    const nextIdx = nextMessageQuestionAdvanceIndex(
      untracked(props.item).questions,
      state.open,
      questionIndex,
      getDraft,
    );
    if (nextIdx !== null) setActiveQuestionIndex(nextIdx);
  };

  const chooseOther = (questionIndex: number) => {
    if (unmounted) return;
    const state = untracked(derived);
    if (!state.open.includes(questionIndex)) return;
    updateCurrentDraft(questionIndex, selectSingleOther);
    focusOtherInput(questionIndex);
  };

  const submitAnswers = async () => {
    const it = untracked(props.item);
    const { answers, tooLongIndices } = untracked(built);
    if (answers.length === 0 || tooLongIndices.length > 0) return;
    await replyMessageQuestion(it.threadId, it.sourceItemId, answers);
  };

  const handleInputSubmit = () => {
    if (!ownsKeys(props.pane) || untracked(props.collapsed) || untracked(composing) || untracked(currentLocked)) return;
    const openList = untracked(derived).open;
    const curIdx = untracked(activeQuestionIndex);
    const pos = openList.indexOf(curIdx);
    const it = untracked(props.item);
    if (pos >= 0 && pos < openList.length - 1) {
      if (isMessageQuestionDraftEdited(it.questions[curIdx], getDraft(curIdx))) {
        setActiveQuestionIndex(openList[pos + 1]!);
        return;
      }
    }
    if (untracked(canSubmit)) void submitAnswers();
  };

  const dismissUncertain = async (entryId: string) => {
    if (untracked(dismissingId) !== null) return;
    dismissingId.set(entryId);
    try {
      await dismissUncertainQuestionReply(untracked(props.item).threadId, entryId);
    } finally {
      if (!unmounted) dismissingId.set(null);
    }
  };

  // Blur active input cleanly on collapse so hidden fields never keep focus.
  effect(() => {
    if (!props.collapsed()) return;
    clearPendingFocus();
    activeInputRef?.blur();
    activeInputRef = undefined;
    inputFocused.set(false);
    composing.set(false);
  });

  // Focus-safe Escape ONLY while an <Input> inside this dock is focused and not IME composing.
  // Never binds global non-editing shortcuts so composer input and pane Esc-to-stop stay untouched.
  effect(() => {
    if (!ownsKeys(props.pane) || props.collapsed() || !inputFocused() || composing()) return;
    cleanup(
      keymap.bind(
        "escape",
        () => {
          activeInputRef?.blur();
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  const bodyMaxHeight = () => questionBodyMaxHeight(props.pane, windowSize().height, props.hasOtherDockLayers());
  const originalTotal = () => props.item().questions.length;
  const collapsedExtraMeta = () => (originalTotal() > 1 ? `${activeQuestionIndex() + 1}/${originalTotal()}` : null);
  const stepTitle = (qIdx: number) =>
    originalTotal() === 1 ? t("dock.questionDefaultSingle") : t("dock.questionNumber", { number: qIdx + 1 });

  return (
    <If
      when={!props.collapsed()}
      else={
        <CollapsedPromptBar
          summary={promptCollapsedSummaryForItem(props.item(), activeQuestionIndex())}
          extraMeta={collapsedExtraMeta()}
          source={props.source}
          queueNav={props.queueNav}
          busy={false}
          onExpand={props.onToggleCollapse}
        />
      }
    >
      <If when={props.source?.()}>{(task) => <PromptSourceBanner task={task()} busy={false} />}</If>

      {/* Header: single question title OR multi-question stepper preserving original 1-based numbers */}
      <View class="min-h-9 flex-row items-center gap-1.5 border-b border-border/70 pl-3 pr-2 py-1.5">
        <If
          when={visibleIndices().length > 1}
          else={
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Text class={`line-clamp-1 shrink ${uiText(13, 500)} text-foreground`}>
                {stepTitle(activeQuestionIndex())}
              </Text>
              <If when={originalTotal() > 1}>
                <Text class={`shrink-0 ${uiText(11.5)} tabular-nums text-muted-foreground`}>
                  {`${activeQuestionIndex() + 1}/${originalTotal()}`}
                </Text>
              </If>
            </View>
          }
        >
          <QuestionStepperHeader
            pane={props.pane}
            steps={visibleIndices().map((qIdx) => ({
              key: String(qIdx),
              number: qIdx + 1,
              title: props.item().questions[qIdx]?.title ?? stepTitle(qIdx),
              answered: isMessageQuestionDraftEdited(props.item().questions[qIdx], getDraft(qIdx)),
            }))}
            activeKey={String(activeQuestionIndex())}
            totalCount={originalTotal()}
            disabled={false}
            canPrev={activePosition() > 0}
            canNext={activePosition() < visibleIndices().length - 1}
            onSelect={(key) => setActiveQuestionIndex(Number(key))}
            onPrev={() => {
              const prevIdx = visibleIndices()[activePosition() - 1];
              if (prevIdx !== undefined) setActiveQuestionIndex(prevIdx);
            }}
            onNext={() => {
              const nextIdx = visibleIndices()[activePosition() + 1];
              if (nextIdx !== undefined) setActiveQuestionIndex(nextIdx);
            }}
          />
        </If>
        <PromptHeaderControls queueNav={props.queueNav} busy={false} onCollapse={props.onToggleCollapse} />
      </View>

      {/* Scrollable body */}
      <Scroll style={{ maxHeight: bodyMaxHeight() }} contentClass="gap-2 px-3 py-2.5">
        <Each
          of={(() => {
            const qIdx = activeQuestionIndex();
            const q = props.item().questions[qIdx];
            return q ? [{ qIdx, q }] : [];
          })()}
          key={(entry) => `${props.item().threadId}:${props.item().sourceItemId}:${entry.qIdx}`}
        >
          {(entry) => {
            const qIdx = () => entry().qIdx;
            const adapted = () => messageQuestionToUserInputQuestion(entry().q, qIdx());
            cleanup(() => {
              clearPendingFocus();
              activeInputRef = undefined;
              inputFocused.set(false);
              composing.set(false);
            });
            return (
              <>
                <Text class={`${uiText(13.5, 500, 19)} text-foreground`}>{entry().q.title}</Text>

                <If when={currentIsInFlight()}>
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="steer" size={12} class="shrink-0 text-faint" />
                    <Text class={`min-w-0 flex-1 ${uiText("xs", 400, 17)} text-muted-foreground`}>
                      {t("dock.messageQuestionSending")}
                    </Text>
                  </View>
                </If>

                <If when={currentUncertainEntry()}>
                  {(uncertainEntry) => (
                    <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-md bg-warning/10 px-2.5 py-1.5">
                      <View class="min-w-0 flex-1 flex-row items-start gap-1.5">
                        <Icon name="warning" size={12} class="mt-0.5 shrink-0 text-warning" />
                        <Text class={`min-w-0 flex-1 ${uiText("xs", 400, 17)} text-warning`}>
                          {t("dock.messageQuestionUncertain")}
                        </Text>
                      </View>
                      <If when={!sourceArchived()}>
                        <DockActionButton
                          label={t("queued.dismissUncertain")}
                          variant="secondary"
                          disabled={dismissingId() !== null}
                          busy={dismissingId() === uncertainEntry().id}
                          onPress={() => void dismissUncertain(uncertainEntry().id)}
                        />
                      </If>
                    </View>
                  )}
                </If>

                <QuestionFields
                  question={adapted()}
                  draft={getDraft(qIdx())}
                  disabled={currentLocked()}
                  showOptionIndex={false}
                  autoFocusOther={pendingFocusQuestionIndex() === qIdx()}
                  onSelectOption={(optionId) => chooseOption(qIdx(), optionId)}
                  onSelectOther={() => chooseOther(qIdx())}
                  onChangeOtherText={(value) => updateCurrentDraft(qIdx(), (d) => setOtherText(d, value, "single"))}
                  onChangeFreeText={(value) => updateCurrentDraft(qIdx(), (d) => setFreeText(d, value))}
                  onSubmitInput={handleInputSubmit}
                  onInputRef={(ref) => {
                    activeInputRef = ref;
                  }}
                  onFocusInput={() => {
                    if (unmounted || untracked(currentLocked)) return;
                    if (untracked(pendingFocusQuestionIndex) === qIdx()) pendingFocusQuestionIndex.set(null);
                    inputFocused.set(true);
                  }}
                  onBlurInput={() => {
                    inputFocused.set(false);
                    composing.set(false);
                  }}
                  onCompositionChange={(c) => composing.set(c)}
                />

                <If when={currentTooLong()}>
                  <Text class={`${uiText("xs")} text-destructive`}>
                    {t("dock.messageQuestionAnswerTooLong", { max: MESSAGE_QUESTION_ANSWER_MAX_LENGTH })}
                  </Text>
                </If>
              </>
            );
          }}
        </Each>
      </Scroll>

      {/* Footer: navigation + explicit submit (never auto-submits) */}
      <View class="flex-row items-center justify-end gap-1.5 border-t border-border/70 px-3 py-2">
        <If when={visibleIndices().length > 1 && activePosition() > 0}>
          <DockActionButton
            label={t("dock.previousQuestion")}
            variant="secondary"
            onPress={() => {
              const prevIdx = visibleIndices()[activePosition() - 1];
              if (prevIdx !== undefined) setActiveQuestionIndex(prevIdx);
            }}
          />
        </If>
        <If when={visibleIndices().length > 1 && activePosition() < visibleIndices().length - 1}>
          <DockActionButton
            label={t("dock.nextQuestion")}
            variant="secondary"
            onPress={() => {
              const nextIdx = visibleIndices()[activePosition() + 1];
              if (nextIdx !== undefined) setActiveQuestionIndex(nextIdx);
            }}
          />
        </If>
        <DockActionButton
          label={originalTotal() === 1 ? t("dock.confirm") : t("dock.submit")}
          variant="primary"
          busy={anyInFlight() && built().answers.length === 0}
          disabled={!canSubmit()}
          onPress={() => void submitAnswers()}
        />
      </View>
    </If>
  );
}

// Interactive agent question card (`user_input`) rendered in ComposerDock Layer 4, plus compact settled card for
// the conversation timeline (`SettledQuestionCard`). Supports single/multiple choice, "其他", free text, and
// masked secret input (secret drafts stay strictly component-local and are wiped on unmount / reset / submit).
import { codeFont, uiEmphasis, uiText } from "../../../platform/fonts.ts";
import {
  cleanup,
  computed,
  effect,
  type InputRef,
  keymap,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { RuntimeRequestRecord, Task, UserInputQuestion } from "@suco/protocol/client";
import { Icon, RADIUS, SURFACE, TooltipText } from "../../../components/index.ts";
import { modalOpen } from "../../../platform/modals.ts";
import { onOrchestrationReset, orchestrationSync } from "../../../stores/host.ts";
import {
  beginPauseRequest,
  buildUserInputSubmitAnswer,
  canSubmitUserInput,
  distinctQuestionHeader,
  EMPTY_QUESTION_DRAFT,
  finishPauseRequest,
  formatSettledQuestionAnswer,
  isAutoResolvePaused,
  isQuestionAnswered,
  nextAutoAdvanceStep,
  nonBlockingCountdownSeconds,
  questionBodyMaxHeight,
  questionDraftOf,
  questionStepPreviewTitle,
  selectSingleOption,
  selectSingleOther,
  setFreeText,
  setOtherText,
  shouldRequestAutoResolvePause,
  toggleMultipleOption,
  toggleMultipleOther,
  useCompactQuestionStepNumbers,
  type QuestionDraft,
  type UserInputDockDraft,
  type UserInputRequest,
} from "../../../stores/promptDock.ts";
import { userInputQuestionText } from "../../../stores/requestSpecs.ts";
import {
  CollapsedPromptBar,
  DockActionButton,
  dockResponder,
  PromptHeaderControls,
  PromptSourceBanner,
  SettledStatus,
} from "./ApprovalDock.tsx";
import type { PromptQueueNav } from "./promptRegistry.tsx";
import { pauseAutoResolve } from "../actions.ts";
import { activePane, ownsKeys, type Pane, paneEditorFocused, paneFindOpen } from "../panes.ts";
import { t } from "../../../platform/i18n.ts";

export interface QuestionDockProps {
  record: RuntimeRequestRecord;
  request: UserInputRequest;
  pane: Pane;
  hasOtherDockLayers: boolean;
  source?: () => Task | undefined;
  collapsed: () => boolean;
  onToggleCollapse: () => void;
  queueNav?: PromptQueueNav;
}

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export function OptionMark(props: { index: number; multiple: boolean; selected: boolean; showIndex?: boolean }) {
  return (
    <View class="h-[18px] shrink-0 flex-row items-center gap-1.5">
      <If when={props.showIndex !== false}>
        <Text class={`w-3 text-center ${uiText(11.5)} tabular-nums text-muted-foreground`}>{props.index + 1}</Text>
      </If>
      <View
        class={`size-[14px] items-center justify-center border ${props.multiple ? RADIUS.xs : "rounded-full"} ${props.selected ? "border-primary" : "border-muted-foreground/60"}`}
      >
        <If when={props.selected}>
          <If when={props.multiple} else={<View class="size-2 rounded-full bg-primary" />}>
            <Icon name="check" size={12} class="text-primary" />
          </If>
        </If>
      </View>
    </View>
  );
}

export interface QuestionStepDescriptor {
  readonly key: string;
  /** 1-based original question number shown on tabs and counters. */
  readonly number: number;
  readonly title: string | null;
  readonly answered: boolean;
}

/** Shared compact segmented multi-question header stepper for both main and side panes. */
export function QuestionStepperHeader(props: {
  pane: Pane;
  steps: readonly QuestionStepDescriptor[];
  activeKey: string;
  disabled: boolean;
  onSelect: (key: string) => void;
}) {
  const compact = () => useCompactQuestionStepNumbers(props.pane, props.steps.length);
  const stepNodes = new Map<string, ViewRef>();
  const activeMountTick = signal(0);

  effect(() => {
    const key = props.activeKey;
    compact();
    activeMountTick();
    stepNodes.get(key)?.reveal({ horizontal: "nearest", animated: !untracked(reduceMotion) });
  });

  return (
    <Scroll horizontal class="min-w-0 flex-1" contentClass="flex-row items-center">
      <View class={SURFACE.segmentCompactTrack} role="radiogroup" accessibilityLabel={t("dock.questionDefaultSingle")}>
        <Each of={props.steps} key={(step) => step.key}>
          {(step) => {
            const key = untracked(step).key;
            cleanup(() => {
              stepNodes.delete(key);
            });
            const active = () => step().key === props.activeKey;
            const stepNumberLabel = () => t("dock.questionNumber", { number: step().number });
            const label = () => (compact() ? String(step().number) : stepNumberLabel());
            const previewText = () => {
              const title = step().title;
              if (!title) return null;
              const base = `${step().number}. ${title}`;
              return step().answered ? t("dock.stepAnsweredSuffix", { step: base }) : base;
            };
            const accessibilityLabel = () => {
              const tip = previewText();
              if (tip) return tip;
              const base = stepNumberLabel();
              return step().answered ? t("dock.stepAnsweredSuffix", { step: base }) : base;
            };
            return (
              <View
                class="shrink-0"
                ref={(node) => {
                  stepNodes.set(key, node);
                  if (key === untracked(() => props.activeKey)) {
                    activeMountTick.set(untracked(activeMountTick) + 1);
                  }
                }}
              >
                <BaseButton
                  role="radio"
                  accessibilityState={{ checked: active() }}
                  accessibilityLabel={accessibilityLabel()}
                  tooltip={
                    step().title ? <TooltipText text={previewText() ?? ""} placement="top" maxLines={3} /> : undefined
                  }
                  selected={active()}
                  disabled={props.disabled}
                  onPress={() => props.onSelect(step().key)}
                  class={`group h-[22px] ${compact() ? "min-w-[24px] px-1.5" : "px-2"} flex-row items-center justify-center gap-1 ${SURFACE.segmentCompactItem} selected:bg-control-active selected:shadow-sm disabled:opacity-50`}
                >
                  <Text
                    class={`${uiText(11.5)} tabular-nums text-muted-foreground group-hover:text-foreground group-selected:${uiEmphasis()} group-selected:text-foreground`}
                  >
                    {label()}
                  </Text>
                  <If when={step().answered}>
                    <Icon name="check" size={12} class="shrink-0 text-success" />
                  </If>
                </BaseButton>
              </View>
            );
          }}
        </Each>
      </View>
    </Scroll>
  );
}

/** Shared option list, "其他" custom text input, and free-text / secret input fields reused by both question docks. */
export function QuestionFields(props: {
  question: UserInputQuestion;
  draft: QuestionDraft;
  disabled: boolean;
  showOptionIndex?: boolean;
  autoFocusOther: boolean;
  autoFocusSecretText?: boolean;
  revealed?: boolean;
  onToggleReveal?: () => void;
  onSelectOption: (optionId: string) => void;
  onSelectOther: () => void;
  onChangeOtherText: (value: string) => void;
  onChangeFreeText: (value: string) => void;
  onSubmitInput: () => void;
  onInputRef: (ref: InputRef | undefined) => void;
  onFocusInput: () => void;
  onBlurInput: () => void;
  onCompositionChange: (composing: boolean) => void;
}) {
  const q = () => props.question;
  const qDraft = () => props.draft;
  const showIdx = () => props.showOptionIndex !== false;

  return (
    <>
      {/* Choice list for single / multiple */}
      <If when={q().mode === "single" || q().mode === "multiple"}>
        <View class="gap-1">
          <Each of={q().options} key={(opt) => `${q().id}:${opt.id}`}>
            {(opt, idx) => {
              const selected = () =>
                q().mode === "single"
                  ? !qDraft().otherSelected && qDraft().optionIds[0] === opt().id
                  : qDraft().optionIds.includes(opt().id);
              return (
                <BaseButton
                  accessibilityLabel={opt().label}
                  disabled={props.disabled}
                  onPress={() => props.onSelectOption(opt().id)}
                  role={q().mode === "multiple" ? "checkbox" : "radio"}
                  accessibilityState={{ checked: selected() }}
                  class={`-mx-2 min-h-8 flex-row items-start gap-2 ${RADIUS.lg} px-2 py-[7px] hover:bg-accent/70 dark:hover:bg-foreground/6 disabled:opacity-60`}
                >
                  <OptionMark
                    index={idx()}
                    multiple={q().mode === "multiple"}
                    selected={selected()}
                    showIndex={showIdx()}
                  />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class={`${uiText(13, 500, 18)} text-foreground`}>{opt().label}</Text>
                    <If when={opt().description}>
                      {(desc) => <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{desc()}</Text>}
                    </If>
                    <If when={opt().preview}>
                      {(preview) => (
                        <View class="mt-0.5 pl-2">
                          <Text class={`${codeFont()} ${uiText(11.5, 400, 16)} text-muted-foreground`}>
                            {preview()}
                          </Text>
                        </View>
                      )}
                    </If>
                  </View>
                </BaseButton>
              );
            }}
          </Each>

          {/* "其他" custom text row */}
          <If when={q().allowOther}>
            <View>
              <BaseButton
                accessibilityLabel={t("dock.otherOption")}
                role={q().mode === "multiple" ? "checkbox" : "radio"}
                accessibilityState={{ checked: qDraft().otherSelected }}
                disabled={props.disabled}
                onPress={props.onSelectOther}
                class={`-mx-2 min-h-8 flex-row items-center gap-2 ${RADIUS.lg} px-2 py-[7px] hover:bg-accent/70 dark:hover:bg-foreground/6 disabled:opacity-60`}
              >
                <OptionMark
                  index={q().options.length}
                  multiple={q().mode === "multiple"}
                  selected={qDraft().otherSelected}
                  showIndex={showIdx()}
                />
                <Text class={`${uiText(13, 500)} text-foreground`}>{t("dock.otherOption")}</Text>
                <If when={!qDraft().otherSelected}>
                  <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-faint`}>
                    {t("dock.customReplyPlaceholder")}
                  </Text>
                </If>
              </BaseButton>

              <If when={qDraft().otherSelected}>
                <View class={`${showIdx() ? "pl-10" : "pl-6"} pb-2`}>
                  <If
                    when={q().isSecret}
                    else={
                      <Input
                        ref={(r) => props.onInputRef(r ?? undefined)}
                        autoFocus={props.autoFocusOther}
                        accessibilityLabel={t("dock.customReplyA11y")}
                        placeholder={t("dock.customReplyInputPlaceholder")}
                        multiline
                        submitBehavior="submit"
                        value={qDraft().otherText}
                        readonly={props.disabled}
                        onChange={({ value }) => props.onChangeOtherText(value)}
                        onSubmit={props.onSubmitInput}
                        onFocus={props.onFocusInput}
                        onBlur={props.onBlurInput}
                        onCompositionChange={({ composing }) => props.onCompositionChange(composing)}
                        class={`min-h-[44px] max-h-24 border-b border-input focus:border-ring py-1.5 ${uiText(13)} text-foreground`}
                      />
                    }
                  >
                    <View class="flex-row items-center gap-1.5">
                      <Input
                        ref={(r) => props.onInputRef(r ?? undefined)}
                        autoFocus={props.autoFocusOther}
                        accessibilityLabel={t("dock.secretReplyA11y")}
                        placeholder={t("dock.secretPlaceholder")}
                        masked={!props.revealed}
                        autoComplete="off"
                        autoCorrect={false}
                        spellCheck={false}
                        autoCapitalize="none"
                        submitBehavior="submit"
                        value={qDraft().otherText}
                        readonly={props.disabled}
                        onChange={({ value }) => props.onChangeOtherText(value)}
                        onSubmit={props.onSubmitInput}
                        onFocus={props.onFocusInput}
                        onBlur={props.onBlurInput}
                        onCompositionChange={({ composing }) => props.onCompositionChange(composing)}
                        class={`min-h-8 min-w-0 flex-1 border-b border-input focus:border-ring ${uiText(13)} text-foreground`}
                      />
                      <BaseButton
                        accessibilityLabel={props.revealed ? t("dock.hideSecretA11y") : t("dock.showSecretA11y")}
                        disabled={props.disabled}
                        onPress={() => props.onToggleReveal?.()}
                        class={`h-8 shrink-0 items-center justify-center ${RADIUS.md} px-2 hover:bg-accent`}
                      >
                        <Text class={`${uiText("xs")} text-muted-foreground`}>
                          {props.revealed ? t("dock.hide") : t("dock.show")}
                        </Text>
                      </BaseButton>
                    </View>
                  </If>
                </View>
              </If>
            </View>
          </If>
        </View>
      </If>

      {/* Free text (non-secret) */}
      <If when={q().mode === "text" && !q().isSecret}>
        <Input
          ref={(r) => props.onInputRef(r ?? undefined)}
          accessibilityLabel={userInputQuestionText(q())}
          placeholder={t("dock.replyPlaceholder")}
          multiline
          submitBehavior="submit"
          value={qDraft().text}
          readonly={props.disabled}
          onChange={({ value }) => props.onChangeFreeText(value)}
          onSubmit={props.onSubmitInput}
          onFocus={props.onFocusInput}
          onBlur={props.onBlurInput}
          onCompositionChange={({ composing }) => props.onCompositionChange(composing)}
          class={`min-h-[52px] max-h-28 border-b border-input focus:border-ring py-1.5 ${uiText(13)} text-foreground`}
        />
      </If>

      {/* Secret input (single-line masked, strictly local draft, never persisted) */}
      <If when={q().isSecret}>
        <View class="gap-1.5">
          <If when={q().mode === "text"}>
            <View class="flex-row items-center gap-1.5">
              <Input
                ref={(r) => props.onInputRef(r ?? undefined)}
                autoFocus={props.autoFocusSecretText === true}
                accessibilityLabel={userInputQuestionText(q())}
                placeholder={t("dock.secretPlaceholder")}
                masked={!props.revealed}
                autoComplete="off"
                autoCorrect={false}
                spellCheck={false}
                autoCapitalize="none"
                submitBehavior="submit"
                value={qDraft().text}
                readonly={props.disabled}
                onChange={({ value }) => props.onChangeFreeText(value)}
                onSubmit={props.onSubmitInput}
                onFocus={props.onFocusInput}
                onBlur={props.onBlurInput}
                onCompositionChange={({ composing }) => props.onCompositionChange(composing)}
                class={`min-h-8 min-w-0 flex-1 border-b border-input focus:border-ring ${uiText(13)} text-foreground`}
              />
              <BaseButton
                accessibilityLabel={props.revealed ? t("dock.hideSecretA11y") : t("dock.showSecretA11y")}
                disabled={props.disabled}
                onPress={() => props.onToggleReveal?.()}
                class={`h-8 shrink-0 items-center justify-center ${RADIUS.md} px-2 hover:bg-accent`}
              >
                <Text class={`${uiText("xs")} text-muted-foreground`}>
                  {props.revealed ? t("dock.hide") : t("dock.show")}
                </Text>
              </BaseButton>
            </View>
          </If>
          <View class="flex-row items-center gap-1.5">
            <Icon name="lock" size={12} class="shrink-0 text-faint" />
            <Text class={`min-w-0 flex-1 ${uiText(11.5, 400, 16)} text-faint`}>{t("dock.secretNotice")}</Text>
          </View>
        </View>
      </If>
    </>
  );
}

export function QuestionDock(props: QuestionDockProps) {
  const { session, busy, pendingAction, send } = dockResponder(props.record);
  const dockDraft = session.draft;
  /** Secret answers and reveal flags belong exclusively to this mounted pane. */
  const secretDrafts = signal<Readonly<Record<string, QuestionDraft>>>({});
  const revealedByQuestion = signal<ReadonlySet<string>>(new Set());
  const inputFocused = signal(false);
  const composing = signal(false);
  const pendingFocusQuestionId = signal<string | null>(null);
  const pauseState = session.pause;
  const paused = () => isAutoResolvePaused(pauseState(), orchestrationSync().generation);
  const now = signal(Date.now());
  let activeInputRef: InputRef | undefined;
  let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;

  const clearPendingFocus = () => {
    if (pendingFocusTimer !== null) {
      clearTimeout(pendingFocusTimer);
      pendingFocusTimer = null;
    }
    pendingFocusQuestionId.set(null);
  };

  const heldElsewhere = (id: string) => {
    const owner = session.owner(id);
    return owner !== null && owner !== props.pane;
  };
  const clearSecrets = () => {
    secretDrafts.set({});
    revealedByQuestion.set(new Set());
    untracked(() => session.release(props.pane));
  };

  // Only pane identifiers cross the boundary. Losing a question also discards its reveal state
  // and clears stale focus/composition flags in case the unmounted secret field did not emit onBlur.
  effect(() => {
    const activeId = untracked(currentQuestion).id;
    for (const question of props.request.questions) {
      if (!question.isSecret || session.owner(question.id) === props.pane) continue;
      if (question.id === activeId && session.owner(question.id) !== null) {
        clearPendingFocus();
        activeInputRef = undefined;
        inputFocused.set(false);
        composing.set(false);
      }
      const local = untracked(secretDrafts);
      if (Object.hasOwn(local, question.id)) {
        const next = { ...local };
        delete next[question.id];
        secretDrafts.set(next);
      }
      const revealed = new Set(untracked(revealedByQuestion));
      if (revealed.delete(question.id)) revealedByQuestion.set(revealed);
    }
  });

  // Clear local secret drafts on unmount or Host reconnect/reset.
  const unsubReset = onOrchestrationReset(clearSecrets);
  cleanup(() => {
    unmounted = true;
    clearPendingFocus();
    unsubReset();
    clearSecrets();
  });

  // 1-second tick while an unpaused non-blocking countdown is active.
  effect(() => {
    if (props.request.blocking !== false || props.request.autoResolveAt == null || paused()) return;
    now.set(Date.now());
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });

  const requestPause = (gen: number) => {
    if (props.request.blocking !== false || props.record.status !== "pending") return;
    const current = untracked(pauseState);
    if (!shouldRequestAutoResolvePause(current, gen)) return;
    pauseState.set(beginPauseRequest(current, gen));
    void pauseAutoResolve(props.record.threadId, props.record.id).then((confirmed) => {
      const latest = untracked(pauseState);
      const latestGen = untracked(() => orchestrationSync().generation);
      pauseState.set(finishPauseRequest(latest, gen, latestGen, confirmed));
    });
  };

  // Re-acquire auto-resolve pause on mount (e.g. if WS reconnected while this dock was unmounted)
  // and once per subsequent WS reconnect generation when the user has already interacted.
  let lastSyncGen: number | null = null;
  effect(() => {
    const gen = orchestrationSync().generation;
    if (gen === lastSyncGen) return;
    lastSyncGen = gen;
    if (props.request.blocking !== false || props.record.status !== "pending") return;
    const state = untracked(pauseState);
    if (state.interacted && shouldRequestAutoResolvePause(state, gen)) {
      requestPause(gen);
    }
  });

  const markInteracted = () => {
    if (props.request.blocking !== false) return;
    requestPause(untracked(() => orchestrationSync().generation));
  };

  const questions = () => props.request.questions;
  const total = () => questions().length;
  const stepIndex = () => Math.max(0, Math.min(dockDraft().stepIndex, Math.max(0, total() - 1)));
  const currentQuestion = () => questions()[stepIndex()]!;

  const getDraft = (questionId: string): QuestionDraft => {
    const q = questions().find((item) => item.id === questionId);
    if (q?.isSecret) {
      if (session.owner(questionId) !== props.pane) return EMPTY_QUESTION_DRAFT;
      const secrets = secretDrafts();
      return Object.hasOwn(secrets, questionId) ? secrets[questionId]! : EMPTY_QUESTION_DRAFT;
    }
    return questionDraftOf(dockDraft(), questionId);
  };

  const setStepIndex = (nextIndex: number) => {
    if (untracked(busy)) return;
    const clamped = Math.max(0, Math.min(nextIndex, total() - 1));
    const current = untracked(dockDraft);
    if (current.stepIndex === clamped) return;
    const next: UserInputDockDraft = { ...current, stepIndex: clamped };
    session.setDraft(props.request, next);
  };

  const updateQuestionDraft = (question: UserInputQuestion, updater: (prev: QuestionDraft) => QuestionDraft) => {
    if (unmounted || busy() || question.id !== currentQuestion().id) return;
    markInteracted();
    if (question.isSecret) {
      if (!session.claim(question.id, props.pane)) return;
      const prevMap = untracked(secretDrafts);
      const prev = Object.hasOwn(prevMap, question.id) ? prevMap[question.id]! : EMPTY_QUESTION_DRAFT;
      secretDrafts.set({ ...prevMap, [question.id]: updater(prev) });
      return;
    }
    const prevDock = untracked(dockDraft);
    const prev = questionDraftOf(prevDock, question.id);
    const next: UserInputDockDraft = {
      ...prevDock,
      byQuestionId: { ...prevDock.byQuestionId, [question.id]: updater(prev) },
    };
    session.setDraft(props.request, next);
  };

  // An optional secret owned elsewhere must not be silently omitted by submitting this pane's partial answer.
  const canSubmit = computed(
    () =>
      !questions().some((item) => item.isSecret && heldElsewhere(item.id)) &&
      canSubmitUserInput(props.request, getDraft),
  );
  const countdown = () => nonBlockingCountdownSeconds(props.request.autoResolveAt, now(), paused());
  const bodyMaxHeight = () => questionBodyMaxHeight(props.pane, windowSize().height, props.hasOtherDockLayers);

  const submitAnswer = async () => {
    if (untracked(busy) || !untracked(canSubmit)) return;
    if (await send("submit", buildUserInputSubmitAnswer(props.request, getDraft))) clearSecrets();
  };

  const skipRequest = async () => {
    if (await send("skip", { kind: "user_input", action: "decline", answers: {} })) clearSecrets();
  };

  const focusQuestionInput = (question: UserInputQuestion) => {
    if (busy() || unmounted || question.id !== currentQuestion().id) return;
    if (question.isSecret && !session.claim(question.id, props.pane)) return;
    if (untracked(pendingFocusQuestionId) === question.id) pendingFocusQuestionId.set(null);
    inputFocused.set(true);
  };

  // On macOS a button press can finish after the newly mounted <Input> appears, leaving focus on the window.
  // Pair native `autoFocus` on mount with a next-turn `setTimeout(..., 0)` fallback when the input is still unfocused.
  const focusActiveInput = (questionId: string) => {
    clearPendingFocus();
    pendingFocusQuestionId.set(questionId);
    pendingFocusTimer = setTimeout(() => {
      pendingFocusTimer = null;
      if (unmounted || untracked(busy)) return;
      if (untracked(currentQuestion).id !== questionId) return;
      if (!untracked(inputFocused)) activeInputRef?.focus();
      pendingFocusQuestionId.set(null);
    }, 0);
  };

  const choosePresetOption = (question: UserInputQuestion, optionId: string, allowAutoAdvance: boolean) => {
    if (untracked(busy) || heldElsewhere(question.id)) return;
    if (question.mode === "single") {
      updateQuestionDraft(question, (d) => selectSingleOption(d, optionId));
      if (allowAutoAdvance && total() > 1) {
        const nextStep = nextAutoAdvanceStep(props.request, untracked(stepIndex), getDraft);
        if (nextStep !== null) setStepIndex(nextStep);
      }
      return;
    }
    if (question.mode === "multiple") {
      updateQuestionDraft(question, (d) => toggleMultipleOption(d, optionId));
    }
  };

  const chooseOtherOption = (question: UserInputQuestion) => {
    if (untracked(busy) || heldElsewhere(question.id) || !question.allowOther) return;
    if (question.mode === "single") {
      updateQuestionDraft(question, selectSingleOther);
      focusActiveInput(question.id);
    } else if (question.mode === "multiple") {
      const wasSelected = getDraft(question.id).otherSelected;
      updateQuestionDraft(question, (d) => toggleMultipleOther(d));
      if (!wasSelected) focusActiveInput(question.id);
    }
  };

  const handleInputSubmit = () => {
    if (!ownsKeys(props.pane) || untracked(props.collapsed) || untracked(composing) || untracked(busy)) return;
    const idx = untracked(stepIndex);
    if (total() > 1 && idx < total() - 1) {
      if (isQuestionAnswered(currentQuestion(), getDraft(currentQuestion().id))) {
        setStepIndex(idx + 1);
        return;
      }
    }
    if (untracked(canSubmit)) void submitAnswer();
  };

  // Clear pending focus and blur active <Input> when collapsed (keeping `secretDrafts` intact while mounted).
  effect(() => {
    if (!props.collapsed()) return;
    clearPendingFocus();
    activeInputRef?.blur();
    activeInputRef = undefined;
    inputFocused.set(false);
    composing.set(false);
  });

  // Focus-safe Escape etiquette: while an <Input> in QuestionDock has focus (and no IME composition),
  // 1st Escape blurs the input without losing drafts or sending RPC; 2nd Escape falls through to pane stop.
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

  // Non-editing keyboard navigation gated strictly on expanded state, active pane, no open modal, and no open ⌘F find bar.
  effect(() => {
    const active = !busy() && !props.collapsed() && ownsKeys(props.pane) && !modalOpen() && !paneFindOpen(props.pane);
    if (!active) return;

    const bindings: Record<string, () => void> = {
      up: () => {
        const q = untracked(currentQuestion);
        if (q.mode !== "single") return;
        const count = q.options.length + (q.allowOther ? 1 : 0);
        if (count === 0) return;
        const d = getDraft(q.id);
        let cur = d.otherSelected ? q.options.length : q.options.findIndex((o) => o.id === d.optionIds[0]);
        if (cur <= 0) cur = count - 1;
        else cur -= 1;
        if (cur < q.options.length) choosePresetOption(q, q.options[cur]!.id, false);
        else chooseOtherOption(q);
      },
      down: () => {
        const q = untracked(currentQuestion);
        if (q.mode !== "single") return;
        const count = q.options.length + (q.allowOther ? 1 : 0);
        if (count === 0) return;
        const d = getDraft(q.id);
        let cur = d.otherSelected ? q.options.length : q.options.findIndex((o) => o.id === d.optionIds[0]);
        if (cur < 0 || cur >= count - 1) cur = 0;
        else cur += 1;
        if (cur < q.options.length) choosePresetOption(q, q.options[cur]!.id, false);
        else chooseOtherOption(q);
      },
      left: () => {
        if (total() > 1) setStepIndex(untracked(stepIndex) - 1);
      },
      right: () => {
        if (total() > 1) setStepIndex(untracked(stepIndex) + 1);
      },
      enter: () => {
        const idx = untracked(stepIndex);
        if (total() > 1 && idx < total() - 1 && !untracked(canSubmit)) {
          if (isQuestionAnswered(untracked(currentQuestion), getDraft(untracked(currentQuestion).id))) {
            setStepIndex(idx + 1);
            return;
          }
        }
        if (untracked(canSubmit)) void submitAnswer();
      },
    };

    for (let i = 0; i < DIGITS.length; i++) {
      const idx = i;
      bindings[DIGITS[i]!] = () => {
        const q = untracked(currentQuestion);
        if (q.mode === "text") return;
        if (idx < q.options.length) {
          choosePresetOption(q, q.options[idx]!.id, true);
        } else if (q.allowOther && idx === q.options.length) {
          chooseOtherOption(q);
        }
      };
    }

    cleanup(keymap.bind(bindings, { when: "notEditing" }));
  });

  const titleFor = (question: UserInputQuestion, index: number) =>
    question.header?.trim() ||
    (total() === 1 ? t("dock.questionDefaultSingle") : t("dock.questionNumber", { number: index + 1 }));
  const isRevealed = (questionId: string) => revealedByQuestion().has(questionId);
  const toggleReveal = (questionId: string) => {
    const next = new Set(untracked(revealedByQuestion));
    if (!next.delete(questionId)) next.add(questionId);
    revealedByQuestion.set(next);
  };
  const showPromptFraming = () => {
    const msg = props.request.promptMessage?.trim();
    return Boolean(msg && msg !== userInputQuestionText(currentQuestion()).trim());
  };
  const footerKeyHint = () => {
    const cur = currentQuestion();
    if (cur.isSecret) return t("dock.hintSecret");
    if (inputFocused() || cur.mode === "text") return t("dock.hintText");
    return t("dock.hintChoice");
  };

  const collapsedExtraMeta = () => {
    const secs = countdown();
    if (secs !== null) return t("dock.skipCountdown", { seconds: secs });
    return total() > 1 ? `${stepIndex() + 1}/${total()}` : null;
  };

  return (
    <If
      when={!props.collapsed()}
      else={
        <CollapsedPromptBar
          record={props.record}
          questionStepIndex={stepIndex()}
          extraMeta={collapsedExtraMeta()}
          source={props.source}
          queueNav={props.queueNav}
          busy={busy()}
          onExpand={props.onToggleCollapse}
        />
      }
    >
      <If when={props.source?.()}>{(task) => <PromptSourceBanner task={task()} busy={busy()} />}</If>
      {/* Header: single-question title OR multi-question stepper + 跳过 + queue/collapse controls */}
      <View
        class={`min-h-[38px] flex-row items-center gap-1.5 border-b border-border/70 ${total() > 1 ? "pl-2.5" : "pl-3"} pr-2 py-1.5`}
      >
        <If
          when={total() > 1}
          else={
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <Text class={`line-clamp-1 shrink ${uiText(13, 500)} text-foreground`}>
                {titleFor(currentQuestion(), 0)}
              </Text>
              <If when={currentQuestion().mode === "multiple"}>
                <Text class={`shrink-0 ${uiText(11.5)} text-muted-foreground`}>{t("dock.multipleAllowed")}</Text>
              </If>
              <If when={!currentQuestion().required}>
                <Text class={`shrink-0 ${uiText(11.5)} text-muted-foreground`}>{t("dock.optional")}</Text>
              </If>
            </View>
          }
        >
          <QuestionStepperHeader
            pane={props.pane}
            steps={questions().map((item, idx) => ({
              key: item.id,
              number: idx + 1,
              title: questionStepPreviewTitle([item.header, userInputQuestionText(item)], idx + 1),
              answered: isQuestionAnswered(item, getDraft(item.id)),
            }))}
            activeKey={currentQuestion().id}
            disabled={busy()}
            onSelect={(id) => {
              const idx = questions().findIndex((item) => item.id === id);
              if (idx >= 0) setStepIndex(idx);
            }}
          />
        </If>

        <If when={countdown()}>
          {(secs) => (
            <Text class={`shrink-0 ${uiText("xs")} tabular-nums text-faint`}>
              {t("dock.skipCountdown", { seconds: secs() })}
            </Text>
          )}
        </If>
        <BaseButton
          accessibilityLabel={t("dock.skip")}
          tooltip={<TooltipText text={t("dock.skipTooltip")} />}
          disabled={busy()}
          busy={pendingAction() === "skip"}
          onPress={() => void skipRequest()}
          class={`shrink-0 ${RADIUS.md} px-2 py-1 hover:bg-accent`}
        >
          <Text class={`${uiText(12)} text-muted-foreground`}>{t("dock.skip")}</Text>
        </BaseButton>
        <PromptHeaderControls queueNav={props.queueNav} busy={busy()} onCollapse={props.onToggleCollapse} />
      </View>

      {/* Scrollable question body */}
      <Scroll style={{ maxHeight: bodyMaxHeight() }} contentClass="gap-2 px-3 py-2.5">
        <If when={showPromptFraming()}>
          <Text class={`${uiText("xs", 400, 17)} text-muted-foreground`}>{props.request.promptMessage}</Text>
        </If>

        <View class="gap-0.5">
          <If when={total() > 1 ? distinctQuestionHeader(currentQuestion()) : null}>
            {(header) => (
              <Text class={`min-w-0 line-clamp-1 ${uiText(11.5, 500, 16)} text-muted-foreground`}>{header()}</Text>
            )}
          </If>
          <View class="flex-row items-center gap-1.5">
            <Text class={`min-w-0 flex-1 ${uiText(13.5, 500, 19)} text-foreground`}>
              {userInputQuestionText(currentQuestion())}
            </Text>
            <If when={total() > 1 && currentQuestion().mode === "multiple"}>
              <Text class={`shrink-0 ${uiText(11.5)} text-muted-foreground`}>{t("dock.multipleAllowed")}</Text>
            </If>
            <If when={total() > 1 && !currentQuestion().required}>
              <Text class={`shrink-0 ${uiText(11.5)} text-muted-foreground`}>{t("dock.optional")}</Text>
            </If>
          </View>
        </View>

        {/* Key the native inputs by question as well as request. A delayed change from a removed
            field cannot write a secret into a newly selected public question. */}
        <Each of={[currentQuestion()]} key={(question) => question.id}>
          {(item) => {
            const q = item;
            const qDraft = () => getDraft(q().id);
            cleanup(() => {
              clearPendingFocus();
              inputFocused.set(false);
              composing.set(false);
            });
            return (
              <If
                when={!q().isSecret || !heldElsewhere(q().id)}
                else={
                  <View class="flex-row flex-wrap items-center justify-between gap-1">
                    <Text class={`${uiText(12)} text-muted-foreground`}>{t("dock.editingElsewhere")}</Text>
                    <DockActionButton
                      label={t("dock.takeOverHere")}
                      variant="secondary"
                      disabled={busy()}
                      onPress={() => {
                        activePane.set(props.pane);
                        pendingFocusQuestionId.set(q().id);
                        if (session.claim(q().id, props.pane, true)) focusActiveInput(q().id);
                        else clearPendingFocus();
                      }}
                    />
                  </View>
                }
              >
                <QuestionFields
                  question={q()}
                  draft={qDraft()}
                  disabled={busy()}
                  autoFocusOther={pendingFocusQuestionId() === q().id}
                  autoFocusSecretText={pendingFocusQuestionId() === q().id}
                  revealed={isRevealed(q().id)}
                  onToggleReveal={() => toggleReveal(q().id)}
                  onSelectOption={(optionId) => choosePresetOption(q(), optionId, true)}
                  onSelectOther={() => chooseOtherOption(q())}
                  onChangeOtherText={(value) =>
                    updateQuestionDraft(q(), (d) =>
                      setOtherText(d, value, q().mode === "multiple" ? "multiple" : "single"),
                    )
                  }
                  onChangeFreeText={(value) => updateQuestionDraft(q(), (d) => setFreeText(d, value))}
                  onSubmitInput={handleInputSubmit}
                  onInputRef={(ref) => {
                    activeInputRef = ref;
                  }}
                  onFocusInput={() => focusQuestionInput(q())}
                  onBlurInput={() => {
                    inputFocused.set(false);
                    composing.set(false);
                  }}
                  onCompositionChange={(c) => composing.set(c)}
                />
              </If>
            );
          }}
        </Each>
      </Scroll>

      {/* Footer: keyboard hint + navigation / submit buttons */}
      <View class="flex-row items-center justify-between gap-2 border-t border-border/70 px-3 py-2">
        <If
          when={
            props.pane === "main" &&
            ownsKeys(props.pane) &&
            !modalOpen() &&
            !paneFindOpen(props.pane) &&
            !paneEditorFocused(props.pane) &&
            !busy()
          }
          else={<View class="flex-1" />}
        >
          <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText(11.5)} text-faint`}>{footerKeyHint()}</Text>
        </If>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={total() > 1 && stepIndex() > 0}>
            <DockActionButton
              label={t("dock.previousQuestion")}
              variant="secondary"
              disabled={busy()}
              onPress={() => setStepIndex(stepIndex() - 1)}
            />
          </If>
          <If when={total() > 1 && stepIndex() < total() - 1}>
            <DockActionButton
              label={t("dock.nextQuestion")}
              variant="secondary"
              disabled={busy()}
              onPress={() => setStepIndex(stepIndex() + 1)}
            />
          </If>
          <DockActionButton
            label={total() === 1 ? t("dock.confirm") : t("dock.submit")}
            variant="primary"
            busy={pendingAction() === "submit"}
            disabled={!canSubmit() || busy()}
            onPress={() => void submitAnswer()}
          />
        </View>
      </View>
    </If>
  );
}

/** Compact settled record for an answered / skipped / withdrawn / expired `user_input` prompt in the timeline. */
export function SettledQuestionCard(props: { record: RuntimeRequestRecord }) {
  const req = () => (props.record.request.kind === "user_input" ? props.record.request : null);
  const submitted = () =>
    props.record.status === "answered" &&
    props.record.answer?.kind === "user_input" &&
    props.record.answer.action === "submit";
  const showDelivery = () =>
    props.record.deliveryStatus === "failed" ||
    props.record.deliveryStatus === "uncertain" ||
    props.record.deliveryStatus === "pending";
  const answers = () => (props.record.answer?.kind === "user_input" ? props.record.answer.answers : {});

  return (
    <If when={req()}>
      {(r) => (
        <If
          when={submitted()}
          else={
            <View class="flex-row items-center gap-2 py-0.5">
              <Icon name="chat" size={12} class="shrink-0 text-faint" />
              <SettledStatus record={props.record} />
              <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-faint`}>
                {r().questions.length === 1
                  ? userInputQuestionText(r().questions[0]!)
                  : t("dock.settledMultipleQuestions", {
                      first: r().questions[0]!.header?.trim() || userInputQuestionText(r().questions[0]!),
                      count: r().questions.length,
                    })}
              </Text>
            </View>
          }
        >
          <View class="w-full min-w-0 items-end">
            <View class={`max-w-[78%] min-w-0 ${RADIUS["2xl"]} rounded-br-sm bg-secondary px-3.5 py-2.5`}>
              <Each of={r().questions} key={(q) => q.id}>
                {(q, idx) => {
                  const summary = () => {
                    const map = answers();
                    const entry = Object.hasOwn(map, q().id) ? map[q().id] : undefined;
                    return formatSettledQuestionAnswer(q(), entry);
                  };
                  const questionPrompt = () => {
                    const header = distinctQuestionHeader(q());
                    const question = userInputQuestionText(q());
                    return header ? t("dock.questionHeaderPrefix", { header, question }) : question;
                  };
                  return (
                    <View class={idx() > 0 ? "mt-2 border-t border-border/50 pt-2 gap-0.5" : "gap-0.5"}>
                      <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{questionPrompt()}</Text>
                      <View class="flex-row items-center gap-1.5">
                        <If when={summary().secret}>
                          <Icon name="lock" size={12} class="shrink-0 text-faint" />
                        </If>
                        <View selectable class="min-w-0 shrink">
                          <Text
                            class={`${uiText(13.5, summary().empty || summary().secret ? 400 : 500, 19)} ${
                              summary().empty || summary().secret ? "text-faint" : "text-foreground"
                            }`}
                          >
                            {summary().text}
                          </Text>
                        </View>
                      </View>
                    </View>
                  );
                }}
              </Each>
              <If when={showDelivery()}>
                <View class="mt-2 flex-row justify-end border-t border-border/50 pt-1.5">
                  <SettledStatus record={props.record} />
                </View>
              </If>
            </View>
          </View>
        </If>
      )}
    </If>
  );
}

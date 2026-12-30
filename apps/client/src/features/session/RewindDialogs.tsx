// The confirmations of rollback / "编辑并重发" and fork. Rollback says what goes for good and may also
// put the files back (unchecked by default, only when the turn has a checkpoint); fork asks where the new conversation
// goes and what it is called.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { ModalMark } from "../../platform/modals.ts";
import { effect, Scroll, signal, Text, View } from "nsh";
import { Checkbox, Dialog, Input, Radio, RadioGroup } from "nsh/base";
import type { FrozenRestore } from "@suco/protocol/client";
import { forkTitle } from "@suco/shared";
import { Button, DotMatrix, Icon, IconButton, RADIUS, SURFACE } from "../../components/index.ts";
import { connection } from "../../services/host.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import {
  canConfirmRollback,
  canReleaseFrozen,
  forkUnderAllowed,
  rollbackDescription,
  rollbackFileLines,
  rollbackSettlement,
} from "../../stores/rewind.ts";
import { showToast } from "../../stores/toast.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { activeLocale, t, tp } from "../../platform/i18n.ts";
import { putBackSentInComposer, reserveComposerAttachments } from "../../stores/composerPort.ts";
import {
  applyCommittedRollbackOnce,
  closeRollbackDialog,
  type EditedMessage,
  type ForkAttempt,
  forkConversation,
  forkDialog,
  frozenDialog,
  newForkAttempt,
  pendingRollbacks,
  pollPendingRollbacks,
  releaseFrozen,
  resolveFrozen,
  retryRollbackFileCheck,
  rewindFailure,
  rollBack,
  rollbackDialog,
  type RollbackOutcome,
  watchUnansweredRollback,
} from "./rewindActions.ts";

const DIALOG_CLASS = `w-[420px] max-w-[92%] gap-4 my-auto self-center ${SURFACE.dialog} p-5`;

/** A dialog's top line: its title on one line, what it is for under it, and close. */
function DialogHeader(props: { title: string; subtitle?: string | null; closeLabel?: string; onClose: () => void }) {
  return (
    <View class="flex-row items-start justify-between gap-3">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`line-clamp-1 ${uiText("base", 600)} text-foreground`}>{props.title}</Text>
        <If when={props.subtitle}>
          {(s) => <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{s()}</Text>}
        </If>
      </View>
      <IconButton icon="close" size="sm" label={props.closeLabel ?? t("common.close")} onPress={props.onClose} />
    </View>
  );
}

const applyEdit = (edit: EditedMessage) => putBackSentInComposer(edit.message, edit.modelOverride);

const closeFork = () => forkDialog.set(null);

/** The conversation the fork dialog is open for, while it is there. */
const forkSource = () => {
  const id = forkDialog()?.sourceThreadId;
  return id ? orchestration().threads.get(id) : undefined;
};

const canRelease = (frozen: FrozenRestore | null) =>
  canReleaseFrozen(frozen, connection.status().phase === "ready" ? connection.resourceSession()?.scopes : undefined);

function FrozenFiles(props: { frozen: FrozenRestore }) {
  return (
    <>
      <If when={!canRelease(props.frozen)}>
        <Text class={`${uiText("sm")} text-muted-foreground`}>{t("rewindDialog.unfreezePermissionHint")}</Text>
      </If>
      <Scroll class={`max-h-[160px] shrink ${RADIUS.lg} border border-border`} contentClass="gap-1 px-3 py-2">
        <Each of={props.frozen.affectedFiles}>
          {(file) => (
            <Text class={`min-w-0 ${uiText("xs")} text-muted-foreground`}>
              {JSON.stringify(file().path).slice(1, -1)}
            </Text>
          )}
        </Each>
      </Scroll>
    </>
  );
}

const closeFrozen = () => frozenDialog.set(null);

function FrozenRestoreDialog() {
  const resolving = signal(false);
  const error = signal<string | null>(null);
  effect(() => {
    void frozenDialog()?.commandId;
    resolving.set(false);
    error.set(null);
  });
  const confirm = async () => {
    const dialog = frozenDialog();
    if (!dialog || resolving() || !canRelease(dialog.frozen)) return;
    resolving.set(true);
    error.set(null);
    try {
      await releaseFrozen(dialog.frozen.planId, dialog.commandId);
      if (dialog === frozenDialog()) closeFrozen();
    } catch (e) {
      if (dialog === frozenDialog()) error.set(rewindFailure(e, t("rewindDialog.unfreezeTitle")));
    } finally {
      if (dialog === frozenDialog()) resolving.set(false);
    }
  };
  return (
    <If when={frozenDialog()}>
      {(d) => (
        <>
          <ModalMark onClose={closeFrozen} />
          <Dialog
            animation="fade"
            accessibilityLabel={t("rewindDialog.unfreezeTitle")}
            onOpenChange={({ open }) => {
              if (!open) closeFrozen();
            }}
            backdropClass={SURFACE.backdrop}
            class={`${DIALOG_CLASS} max-h-[92%] ${uiFont()}`}
          >
            <DialogHeader title={t("rewindDialog.unfreezeTitle")} onClose={closeFrozen} />
            <View class="min-h-0 shrink gap-2">
              <Text class={`${uiText("sm")} text-foreground`}>{rollbackSettlement(d().frozen.status).warning}</Text>
              <FrozenFiles frozen={d().frozen} />
              <If when={error()}>{(e) => <Text class={`${uiText("sm")} text-destructive`}>{e()}</Text>}</If>
            </View>
            <View class="shrink-0 flex-row justify-end gap-2">
              <Button size="sm" label={t("common.cancel")} variant="secondary" onPress={closeFrozen} />
              <If when={canRelease(d().frozen)}>
                <Button
                  variant="primary"
                  size="sm"
                  label={t("rewindDialog.unfreezeTitle")}
                  busy={resolving()}
                  onPress={() => void confirm()}
                />
              </If>
            </View>
          </Dialog>
        </>
      )}
    </If>
  );
}

export function RollbackDialog() {
  return (
    <>
      <FrozenRestoreDialog />
      <RollbackConfirmation />
    </>
  );
}

function RollbackConfirmation() {
  const restore = signal(false);
  const resolving = signal(false);
  const error = signal<string | null>(null);
  const busy = signal(false);
  /** The last try's answer did not come: pressed again, the same confirmation goes (choices kept as they were). */
  const unanswered = signal(false);
  let lastOpening: number | null = null;
  // Every opening starts clean; updating the same opening's preview must never reset busy or local choices.
  effect(() => {
    const opening = rollbackDialog()?.opening ?? null;
    if (opening === lastOpening) return;
    lastOpening = opening;
    restore.set(false);
    resolving.set(false);
    error.set(null);
    busy.set(false);
    unanswered.set(false);
  });
  // Resume background settlement of any hidden unanswered rollback once the Host reconnects.
  effect(() => {
    if (connection.status().phase === "ready") pollPendingRollbacks(applyEdit);
  });
  const hiding = () => busy() || unanswered();
  const close = () => {
    const dialog = rollbackDialog();
    if (dialog && hiding()) watchUnansweredRollback(dialog.operationId, applyEdit);
    closeRollbackDialog();
  };
  const resolve = async () => {
    const dialog = rollbackDialog();
    if (!dialog || busy() || resolving() || !canConfirmRollback(dialog) || !canRelease(dialog.preview.frozenRestore))
      return;
    resolving.set(true);
    error.set(null);
    try {
      await resolveFrozen(dialog);
    } catch (e) {
      if (rollbackDialog()?.opening === dialog.opening) error.set(rewindFailure(e, t("rewindDialog.unfreezeTitle")));
    } finally {
      if (rollbackDialog()?.opening === dialog.opening) resolving.set(false);
    }
  };
  const confirm = async () => {
    const dialog = rollbackDialog();
    if (!dialog || busy() || resolving() || !canConfirmRollback(dialog)) return;
    const current = deviceCache.capture();
    const attemptStartedAt = performance.now();
    const plannedFiles = restore() && dialog.preview.files ? dialog.preview.files.total : null;
    const planId = plannedFiles !== null ? (dialog.preview.files?.planId ?? null) : null;
    const started = pendingRollbacks.startAttempt(
      dialog.operationId,
      dialog.threadId,
      {
        edit: dialog.edit,
        confirmedAt: attemptStartedAt,
        plannedFiles,
      },
      dialog.edit
        ? () => reserveComposerAttachments(dialog.threadId, dialog.edit!.message.resources.length)
        : undefined,
    );
    if (!started) return;
    busy.set(true);
    error.set(null);
    let outcome: RollbackOutcome;
    try {
      outcome = await rollBack(dialog, planId);
    } finally {
      pendingRollbacks.finishAttempt(dialog.operationId);
    }
    if (!current()) return;
    const hidden = rollbackDialog()?.opening !== dialog.opening;
    if (outcome.ok) {
      // Claim once so a concurrent retry answer and a post-hide status check never apply, release, or toast twice.
      applyCommittedRollbackOnce(dialog.operationId, applyEdit, {
        files: outcome.files,
        hidden,
      });
      if (!hidden) {
        busy.set(false);
        unanswered.set(false);
        closeRollbackDialog();
      }
      return;
    }
    if (!outcome.unknown) pendingRollbacks.clearIfIdle(dialog.operationId);
    if (hidden) {
      // Hidden while waiting and still unknown: now that `inFlight` dropped, start/resume `thread.rollbackStatus`.
      if (outcome.unknown) watchUnansweredRollback(dialog.operationId, applyEdit);
      else if (!outcome.notified) showToast(outcome.error, { tone: "error" });
      return;
    }
    busy.set(false);
    error.set(outcome.error);
    unanswered.set(outcome.unknown);
  };
  return (
    <If when={rollbackDialog()}>
      {(d) => {
        const ready = () => canConfirmRollback(d());
        const fileCheckError = () => {
          const fc = d().fileCheck;
          return fc.status === "failed" ? fc.error : null;
        };
        const files = () => (ready() ? d().preview.files : null);
        const description = () => {
          const { preview, edit } = d();
          const showUnavailable = ready() && !preview.frozenRestore;
          return rollbackDescription({
            turns: preview.turns,
            edit: edit !== null,
            hasAttachments: (edit?.message.resources.length ?? 0) > 0,
            filesUnavailable: showUnavailable ? preview.filesUnavailable : null,
            filesUnavailableReason: showUnavailable ? (preview.filesUnavailableReason ?? null) : null,
            restoringFiles: ready() && restore() ? (preview.files?.files ?? []) : [],
          });
        };
        const title = () => (d().edit ? t("rewindDialog.editResendTitle") : t("rewindDialog.rollbackTitle"));
        return (
          <>
            <ModalMark onClose={close} />
            <Dialog
              animation="fade"
              accessibilityLabel={title()}
              onOpenChange={({ open }) => {
                if (!open) close();
              }}
              backdropClass={SURFACE.backdrop}
              class={`${DIALOG_CLASS} max-h-[92%] ${uiFont()}`}
            >
              <DialogHeader
                title={title()}
                closeLabel={hiding() ? t("rewindDialog.hide") : t("common.close")}
                onClose={close}
              />
              <View class="min-h-0 shrink gap-3">
                <Text class={`${uiText("sm")} text-muted-foreground`}>{description()}</Text>
                <If when={d().fileCheck.status === "checking"}>
                  <View class="flex-row items-center gap-2">
                    <DotMatrix size={14} />
                    <Text class={`${uiText("sm")} text-muted-foreground`}>{t("rewindDialog.checkingFiles")}</Text>
                  </View>
                </If>
                <If when={fileCheckError()}>
                  {(checkError) => (
                    <View class="flex-row items-center gap-2">
                      <Text class={`min-w-0 flex-1 ${uiText("sm")} text-destructive`}>{checkError()}</Text>
                      <Button
                        size="sm"
                        variant="secondary"
                        label={t("rewindDialog.retryFileCheck")}
                        disabled={busy() || resolving()}
                        onPress={() => retryRollbackFileCheck(d())}
                      />
                    </View>
                  )}
                </If>
                <If when={ready() ? d().preview.frozenRestore : null}>
                  {(frozen) => (
                    <View class="min-h-0 shrink gap-2">
                      <View class="flex-row items-center gap-2">
                        <Text class={`min-w-0 flex-1 ${uiText("sm")} text-foreground`}>
                          {rollbackSettlement(frozen().status).warning}
                        </Text>
                        <If when={canRelease(frozen())}>
                          <Button
                            size="sm"
                            variant="secondary"
                            label={t("rewindDialog.unfreezeTitle")}
                            busy={resolving()}
                            disabled={busy() || unanswered()}
                            onPress={() => void resolve()}
                          />
                        </If>
                      </View>
                      <FrozenFiles frozen={frozen()} />
                    </View>
                  )}
                </If>
                <If when={files() && files()!.total > 0 ? files() : null}>
                  {(f) => (
                    <View class="min-h-0 shrink gap-1.5">
                      <Checkbox
                        checked={restore()}
                        disabled={busy() || unanswered()}
                        onChange={({ checked }) => restore.set(checked)}
                        hitSlop={4}
                        class="group flex-row items-center gap-2 self-start"
                        indicatorClass="size-4 items-center justify-center rounded border border-input bg-card checked:border-primary checked:bg-primary"
                        indicator={
                          <If when={restore()}>
                            <Icon name="check" size={12} class="text-primary-foreground" />
                          </If>
                        }
                      >
                        <Text class={`min-w-0 shrink ${uiText("sm")} text-foreground`}>
                          {tp(
                            "rewindDialog.restoreFilesOption.one",
                            "rewindDialog.restoreFilesOption.other",
                            f().total,
                          )}
                        </Text>
                      </Checkbox>
                      <If when={restore()}>
                        <Scroll
                          class={`max-h-[200px] shrink ${RADIUS.lg} border border-border`}
                          contentClass="gap-1 px-3 py-2"
                        >
                          <Each of={rollbackFileLines(f().files)}>
                            {(line) => <Text class={`min-w-0 ${uiText("xs")} text-muted-foreground`}>{line()}</Text>}
                          </Each>
                        </Scroll>
                        <Text class={`${uiText("xs")} text-muted-foreground`}>
                          {t("rewindDialog.restoreFilesHint")}
                        </Text>
                      </If>
                    </View>
                  )}
                </If>
                <If when={error()}>{(e) => <Text class={`${uiText("sm")} text-destructive`}>{e()}</Text>}</If>
                <If when={unanswered()}>
                  <Text class={`${uiText("xs")} text-muted-foreground`}>
                    {t("rewindDialog.unansweredRetryHint", {
                      action: d().edit ? t("rewindDialog.rollbackAndEdit") : t("rewindDialog.rollbackAction"),
                    })}
                  </Text>
                </If>
              </View>
              <View class="shrink-0 flex-row justify-end gap-2">
                <Button
                  label={hiding() ? t("rewindDialog.hide") : t("common.cancel")}
                  variant="secondary"
                  onPress={close}
                />
                <Button
                  label={
                    busy()
                      ? t("rewindDialog.rollingBack")
                      : d().edit
                        ? t("rewindDialog.rollbackAndEdit")
                        : t("rewindDialog.rollbackAction")
                  }
                  icon={busy() ? "inProgress" : undefined}
                  variant="destructive"
                  busy={busy()}
                  disabled={resolving() || !ready()}
                  onPress={() => void confirm()}
                />
              </View>
            </Dialog>
          </>
        );
      }}
    </If>
  );
}

const PLACES: readonly boolean[] = [true, false];

export function ForkDialog() {
  const asChild = signal(true);
  const title = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  /** The last "分叉" while the Host's answer to it is unknown: pressed again, the same one goes. */
  const pending = signal<ForkAttempt | null>(null);
  const source = forkSource;
  const underAllowed = () => {
    const s = source();
    return s !== undefined && forkUnderAllowed(s);
  };
  /** Shown as chosen: the one sent while its answer is unknown. */
  const chosen = () => pending()?.asChild ?? (underAllowed() && asChild());
  effect(() => {
    void forkDialog()?.opening;
    asChild.set(true);
    title.set("");
    error.set(null);
    busy.set(false);
    pending.set(null);
  });
  const close = closeFork;
  const confirm = async () => {
    const dialog = forkDialog();
    const s = source();
    if (!dialog || !s || busy()) return;
    busy.set(true);
    error.set(null);
    const attempt = pending() ?? newForkAttempt(chosen(), title());
    const result = await forkConversation(s.id, dialog.throughTurnId, attempt);
    if (forkDialog()?.opening !== dialog.opening) return;
    busy.set(false);
    if (result.ok) {
      close();
      return;
    }
    pending.set(result.unknown ? attempt : null);
    error.set(result.error);
  };
  return (
    <If when={forkDialog() !== null}>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel={t("rewindDialog.forkTitle")}
        onOpenChange={({ open }) => {
          if (!open) close();
        }}
        backdropClass={SURFACE.backdrop}
        class={`${DIALOG_CLASS} ${uiFont()}`}
      >
        <DialogHeader
          title={t("rewindDialog.forkTitle")}
          subtitle={source() ? t("rewindDialog.forkSubtitle", { title: source()!.title || untitledSession() }) : null}
          onClose={close}
        />
        <RadioGroup accessibilityLabel={t("rewindDialog.forkDestinationA11y")} axis="vertical" class="gap-1">
          <Each of={PLACES}>
            {(place) => {
              const disabled = () => pending() !== null || (place() && !underAllowed());
              return (
                <Radio
                  checked={chosen() === place()}
                  disabled={disabled()}
                  onChange={() => asChild.set(place())}
                  class={`group h-9 flex-row items-center gap-2.5 ${RADIUS.lg} border border-border px-3 hover:bg-accent checked:border-primary disabled:opacity-50`}
                >
                  <View class="size-4 items-center justify-center rounded-full border border-input group-checked:border-primary">
                    <View class="size-2 rounded-full bg-transparent group-checked:bg-primary" />
                  </View>
                  <Text class={`${uiText("sm")} text-foreground`}>
                    {place() ? t("rewindDialog.forkAsChild") : t("rewindDialog.forkAsIndependent")}
                  </Text>
                </Radio>
              );
            }}
          </Each>
        </RadioGroup>
        <If when={!underAllowed()}>
          <Text class={`${uiText("xs")} text-muted-foreground`}>{t("rewindDialog.forkArchivedOnlyIndependent")}</Text>
        </If>
        <Input
          accessibilityLabel={t("rewindDialog.forkTitleInputA11y")}
          placeholder={
            forkTitle(source()?.title ?? "", undefined, activeLocale()) || t("rewindDialog.forkTitleOptional")
          }
          maxLength={200}
          value={pending()?.title ?? title()}
          readonly={pending() !== null}
          onChange={({ value }) => title.set(value)}
          onSubmit={() => void confirm()}
          class={`h-9 ${RADIUS.md} border border-input px-3 ${uiText("sm")} text-foreground`}
        />
        {/* A turn still running is not copied: the fork goes through the last finished one. */}
        <If when={forkDialog()?.throughTurnId === null && source() && orchestration().activeTurns.has(source()!.id)}>
          <View class="flex-row items-center gap-2">
            <View class="size-1.5 rounded-full bg-muted-foreground" />
            <Text class={`min-w-0 flex-1 ${uiText("xs")} text-muted-foreground`}>
              {t("rewindDialog.forkRunningWarning")}
            </Text>
          </View>
        </If>
        <If when={error()}>{(e) => <Text class={`${uiText("sm")} text-destructive`}>{e()}</Text>}</If>
        <If when={pending()}>
          <Text class={`${uiText("xs")} text-muted-foreground`}>{t("rewindDialog.forkUnansweredHint")}</Text>
        </If>
        <View class="flex-row justify-end gap-2">
          <Button label={t("common.cancel")} variant="secondary" onPress={close} />
          <Button
            label={busy() ? t("rewindDialog.forking") : t("rewindDialog.forkAction")}
            icon={busy() ? "inProgress" : undefined}
            variant="primary"
            busy={busy()}
            disabled={!source()}
            onPress={() => void confirm()}
          />
        </View>
      </Dialog>
    </If>
  );
}

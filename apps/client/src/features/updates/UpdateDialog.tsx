// The update dialog, in place of NSH's built-in prompt (English only): a check's outcome (checking, up to date, failed
// with its error), then the newer version (its notes, Skip, Later, Install and the automatic-updates choice), its
// download (progress, a failure with its error and Try again) and the install (restart now, or as Suco quits).
// What it shows is platform/updates.ts's state; services/updateFlow.ts decides it.
import { uiFont, uiListMarker, uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { cleanup, keymap, reduceMotion, Scroll, Text, View, type JSX } from "nsh";
import { Checkbox, Dialog, Progress, TextView } from "nsh/base";
import type { AppUpdate } from "nsh/updater";
import { Button, DotMatrix, Icon, IconButton, RADIUS, SURFACE } from "../../components/index.ts";
import {
  checkForUpdatesNow,
  closeUpdateDialog,
  devPreviewRunningTurns,
  isDevUpdatePreviewAllowed,
  updateActions,
  updates,
} from "../../platform/updates.ts";
import { APP_VERSION } from "../../platform/version.ts";
import type { UpdateStage } from "../../services/updateFlow.ts";
import { orchestration } from "../../stores/host.ts";
import { fontSmoothingClass } from "../../stores/ui.ts";
import {
  cachedMarkdownDocument,
  markdownClasses,
  MarkdownCustomNode,
  pressLink,
  webLinkContextMenu,
} from "../session/Message.tsx";

const MB = 1024 * 1024;
const mb = (bytes: number) => (bytes / MB).toFixed(1);

type Stage = UpdateStage<AppUpdate>;
/** The stage when it is of `kind`, else `null`: for `If`'s accessor. */
const stageOf = <K extends Stage["kind"]>(kind: K) => {
  const s = updates().stage;
  return s.kind === kind ? (s as Extract<Stage, { kind: K }>) : null;
};
const dialogKind = () => updates().dialog?.kind ?? null;
const checkError = () => {
  const d = updates().dialog;
  return d?.kind === "checkFailed" ? d.error : null;
};
/** The newer version the dialog is about, while it shows one. */
const shown = () => {
  const s = updates().stage;
  return dialogKind() === "update" && s.kind !== "none" ? s.update : null;
};

/**
 * Escape closes it. The composer binds Escape for the whole window (it stops a turn), which a dialog's own
 * `closeOnEscape` never sees: a newer binding, while the dialog shows, wins (as the image preview's does).
 */
function CloseOnEscape() {
  cleanup(keymap.bind("escape", closeUpdateDialog, { when: "always" }));
  return null;
}

export function UpdateDialog() {
  return (
    <If when={dialogKind()}>
      <ModalMark onClose={closeUpdateDialog} />
      <CloseOnEscape />
      <Dialog
        animation="fade"
        accessibilityLabel={t("updates.dialogLabel")}
        onOpenChange={({ open }) => {
          if (!open) closeUpdateDialog();
        }}
        backdropClass={SURFACE.backdrop}
        class={`max-h-[88%] w-[460px] max-w-[94%] my-auto self-center gap-4 ${SURFACE.dialog} p-5 ${uiFont()}`}
      >
        <If when={dialogKind() === "checking"}>
          <Frame title={t("updates.checkTitle")}>
            <View class="flex-row items-center gap-2.5 py-2">
              <DotMatrix size={14} />
              <Text class={`${uiText("sm")} text-muted-foreground`}>{t("updates.checking")}</Text>
            </View>
          </Frame>
        </If>
        <If when={dialogKind() === "upToDate"}>
          <Frame
            title={t("updates.upToDateTitle")}
            footer={<Button label={t("common.ok")} variant="primary" onPress={closeUpdateDialog} />}
          >
            <Text class={`${uiText("sm")} text-muted-foreground`}>
              {t("updates.upToDateDesc", { version: APP_VERSION })}
            </Text>
          </Frame>
        </If>
        <If when={checkError()}>
          {(error) => (
            <Frame
              title={t("updates.checkFailedTitle")}
              footer={
                <>
                  <Button label={t("common.close")} onPress={closeUpdateDialog} />
                  <Button
                    label={t("common.retry")}
                    variant="primary"
                    onPress={() => {
                      closeUpdateDialog();
                      checkForUpdatesNow();
                    }}
                  />
                </>
              }
            >
              <ErrorText text={error()} />
            </Frame>
          )}
        </If>
        <If when={shown()}>{(update) => <StageView update={update()} />}</If>
      </Dialog>
    </If>
  );
}

/** A title with the close button, the content, and the buttons at the bottom right. */
function Frame(props: { title: string; children: JSX.Element; footer?: JSX.Element; footerStart?: JSX.Element }) {
  return (
    <>
      <View class="flex-row items-center justify-between gap-3">
        <Text class={`flex-1 ${uiText("base", 600)} text-foreground`}>{props.title}</Text>
        <IconButton icon="close" size="sm" label={t("common.close")} onPress={closeUpdateDialog} />
      </View>
      {props.children}
      <If when={props.footer}>
        {(footer) => (
          <View class="flex-row items-center gap-2">
            <View class="flex-1 flex-row">{props.footerStart}</View>
            {footer()}
          </View>
        )}
      </If>
    </>
  );
}

/** A raw error, selectable so it can be copied. */
function ErrorText(props: { text: string }) {
  return (
    <View selectable class={`${RADIUS.lg} bg-muted px-3 py-2`}>
      <Text class={`${uiText("xs", 400, 18)} text-muted-foreground`}>{props.text}</Text>
    </View>
  );
}

const activeRestartTurns = () =>
  orchestration().activeTurns.size + (isDevUpdatePreviewAllowed() ? devPreviewRunningTurns() : 0);

/** Dynamic notice for the restart confirmation dialog, warning clearly when sessions are running. */
function RestartNotice() {
  return (
    <If
      when={activeRestartTurns() > 0}
      else={<Text class={`${uiText("sm")} text-muted-foreground`}>{t("updates.restartHint")}</Text>}
    >
      <View class={`flex-row items-start gap-2.5 ${RADIUS.lg} border border-warning/30 bg-warning/10 px-3 py-2.5`}>
        <Icon name="warning" size={16} class="mt-0.5 shrink-0 text-warning" />
        <Text class={`flex-1 ${uiText("sm", 400, 20)} text-foreground`}>
          {tp("updates.runningTurnsWarning.one", "updates.runningTurnsWarning.other", activeRestartTurns())}
        </Text>
      </View>
    </If>
  );
}

/** The newer version: found, downloading, downloaded, being installed or waiting for the quit. */
function StageView(props: { update: AppUpdate }) {
  const installing = () => stageOf("installing");
  return (
    <>
      <If when={stageOf("available")}>
        <Frame
          title={t("updates.availableTitle")}
          footerStart={<Button label={t("updates.skipVersion")} variant="ghost" onPress={updateActions.skip} />}
          footer={
            <>
              <Button label={t("updates.remindLater")} onPress={closeUpdateDialog} />
              <Button
                label={props.update.canInstall ? t("updates.installUpdate") : t("updates.goDownload")}
                variant="primary"
                onPress={() => void updateActions.install()}
              />
            </>
          }
        >
          <Text class={`${uiText("sm")} text-muted-foreground`}>
            {t("updates.availableDesc", { latest: props.update.version, current: APP_VERSION })}
          </Text>
          <Notes notes={props.update.notes ?? null} />
          <If when={props.update.canInstall}>
            <AutoChoice />
          </If>
        </Frame>
      </If>
      <If when={stageOf("downloading")}>
        {(d) => {
          const percent = () => {
            const total = d().total;
            return total ? Math.min(100, (d().received / total) * 100) : null;
          };
          return (
            <Frame
              title={t("updates.downloadingTitle", { version: props.update.version })}
              footer={<Button label={t("updates.downloadInBackground")} onPress={closeUpdateDialog} />}
            >
              <View class="gap-2">
                <Progress
                  accessibilityLabel={t("updates.downloadProgressLabel")}
                  value={percent() ?? 0}
                  indeterminate={percent() === null}
                  trackClass="h-1.5 overflow-hidden rounded-full bg-muted"
                  // Size unknown (every download starts so): the whole track pulses instead of a bar that stands still
                  // and reads as stuck. With reduced motion NSH does not play the pulse, so the track stays empty (a full
                  // bar would read as done); the text under it says how much came.
                  indicatorClass={`h-1.5 rounded-full bg-primary ${percent() !== null ? "" : reduceMotion() ? "w-0" : "w-full animate-pulse"}`}
                />
                <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
                  {d().total
                    ? `${mb(d().received)} MB / ${mb(d().total ?? 0)} MB`
                    : t("updates.downloadedBytes", { received: mb(d().received) })}
                </Text>
              </View>
            </Frame>
          );
        }}
      </If>
      <If when={stageOf("downloadFailed")}>
        {(failed) => (
          <Frame
            title={t("updates.downloadFailedTitle")}
            footer={
              <>
                <Button label={t("updates.remindLater")} onPress={closeUpdateDialog} />
                <Button label={t("common.retry")} variant="primary" onPress={() => void updateActions.install()} />
              </>
            }
          >
            <Text class={`${uiText("sm")} text-muted-foreground`}>
              {t("updates.downloadFailedDesc", { version: props.update.version })}
            </Text>
            <ErrorText text={failed().error} />
          </Frame>
        )}
      </If>
      <If when={stageOf("downloaded") ?? installing()}>
        <Frame
          title={t("updates.downloadedTitle", { version: props.update.version })}
          footer={
            <>
              <Button
                label={t("updates.installOnQuit")}
                busy={installing()?.restart === false}
                disabled={installing() !== null}
                onPress={() => void updateActions.installOnQuit()}
              />
              <Button
                label={t("updates.installAndRestart")}
                variant="primary"
                busy={installing()?.restart === true}
                disabled={installing() !== null}
                onPress={() => void updateActions.restart()}
              />
            </>
          }
        >
          <RestartNotice />
          <If when={stageOf("downloaded")?.error}>
            {(error) => (
              <View class="gap-1.5">
                <Text class={`${uiText("sm")} text-destructive`}>{t("updates.installFailed")}</Text>
                <ErrorText text={error()} />
              </View>
            )}
          </If>
        </Frame>
      </If>
      <If when={stageOf("queued")}>
        <Frame
          title={t("updates.queuedTitle", { version: props.update.version })}
          footer={
            <>
              <Button label={t("common.ok")} onPress={closeUpdateDialog} />
              <Button
                label={t("updates.installAndRestart")}
                variant="primary"
                onPress={() => void updateActions.restart()}
              />
            </>
          }
        >
          <Text class={`${uiText("sm")} text-muted-foreground`}>{t("updates.queuedDesc")}</Text>
          <If
            when={orchestration().activeTurns.size + (isDevUpdatePreviewAllowed() ? devPreviewRunningTurns() : 0) > 0}
          >
            <RestartNotice />
          </If>
        </Frame>
      </If>
    </>
  );
}

/** The release notes, as Markdown; long ones scroll inside the dialog. */
function Notes(props: { notes: string | null }) {
  return (
    <If when={props.notes?.trim()}>
      {(notes) => (
        <Scroll class={`max-h-[280px] shrink ${RADIUS.lg} border border-border`} contentClass="px-3.5 py-3">
          <TextView
            document={cachedMarkdownDocument(notes(), false)}
            selectable
            links="report"
            contextMenu={webLinkContextMenu()}
            renderCustom={(node) => <MarkdownCustomNode node={node} folder={null} />}
            onLinkPress={({ url }) => pressLink(url, null)}
            class={`text-foreground ${fontSmoothingClass()}`}
            classes={{
              ...markdownClasses(),
              paragraph: uiText("sm", 400, 24),
              listItemContent: uiText("sm", 400, 24),
              listMarker: uiListMarker("sm", 24),
            }}
          />
        </Scroll>
      )}
    </If>
  );
}

/** "Download and install updates automatically from now on": kept per device, also in settings › about. */
function AutoChoice() {
  return (
    <Checkbox
      checked={updates().prefs.auto}
      onChange={({ checked }) => updateActions.setAuto(checked)}
      hitSlop={4}
      class="group flex-row items-center gap-2 self-start"
      indicatorClass="size-4 items-center justify-center rounded border border-input bg-card checked:border-primary checked:bg-primary"
      indicator={
        <If when={updates().prefs.auto}>
          <Icon name="check" size={12} class="text-primary-foreground" />
        </If>
      }
    >
      <Text class={`${uiText("sm")} text-foreground`}>{t("updates.autoInstallChoice")}</Text>
    </Checkbox>
  );
}

// The update and release-notes dialog, in place of NSH's built-in prompt (English only):
// - update checks (checking, up to date, failed with error)
// - newer version states (available, downloading, downloadFailed, downloaded/queued ready to restart)
// - cached release notes for the currently installed version
// Notes render directly on the dialog surface between full-bleed hairlines (no card-inside-dialog).
import { uiBodyFont, uiFont, uiListMarker, uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { cleanup, keymap, reduceMotion, Scroll, Text, View, type JSX } from "nsh";
import { Button as BaseButton, Checkbox, Dialog, Progress, TextView } from "nsh/base";
import type { AppUpdate } from "nsh/updater";
import { Button, DotMatrix, Icon, IconButton, RADIUS, SURFACE } from "../../components/index.ts";
import { PRESS } from "../../components/motion.ts";
import {
  checkForUpdatesNow,
  closeUpdateDialog,
  currentReleaseNotes,
  devPreviewRunningTurns,
  isDevUpdatePreviewAllowed,
  openReleasesPage,
  updateActions,
  updates,
} from "../../platform/updates.ts";
import { APP_VERSION } from "../../platform/version.ts";
import type { UpdateStage } from "../../services/updateFlow.ts";
import { orchestration } from "../../stores/host.ts";
import { fontSmoothingClass } from "../../stores/ui.ts";
import { cachedMarkdownDocument, markdownClasses, pressLink, webLinkContextMenu } from "../markdown/index.ts";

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
/** Cached release notes shown in the "What's New" dialog for the installed version. */
const shownReleaseNotes = () => (dialogKind() === "releaseNotes" ? currentReleaseNotes() : null);
/** Ensures the outer dialog never stays mounted with an empty body if underlying state changes. */
const dialogVisible = () => {
  const kind = dialogKind();
  if (!kind) return false;
  if (kind === "update") return shown() !== null;
  if (kind === "releaseNotes") return shownReleaseNotes() !== null;
  if (kind === "checkFailed") return checkError() !== null;
  return true;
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
    <If when={dialogVisible()}>
      <ModalMark onClose={closeUpdateDialog} />
      <CloseOnEscape />
      <Dialog
        animation="fade"
        accessibilityLabel={t("updates.dialogLabel")}
        onOpenChange={({ open }) => {
          if (!open) closeUpdateDialog();
        }}
        backdropClass={SURFACE.backdrop}
        class={`max-h-[88%] w-[460px] max-w-[94%] my-auto self-center overflow-hidden ${SURFACE.dialog} ${uiFont()}`}
      >
        <If when={dialogKind() === "checking"}>
          <CompactFrame title={t("updates.checkTitle")}>
            <View class="flex-row items-center gap-2.5 py-2">
              <DotMatrix size={14} />
              <Text class={`${uiText("sm")} text-muted-foreground`}>{t("updates.checking")}</Text>
            </View>
          </CompactFrame>
        </If>
        <If when={dialogKind() === "upToDate"}>
          <CompactFrame
            title={t("updates.upToDateTitle")}
            footer={<Button label={t("common.ok")} variant="primary" onPress={closeUpdateDialog} />}
          >
            <Text class={`${uiText("sm")} text-muted-foreground`}>
              {t("updates.upToDateDesc", { version: APP_VERSION })}
            </Text>
          </CompactFrame>
        </If>
        <If when={checkError()}>
          {(error) => (
            <CompactFrame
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
            </CompactFrame>
          )}
        </If>
        <If when={shown()}>{(update) => <StageView update={update()} />}</If>
        <If when={shownReleaseNotes()}>
          {(cached) => (
            <NotesFrame
              title={t("updates.releaseNotesTitle", { version: cached().version })}
              notes={cached().notes}
              footerStart={<ReleasesLink />}
              footer={<Button label={t("common.done")} variant="primary" onPress={closeUpdateDialog} />}
            />
          )}
        </If>
      </Dialog>
    </If>
  );
}

/** Compact padded frame for short status, progress, and error dialogs. */
function CompactFrame(props: {
  title: string;
  children: JSX.Element;
  footer?: JSX.Element;
  footerStart?: JSX.Element;
}) {
  return (
    <View class="gap-4 p-5">
      <View class="flex-row items-center justify-between gap-3">
        <Text class={`flex-1 ${uiText("base", 600)} text-foreground`}>{props.title}</Text>
        <IconButton icon="close" size="sm" label={t("common.close")} onPress={closeUpdateDialog} />
      </View>
      {props.children}
      <If when={props.footer}>
        {(footer) => (
          <View class="flex-row items-center gap-2">
            <View class="flex-1 flex-row items-center">{props.footerStart}</View>
            {footer()}
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * Full-bleed divided frame for release-notes dialogs: notes sit directly on the dialog surface
 * between two subtle hairlines rather than inside a nested bordered card.
 */
function NotesFrame(props: {
  title: string;
  subtitle?: string;
  notes: string | null;
  emptyBody?: JSX.Element;
  aboveFooter?: JSX.Element;
  footerStart?: JSX.Element;
  footer: JSX.Element;
}) {
  const trimmedNotes = () => props.notes?.trim() ?? "";
  return (
    <View class="shrink">
      <View class="border-b border-border px-5 py-3.5">
        <View class="flex-row items-center justify-between gap-3">
          <Text class={`flex-1 ${uiText("base", 600)} text-foreground`}>{props.title}</Text>
          <IconButton icon="close" size="sm" label={t("common.close")} onPress={closeUpdateDialog} />
        </View>
        <If when={props.subtitle}>
          {(subtitle) => <Text class={`mt-1 ${uiText("xs")} text-muted-foreground`}>{subtitle()}</Text>}
        </If>
      </View>
      <If
        when={trimmedNotes()}
        else={<If when={props.emptyBody}>{(body) => <View class="px-5 py-4">{body()}</View>}</If>}
      >
        {(notes) => (
          <Scroll class="max-h-[340px] shrink" contentClass="px-5 py-4">
            <NotesMarkdown notes={notes()} />
          </Scroll>
        )}
      </If>
      <If when={props.aboveFooter}>
        {(extra) => <View class={`gap-2.5 px-5 pb-4 ${trimmedNotes() ? "" : "pt-4"}`}>{extra()}</View>}
      </If>
      <View class="flex-row items-center gap-2 border-t border-border px-5 py-3.5">
        <View class="flex-1 flex-row items-center">{props.footerStart}</View>
        {props.footer}
      </View>
    </View>
  );
}

/** Pure Markdown release notes styled to match Suco's compact dialog typography. */
function NotesMarkdown(props: { notes: string }) {
  return (
    <TextView
      document={cachedMarkdownDocument(props.notes, false)}
      selectable
      links="report"
      contextMenu={webLinkContextMenu()}
      onLinkPress={({ url }) => pressLink(url, null)}
      class={`text-foreground ${fontSmoothingClass()}`}
      classes={{
        ...markdownClasses(),
        heading1: `${uiText("sm", 600, 22)} text-foreground`,
        heading2: `${uiText("sm", 600, 22)} text-foreground`,
        heading3: `${uiText("sm", 600, 22)} text-foreground`,
        paragraph: `${uiText("sm", 400, 24)} ${uiBodyFont()}`,
        listItemContent: uiText("sm", 400, 24),
        listMarker: uiListMarker("sm", 24),
      }}
    />
  );
}

/** Quiet footer link to GitHub Releases, optically flush with the left margin. */
function ReleasesLink() {
  return (
    <BaseButton
      accessibilityLabel={t("updates.allReleases")}
      onPress={openReleasesPage}
      class={`-ml-2 min-h-7 flex-row items-center gap-1 ${RADIUS.md} px-2 text-muted-foreground hover:bg-accent hover:text-foreground ${PRESS}`}
    >
      <Text class={uiText("xs", 500)}>{t("updates.allReleases")}</Text>
      <Icon name="externalLink" size={12} />
    </BaseButton>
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

/** Shown in the restart dialog only when active turns would be interrupted. */
function RestartWarning() {
  return (
    <View class={`flex-row items-center gap-2.5 ${RADIUS.lg} border border-warning/30 bg-warning/10 px-3 py-2.5`}>
      <Icon name="warning" size={16} class="shrink-0 text-warning" />
      <Text class={`flex-1 ${uiText("sm", 400, 20)} text-foreground`}>
        {tp("updates.runningTurnsWarning.one", "updates.runningTurnsWarning.other", activeRestartTurns())}
      </Text>
    </View>
  );
}

/** The newer version: found, downloading, downloadFailed, or ready to restart and install. */
function StageView(props: { update: AppUpdate }) {
  const installing = () => stageOf("installing");
  const ready = () => stageOf("downloaded") ?? stageOf("queued") ?? installing();
  const installError = () => stageOf("downloaded")?.error ?? null;
  const hasReadyExtras = () => activeRestartTurns() > 0 || installError() !== null;

  return (
    <>
      <If when={stageOf("available")}>
        <NotesFrame
          title={t("updates.availableTitle")}
          subtitle={t("updates.availableDesc", { latest: props.update.version, current: APP_VERSION })}
          notes={props.update.notes ?? null}
          aboveFooter={props.update.canInstall ? <AutoChoice /> : undefined}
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
        />
      </If>
      <If when={stageOf("downloading")}>
        {(d) => {
          const percent = () => {
            const total = d().total;
            return total ? Math.min(100, (d().received / total) * 100) : null;
          };
          return (
            <CompactFrame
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
            </CompactFrame>
          );
        }}
      </If>
      <If when={stageOf("downloadFailed")}>
        {(failed) => (
          <CompactFrame
            title={failed().missing ? t("updates.installFailed") : t("updates.downloadFailedTitle")}
            footer={
              <>
                <Button label={t("updates.remindLater")} onPress={closeUpdateDialog} />
                <Button label={t("common.retry")} variant="primary" onPress={() => void updateActions.install()} />
              </>
            }
          >
            <Text class={`${uiText("sm")} text-muted-foreground`}>
              {failed().missing
                ? t("updates.downloadMissing", { version: props.update.version })
                : t("updates.downloadFailedDesc", { version: props.update.version })}
            </Text>
            <ErrorText text={failed().error} />
          </CompactFrame>
        )}
      </If>
      <If when={ready()}>
        <NotesFrame
          title={t("updates.downloadedTitle", { version: props.update.version })}
          notes={props.update.notes ?? null}
          emptyBody={
            hasReadyExtras() ? undefined : (
              <Text class={`${uiText("sm")} text-muted-foreground`}>{t("updates.restartFallback")}</Text>
            )
          }
          aboveFooter={
            hasReadyExtras() ? (
              <>
                <If when={activeRestartTurns() > 0}>
                  <RestartWarning />
                </If>
                <If when={installError()}>
                  {(error) => (
                    <View class="gap-1.5">
                      <Text class={`${uiText("sm")} text-destructive`}>{t("updates.installFailed")}</Text>
                      <ErrorText text={error()} />
                    </View>
                  )}
                </If>
              </>
            ) : undefined
          }
          footerStart={<ReleasesLink />}
          footer={
            <Button
              label={t("updates.installAndRestart")}
              variant="primary"
              busy={installing()?.restart === true}
              disabled={installing() !== null}
              onPress={() => void updateActions.restart()}
            />
          }
        />
      </If>
    </>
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

// The update dialog, in place of NSH's built-in prompt (English only): a check's outcome (checking, up to date, failed
// with its error), then the newer version (its notes, Skip, Later, Install and the automatic-updates choice), its
// download (progress, a failure with its error and Try again) and the install (restart now, or as Suco quits).
// What it shows is platform/updates.ts's state; services/updateFlow.ts decides it.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { ModalMark } from "../../platform/modals.ts";
import { cleanup, keymap, reduceMotion, Scroll, Text, View, type JSX } from "nsh";
import { Checkbox, Dialog, Progress, TextView } from "nsh/base";
import type { AppUpdate } from "nsh/updater";
import { Button, DotMatrix, Icon, IconButton } from "../../components/index.ts";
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
  markdownStyles,
  pressLink,
  WEB_LINK_CONTEXT_MENU,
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
        accessibilityLabel="软件更新"
        onOpenChange={({ open }) => {
          if (!open) closeUpdateDialog();
        }}
        backdropClass="bg-black/30"
        class={`max-h-[88%] w-[460px] max-w-[94%] my-auto self-center gap-4 rounded-xl border border-border bg-background p-5 shadow-lg ${uiFont()}`}
      >
        <If when={dialogKind() === "checking"}>
          <Frame title="检查更新">
            <View class="flex-row items-center gap-2.5 py-2">
              <DotMatrix size={14} />
              <Text class={`${uiText("sm")} text-muted-foreground`}>正在检查更新…</Text>
            </View>
          </Frame>
        </If>
        <If when={dialogKind() === "upToDate"}>
          <Frame title="已是最新版本" footer={<Button label="好" variant="primary" onPress={closeUpdateDialog} />}>
            <Text class={`${uiText("sm")} text-muted-foreground`}>{`Suco ${APP_VERSION} 是当前最新版本。`}</Text>
          </Frame>
        </If>
        <If when={checkError()}>
          {(error) => (
            <Frame
              title="检查更新失败"
              footer={
                <>
                  <Button label="关闭" onPress={closeUpdateDialog} />
                  <Button
                    label="重试"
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
        <IconButton icon="close" size="sm" label="关闭" onPress={closeUpdateDialog} />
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
    <View selectable class="rounded-lg bg-muted px-3 py-2">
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
      else={<Text class={`${uiText("sm")} text-muted-foreground`}>重启 Suco 即可完成安装，也可以在退出时安装。</Text>}
    >
      <View class="flex-row items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5">
        <Icon name="warning" size={16} class="mt-0.5 shrink-0 text-warning" />
        <Text class={`flex-1 ${uiText("sm", 400, 20)} text-foreground`}>
          {`当前有 ${activeRestartTurns()} 个会话正在运行，立即重启会中断这些任务。`}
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
          title="发现新版本"
          footerStart={<Button label="跳过这个版本" variant="ghost" onPress={updateActions.skip} />}
          footer={
            <>
              <Button label="以后再说" onPress={closeUpdateDialog} />
              <Button
                label={props.update.canInstall ? "安装更新" : "前往下载"}
                variant="primary"
                onPress={() => void updateActions.install()}
              />
            </>
          }
        >
          <Text class={`${uiText("sm")} text-muted-foreground`}>
            {`Suco ${props.update.version} 已发布，当前版本是 ${APP_VERSION}。`}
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
              title={`正在下载 Suco ${props.update.version}`}
              footer={<Button label="在后台下载" onPress={closeUpdateDialog} />}
            >
              <View class="gap-2">
                <Progress
                  accessibilityLabel="下载进度"
                  value={percent() ?? 0}
                  indeterminate={percent() === null}
                  trackClass="h-1.5 overflow-hidden rounded-full bg-muted"
                  // Size unknown (every download starts so): the whole track pulses instead of a bar that stands still
                  // and reads as stuck. With reduced motion NSH does not play the pulse, so the track stays empty (a full
                  // bar would read as done); the text under it says how much came.
                  indicatorClass={`h-1.5 rounded-full bg-primary ${percent() !== null ? "" : reduceMotion() ? "w-0" : "w-full animate-pulse"}`}
                />
                <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
                  {d().total ? `${mb(d().received)} MB / ${mb(d().total ?? 0)} MB` : `已下载 ${mb(d().received)} MB`}
                </Text>
              </View>
            </Frame>
          );
        }}
      </If>
      <If when={stageOf("downloadFailed")}>
        {(failed) => (
          <Frame
            title="下载失败"
            footer={
              <>
                <Button label="以后再说" onPress={closeUpdateDialog} />
                <Button label="重试" variant="primary" onPress={() => void updateActions.install()} />
              </>
            }
          >
            <Text class={`${uiText("sm")} text-muted-foreground`}>{`Suco ${props.update.version} 没有下载完成。`}</Text>
            <ErrorText text={failed().error} />
          </Frame>
        )}
      </If>
      <If when={stageOf("downloaded") ?? installing()}>
        <Frame
          title={`Suco ${props.update.version} 已下载`}
          footer={
            <>
              <Button
                label="退出时安装"
                busy={installing()?.restart === false}
                disabled={installing() !== null}
                onPress={() => void updateActions.installOnQuit()}
              />
              <Button
                label="立即重启安装"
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
                <Text class={`${uiText("sm")} text-destructive`}>安装失败</Text>
                <ErrorText text={error()} />
              </View>
            )}
          </If>
        </Frame>
      </If>
      <If when={stageOf("queued")}>
        <Frame
          title={`Suco ${props.update.version} 将在退出时安装`}
          footer={
            <>
              <Button label="好" onPress={closeUpdateDialog} />
              <Button label="立即重启安装" variant="primary" onPress={() => void updateActions.restart()} />
            </>
          }
        >
          <Text class={`${uiText("sm")} text-muted-foreground`}>下次打开 Suco 就是新版本。</Text>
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
        <Scroll class="max-h-[280px] shrink rounded-lg border border-border" contentClass="px-3.5 py-3">
          <TextView
            document={cachedMarkdownDocument(notes(), false)}
            selectable
            links="report"
            contextMenu={WEB_LINK_CONTEXT_MENU}
            renderCustom={(node) => <MarkdownCustomNode node={node} folder={null} />}
            onLinkPress={({ url }) => pressLink(url, null)}
            class={`text-foreground ${fontSmoothingClass()}`}
            styles={markdownStyles()}
            classes={{ ...markdownClasses(), paragraph: uiText("sm", 400, 24), listItemContent: uiText("sm", 400, 24) }}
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
      <Text class={`${uiText("sm")} text-foreground`}>以后自动下载并安装更新</Text>
    </Checkbox>
  );
}

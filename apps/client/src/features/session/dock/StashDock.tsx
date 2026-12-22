// Shared composer stash drawer rendered inside the attached ComposerDock shell.
// Default collapsed; displays dedicated 14pt paper-into-tray icon ONLY when collapsed (never when expanded),
// newest-first summary, source, attachment count, click-to-pop, and single-item delete (with Undo toast).
import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import type { ComposerStash } from "@suco/protocol/client";
import { HOVER_REVEAL, Icon, IconButton, RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t, tp } from "../../../platform/i18n.ts";
import { stashPreviewText, stashSourceLabel } from "../../../stores/composerStash.ts";
import { orchestration } from "../../../stores/host.ts";
import type { Pane } from "../panes.ts";
import { DockDrawer } from "./DockDrawer.tsx";

/** Dedicated 14pt paper-into-tray icon centered inside a 16pt alignment slot (collapsed state only). */
export function StashTrayIcon() {
  return (
    <View class="size-4 shrink-0 items-center justify-center">
      <Icon name="stashTray" size={14} class="text-muted-foreground group-hover:text-foreground" />
    </View>
  );
}

/** Accessible label for the Stash toggle button in both solo and Option A shared headers. */
export function stashHeaderAccessibilityLabel(count: number, open: boolean): string {
  return open ? t("stash.collapseA11y") : tp("stash.expandA11y.one", "stash.expandA11y.other", count);
}

/** Header interior for the Stash toggle button (shared between solo StashDock and Option A compact trigger). */
export function StashHeaderContent(props: {
  count: number;
  open: boolean;
  /** Compact mode for the right side of Option A's shared header row (omits latest preview text). */
  compact?: boolean;
  latestPreview?: string;
}) {
  const titleTone = () =>
    props.open || !props.compact ? "text-foreground" : "text-muted-foreground group-hover:text-foreground";
  const showPreview = () => !props.compact && !props.open && (props.latestPreview ?? "") !== "";
  return (
    <>
      <If when={!props.open}>
        <StashTrayIcon />
      </If>
      <Text class={`${props.open && !props.compact ? "flex-1" : "shrink-0"} ${uiText("sm", 500)} ${titleTone()}`}>
        {t("stash.header")}
      </Text>
      <If when={showPreview()}>
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm")} text-muted-foreground`}>{props.latestPreview}</Text>
      </If>
      <Text class={`shrink-0 ${uiText("sm")} tabular-nums text-muted-foreground`}>{String(props.count)}</Text>
    </>
  );
}

/** Scrollable list of stashed composer entries (newest-first, click to append & pop, hover trash to delete). */
export function StashEntriesList(props: {
  stashes: readonly ComposerStash[];
  onPop: (stash: ComposerStash) => void;
  onDelete: (stash: ComposerStash) => void;
}) {
  return (
    <View class="gap-0.5">
      <Each of={props.stashes} key={(s) => s.id}>
        {(stash) => {
          const preview = () => stashPreviewText(stash());
          const sourceLabel = () => {
            const state = orchestration();
            return stashSourceLabel(stash().source, state.threads, state.projects);
          };
          const attachmentCount = () => stash().resources.length;
          return (
            <View
              class={`group flex-row items-center gap-1 ${RADIUS.md} hover:bg-accent/60 dark:hover:bg-foreground/10`}
            >
              <BaseButton
                accessibilityLabel={t("stash.popA11y", { preview: preview() })}
                onPress={() => props.onPop(stash())}
                class="min-w-0 flex-1 gap-0.5 px-2 py-1.5"
              >
                <Text class={`line-clamp-1 ${uiText(13, 400, 18)} text-foreground`}>{preview()}</Text>
                <View class="flex-row items-center gap-2">
                  <Text class={`min-w-0 shrink line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
                    {sourceLabel()}
                  </Text>
                  <If when={attachmentCount() > 0}>
                    <View class="shrink-0 flex-row items-center gap-0.5">
                      <Icon name="attach" size={12} class="text-muted-foreground" />
                      <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
                        {String(attachmentCount())}
                      </Text>
                    </View>
                  </If>
                </View>
              </BaseButton>
              <View class={`shrink-0 pr-1 opacity-0 group-hover:opacity-100 ${HOVER_REVEAL}`}>
                <IconButton
                  icon="trash"
                  size="sm"
                  class="text-destructive/75 dark:text-destructive hover:bg-transparent hover:text-destructive-hover"
                  label={t("stash.deleteA11y")}
                  onPress={() => props.onDelete(stash())}
                />
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/** Standalone stash drawer when no live step checklist coexists. */
export function StashDock(props: {
  pane: Pane;
  stashes: readonly ComposerStash[];
  open: boolean;
  hasBelow?: boolean;
  onToggle: () => void;
  onPop: (stash: ComposerStash) => void;
  onDelete: (stash: ComposerStash) => void;
}) {
  const count = () => props.stashes.length;
  const latestPreview = () => (props.stashes.length > 0 ? stashPreviewText(props.stashes[0]!) : "");

  return (
    <DockDrawer
      pane={props.pane}
      open={props.open}
      hasBelow={props.hasBelow}
      headerAccessibilityLabel={stashHeaderAccessibilityLabel(count(), props.open)}
      onToggle={props.onToggle}
      header={() => <StashHeaderContent count={count()} open={props.open} latestPreview={latestPreview()} />}
    >
      {() => <StashEntriesList stashes={props.stashes} onPop={props.onPop} onDelete={props.onDelete} />}
    </DockDrawer>
  );
}

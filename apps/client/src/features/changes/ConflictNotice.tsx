// Parallel edits: files this conversation and another active one changed close together. The overview links directly
// into the "改动" Tab's "重叠" scope via an aligned icon row, and each overlapped file row lists clickable session
// chips to jump straight to the other conversation.
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { computed, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, RADIUS } from "../../components/index.ts";
import { showWorkbenchTab } from "../../layouts/panels.ts";
import { threadConflicts } from "../../stores/changes.ts";
import { orchestration } from "../../stores/host.ts";
import { openThread } from "../../stores/ui.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";
import { setChangesScope } from "./data.ts";

const titleOf = (threadId: string) => orchestration().threads.get(threadId)?.title || untitledSession();

/** Inline row of clickable session chips showing which other active conversations also edited a file. */
export function OverlapSessions(props: { others: readonly { threadId: string; touchedAt: number }[] }) {
  return (
    <View class="flex-row flex-wrap items-center gap-1">
      <Text class={`${uiText(11)} text-faint`}>{t("changes.alsoModifiedBy")}</Text>
      <Each of={props.others} key={(o) => o.threadId}>
        {(other) => (
          <BaseButton
            accessibilityLabel={t("changes.openSessionA11y", { title: titleOf(other().threadId) })}
            onPress={() => openThread(other().threadId)}
            class="group max-w-full flex-row items-center gap-0.5 rounded-sm bg-muted px-1.5 py-0.5 hover:bg-warning/15"
          >
            <Text class={`min-w-0 shrink line-clamp-1 ${uiText(11)} text-muted-foreground group-hover:text-foreground`}>
              {titleOf(other().threadId)}
            </Text>
            <Icon name="externalLink" size={12} class="shrink-0 text-faint group-hover:text-foreground" />
          </BaseButton>
        )}
      </Each>
    </View>
  );
}

/** The overview's aligned environment row linking directly to the "改动" Tab's "重叠" scope when parallel edits exist. */
export function OverviewConflictHint(props: { threadId: string; onNavigate?: () => void }) {
  const groups = computed(() => threadConflicts(orchestration(), props.threadId, Date.now()));
  return (
    <If when={groups().length > 0}>
      <BaseButton
        accessibilityLabel={tp(
          "changes.overviewConflictA11y.one",
          "changes.overviewConflictA11y.other",
          groups().length,
        )}
        onPress={() => {
          const sourceThreadId = props.threadId;
          setChangesScope(sourceThreadId, "overlap");
          props.onNavigate?.();
          showWorkbenchTab({ kind: "changes", sourceThreadId });
        }}
        class={`-mx-1.5 min-h-7 flex-row items-center gap-2 ${RADIUS.md} px-1.5 hover:bg-accent`}
      >
        <Icon name="warning" size={16} class="shrink-0 text-warning" />
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("sm")} text-foreground`}>{t("changes.overlapLabel")}</Text>
        <Text class={`shrink-0 ${uiText("sm")} tabular-nums text-warning`}>
          {tp("changes.fileCount.one", "changes.fileCount.other", groups().length)}
        </Text>
        <Icon name="chevronRight" size={12} class="shrink-0 text-faint" />
      </BaseButton>
    </If>
  );
}

export function ConflictDot(props: { threadId: string }) {
  const groups = computed(() => threadConflicts(orchestration(), props.threadId, Date.now()));
  return (
    <If when={groups().length > 0}>
      <View class="absolute right-1 top-1 size-1.5 rounded-full bg-warning" style={{ pointerEvents: "none" }} />
    </If>
  );
}

// Parallel edits: files this conversation and another one changed close together, shown as a
// quiet collapsed line under the "改动" Tab's scope bar and as a matching line in the overview (no banner over the
// conversation). A conversation's name opens it.
import { uiText } from "../../platform/fonts.ts";
import { t, tp } from "../../platform/i18n.ts";
import { computed, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Chevron, Icon } from "../../components/index.ts";
import { showWorkbenchTab } from "../../layouts/panels.ts";
import { type ConflictGroup, threadConflicts } from "../../stores/changes.ts";
import { orchestration } from "../../stores/host.ts";
import { openThread } from "../../stores/ui.ts";
import { untitledSession } from "../../stores/sidebarModel.ts";

const titleOf = (threadId: string) => orchestration().threads.get(threadId)?.title || untitledSession();

/** Conversations whose parallel-edit hint row in the "改动" Tab is expanded. Collapsed by default. */
const expanded = signal<ReadonlySet<string>>(new Set());

function toggleExpanded(threadId: string) {
  const next = new Set(expanded());
  if (next.has(threadId)) next.delete(threadId);
  else next.add(threadId);
  expanded.set(next);
}

/** A conversation's name that opens it. */
function ThreadLink(props: { threadId: string }) {
  return (
    <BaseButton
      accessibilityLabel={t("changes.openSessionA11y", { title: titleOf(props.threadId) })}
      onPress={() => openThread(props.threadId)}
      class="group -mx-1 shrink rounded px-1 hover:bg-accent"
    >
      <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>
        {t("changes.quotedTitle", { title: titleOf(props.threadId) })}
      </Text>
    </BaseButton>
  );
}

/** Flat, collapsed-by-default single-line parallel-edit hint under the "改动" Tab's scope bar. */
export function ConflictList(props: { threadId: string; groups: readonly ConflictGroup[] }) {
  const open = () => expanded().has(props.threadId);
  const summary = () => tp("changes.conflictSummary.one", "changes.conflictSummary.other", props.groups.length);
  return (
    <View class="border-b border-border px-3 py-1.5">
      <BaseButton
        accessibilityLabel={t("changes.conflictA11y", { summary: summary() })}
        expanded={open()}
        onPress={() => toggleExpanded(props.threadId)}
        class="-mx-1.5 flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
      >
        <View class="size-1.5 shrink-0 rounded-full bg-warning" />
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{summary()}</Text>
        <Chevron open={open()} size={12} class="shrink-0" />
      </BaseButton>
      <If when={open()}>
        <View class="gap-1.5 pl-3 pt-1.5">
          <Each of={props.groups} key={(g) => g.path}>
            {(group) => (
              <View class="gap-0.5">
                <Text class={`line-clamp-1 font-mono ${uiText("xs")} text-foreground`}>{group().path}</Text>
                <View class="flex-row flex-wrap items-center gap-x-1">
                  <Text class={`${uiText("xs")} text-faint`}>{t("changes.alsoModifiedBy")}</Text>
                  <Each of={group().others} key={(o) => o.threadId}>
                    {(other) => <ThreadLink threadId={other().threadId} />}
                  </Each>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** The overview's quiet single-line link to the "改动" Tab when parallel edits exist. */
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
          props.onNavigate?.();
          showWorkbenchTab({ kind: "changes", sourceThreadId });
        }}
        class="-mx-1.5 flex-row items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-accent"
      >
        <View class="size-1.5 shrink-0 rounded-full bg-warning" />
        <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
          {tp("changes.conflictSummary.one", "changes.conflictSummary.other", groups().length)}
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

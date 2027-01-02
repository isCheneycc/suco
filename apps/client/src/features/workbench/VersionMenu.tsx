import { Scroll, signal, Text, View } from "nsh";
import { Icon, MenuRow, PopupMenu } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { useRelativeTimeNow } from "../../platform/relativeTimeClock.ts";
import type { ArtifactTab } from "../../stores/surfaceSpecs.ts";
import { showVersion } from "../../stores/workbench.ts";
import { updateWorkbench } from "../../stores/workbenchState.ts";
import { relativeTime } from "../home/time.ts";
import { outputRevisions, outputVersion, watchOutputs } from "../resources/outputs.ts";

/** The version an artifact tab shows and, pressed, every version it can show. Nothing for a single version. */
export function VersionMenu(props: { ownerId: string; tab: ArtifactTab }) {
  const open = signal(false);
  const now = useRelativeTimeNow();
  const threadId = () => props.tab.sourceThreadId;
  const resource = () => props.tab.key.resource;
  watchOutputs(threadId);
  const newestFirst = () =>
    outputRevisions(threadId(), resource())
      .map((revision, index) => ({ ...revision, label: `v${index + 1}` }))
      .toReversed();
  return (
    <If when={outputVersion(threadId(), resource())}>
      {(version) => (
        <PopupMenu
          label={t("workbench.version")}
          open={open()}
          onOpenChange={open.set}
          trigger={
            <View
              accessibilityLabel={`${t("workbench.version")} v${version()}`}
              class={`group h-6 shrink-0 flex-row items-center gap-[3px] rounded-md corner-squircle pl-[7px] pr-[5px] hover:bg-accent ${open() ? "bg-accent" : ""}`}
            >
              <Text
                class={`${uiText(11.5, 500)} tabular-nums group-hover:text-foreground ${open() ? "text-foreground" : "text-muted-foreground"}`}
              >
                {`v${version()}`}
              </Text>
              <Icon
                name="chevronDown"
                size={12}
                class={`group-hover:text-foreground ${open() ? "text-foreground" : "text-muted-foreground"}`}
              />
            </View>
          }
        >
          <Scroll class="max-h-80">
            <Each of={newestFirst()} key={(revision) => revision.ref.revisionId}>
              {(revision, index) => {
                const time = () => relativeTime(revision().createdAt, now());
                return (
                  <MenuRow
                    label={revision().label}
                    value={index() === 0 ? t("workbench.latestVersion", { time: time() }) : time()}
                    radio
                    checked={revision().ref.revisionId === resource().revisionId}
                    onSelect={() => updateWorkbench((s) => showVersion(s, props.tab.id, revision().ref), props.ownerId)}
                  />
                );
              }}
            </Each>
          </Scroll>
        </PopupMenu>
      )}
    </If>
  );
}

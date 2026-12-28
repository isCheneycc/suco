import { computed, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { PressSurface, TooltipText } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { useRelativeTimeNow } from "../../platform/relativeTimeClock.ts";
import { describeFailure } from "../../services/host.ts";
import { resourceMetaPath } from "../../stores/filePresentation.ts";
import { exactTime, relativeTime } from "../home/time.ts";
import { OutputActions, OutputLabel } from "../resources/OutputLabel.tsx";
import { outputsOf, refreshOutputs, watchOutputs } from "../resources/outputs.ts";
import { openAttachment } from "../workbench/openFile.ts";
import { Section } from "./parts.tsx";

const limit = 3;
export function OutputsSection(props: { threadId: string; onNavigate?: () => void }) {
  const id = computed(() => props.threadId);
  watchOutputs(id);
  const load = computed(() => outputsOf(id()));
  const items = computed(() => {
    const state = load();
    return state?.status === "ready" ? state.items : [];
  });
  const failure = computed(() => {
    const state = load();
    return state?.status === "failed" ? describeFailure(state.error) : undefined;
  });
  const expandedFor = signal<string | null>(null);
  const expanded = () => expandedFor() === id();
  const more = () => (expanded() ? t("overview.collapse") : t("overview.showAllCount", { count: items().length }));
  return (
    <If when={items().length > 0 || failure() !== undefined}>
      <Section title={t("overview.outputsSection")} detail={items().length ? String(items().length) : undefined}>
        <If when={failure()}>
          {(message) => (
            <View class="flex-row items-center gap-2">
              <Text class={`min-w-0 flex-1 ${uiText("sm")} text-muted-foreground`}>
                {t("overview.outputsLoadFailed", { error: message() })}
              </Text>
              <Button
                onPress={() => void refreshOutputs(id())}
                class="rounded-md px-1.5 py-1 hover:bg-accent"
                accessibilityLabel={t("common.retry")}
              >
                <Text class={`${uiText("xs")} text-foreground`}>{t("common.retry")}</Text>
              </Button>
            </View>
          )}
        </If>
        <Each of={expanded() ? items() : items().slice(0, limit)} key={(item) => item.ref.artifactId}>
          {(item) => {
            const now = useRelativeTimeNow();
            const resource = () => item().ref;
            const version = () => item().revisionIds.length;
            return (
              <View class="group -mx-1.5 min-h-7 flex-row items-center gap-2 rounded-md px-1.5 hover:bg-accent">
                <PressSurface
                  accessibilityLabel={resource().title}
                  tooltip={<TooltipText text={`${resource().title} · ${exactTime(item().updatedAt, now())}`} />}
                  class="h-7 min-w-0 flex-1 flex-row items-center gap-1.5 hover:bg-transparent"
                  onPress={(e) => {
                    const thread = id(),
                      file = resource();
                    props.onNavigate?.();
                    openAttachment(thread, file, e.modifiers.shift);
                  }}
                >
                  <OutputLabel
                    compact
                    title={resource().title}
                    path={resourceMetaPath(resource())}
                    mime={resource().mime}
                    version={version() > 1 ? version() : undefined}
                  />
                </PressSurface>
                <OutputActions resource={resource()} time={relativeTime(item().updatedAt, now())} />
              </View>
            );
          }}
        </Each>
        <If when={items().length > limit}>
          <Button
            accessibilityLabel={more()}
            expanded={expanded()}
            onPress={() => expandedFor.set(expanded() ? null : id())}
            class="group -ml-1.5 h-6 self-start flex-row items-center rounded-md corner-squircle px-1.5 hover:bg-accent"
          >
            <Text class={`${uiText("xs")} text-muted-foreground group-hover:text-foreground`}>{more()}</Text>
          </Button>
        </If>
      </Section>
    </If>
  );
}

// Read-only renderer for retired legacy `suco-ui` fences and `suco.ui` v1 structured blocks.
// Unidirectionally depends only on `@suco/shared` `readLegacyUiBlock` / `formatLegacyUiRawSource` and
// `StaticFlowchartView` — zero dependency on legacy compilation, expression evaluation, or actions.
import { computed, Text, View } from "nsh";
import { Button as BaseButton, Tab, Tabs } from "nsh/base";
import type { ContentBlockEnvelope } from "@suco/protocol/client";
import { formatLegacyUiRawSource, readLegacyUiBlock } from "@suco/shared";
import { IconButton, RADIUS, SURFACE } from "../../../components/index.ts";
import { replyText, uiBodyFont, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { CodeBlockContent } from "../../markdown/Markdown.tsx";
import { isToggled, setToggled } from "../expanded.ts";
import { copyText } from "../messageCopy.ts";
import { StaticFlowchartView } from "./StaticFlowchartView.tsx";

type LegacyUiBlockSource = "fence" | "block";

export function LegacyUiBlock(props: {
  input: string | ContentBlockEnvelope;
  source?: LegacyUiBlockSource;
  blockIndex?: number;
  /** Whether this legacy block is within the shared per-message native budget (gates static flowchart rendering). */
  withinBudget?: boolean;
  owner?: string;
  threadId?: string;
}) {
  const sourceKind = (): LegacyUiBlockSource => props.source ?? (typeof props.input === "string" ? "fence" : "block");
  const blockIndex = () => props.blockIndex ?? 0;
  const key = computed(() => `legacy-ui:${props.owner ?? ""}:${sourceKind()}:${blockIndex()}`);
  const sourceOpen = () => isToggled(`source:${key()}`);
  const zoomed = () => isToggled(`zoom:${key()}`);

  const read = computed(() =>
    readLegacyUiBlock(props.input, {
      allowStaticFlowchart: props.withinBudget !== false,
    }),
  );
  const staticFlowchart = computed(() => {
    const res = read();
    return res.kind === "static_flowchart" ? res : null;
  });
  const summaryResult = computed(() => {
    const res = read();
    return res.kind === "summary" ? res : null;
  });

  // Lazily serialize raw source only when expanded or copied so collapsed cards do zero JSON formatting.
  const rawSource = () => formatLegacyUiRawSource(props.input);
  const rawCodeBlock = computed(() => ({
    language: "json",
    code: sourceOpen() ? rawSource() : "",
  }));

  return (
    <If
      when={staticFlowchart()}
      else={
        <If when={summaryResult()}>
          {(info) => (
            <View class={`my-1.5 w-full gap-2 ${RADIUS.xl} border border-border bg-background p-2.5`}>
              <View class="flex-row items-center gap-1.5">
                <Text class={`min-w-0 flex-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
                  {t("uiBlock.legacyReadOnlyLabel")}
                </Text>
                <BaseButton
                  accessibilityLabel={sourceOpen() ? t("uiBlock.hideSource") : t("uiBlock.viewSource")}
                  onPress={() => setToggled(`source:${key()}`, !sourceOpen(), props.threadId)}
                  class={`h-6 justify-center ${RADIUS.md} px-2 cursor-pointer transition-colors duration-150 hover:bg-foreground/6 active:bg-accent focus-visible:outline-2 focus-visible:outline-ring`}
                >
                  <Text class={`${uiText("xs", 500)} text-muted-foreground`}>
                    {sourceOpen() ? t("uiBlock.hideSource") : t("uiBlock.viewSource")}
                  </Text>
                </BaseButton>
                <IconButton
                  icon="copy"
                  size="xs"
                  iconSize={16}
                  tooltip
                  label={t("uiBlock.copySource")}
                  onPress={() => copyText(rawSource())}
                />
              </View>
              <If
                when={info().summary !== ""}
                else={<Text class={`${uiText("xs")} text-muted-foreground`}>{t("uiBlock.legacyNoSummary")}</Text>}
              >
                <View selectable>
                  <Text class={`${replyText()} ${uiBodyFont()} text-foreground`}>{info().summary}</Text>
                </View>
              </If>
              <If when={sourceOpen()}>
                <View selectable class="border-t border-border/70 px-0.5 pt-2">
                  <CodeBlockContent block={rawCodeBlock()} owner={key()} threadId={props.threadId} />
                </View>
              </If>
            </View>
          )}
        </If>
      }
    >
      {(flow) => {
        const headerLabel = () => {
          const outer = flow().title?.trim();
          const inner = flow().diagram.title?.trim();
          if (outer && outer !== inner) return outer;
          return t("uiBlock.flowchartA11y");
        };
        return (
          <View class={`my-1.5 w-full gap-2 ${RADIUS.xl} border border-border bg-background p-2`}>
            <View class="flex-row items-center gap-1">
              <Text class={`min-w-0 flex-1 pl-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
                {headerLabel()}
              </Text>
              <Tabs
                accessibilityLabel={t("uiBlock.flowchartA11y")}
                class={SURFACE.segmentCompactTrack}
                indicatorClass={`inset-y-0.5 ${SURFACE.segmentCompactItem} bg-control-active shadow-sm`}
              >
                <Each of={["diagram", "source"]}>
                  {(mode) => {
                    const selected = () => sourceOpen() === (mode() === "source");
                    return (
                      <Tab
                        selected={selected()}
                        onPress={() => setToggled(`source:${key()}`, mode() === "source", props.threadId)}
                        class={`group h-5 justify-center px-2 ${SURFACE.segmentCompactItem} cursor-pointer transition-colors duration-150 hover:bg-foreground/6 selected:hover:bg-transparent active:bg-accent focus-visible:outline-2 focus-visible:outline-ring`}
                      >
                        <Text
                          class={`${uiText("xs", 500)} ${selected() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"}`}
                        >
                          {mode() === "source" ? t("workbench.source") : t("message.diagram")}
                        </Text>
                      </Tab>
                    );
                  }}
                </Each>
              </Tabs>
              <If when={!sourceOpen()} else={<View class="w-6" />}>
                <IconButton
                  icon={zoomed() ? "restore" : "maximize"}
                  size="xs"
                  iconSize={16}
                  tooltip
                  label={zoomed() ? t("workbench.zoomOut") : t("workbench.zoomIn")}
                  onPress={() => setToggled(`zoom:${key()}`, !zoomed(), props.threadId)}
                />
              </If>
              <IconButton
                icon="copy"
                size="xs"
                iconSize={16}
                tooltip
                label={t("uiBlock.copySource")}
                onPress={() => copyText(rawSource())}
              />
            </View>
            <If when={sourceOpen()} else={<StaticFlowchartView diagram={flow().diagram} embedded zoomed={zoomed()} />}>
              <View selectable class="px-1 pb-1">
                <CodeBlockContent block={rawCodeBlock()} owner={key()} threadId={props.threadId} />
              </View>
            </If>
          </View>
        );
      }}
    </If>
  );
}

import { computed, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { IconButton, RADIUS, SURFACE } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { parseMermaidFlowchart } from "../../../stores/mermaid.ts";
import { isNativeFenceBudgetEligible, isTrailingUnclosedFence } from "../../../stores/rowSpecs.ts";
import type { MarkdownFenceBlockInput, MarkdownNodeContext } from "../../markdown/nodeRegistry.tsx";
import { CodeBlock, CodeBlockContent } from "../../markdown/Markdown.tsx";
import { codeBlockKey, isToggled, setToggled } from "../expanded.ts";
import { copyText } from "../messageCopy.ts";
import { UiFlowchartView } from "./uiFlowchartNode.tsx";

export function MermaidBlock(props: { block: MarkdownFenceBlockInput; ctx: MarkdownNodeContext }) {
  const thread = () => props.ctx.stateThreadId?.() ?? props.ctx.threadId();
  const key = computed(() => `${codeBlockKey(props.ctx.owner() ?? "", props.block)}:${props.block.occurrenceIndex}`);
  const source = () => isToggled(`source:${key()}`);
  const zoomed = () => isToggled(`zoom:${key()}`);
  const ready = computed(() => {
    const block = props.block;
    if (!isNativeFenceBudgetEligible(block.occurrenceIndex) || block.isClaimActive?.() === false) return false;
    return (
      !props.ctx.streaming?.() ||
      (!props.ctx.liveTruncated?.() &&
        !isTrailingUnclosedFence(props.ctx.sourceText?.(), block.language, block.code, block.occurrenceIndex))
    );
  });
  const chart = computed(() => (ready() ? parseMermaidFlowchart(props.block.code) : null));

  return (
    <If
      when={chart()}
      else={
        <CodeBlock block={props.block} owner={props.ctx.owner()} threadId={thread()} inCard={props.ctx.inCard?.()} />
      }
    >
      {(diagram) => (
        <View class={`w-full gap-2 ${RADIUS.xl} border border-border bg-background p-2`}>
          <View class="flex-row items-center gap-1">
            <Text class={`min-w-0 flex-1 pl-1 line-clamp-1 ${uiText("xs")} text-muted-foreground`}>
              {props.block.language}
            </Text>
            <Tabs
              accessibilityLabel={t("uiBlock.flowchartA11y")}
              class={SURFACE.segmentCompactTrack}
              indicatorClass={`inset-y-0.5 ${SURFACE.segmentCompactItem} bg-control-active shadow-sm`}
            >
              <Each of={["diagram", "source"]}>
                {(mode) => {
                  const selected = () => source() === (mode() === "source");
                  return (
                    <Tab
                      selected={selected()}
                      onPress={() => setToggled(`source:${key()}`, mode() === "source", thread())}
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
            <If when={!source()} else={<View class="w-6" />}>
              <IconButton
                icon={zoomed() ? "restore" : "maximize"}
                size="xs"
                iconSize={16}
                tooltip
                label={zoomed() ? t("workbench.zoomOut") : t("workbench.zoomIn")}
                onPress={() => setToggled(`zoom:${key()}`, !zoomed(), thread())}
              />
            </If>
            <IconButton
              icon="copy"
              size="xs"
              iconSize={16}
              tooltip
              label={t("message.copyCode")}
              onPress={() => copyText(props.block.code)}
            />
          </View>
          <If when={source()} else={<UiFlowchartView node={diagram()} embedded zoomed={zoomed()} />}>
            <View selectable class="px-1 pb-1">
              <CodeBlockContent block={props.block} owner={props.ctx.owner()} threadId={thread()} />
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

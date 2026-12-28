// Generic plain-text summary/fallback card shared by structured content blocks, OpenUI, and legacy UI blocks.
// Zero dependency on legacy `suco-ui` compilation, evaluation, or interactive runtime state.
import { effect, Text, View } from "nsh";
import { replyText, uiBodyFont, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { resolveContentBlockFallbackDisplayText } from "../../../stores/contentBlocks.ts";

/** Graceful plain-text degradation when a structured content block or native UI fence cannot be rendered. */
export function ContentBlockFallbackCard(props: {
  fallbackText: string;
  /** Raw fenced source string used only to suppress compiler-generated raw JSON snippets from chat prose. */
  raw?: string;
  /** Diagnostic reason logged via `console.warn` without exposing internal codes in the chat UI. */
  detail?: string;
}) {
  let lastLoggedDetail: string | undefined;
  effect(() => {
    const detail = props.detail?.trim();
    if (!detail) {
      lastLoggedDetail = undefined;
      return;
    }
    if (detail !== lastLoggedDetail) {
      lastLoggedDetail = detail;
      console.warn("[suco-content-block] degraded to plain text:", detail);
    }
  });

  const text = () => resolveContentBlockFallbackDisplayText(props.fallbackText, props.raw);
  return (
    <View class="my-1 w-full">
      <If
        when={text() !== ""}
        else={<Text class={`${uiText("xs")} text-faint`}>{t("uiBlock.fallbackNoticeEmpty")}</Text>}
      >
        <View class="w-full gap-1">
          <View selectable>
            <Text class={`${replyText()} ${uiBodyFont()} text-foreground`}>{text()}</Text>
          </View>
          <Text class={`${uiText("xs")} text-faint`}>{t("uiBlock.fallbackNotice")}</Text>
        </View>
      </If>
    </View>
  );
}

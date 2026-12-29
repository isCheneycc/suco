import { computed, Text } from "nsh";
import { Icon } from "../../components/index.ts";
import { inlineMetrics, readingFont } from "../../platform/fonts.ts";
import { truncateInlineFileLabel } from "../../stores/fileLinks.ts";
import { FILE_CATEGORY_TONE, type FileCategory, fileIcon, splitLineSuffix } from "../../stores/filePresentation.ts";
import type { InlineBlockKind, InlineHost } from "../../stores/typography.ts";

// The enclosing link owns activation, tooltips and the menu for its specific target.
export const inlineFileClass = "group min-w-0 cursor-pointer flex-row items-center gap-1";

export function InlineFileLabel(props: {
  label: string;
  path: string;
  category: FileCategory;
  maxWidth: number;
  host?: InlineHost;
  block?: InlineBlockKind;
}) {
  const inline = () => inlineMetrics(props.host ?? "reply", props.block);
  const labelStyle = () => inline().labelEmphasized;
  const iconSize = () => inline().iconSize;
  const parts = computed(() => splitLineSuffix(props.label));
  const tone = () => {
    const { text, hoverText } = FILE_CATEGORY_TONE[props.category];
    return `${text} ${hoverText}`;
  };
  const shown = computed(() =>
    truncateInlineFileLabel(parts().base, {
      maxWidth: props.maxWidth,
      mono: false,
      fontSize: labelStyle().size,
      lineSuffix: parts().lineSuffix,
      // Leading icon + 4pt gap + 8pt conservative slack (26pt at default 14pt icon so `:line:col` suffixes stay intact).
      chromeWidth: iconSize() + 12,
    }),
  );
  return (
    <>
      <Icon name={fileIcon(props.path, props.category)} size={iconSize()} class={`shrink-0 ${tone()}`} />
      <Text
        style={{
          userSelect: "none",
          lineHeight: labelStyle().lineHeight,
          fontSize: labelStyle().size,
          fontWeight: labelStyle().weight,
        }}
        class={`line-clamp-1 min-w-0 shrink cursor-pointer ${readingFont()} ${tone()}`}
      >
        {shown()}
        <If when={parts().lineSuffix !== ""}>
          <Text
            class="tabular-nums text-muted-foreground"
            style={{ fontSize: "90%", fontWeight: inline().host.weight }}
          >
            {parts().lineSuffix}
          </Text>
        </If>
      </Text>
    </>
  );
}

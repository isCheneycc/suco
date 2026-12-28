import { computed, Text } from "nsh";
import { Icon } from "../../components/index.ts";
import { readingFont, replyStyle } from "../../platform/fonts.ts";
import { truncateInlineFileLabel } from "../../stores/fileLinks.ts";
import { FILE_CATEGORY_TONE, type FileCategory, fileIcon, splitLineSuffix } from "../../stores/filePresentation.ts";

// The enclosing link owns activation, tooltips and the menu for its specific target.
export const inlineFileClass = "group min-w-0 cursor-pointer flex-row items-center gap-1";

const size = () => Math.max(12, replyStyle().size - 1);

export function InlineFileLabel(props: { label: string; path: string; category: FileCategory; maxWidth: number }) {
  const parts = computed(() => splitLineSuffix(props.label));
  const tone = () => {
    const { text, hoverText } = FILE_CATEGORY_TONE[props.category];
    return `${text} ${hoverText}`;
  };
  const shown = computed(() =>
    truncateInlineFileLabel(parts().base, {
      maxWidth: props.maxWidth,
      mono: false,
      fontSize: size(),
      lineSuffix: parts().lineSuffix,
    }),
  );
  return (
    <>
      <Icon name={fileIcon(props.path, props.category)} size={size() >= 16 ? 16 : 14} class={`shrink-0 ${tone()}`} />
      <Text
        style={{
          userSelect: "none",
          lineHeight: Math.max(20, Math.round(size() * 1.35)),
          fontSize: size(),
          fontWeight: 500,
        }}
        class={`line-clamp-1 min-w-0 shrink cursor-pointer ${readingFont()} ${tone()}`}
      >
        {shown()}
        <If when={parts().lineSuffix !== ""}>
          <Text class="tabular-nums text-muted-foreground" style={{ fontSize: "90%", fontWeight: 400 }}>
            {parts().lineSuffix}
          </Text>
        </If>
      </Text>
    </>
  );
}

import { computed, Text } from "nsh";
import { Icon } from "../../components/index.ts";
import { readingFont, replyStyle } from "../../platform/fonts.ts";
import {
  FILE_CATEGORY_META,
  type FileCategory,
  splitLineSuffix,
  truncateInlineFileLabel,
} from "../../stores/fileLinks.ts";

// The enclosing link owns activation, tooltips and the menu for its specific target.
export const inlineFileClass = "group min-w-0 cursor-pointer flex-row items-center gap-1";

const size = () => Math.max(12, replyStyle().size - 1);

const colors: Partial<Record<FileCategory, string>> = {
  code: "text-file-code",
  config: "text-file-config",
  archive: "text-file-config",
  text: "text-file-doc",
  media: "text-file-media",
  folder: "text-file-folder",
};

export function InlineFileLabel(props: { label: string; path: string; category: FileCategory; maxWidth: number }) {
  const parts = computed(() => splitLineSuffix(props.label));
  const meta = () => FILE_CATEGORY_META[props.category];
  const tint = () => colors[props.category] ?? meta().color;
  const icon = () => (props.category === "config" && /\.jsonc?$/i.test(props.path) ? "fileJson" : meta().icon);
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
      <Icon name={icon()} size={size() >= 16 ? 16 : 14} class={`shrink-0 ${tint()} group-hover:text-foreground`} />
      <Text
        style={{
          userSelect: "none",
          lineHeight: Math.max(20, Math.round(size() * 1.35)),
          fontSize: size(),
          fontWeight: 500,
        }}
        class={`line-clamp-1 min-w-0 shrink cursor-pointer ${readingFont()} ${tint()} group-hover:text-foreground`}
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

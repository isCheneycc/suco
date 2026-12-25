import { Image, Text, View } from "nsh";
import { TooltipText } from "../../components/index.ts";
import { codeFont, readingFont, replyStyle } from "../../platform/fonts.ts";
import { truncateInlineFileLabel } from "../../stores/fileLinks.ts";
import { localServices } from "./data.ts";
import windowIcon from "./window.svg";

const size = () => Math.max(12, replyStyle().size - 1);
const portSize = () => Math.max(11, size() - 2);
// Both texts would otherwise inherit the enclosing paragraph or list's line height.
const leading = () => Math.max(16, Math.round(size() * 1.2));

export function LocalPortLink(props: {
  threadId: string | undefined;
  label: string;
  url: string;
  port: number;
  maxWidth: number;
  open: ((url: string) => void) | undefined;
}) {
  const showPort = () => !props.label.split(/[^0-9]+/).includes(String(props.port));
  // Padding, border, icon and gap, plus the optional divider, gaps and monospace digits.
  const chromeWidth = () => 30 + (showPort() ? 9 + Math.ceil(String(props.port).length * portSize() * 0.68) : 0);
  const active = () => {
    const state = localServices(props.threadId);
    return state && "services" in state && state.services.some((s) => s.ports.includes(props.port));
  };
  return (
    <View
      focusable
      role="link"
      accessibilityLabel={props.label + " " + props.url}
      copyText={props.label}
      tooltip={<TooltipText text={props.url} />}
      onPress={() => props.open?.(props.url)}
      class="cursor-pointer flex-row items-center gap-1 rounded-md border border-border/60 bg-muted px-[5px] py-px hover:bg-accent"
      style={{ maxWidth: props.maxWidth, verticalAlign: "middle", translate: [0, -1.5] }}
    >
      <View class="relative h-3.5 w-3.5 shrink-0">
        <Image src={windowIcon} class="h-3.5 w-3.5 tint-current text-foreground/80" />
        <View
          class={`absolute bottom-0 right-0 h-[5px] w-[5px] rounded-full ${active() ? "bg-success" : "bg-faint"}`}
        />
      </View>
      <Text
        class={`line-clamp-1 min-w-0 shrink text-foreground ${readingFont()}`}
        style={{ fontSize: size(), fontWeight: 500, lineHeight: leading() }}
      >
        {truncateInlineFileLabel(props.label, {
          fontSize: size(),
          mono: false,
          maxWidth: props.maxWidth,
          chromeWidth: chromeWidth(),
        })}
      </Text>
      <If when={showPort()}>
        <View class="gap-[2px]">
          <Each of={[1, 2, 3]}>{() => <View class="h-[2px] w-px bg-foreground/25" />}</Each>
        </View>
        <Text
          class={`${codeFont()} shrink-0 text-muted-foreground`}
          style={{ fontSize: portSize(), lineHeight: leading() }}
        >
          {String(props.port)}
        </Text>
      </If>
    </View>
  );
}

import { Image, Text, View } from "nsh";
import { TooltipText } from "../../components/index.ts";
import { codeFont, inlineMetrics, readingFont } from "../../platform/fonts.ts";
import { truncateInlineFileLabel } from "../../stores/fileLinks.ts";
import type { InlineBlockKind, InlineHost } from "../../stores/typography.ts";
import { localServices } from "./data.ts";
import windowIcon from "./window.svg";

export function LocalPortLink(props: {
  threadId: string | undefined;
  label: string;
  url: string;
  port: number;
  maxWidth: number;
  open: ((url: string) => void) | undefined;
  host?: InlineHost;
  block?: InlineBlockKind;
}) {
  const bordered = () => inlineMetrics(props.host ?? "reply", props.block).bordered;
  const labelStyle = () => bordered().label;
  const portStyle = () => bordered().detail;
  const iconSize = () => bordered().iconSize;
  const showPort = () => !props.label.split(/[^0-9]+/).includes(String(props.port));
  // Padding (`px-[5px]` × 2 = 10), border (2), icon (`iconSize`) and gap (4), plus optional divider, gaps and digits.
  const chromeWidth = () =>
    16 + iconSize() + (showPort() ? 9 + Math.ceil(String(props.port).length * portStyle().size * 0.68) : 0);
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
      class={`cursor-pointer flex-row items-center gap-1 rounded-md border border-border/60 bg-muted px-[5px] ${
        bordered().padY === 1 ? "py-px" : ""
      } hover:bg-accent`}
      style={{ maxWidth: props.maxWidth }}
    >
      <View class="relative shrink-0" style={{ width: iconSize(), height: iconSize() }}>
        <Image
          src={windowIcon}
          class="tint-current text-foreground/80"
          style={{ width: iconSize(), height: iconSize() }}
        />
        <View
          class={`absolute bottom-0 right-0 h-[5px] w-[5px] rounded-full ${active() ? "bg-success" : "bg-faint"}`}
        />
      </View>
      <Text
        class={`line-clamp-1 min-w-0 shrink text-foreground ${readingFont()}`}
        style={{ fontSize: labelStyle().size, fontWeight: labelStyle().weight, lineHeight: labelStyle().lineHeight }}
      >
        {truncateInlineFileLabel(props.label, {
          fontSize: labelStyle().size,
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
          style={{ fontSize: portStyle().size, fontWeight: portStyle().weight, lineHeight: portStyle().lineHeight }}
        >
          {String(props.port)}
        </Text>
      </If>
    </View>
  );
}

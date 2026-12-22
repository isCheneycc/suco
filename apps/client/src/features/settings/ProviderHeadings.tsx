import type { ProviderId } from "@suco/protocol/client";
import { type JSX, Text, View } from "nsh";
import { ProviderIcon } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";

// Reserve the update button's height on both pages so switching tabs keeps the divider in place.
export function ProviderPageHeading(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="border-b border-border pb-3">
      <View class="min-h-7 flex-row items-center justify-between gap-4">
        <Text class={`${uiText(16, 600)} text-foreground`}>{props.title}</Text>
        {props.children}
      </View>
    </View>
  );
}

export function ProviderHeading(props: {
  provider: ProviderId;
  name: string;
  disabled?: boolean;
  children?: JSX.Element;
}) {
  return (
    <View class="flex-row items-center gap-3">
      <ProviderIcon provider={props.provider} size={20} dim={props.disabled} />
      <Text class={`min-w-0 flex-1 ${uiText(15, 600)} ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}>
        {props.name}
      </Text>
      {props.children}
    </View>
  );
}

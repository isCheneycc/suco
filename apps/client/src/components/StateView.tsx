import { uiText } from "../platform/fonts.ts";
import { t } from "../platform/i18n.ts";
import { Text, View } from "nsh";
import { Button } from "./Button.tsx";

/** A failure with its raw error and, when it can be retried, a retry button. */
export function ErrorState(props: { title: string; error: string; retryLabel?: string; onRetry?: () => void }) {
  return (
    <View class="items-center gap-2 px-6 py-8">
      <Text class={`${uiText("sm", 500)} text-foreground`}>{props.title}</Text>
      <View selectable>
        <Text class={`text-center ${uiText("xs")} text-muted-foreground`}>{props.error}</Text>
      </View>
      <If when={props.onRetry}>
        <Button label={props.retryLabel ?? t("common.retry")} icon="refresh" onPress={props.onRetry} class="mt-2" />
      </If>
    </View>
  );
}

/** A quiet one-line note for an empty or waiting area. */
export function Hint(props: { text: string; class?: string }) {
  return <Text class={`${uiText("sm")} text-faint ${props.class ?? ""}`}>{props.text}</Text>;
}

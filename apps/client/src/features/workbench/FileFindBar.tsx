import { cleanup, effect, type InputRef, keymap, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { IconButton } from "../../components/index.ts";
import { uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";

export function FileFindBar(props: {
  label: string;
  query: string;
  count: string;
  fieldRef: (field: InputRef) => void;
  onChange: (value: string) => void;
  onStep: (delta: 1 | -1) => void;
  onClose: () => void;
  active: boolean;
}) {
  const focused = signal(false);
  const composing = signal(false);
  effect(() => {
    if (!props.active || composing()) return;
    const keys = { when: "always", overFocused: true } as const;
    cleanup(keymap.bind("escape", props.onClose, keys));
    if (focused()) cleanup(keymap.bind("shift+enter", () => props.onStep(-1), keys));
  });
  return (
    <View class="h-8 min-w-0 flex-row items-center gap-1 border-b border-border px-2">
      <Input
        ref={props.fieldRef}
        autoFocus
        accessibilityLabel={props.label}
        placeholder={props.label}
        class={`min-w-0 flex-1 ${uiText("xs")} text-foreground`}
        value={props.query}
        onChange={({ value }) => props.onChange(value)}
        onFocus={() => focused.set(true)}
        onBlur={() => {
          focused.set(false);
          composing.set(false);
        }}
        onCompositionChange={({ composing: on }) => composing.set(on)}
        returnKeyType="search"
        submitBehavior="submit"
        onSubmit={() => props.onStep(1)}
      />
      <Text class={`${uiText("xs")} tabular-nums text-faint`}>{props.count}</Text>
      <IconButton icon="arrowUp" label={t("workbench.findPrev")} size="xs" tooltip onPress={() => props.onStep(-1)} />
      <IconButton icon="arrowDown" label={t("workbench.findNext")} size="xs" tooltip onPress={() => props.onStep(1)} />
      <IconButton icon="close" label={t("workbench.closeFind")} size="xs" tooltip onPress={props.onClose} />
    </View>
  );
}

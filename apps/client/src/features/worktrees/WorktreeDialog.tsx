import { Scroll, signal, Text, View } from "nsh";
import { Checkbox, Dialog, Radio, RadioGroup } from "nsh/base";
import type { WorktreeStatus } from "@suco/protocol";
import { Button, Icon } from "../../components/index.ts";
import { uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import {
  conflictNoticeMessage,
  onlyUnmerged,
  strategies,
  type Strategy,
  worktreeActions,
} from "../../stores/worktrees.ts";
import { access } from "./access.ts";

export type Confirmation = { kind: "remove" | "deliver"; row: WorktreeStatus };
export type Operation =
  | { kind: "retain" }
  | { kind: "remove"; allowUnmerged: boolean }
  | { kind: "deliver"; strategy: Strategy; removeAfter: boolean };

export function WorktreeDialog(props: {
  confirmation: Confirmation;
  row?: WorktreeStatus;
  busy: boolean;
  conflicts: string[] | null;
  close: () => void;
  submit: (op: Operation) => void;
}) {
  const strategy = signal<Strategy>("fast_forward");
  const removeAfter = signal(false);
  const delivering = () => props.confirmation.kind === "deliver";
  const title = () => (delivering() ? t("worktrees.deliverDialogTitle") : t("worktrees.removeDialogTitle"));
  // A changed list must never turn a normal removal confirmation into an override.
  const override = () => onlyUnmerged(props.confirmation.row);
  const actions = () => props.row && worktreeActions(props.row, access(), false);
  const enabled = () =>
    delivering()
      ? actions()?.deliver && (!removeAfter() || actions()?.removeAfter)
      : actions()?.remove && props.row && override() === onlyUnmerged(props.row);
  const close = () => {
    if (!props.busy) props.close();
  };
  return (
    <>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel={title()}
        onOpenChange={({ open }) => {
          if (!open) close();
        }}
        backdropClass="bg-black/30"
        class={`w-[420px] max-w-[92%] max-h-[92%] gap-4 my-auto self-center rounded-xl border border-border bg-background p-5 shadow-lg ${uiFont()}`}
      >
        <Text class={`${uiText("base", 600)} text-foreground`}>{title()}</Text>
        <Scroll class="min-h-0 shrink" contentClass="gap-3">
          <Text class={`font-mono ${uiText("sm")} text-muted-foreground`}>{props.confirmation.row.branch}</Text>
          <If
            when={delivering()}
            else={
              <Text class={`${uiText("sm")} ${override() ? "text-warning" : "text-foreground"}`}>
                {override() ? t("worktrees.removeUnmergedWarn") : t("worktrees.removeNormalDesc")}
              </Text>
            }
          >
            <RadioGroup accessibilityLabel={t("worktrees.deliverAction")} axis="vertical" class="gap-1">
              <Each of={Object.keys(strategies) as Strategy[]}>
                {(key) => (
                  <Radio
                    checked={strategy() === key()}
                    disabled={props.busy}
                    onChange={() => strategy.set(key())}
                    class="group h-9 flex-row items-center gap-2.5 rounded-lg border border-border px-3 hover:bg-accent checked:border-primary disabled:opacity-50"
                  >
                    <View class="size-4 items-center justify-center rounded-full border border-input group-checked:border-primary">
                      <View class="size-2 rounded-full bg-transparent group-checked:bg-primary" />
                    </View>
                    <Text class={`${uiText("sm")} text-foreground`}>{strategies[key()]}</Text>
                  </Radio>
                )}
              </Each>
            </RadioGroup>
            <Checkbox
              checked={removeAfter()}
              disabled={props.busy || (!removeAfter() && !actions()?.removeAfter)}
              onChange={({ checked }) => removeAfter.set(checked)}
              class="flex-row items-center gap-2 self-start disabled:opacity-50"
              indicatorClass="size-4 items-center justify-center rounded border border-input bg-card checked:border-primary checked:bg-primary"
              indicator={
                <If when={removeAfter()}>
                  <Icon name="check" size={12} class="text-primary-foreground" />
                </If>
              }
            >
              <Text class={`${uiText("sm")} text-foreground`}>{t("worktrees.removeAfterDeliver")}</Text>
            </Checkbox>
            <If when={props.conflicts}>
              {(paths) => (
                <View selectable class="gap-1">
                  <Text class={`${uiText("sm")} text-destructive`}>{conflictNoticeMessage()}</Text>
                  <Each of={paths()}>
                    {(path) => <Text class={`font-mono ${uiText("xs")} text-foreground`}>{path()}</Text>}
                  </Each>
                </View>
              )}
            </If>
          </If>
        </Scroll>
        <View class="flex-row items-center justify-end gap-2">
          <Button label={t("common.cancel")} variant="ghost" disabled={props.busy} onPress={close} />
          <Button
            label={
              delivering()
                ? t("worktrees.confirmDeliver")
                : override()
                  ? t("worktrees.forceRemove")
                  : t("worktrees.removeAction")
            }
            variant={delivering() ? "primary" : "destructive"}
            busy={props.busy}
            disabled={!enabled()}
            onPress={() =>
              props.submit(
                delivering()
                  ? { kind: "deliver", strategy: strategy(), removeAfter: removeAfter() }
                  : { kind: "remove", allowUnmerged: override() },
              )
            }
          />
        </View>
      </Dialog>
    </>
  );
}

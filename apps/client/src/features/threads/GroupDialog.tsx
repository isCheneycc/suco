// "新建分组" / "重命名分组": a sidebar group's name. Return submits, Esc and "取消" close; while
// the Host answers, "创建" / "保存" waits and does not send twice. A new group made from a conversation's menu takes
// that conversation in.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { ModalMark } from "../../platform/modals.ts";
import { effect, keymap, signal, Text, untracked, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { GROUP_NAME_MAX_LENGTH } from "@suco/protocol";
import { Button, IconButton } from "../../components/index.ts";
import { groupNameError } from "../../stores/groups.ts";
import { orchestration } from "../../stores/host.ts";
import { setSidebarMode } from "../../stores/ui.ts";
import { createGroup, type GroupAttempt, groupDialog, moveToGroup, newGroupAttempt, renameGroup } from "./actions.ts";

/** The group being renamed, while it is there. */
const renamed = () => {
  const state = groupDialog();
  return state?.kind === "rename" ? orchestration().groups.get(state.groupId) : undefined;
};

const creating = () => groupDialog()?.kind === "create";
const close = () => groupDialog.set(null);

export function GroupDialog() {
  const name = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  /** The last "创建" whose answer is unknown: pressing it again sends the same command, with the name as sent. */
  const pending = signal<GroupAttempt | null>(null);
  /** The last answer did not come: the Host may have done it, so the field says to press again here. */
  const unknown = signal(false);
  // Every opening (including one that replaces an open dialog) starts from the group's name, or empty. Only an
  // opening does: other changes to the state (another conversation's turn) leave what the user typed.
  effect(() => {
    void groupDialog()?.opening;
    untracked(() => {
      name.set(renamed()?.name ?? "");
      error.set(null);
      busy.set(false);
      pending.set(null);
      unknown.set(false);
    });
  });
  // Esc closes it from the field too (which keeps Escape to itself), and never reaches the composer's stop below.
  let unbindEscape: (() => void) | null = null;
  effect(() => {
    const open = groupDialog() !== null;
    untracked(() => {
      unbindEscape?.();
      unbindEscape = open ? keymap.bind("escape", close, { when: "always", overFocused: true }) : null;
    });
  });
  const submit = async () => {
    const state = groupDialog();
    if (!state || busy()) return;
    const invalid = pending() ? null : groupNameError(name());
    if (invalid !== null) return error.set(invalid);
    const group = renamed();
    if (state.kind === "rename" && !group) return close();
    busy.set(true);
    error.set(null);
    unknown.set(false);
    const attempt = state.kind === "create" ? (pending() ?? newGroupAttempt(name())) : null;
    const result = attempt ? await createGroup(attempt) : await renameGroup(group!, name());
    // A late answer after the dialog closed or opened again is not this one's: nothing follows from it (a move the
    // user made meanwhile stays).
    if (groupDialog()?.opening !== state.opening) return;
    busy.set(false);
    if (result.ok) {
      close();
      if (state.kind !== "create" || !attempt) return;
      // The new group shows first; a conversation it was made from goes into it.
      setSidebarMode("grouped");
      const thread = state.moveThreadId === null ? undefined : orchestration().threads.get(state.moveThreadId);
      if (thread) void moveToGroup(thread, { id: attempt.groupId, name: attempt.name });
      return;
    }
    pending.set(attempt && result.unknown ? attempt : null);
    unknown.set(result.unknown);
    // Not known to have failed: the reason as it came, and how to make sure, instead of "failed".
    error.set(
      result.unknown ? result.error : `${state.kind === "create" ? "创建分组失败" : "重命名分组失败"}：${result.error}`,
    );
  };
  return (
    <If when={groupDialog() !== null}>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel={creating() ? "新建分组" : "重命名分组"}
        onOpenChange={({ open }) => {
          if (!open) close();
        }}
        backdropClass="bg-black/30"
        class={`w-[400px] max-w-[92%] gap-4 my-auto self-center rounded-xl border border-border bg-background p-5 shadow-lg ${uiFont()}`}
      >
        <View class="flex-row items-center justify-between gap-3">
          <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("base", 600)} text-foreground`}>
            {creating() ? "新建分组" : "重命名分组"}
          </Text>
          <IconButton icon="close" size="sm" label="关闭" onPress={close} />
        </View>
        <View class="gap-1.5">
          <Text class={`${uiText("sm")} text-muted-foreground`}>分组名称</Text>
          <Input
            accessibilityLabel="分组名称"
            placeholder="输入分组名称"
            value={pending()?.name ?? name()}
            readonly={pending() !== null}
            autoFocus
            selectTextOnFocus
            // Room past the limit, so the field says why it is too long instead of cutting the paste off.
            maxLength={GROUP_NAME_MAX_LENGTH * 4}
            onChange={({ value }) => {
              name.set(value);
              if (error() !== null && !busy()) error.set(null);
            }}
            onSubmit={() => void submit()}
            class={`h-9 rounded-md border border-input px-3 ${uiText("sm")} text-foreground`}
          />
        </View>
        <If when={error()}>{(e) => <Text class={`${uiText("sm")} text-destructive`}>{e()}</Text>}</If>
        <If when={unknown()}>
          <Text class={`${uiText("xs")} text-muted-foreground`}>
            {creating() ? "未收到结果，再点「创建」会按原设置重试" : "未收到结果，再点「保存」重试"}
          </Text>
        </If>
        <View class="flex-row justify-end gap-2">
          <Button label="取消" variant="secondary" onPress={close} />
          <Button label={creating() ? "创建" : "保存"} variant="primary" busy={busy()} onPress={() => void submit()} />
        </View>
      </Dialog>
    </If>
  );
}

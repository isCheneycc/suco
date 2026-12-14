// "Add project": pick a folder with the system's chooser, drop one from the file manager, or paste its
// path. Any of them adds it at once.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { ModalMark } from "../../platform/modals.ts";
import { signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { Folders } from "suco-native";
import { Button, Icon, IconButton } from "../../components/index.ts";
import { addProject, addProjectDialog } from "./actions.ts";
import { pastedPath, pathOfFileUrl } from "./paths.ts";

const open = () => addProjectDialog() !== null;

export function AddProjectDialog() {
  const typed = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  const hovering = signal(false);
  const close = () => {
    addProjectDialog.set(null);
    typed.set("");
    error.set(null);
    busy.set(false);
  };
  const add = async (path: string | null) => {
    if (!path || busy()) return;
    busy.set(true);
    error.set(null);
    const onAdded = addProjectDialog()?.onAdded ?? null;
    const result = await addProject(path);
    busy.set(false);
    if ("error" in result) {
      error.set(result.error);
      return;
    }
    close();
    onAdded?.(result.projectId);
  };
  const pick = async () => {
    try {
      await add(await Folders.pick("添加项目", "添加"));
    } catch (e) {
      error.set(`打不开文件夹选择窗口：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return (
    <If when={open()}>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel="添加项目"
        onOpenChange={({ open: o }) => {
          if (!o) close();
        }}
        backdropClass="bg-black/30"
        class={`w-[440px] gap-4 my-auto self-center rounded-xl border border-border bg-background p-5 shadow-lg ${uiFont()}`}
      >
        <View class="flex-row items-center justify-between">
          <Text class={`${uiText("base", 600)} text-foreground`}>添加项目</Text>
          <IconButton icon="close" size="sm" label="关闭" onPress={close} />
        </View>
        <View
          accessibilityLabel="把文件夹拖到这里"
          onFileDrop={(e) => {
            hovering.set(false);
            void add(e.uris.map(pathOfFileUrl).find((p) => p !== null) ?? null);
          }}
          onFileDragEnter={() => hovering.set(true)}
          onFileDragLeave={() => hovering.set(false)}
          class={`h-32 items-center justify-center gap-2 rounded-lg border border-dashed ${hovering() ? "border-primary bg-primary/5" : "border-border"}`}
        >
          <Icon name="folder" size={20} class="text-muted-foreground" />
          <Text class={`${uiText("sm")} text-muted-foreground`}>把文件夹拖到这里</Text>
          <Button label="选择文件夹…" busy={busy()} onPress={() => void pick()} />
        </View>
        <View class="flex-row items-center gap-2">
          <Input
            accessibilityLabel="文件夹路径"
            placeholder="或粘贴文件夹路径，例如 ~/code/app"
            value={typed()}
            onChange={({ value }) => typed.set(value)}
            onSubmit={() => void add(pastedPath(typed()))}
            class={`h-9 flex-1 rounded-md border border-input px-3 ${uiText("sm")} text-foreground`}
          />
          <Button
            label="添加"
            variant="primary"
            disabled={pastedPath(typed()) === null || busy()}
            onPress={() => void add(pastedPath(typed()))}
          />
        </View>
        <If when={error()}>{(e) => <Text class={`${uiText("sm")} text-destructive`}>{e()}</Text>}</If>
      </Dialog>
    </If>
  );
}

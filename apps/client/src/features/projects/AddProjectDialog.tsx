// "Add project": pick a folder with the system's chooser, drop one from the file manager, or paste its
// path. Any of them adds it at once.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { effect, signal, Text, untracked, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { Button, Icon, IconButton, RADIUS, SURFACE } from "../../components/index.ts";
import { addProject, addProjectDialog } from "./actions.ts";
import { pastedPath, pathOfFileUrl } from "./paths.ts";

const open = () => addProjectDialog() !== null;
const close = () => addProjectDialog.set(null);

export function AddProjectDialog() {
  const typed = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  const hovering = signal(false);
  // Every opening starts clean; a late response from an earlier opening is ignored.
  effect(() => {
    void addProjectDialog()?.opening;
    untracked(() => {
      typed.set("");
      error.set(null);
      busy.set(false);
      hovering.set(false);
    });
  });
  const add = async (path: string | null) => {
    const state = addProjectDialog();
    if (!state || !path || busy()) return;
    busy.set(true);
    error.set(null);
    const isCurrent = () => addProjectDialog()?.opening === state.opening;
    const result = await addProject(path, { isCurrent });
    if (!isCurrent()) return;
    busy.set(false);
    if ("error" in result) {
      error.set(result.error);
      return;
    }
    close();
    state.onAdded?.(result.projectId);
  };
  const pick = async () => {
    const state = addProjectDialog();
    if (!state || busy()) return;
    try {
      const folder = await FileDialog.openFolder({ title: t("projects.addTitle"), buttonLabel: t("projects.add") });
      if (addProjectDialog()?.opening !== state.opening) return;
      await add(folder);
    } catch (e) {
      if (addProjectDialog()?.opening !== state.opening) return;
      error.set(t("settings.data.pickerFailed", { error: e instanceof Error ? e.message : String(e) }));
    }
  };
  return (
    <If when={open()}>
      <ModalMark onClose={close} />
      <Dialog
        animation="fade"
        accessibilityLabel={t("projects.addTitle")}
        onOpenChange={({ open: o }) => {
          if (!o) close();
        }}
        backdropClass={SURFACE.backdrop}
        class={`w-[440px] gap-4 my-auto self-center ${SURFACE.dialog} p-5 ${uiFont()}`}
      >
        <View class="flex-row items-center justify-between">
          <Text class={`${uiText("base", 600)} text-foreground`}>{t("projects.addTitle")}</Text>
          <IconButton icon="close" size="sm" label={t("common.close")} onPress={close} />
        </View>
        <View
          accessibilityLabel={t("projects.dropHere")}
          onFileDrop={(e) => {
            hovering.set(false);
            void add(e.uris.map(pathOfFileUrl).find((p) => p !== null) ?? null);
          }}
          onFileDragEnter={() => hovering.set(true)}
          onFileDragLeave={() => hovering.set(false)}
          class={`h-32 items-center justify-center gap-2 ${RADIUS.lg} border border-dashed ${hovering() ? "border-primary bg-primary/5" : "border-border"}`}
        >
          <Icon name="folder" size={20} class="text-muted-foreground" />
          <Text class={`${uiText("sm")} text-muted-foreground`}>{t("projects.dropHere")}</Text>
          <Button label={t("projects.chooseFolder")} busy={busy()} onPress={() => void pick()} />
        </View>
        <View class="flex-row items-center gap-2">
          <Input
            accessibilityLabel={t("projects.folderPathLabel")}
            placeholder={t("projects.folderPathPlaceholder")}
            spellCheck={false}
            value={typed()}
            onChange={({ value }) => typed.set(value)}
            onSubmit={() => void add(pastedPath(typed()))}
            class={`h-9 flex-1 ${RADIUS.md} border border-input px-3 ${uiText("sm")} text-foreground`}
          />
          <Button
            label={t("projects.add")}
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

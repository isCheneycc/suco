// Minimal in-app confirmation dialog for granting provider folder trust.
import { effect, signal, Text, untracked, View } from "nsh";
import { Dialog } from "nsh/base";
import { Button, Icon, IconButton, ProviderIcon, RADIUS, SURFACE, TooltipText } from "../../components/index.ts";
import { uiFont, uiText } from "../../platform/fonts.ts";
import { t } from "../../platform/i18n.ts";
import { ModalMark } from "../../platform/modals.ts";
import { providers } from "../../stores/host.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { showToast } from "../../stores/toast.ts";
import {
  activeTrustPrompt,
  dismissWorkspaceTrustDialog,
  ensureWorkspaceTrust,
  isLocalDesktopSession,
  isTrustingWorkspace,
  trustWorkspace,
  workspaceTrustTargetFor,
} from "../../stores/workspaceTrust.ts";

const close = () => dismissWorkspaceTrustDialog();

export function WorkspaceTrustDialog() {
  const error = signal<string | null>(null);
  let lastOpening: number | null = null;

  effect(() => {
    const opening = activeTrustPrompt()?.opening ?? null;
    if (opening === lastOpening) return;
    lastOpening = opening;
    untracked(() => error.set(null));
  });

  // If a grant failed while disconnecting, refresh a fresh confirmation token as soon as the Host reconnects.
  effect(() => {
    const prompt = activeTrustPrompt();
    if (!prompt || prompt.confirmationToken !== null || !isLocalDesktopSession()) return;
    const target = workspaceTrustTargetFor(
      prompt.provider,
      "threadId" in prompt.target ? { threadId: prompt.target.threadId } : { projectId: prompt.target.projectId },
    );
    if (target) void ensureWorkspaceTrust(target, { fresh: true });
  });

  return (
    <If when={activeTrustPrompt()}>
      {(prompt) => {
        const providerName = () => providerDisplayName(prompt().provider, providers());
        const busy = () => isTrustingWorkspace(prompt().provider, prompt().workspaceKey);
        const confirm = async () => {
          const current = untracked(activeTrustPrompt);
          if (!current || !current.confirmationToken || isTrustingWorkspace(current.provider, current.workspaceKey)) {
            return;
          }
          error.set(null);
          const result = await trustWorkspace(
            {
              provider: current.provider,
              target: current.target,
              workspaceKey: current.workspaceKey,
              targetPath: current.targetPath,
              confirmationToken: current.confirmationToken,
            },
            { commandTarget: current.commandTarget },
          );
          if (result.ok) return;
          if (untracked(activeTrustPrompt)?.opening === current.opening) {
            error.set(result.error);
          } else {
            showToast(t("workspaceTrust.trustFailed", { error: result.error }), { tone: "error" });
          }
        };

        return (
          <>
            <ModalMark onClose={close} />
            <Dialog
              animation="fade"
              accessibilityLabel={t("workspaceTrust.dialogTitle", { provider: providerName() })}
              onOpenChange={({ open }) => {
                if (!open) close();
              }}
              backdropClass={SURFACE.backdrop}
              class={`w-[380px] max-w-[92%] gap-4 my-auto self-center ${SURFACE.dialog} p-5 ${uiFont()}`}
            >
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <ProviderIcon provider={prompt().provider} size={16} />
                  <Text class={`line-clamp-1 min-w-0 flex-1 ${uiText("base", 600)} text-foreground`}>
                    {t("workspaceTrust.dialogTitle", { provider: providerName() })}
                  </Text>
                </View>
                <IconButton icon="close" size="sm" label={t("common.close")} onPress={close} />
              </View>
              <View class="gap-2.5">
                <View
                  class={`flex-row items-start gap-2 ${RADIUS.lg} border border-border/70 bg-muted/40 px-3 py-2`}
                  tooltip={<TooltipText text={prompt().targetPath} />}
                >
                  <Icon name="folder" size={14} class="mt-0.5 shrink-0 text-muted-foreground" />
                  <Text class={`line-clamp-2 min-w-0 flex-1 font-mono ${uiText("xs")} text-foreground`}>
                    {prompt().targetPath}
                  </Text>
                </View>
                <If when={error()}>{(msg) => <Text class={`${uiText("sm")} text-destructive`}>{msg()}</Text>}</If>
              </View>
              <View class="flex-row justify-end gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  label={t("workspaceTrust.notNow")}
                  disabled={busy()}
                  onPress={close}
                />
                <Button
                  size="sm"
                  variant="primary"
                  label={busy() ? t("workspaceTrust.trusting") : t("workspaceTrust.trustAction")}
                  busy={busy()}
                  disabled={!prompt().confirmationToken}
                  onPress={() => void confirm()}
                />
              </View>
            </Dialog>
          </>
        );
      }}
    </If>
  );
}

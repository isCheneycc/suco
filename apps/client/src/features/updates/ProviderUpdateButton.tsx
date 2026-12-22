// A newer upstream provider CLI version found by the Host's quiet monitor (or manual check in Settings › 提供方):
// a monochrome terminal-upgrade button shown in the sidebar's top bar right beside Suco's UpdateButton, hidden when none.
import { Button as BaseButton } from "nsh/base";
import { Icon, TooltipText } from "../../components/index.ts";
import { devProviderUpdatePreviewSnapshots } from "../../platform/updates.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { providerUpdateButtonLabel, updatableProviders } from "../../stores/providerMeta.ts";
import { openProviderUpdates } from "../settings/actions.ts";

const label = () => {
  const effective = devProviderUpdatePreviewSnapshots(providers());
  const items = updatableProviders(effective, orchestration().settings.disabledProviders);
  return providerUpdateButtonLabel(items);
};

export function ProviderUpdateButton(props: { compact?: boolean }) {
  return (
    <If when={label()}>
      {(text) => (
        <BaseButton
          accessibilityLabel={text()}
          tooltip={<TooltipText text={text()} placement="bottom" align="start" />}
          onPress={() => openProviderUpdates()}
          class={`h-8 ${props.compact ? "w-7" : "w-8"} shrink-0 items-center justify-center rounded-lg corner-squircle hover:bg-accent`}
        >
          <Icon name="providerUpdate" size={16} class="text-foreground" />
        </BaseButton>
      )}
    </If>
  );
}

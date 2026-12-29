// A provider's logo: known brand marks when bundled (Antigravity in its brand colors,
// OpenAI's tinted to text), gracefully falling back to a generic tinted terminal mark for future or uninstalled providers.
import type { ProviderId } from "@suco/protocol/client";
import { Image } from "nsh";
import antigravity from "../../assets/icons/providers/antigravity.svg";
import codex from "../../assets/icons/providers/codex.svg";
import grok from "../../assets/icons/providers/grok.svg";
import terminal12 from "../../assets/icons/ui/12/terminal.svg";
import terminal16 from "../../assets/icons/ui/16/terminal.svg";

const BRAND_LOGOS: Record<string, { src: typeof codex; tint?: boolean }> = {
  antigravity: { src: antigravity },
  codex: { src: codex, tint: true },
  grok: { src: grok, tint: true },
};

export function ProviderIcon(props: { provider: ProviderId; size?: number; dim?: boolean }) {
  const size = () => props.size ?? 16;
  const brand = () => (Object.hasOwn(BRAND_LOGOS, props.provider) ? BRAND_LOGOS[props.provider] : undefined);
  const src = () => brand()?.src ?? (size() <= 12 ? terminal12 : terminal16);
  const tinted = () => (brand() ? Boolean(brand()!.tint) : true);
  return (
    <Image
      src={src()}
      class={`shrink-0 ${tinted() ? "tint-foreground" : ""} ${props.dim ? "opacity-40" : ""}`}
      style={{ width: size(), height: size() }}
    />
  );
}

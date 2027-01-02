import { cleanup, signal } from "nsh";
import { Hint } from "../../components/index.ts";
import { t } from "../../platform/i18n.ts";

/** A load that ends sooner shows no message: it would only flash. */
export const LOADING_HINT_DELAY_MS = 300;

/** Render it for as long as something loads. */
export function LoadingHint(props: { class?: string }) {
  const shown = signal(false);
  const timer = setTimeout(() => shown.set(true), LOADING_HINT_DELAY_MS);
  cleanup(() => clearTimeout(timer));
  return (
    <If when={shown()}>
      <Hint class={props.class} text={t("common.loading")} />
    </If>
  );
}

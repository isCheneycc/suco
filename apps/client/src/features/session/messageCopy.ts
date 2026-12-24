import { Clipboard } from "nsh";
import { t } from "../../platform/i18n.ts";
import { showToast } from "../../stores/toast.ts";

/** Copies `text`, or `content` (a sent message's text with the HTML that brings its models back when pasted in the
 * composer, `copyContent`) when given. `quiet`: no "已复制" (⌘C says nothing elsewhere either); a failure always says. */
export function copyText(text: string, content?: { text: string; html: string } | null, quiet = false) {
  const write = content ? Clipboard.write(content) : Clipboard.writeText(text);
  write.then(
    (result) => {
      if (result === "failed") showToast(t("message.copyFailed"), { tone: "error" });
      else if (!quiet) showToast(t("message.copied"));
    },
    () => showToast(t("message.copyFailed"), { tone: "error" }),
  );
}

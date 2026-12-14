import { uiText } from "../platform/fonts.ts";
import { Text } from "nsh";

export type TagTone = "neutral" | "warning" | "danger" | "success";

const TONES: Record<TagTone, string> = {
  neutral: "text-faint",
  warning: "text-warning",
  danger: "text-destructive",
  success: "text-success",
};

/** A short inline label beside a title (a state, a note). */
export function Tag(props: { label: string; tone?: TagTone }) {
  return <Text class={`line-clamp-1 ${uiText("xs")} ${TONES[props.tone ?? "neutral"]}`}>{props.label}</Text>;
}

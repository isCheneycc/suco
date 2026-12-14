// The Suco mark without the app icon's tile: its dark strokes follow the text color (`tint`, dark mode), the orange
// stays. 29:16 like the artwork.
import { Image, View } from "nsh";
import markAccent from "../../assets/icons/SucoMarkAccent.svg";
import markBase from "../../assets/icons/SucoMarkBase.svg";
import wordmark from "../../assets/icons/SucoWordmark.svg";

export function SucoMark(props: { height?: number; tint?: string }) {
  const size = () => {
    const height = props.height ?? 16;
    return { width: (height * 29) / 16, height };
  };
  return (
    <View style={size()} accessibilityLabel="Suco">
      <Image src={markBase} class={props.tint ?? "tint-foreground"} style={{ position: "absolute", ...size() }} />
      <Image src={markAccent} style={{ position: "absolute", ...size() }} />
    </View>
  );
}

/** The mark over the name "SUCO" (the brand artwork's stacked version), both vectors (filled outlines): the name
 * follows the text color as the mark's dark strokes do, a little wider than the mark as in the artwork. `height`: the
 * mark's. */
export function SucoLogo(props: { height?: number }) {
  const mark = () => props.height ?? 56;
  const name = () => {
    const width = ((mark() * 29) / 16) * 1.06;
    return { width, height: (width * 166) / 692 };
  };
  return (
    // The mark already says "Suco" to screen readers; the name adds nothing to hear.
    <View class="items-center" style={{ gap: mark() * 0.17 }}>
      <SucoMark height={mark()} />
      <Image src={wordmark} class="tint-foreground" style={name()} />
    </View>
  );
}

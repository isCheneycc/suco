// On or off, at once (a setting): `nsh/base`'s Switch, which has no look of its own, as a track and a thumb.
import { Switch } from "nsh/base";

export function Toggle(props: {
  /** What it turns on, for screen readers. */
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Switch
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={({ checked }) => props.onChange(checked)}
      hitSlop={6}
      // The thumb slides across and the track's color follows, in 150 ms; with reduced motion the thumb jumps and the
      // color still fades.
      trackClass="h-5 w-9 rounded-full bg-muted-foreground/30 p-0.5 transition-colors duration-150 ease-out-strong checked:bg-primary disabled:opacity-40"
      thumbClass="size-4 rounded-full bg-white shadow transition-transform duration-150 ease-out-strong motion-reduce:transition-none checked:translate-x-4"
    />
  );
}

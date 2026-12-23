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
      class="rounded-full focus-visible:outline-2 focus-visible:outline-ring"
      // The thumb slides across and the track's color follows, in 150 ms; with reduced motion the thumb jumps and the
      // color still fades.
      trackClass="h-5 w-9 cursor-pointer rounded-full bg-muted-foreground/30 p-0.5 transition-colors duration-150 ease-out-strong hover:bg-muted-foreground/45 checked:bg-primary checked:hover:bg-action-hover disabled:cursor-default disabled:opacity-40"
      thumbClass="size-4 rounded-full bg-white shadow transition-transform duration-150 ease-out-strong motion-reduce:transition-none hover:shadow-md motion-safe:active:scale-[0.94] checked:translate-x-4"
    />
  );
}

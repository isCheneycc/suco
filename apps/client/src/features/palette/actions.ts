import { deviceCache } from "../../stores/host.ts";
// ⌘K "搜索与命令": whether the palette shows. ⌘K anywhere (the composer passes it on while it has the
// focus) and the sidebar's search button open it; Esc, a choice or ⌘K again close it.
import { signal } from "nsh";

export const paletteOpen = signal(false);

export function togglePalette(): void {
  paletteOpen.set(!paletteOpen());
}

export function openPalette(): void {
  paletteOpen.set(true);
}

export function closePalette(): void {
  paletteOpen.set(false);
}

deviceCache.onClear(() => {
  closePalette();
});

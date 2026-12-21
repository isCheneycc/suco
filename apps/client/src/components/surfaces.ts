// Shared surface and corner primitives for Suco's 4pt radius scale and concentric geometry.
//
// Concentric rule: `outerRadius = padding + innerRadius`.
// Exact concentricity is calibrated to the default base `--radius: 0.5rem` (8pt) in `nsh.json` against fixed Tailwind
// paddings (custom `theme.radius` values scale steps proportionally and collapse cleanly to 0 when `radius` is 0):
//   - xs: 2pt, sm: 4pt, md: 6pt, lg: 8pt, xl: 12pt, 2xl: 16pt, 3xl: 20pt
//   - Segmented control:      outer `lg` (8pt)  = `p-0.5` (2pt) + inner `md` (6pt)
//   - Compact segmented:      outer `md` (6pt)  = `p-0.5` (2pt) + inner `sm` (4pt)
//   - Popup menu / select:    outer `xl` (12pt) = `p-1`   (4pt) + inner `lg` (8pt)
//   - Popover panel / cards:  outer `2xl` (16pt) = `p-2`  (8pt) + inner `lg` (8pt)
//   - Composer container:     outer `2xl` (16pt) balances asymmetric `px-3` (12pt) / `pb-2` (8pt) insets around `sm` (6pt) actions and `8pt` pickers
//   - Large nested panel:     outer `3xl` (20pt) = `p-2`  (8pt) + inner `xl` (12pt)
//
// NSH supports continuous corners (`borderCurve: "continuous"`) via `corner-squircle`, which is non-inherited.
// Every non-pill corner >= `md` (6pt) pairs its `rounded-*` step with `corner-squircle` here so components stay aligned.

export const RADIUS = {
  xs: "rounded-xs",
  sm: "rounded-sm",
  md: "rounded-md corner-squircle",
  lg: "rounded-lg corner-squircle",
  xl: "rounded-xl corner-squircle",
  "2xl": "rounded-2xl corner-squircle",
  "3xl": "rounded-3xl corner-squircle",
} as const;

export const SURFACE = {
  /** Modal & drawer overlay scrim (`scrim` token: lighter in light mode, deeper in dark mode). */
  backdrop: "bg-scrim",
  /** Standard modal dialog shell (`12pt` continuous corners). */
  dialog: `${RADIUS.xl} border border-border bg-background shadow-lg`,
  /** Large workspace/settings dialog shell (`16pt` continuous corners). */
  dialogLarge: `${RADIUS["2xl"]} border border-border bg-background shadow-lg`,
  /** Popup menu / select / command popover (`12pt` outer, pair with `4pt` `p-1`/`px-1` inset and `menuItem` `8pt`). */
  menuPopup: `${RADIUS.xl} border border-border bg-popover shadow-lg`,
  /** Interactive row inside `menuPopup` (`8pt` continuous corners; `8 + 4 = 12`). */
  menuItem: RADIUS.lg,
  /** Recessed track for standard segmented controls (`8pt` outer, `2pt` `p-0.5` inset + `6pt` thumb). */
  segmentTrack: `flex-row ${RADIUS.lg} bg-control-track p-0.5`,
  /** Selected thumb inside `segmentTrack` (`6pt` continuous corners; `6 + 2 = 8`). */
  segmentItem: RADIUS.md,
  /** Compact 24pt segmented track (`6pt` outer, `2pt` `p-0.5` inset + `4pt` thumb). */
  segmentCompactTrack: `shrink-0 flex-row gap-px ${RADIUS.md} bg-control-track p-0.5`,
  /** Selected thumb inside `segmentCompactTrack` (`4pt`; `4 + 2 = 6`). */
  segmentCompactItem: RADIUS.sm,
  /** Card-bearing popover shell (`16pt` outer, pair with `8pt` `p-2` inset and `panelCard` `8pt`). */
  popoverPanel: `${RADIUS["2xl"]} border border-border bg-popover shadow-lg`,
  /** Inner card nested inside `popoverPanel` (`8pt` continuous corners; `8 + 8 = 16`). */
  panelCard: RADIUS.lg,
  /** Standalone content / attachment card (`12pt` continuous corners). */
  card: RADIUS.xl,
  /** Message composer container (`16pt` continuous corners, 4pt-grid balance for asymmetric `px-3`/`pb-2` toolbar insets). */
  composer: `${RADIUS["2xl"]} border bg-card`,
  /** Bottom toast surface (`12pt` continuous corners + `toast` shadow token). */
  toast: `${RADIUS.xl} bg-foreground shadow-toast`,
} as const;

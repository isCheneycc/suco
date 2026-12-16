// Device-local row density. Each surface opts in independently.
export type Density = "default" | "compact";
export type DensitySurface = "sidebar" | "menu" | "tree" | "list";
export type DensitySettings = { sidebar: Density } & Partial<Record<Exclude<DensitySurface, "sidebar">, Density>>;

export function parseDensity(value: unknown): Density {
  return value === "compact" ? "compact" : "default";
}

export function parseDensitySettings(value: unknown): DensitySettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { sidebar: "default" };
  const saved = value as Record<string, unknown>;
  const result: DensitySettings = { sidebar: parseDensity(saved.sidebar) };
  for (const surface of ["menu", "tree", "list"] as const) {
    if (Object.hasOwn(saved, surface)) result[surface] = parseDensity(saved[surface]);
  }
  return result;
}

export function resolveSurfaceDensity(settings: DensitySettings, surface: DensitySurface): Density {
  return settings[surface] ?? "default";
}

function metrics(minHeight: number, inset: 1 | 2) {
  return {
    minHeight,
    inset,
    itemSize: minHeight + 2 * inset,
    style: { minHeight, marginVertical: inset },
  };
}

// Every painted row owns half the gap above and below. Do not put a gap on the list.
// For virtual cells use the same inset as cell padding, keeping tree tracks outside the capsule.
function rows(height: number, compactHeight: number) {
  if (compactHeight >= height) throw new Error("Compact rows must be shorter");
  return { default: metrics(height, 2), compact: metrics(compactHeight, 1) };
}

const sidebar = rows(32, 26);
const menu = rows(36, 30);
const list = rows(36, 30);

export const ROW_DENSITY = {
  sidebar: {
    default: { ...sidebar.default, parentHeight: 46, childHeight: 42, modelHeight: 44, headerSpace: 10 },
    compact: { ...sidebar.compact, parentHeight: 40, childHeight: 38, modelHeight: 38, headerSpace: 6 },
  },
  menu: {
    default: { ...menu.default, choiceHeight: 32, padding: 6 },
    compact: { ...menu.compact, choiceHeight: 26, padding: 4 },
  },
  tree: rows(26, 22),
  list: {
    default: { ...list.default, detailHeight: 50, padding: 6 },
    compact: { ...list.compact, detailHeight: 46, padding: 4 },
  },
} as const;

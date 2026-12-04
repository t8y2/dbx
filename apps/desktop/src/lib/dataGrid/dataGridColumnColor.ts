/**
 * Per-column background colors for the data grid.
 *
 * Two sources feed the same paint layer:
 * - manual colors the user picks from the column header menu, remembered per
 *   table (or per query) next to the column order / hidden / frozen state;
 * - structural rules from Settings → Grid that tint primary-key and NOT NULL
 *   columns automatically.
 *
 * Distinct from the data-type color scheme (which colors cell *text* by type)
 * and from the duplicate/NULL highlight (per-cell, not persisted).
 */

export const DATA_GRID_COLUMN_COLOR_IDS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "gray"] as const;

export type DataGridColumnColorId = (typeof DATA_GRID_COLUMN_COLOR_IDS)[number];

export type DataGridColumnColor = { kind: "palette"; id: DataGridColumnColorId } | { kind: "custom"; hex: string };

export type DataGridColumnColors = Record<string, DataGridColumnColor>;

interface DataGridColumnColorPaletteEntry {
  /** Solid color for menu swatches and settings previews. */
  swatch: string;
  /** Cell / header tint on the light theme. */
  light: string;
  /** Cell / header tint on the dark theme. */
  dark: string;
}

// Tints follow the duplicate/NULL highlight convention of canvasDataGridRenderer:
// solid pastels in light mode, translucent overlays in dark mode so zebra rows
// and selection colors stay readable underneath.
export const DATA_GRID_COLUMN_COLOR_PALETTE: Record<DataGridColumnColorId, DataGridColumnColorPaletteEntry> = {
  red: { swatch: "#ef4444", light: "rgb(254, 226, 226)", dark: "rgba(239, 68, 68, 0.22)" },
  orange: { swatch: "#f97316", light: "rgb(255, 237, 213)", dark: "rgba(249, 115, 22, 0.22)" },
  yellow: { swatch: "#eab308", light: "rgb(254, 249, 195)", dark: "rgba(234, 179, 8, 0.22)" },
  green: { swatch: "#22c55e", light: "rgb(220, 252, 231)", dark: "rgba(34, 197, 94, 0.22)" },
  teal: { swatch: "#14b8a6", light: "rgb(204, 251, 241)", dark: "rgba(20, 184, 166, 0.22)" },
  blue: { swatch: "#3b82f6", light: "rgb(219, 234, 254)", dark: "rgba(59, 130, 246, 0.22)" },
  purple: { swatch: "#a855f7", light: "rgb(243, 232, 255)", dark: "rgba(168, 85, 247, 0.22)" },
  gray: { swatch: "#6b7280", light: "rgb(229, 231, 235)", dark: "rgba(148, 163, 184, 0.2)" },
};

/** Alpha applied to custom hex colors so arbitrary picks stay legible as a background. */
const CUSTOM_COLOR_ALPHA_LIGHT = 0.22;
const CUSTOM_COLOR_ALPHA_DARK = 0.28;

export function parseHexColor(value: string): { r: number; g: number; b: number } | null {
  const hex = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(hex)) return null;
  const full =
    hex.length === 3
      ? hex
          .split("")
          .map((c) => c + c)
          .join("")
      : hex;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

export function isDataGridColumnColorId(value: unknown): value is DataGridColumnColorId {
  return typeof value === "string" && (DATA_GRID_COLUMN_COLOR_IDS as readonly string[]).includes(value);
}

/** Accepts persisted / settings values of unknown shape; returns `null` for anything unusable. */
export function normalizeDataGridColumnColor(value: unknown): DataGridColumnColor | null {
  if (isDataGridColumnColorId(value)) return { kind: "palette", id: value };
  if (typeof value === "string") {
    return parseHexColor(value) ? { kind: "custom", hex: normalizeHex(value) } : null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "palette" && isDataGridColumnColorId(record.id)) return { kind: "palette", id: record.id };
  if (record.kind === "custom" && typeof record.hex === "string" && parseHexColor(record.hex)) return { kind: "custom", hex: normalizeHex(record.hex) };
  return null;
}

function normalizeHex(value: string): string {
  const parsed = parseHexColor(value);
  if (!parsed) return value.trim();
  const toHex = (channel: number) => channel.toString(16).padStart(2, "0");
  return `#${toHex(parsed.r)}${toHex(parsed.g)}${toHex(parsed.b)}`;
}

export function normalizeDataGridColumnColors(value: unknown): DataGridColumnColors {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const colors: DataGridColumnColors = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue;
    const color = normalizeDataGridColumnColor(raw);
    if (color) colors[key] = color;
  }
  return colors;
}

export function sameDataGridColumnColor(left: DataGridColumnColor | null | undefined, right: DataGridColumnColor | null | undefined): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  return left.kind === "palette" ? left.id === (right as { id: DataGridColumnColorId }).id : left.hex.toLowerCase() === (right as { hex: string }).hex.toLowerCase();
}

/** The CSS color painted behind the column's cells and header for the current theme. */
export function resolveDataGridColumnColorFill(color: DataGridColumnColor, isDark: boolean): string {
  if (color.kind === "palette") {
    const entry = DATA_GRID_COLUMN_COLOR_PALETTE[color.id];
    return isDark ? entry.dark : entry.light;
  }
  const rgb = parseHexColor(color.hex);
  if (!rgb) return "transparent";
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${isDark ? CUSTOM_COLOR_ALPHA_DARK : CUSTOM_COLOR_ALPHA_LIGHT})`;
}

/** Solid color for swatches in menus and settings. */
export function dataGridColumnColorSwatch(color: DataGridColumnColor): string {
  return color.kind === "palette" ? DATA_GRID_COLUMN_COLOR_PALETTE[color.id].swatch : color.hex;
}

export interface DataGridStructuralColumnColorRules {
  primaryKeyEnabled: boolean;
  /** Palette id or hex; empty string = palette default. */
  primaryKeyColor: string;
  notNullEnabled: boolean;
  notNullColor: string;
}

export const DEFAULT_PRIMARY_KEY_COLUMN_COLOR: DataGridColumnColor = { kind: "palette", id: "yellow" };
export const DEFAULT_NOT_NULL_COLUMN_COLOR: DataGridColumnColor = { kind: "palette", id: "gray" };

export function resolveStructuralColumnColor(value: string, fallback: DataGridColumnColor): DataGridColumnColor {
  return normalizeDataGridColumnColor(value) ?? fallback;
}

export interface ResolveDataGridColumnColorFillsOptions {
  columnCount: number;
  /** Stable key per column index, matching the keys used by the manual colors map. */
  columnKeyAt: (columnIndex: number) => string | undefined;
  manualColors: Readonly<DataGridColumnColors>;
  rules: DataGridStructuralColumnColorRules;
  isPrimaryKeyColumn: (columnIndex: number) => boolean;
  isNotNullColumn: (columnIndex: number) => boolean;
  isDark: boolean;
}

/**
 * Column index → CSS fill. Manual color wins over the primary-key rule, which
 * wins over the NOT NULL rule. Columns without any source are absent from the
 * map so the renderer can skip them cheaply.
 */
export function resolveDataGridColumnColorFills(options: ResolveDataGridColumnColorFillsOptions): Map<number, string> {
  const fills = new Map<number, string>();
  const hasManual = Object.keys(options.manualColors).length > 0;
  const { rules } = options;
  if (!hasManual && !rules.primaryKeyEnabled && !rules.notNullEnabled) return fills;
  const primaryKeyColor = rules.primaryKeyEnabled ? resolveStructuralColumnColor(rules.primaryKeyColor, DEFAULT_PRIMARY_KEY_COLUMN_COLOR) : null;
  const notNullColor = rules.notNullEnabled ? resolveStructuralColumnColor(rules.notNullColor, DEFAULT_NOT_NULL_COLUMN_COLOR) : null;
  for (let index = 0; index < options.columnCount; index++) {
    const key = hasManual ? options.columnKeyAt(index) : undefined;
    const manual = key ? options.manualColors[key] : undefined;
    const color = manual ?? (primaryKeyColor && options.isPrimaryKeyColumn(index) ? primaryKeyColor : null) ?? (notNullColor && options.isNotNullColumn(index) ? notNullColor : null);
    if (color) fills.set(index, resolveDataGridColumnColorFill(color, options.isDark));
  }
  return fills;
}

/** Returns a new map with `color` applied to (or removed from, when `null`) every key. */
export function withDataGridColumnColors(colors: Readonly<DataGridColumnColors>, keys: readonly string[], color: DataGridColumnColor | null): DataGridColumnColors {
  const next: DataGridColumnColors = { ...colors };
  for (const key of keys) {
    if (!key) continue;
    if (color) next[key] = color;
    else delete next[key];
  }
  return next;
}

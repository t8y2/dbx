/**
 * Structural column colors for the data grid (Settings → Grid): tint whole
 * primary-key and NOT NULL columns. The resolved fills are shared by the canvas
 * renderer, the DOM cells and the DOM header.
 *
 * Distinct from the data-type color scheme (which colors cell *text* by type)
 * and from the duplicate/NULL highlight (per-cell, not persisted).
 */

export interface DataGridStructuralColumnColorRules {
  primaryKeyEnabled: boolean;
  /** Hex color; empty string = default tint. */
  primaryKeyColor: string;
  notNullEnabled: boolean;
  notNullColor: string;
}

interface DataGridColumnColorTint {
  /** Cell / header tint on the light theme. */
  light: string;
  /** Cell / header tint on the dark theme. */
  dark: string;
}

// Defaults follow the duplicate/NULL highlight convention of canvasDataGridRenderer:
// solid pastels in light mode, translucent overlays in dark mode so zebra rows
// stay visible underneath.
export const DEFAULT_PRIMARY_KEY_COLUMN_TINT: DataGridColumnColorTint = { light: "rgb(254, 249, 195)", dark: "rgba(234, 179, 8, 0.22)" };
export const DEFAULT_NOT_NULL_COLUMN_TINT: DataGridColumnColorTint = { light: "rgb(229, 231, 235)", dark: "rgba(148, 163, 184, 0.24)" };

/** Default swatches shown by the settings color inputs. */
export const DEFAULT_PRIMARY_KEY_COLUMN_SWATCH = "#eab308";
export const DEFAULT_NOT_NULL_COLUMN_SWATCH = "#6b7280";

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

/** CSS fill for a structural rule: the user's hex (made translucent) or the default tint. */
export function resolveStructuralColumnColorFill(value: string, fallback: DataGridColumnColorTint, isDark: boolean): string {
  const rgb = parseHexColor(value);
  if (!rgb) return isDark ? fallback.dark : fallback.light;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${isDark ? CUSTOM_COLOR_ALPHA_DARK : CUSTOM_COLOR_ALPHA_LIGHT})`;
}

/**
 * NOT NULL rule source: the column's own metadata, available in table tabs and
 * in query results mapped to a table. Columns without metadata are not tinted.
 * (The header nullability badge is results-only by design, so it is not reused.)
 */
export function isDataGridNotNullColumn(column: { is_nullable: boolean } | undefined): boolean {
  return column?.is_nullable === false;
}

export interface ResolveDataGridColumnColorFillsOptions {
  columnCount: number;
  rules: DataGridStructuralColumnColorRules;
  isPrimaryKeyColumn: (columnIndex: number) => boolean;
  isNotNullColumn: (columnIndex: number) => boolean;
  isDark: boolean;
}

/**
 * Column index → CSS fill. The primary-key rule wins over the NOT NULL rule.
 * Columns without a matching rule are absent from the map so renderers can
 * skip them cheaply.
 */
export function resolveDataGridColumnColorFills(options: ResolveDataGridColumnColorFillsOptions): Map<number, string> {
  const fills = new Map<number, string>();
  const { rules, isDark } = options;
  if (!rules.primaryKeyEnabled && !rules.notNullEnabled) return fills;
  const primaryKeyFill = rules.primaryKeyEnabled ? resolveStructuralColumnColorFill(rules.primaryKeyColor, DEFAULT_PRIMARY_KEY_COLUMN_TINT, isDark) : null;
  const notNullFill = rules.notNullEnabled ? resolveStructuralColumnColorFill(rules.notNullColor, DEFAULT_NOT_NULL_COLUMN_TINT, isDark) : null;
  for (let index = 0; index < options.columnCount; index++) {
    const fill = (primaryKeyFill && options.isPrimaryKeyColumn(index) ? primaryKeyFill : null) ?? (notNullFill && options.isNotNullColumn(index) ? notNullFill : null);
    if (fill) fills.set(index, fill);
  }
  return fills;
}

/** Per-cell states that keep their own background in the DOM grid. */
export interface DataGridDomCellColorState {
  selected: boolean;
  rowSelected: boolean;
  dirty: boolean;
  deleted: boolean;
  editing: boolean;
  crosshairColumn: boolean;
  searchMatch: boolean;
  currentSearchMatch: boolean;
  duplicateHighlight: boolean;
  nullHighlight: boolean;
}

/**
 * DOM cells paint the column color as a background-image layer, which sits on
 * top of background-color. Mirror the canvas paint order by dropping the layer
 * whenever an interactive or temporary state owns the cell background, so
 * selection, pending edits, search hits and highlights stay recognisable.
 */
export function domCellShowsColumnColor(state: DataGridDomCellColorState): boolean {
  return !(state.selected || state.rowSelected || state.dirty || state.deleted || state.editing || state.crosshairColumn || state.searchMatch || state.currentSearchMatch || state.duplicateHighlight || state.nullHighlight);
}

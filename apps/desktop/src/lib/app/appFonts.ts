export const APP_FONT_SANS_CSS_VAR = "--font-sans";
export const FONT_MONO_CSS_VAR = "--font-mono";
export const EDITOR_FONT_FAMILY_CSS_VAR = "--dbx-editor-font-family";
export const DATA_GRID_FONT_FAMILY_CSS_VAR = "--dbx-data-grid-font-family";

// Geist ships only Latin subsets. Keep broad system text faces ahead of the
// CJK fallbacks so Cyrillic and other non-CJK glyphs do not use full-width
// CJK variants (notably Hiragino Sans GB on macOS).
const NON_CJK_SYSTEM_FALLBACK_FONTS = `"Segoe UI", "Helvetica Neue", Arial, "Noto Sans", Roboto, "Liberation Sans", "DejaVu Sans"`;

export const DEFAULT_UI_FONT_FAMILY = `"Geist Variable", ${NON_CJK_SYSTEM_FALLBACK_FONTS}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif`;

// Keep the generic monospace family before CJK fallbacks. CSS chooses a font
// per glyph, so placing PingFang/Microsoft YaHei first also makes ASCII SQL
// render proportionally when the named coding fonts are unavailable. CJK
// glyphs still fall through to these fonts when the monospace face lacks them
// (dbx#674, dbx#1510).
export const DEFAULT_MONO_FALLBACK_FONTS = `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei"`;

// Keep in sync with the editor font default in settingsStore; also the baseline
// `--font-mono` value in tokens.css, which plugin sandboxes consume via the bridge.
export const DEFAULT_MONO_FONT_FAMILY = `'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', ${DEFAULT_MONO_FALLBACK_FONTS}`;
export const DEFAULT_DATA_GRID_FONT_FAMILY = `"Geist Variable Tabular", "Geist Variable", ${NON_CJK_SYSTEM_FALLBACK_FONTS}, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;

// Exact pre-fix defaults migrate even when a full settings object persisted them;
// custom stacks remain untouched.
export const LEGACY_PROPORTIONAL_FONT_MAP: Record<string, string> = {
  [`"Geist Variable", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif`]: DEFAULT_UI_FONT_FAMILY,
  [`"Geist Variable Tabular", "Geist Variable", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`]: DEFAULT_DATA_GRID_FONT_FAMILY,
};

export const TYPOGRAPHY_VERSION = 1;

export const TYPOGRAPHY_CATEGORIES = {
  operation: { familyKey: "uiFontFamily", sizeKey: "sidebarFontSize", family: DEFAULT_UI_FONT_FAMILY, size: 14, min: 9, max: 24 },
  reading: { familyKey: "aiFontFamily", sizeKey: "aiFontSize", family: DEFAULT_UI_FONT_FAMILY, size: 12, min: 10, max: 24 },
  code: { familyKey: "fontFamily", sizeKey: "fontSize", family: DEFAULT_MONO_FONT_FAMILY, size: 13, min: 10, max: 24 },
  data: { familyKey: "tableFontFamily", sizeKey: "tableFontSize", family: DEFAULT_DATA_GRID_FONT_FAMILY, size: 13, min: 8, max: undefined },
} as const;

export type TypographyCategory = keyof typeof TYPOGRAPHY_CATEGORIES;
type CategoryDefinition = (typeof TYPOGRAPHY_CATEGORIES)[TypographyCategory];
export type TypographySettings = Record<CategoryDefinition["familyKey"], string> & Record<CategoryDefinition["sizeKey"], number>;

export function normalizeTypographySize(category: TypographyCategory, value: unknown): number {
  const { min, max, size } = TYPOGRAPHY_CATEGORIES[category];
  if (typeof value !== "number" || !Number.isFinite(value)) return size;
  const clamped = Math.min(max ?? Infinity, Math.max(min, value));
  return category === "code" ? clamped : Math.round(clamped);
}

export function typographyDefaults(): TypographySettings {
  const { operation, reading, code, data } = TYPOGRAPHY_CATEGORIES;
  return {
    ...typographyDefaultSizes(),
    uiFontFamily: operation.family,
    aiFontFamily: reading.family,
    fontFamily: code.family,
    tableFontFamily: data.family,
  };
}

export function typographyDefaultSizes(): Pick<TypographySettings, CategoryDefinition["sizeKey"]> {
  const { operation, reading, code, data } = TYPOGRAPHY_CATEGORIES;
  return { sidebarFontSize: operation.size, aiFontSize: reading.size, fontSize: code.size, tableFontSize: data.size };
}

export function typographyTokens(settings: Partial<TypographySettings>, operationPreview?: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const [category, { familyKey, sizeKey, family, size }] of Object.entries(TYPOGRAPHY_CATEGORIES)) {
    const value = normalizeTypographySize(category as TypographyCategory, settings[sizeKey]);
    tokens[`--dbx-${category}-font-family`] = (category === "operation" ? operationPreview : undefined) || settings[familyKey] || family;
    tokens[`--dbx-${category}-font-size`] = `${value}px`;
    tokens[`--dbx-${category}-text-scale`] = String(value / size);
  }
  return tokens;
}

// Native-feeling UI option without DBX's bundled/brand font at the front of the stack.
export const SYSTEM_UI_FONT_FAMILY = `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;

export const FONT_FAMILIES: { value: string; label: string }[] = [
  { value: `'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "Fira Code" },
  { value: `'JetBrains Mono', 'Fira Code', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "JetBrains Mono" },
  { value: `'Cascadia Code', 'Cascadia Mono', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "Cascadia Code" },
  { value: `'Source Code Pro', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "Source Code Pro" },
  { value: `'SF Mono', 'Menlo', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "SF Mono / Menlo" },
  { value: `'Consolas', 'Courier New', ${DEFAULT_MONO_FALLBACK_FONTS}`, label: "Consolas" },
  { value: DEFAULT_MONO_FALLBACK_FONTS, label: "System Monospace" },
];

const LEGACY_MONO_CJK_FALLBACK_FONTS = `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace`;

export const LEGACY_PRESET_FONT_MAP: Record<string, string> = {
  "'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', monospace": DEFAULT_MONO_FONT_FAMILY,
  [`'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: DEFAULT_MONO_FONT_FAMILY,
  "'JetBrains Mono', 'Fira Code', monospace": `'JetBrains Mono', 'Fira Code', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  [`'JetBrains Mono', 'Fira Code', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: `'JetBrains Mono', 'Fira Code', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  "'Cascadia Code', 'Cascadia Mono', monospace": `'Cascadia Code', 'Cascadia Mono', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  [`'Cascadia Code', 'Cascadia Mono', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: `'Cascadia Code', 'Cascadia Mono', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  "'Source Code Pro', monospace": `'Source Code Pro', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  [`'Source Code Pro', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: `'Source Code Pro', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  "'SF Mono', 'Menlo', monospace": `'SF Mono', 'Menlo', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  [`'SF Mono', 'Menlo', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: `'SF Mono', 'Menlo', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  "'Consolas', 'Courier New', monospace": `'Consolas', 'Courier New', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  [`'Consolas', 'Courier New', ${LEGACY_MONO_CJK_FALLBACK_FONTS}`]: `'Consolas', 'Courier New', ${DEFAULT_MONO_FALLBACK_FONTS}`,
  monospace: DEFAULT_MONO_FALLBACK_FONTS,
  [LEGACY_MONO_CJK_FALLBACK_FONTS]: DEFAULT_MONO_FALLBACK_FONTS,
};

function fontFamilyWithFallback(name: string, fallback: string): string {
  return `'${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}', ${fallback}`;
}

export function cssFontFamilyForName(name: string): string {
  return fontFamilyWithFallback(name, DEFAULT_MONO_FALLBACK_FONTS);
}

export function readableFontFamily(value: string): string {
  const firstFamily = value.split(",")[0]?.trim() ?? value;
  return firstFamily.replace(/^['"]|['"]$/g, "").replace(/\\'/g, "'");
}

function normalizeFontFamilyInput(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.includes(",") || trimmed.includes("'") || trimmed.includes('"')) return trimmed;
  return fontFamilyWithFallback(trimmed, fallback);
}

export function normalizeCustomFontFamilyInput(value: string): string {
  return normalizeFontFamilyInput(value, DEFAULT_MONO_FALLBACK_FONTS);
}

export function normalizeCustomUiFontFamilyInput(value: string): string {
  return normalizeFontFamilyInput(value, DEFAULT_UI_FONT_FAMILY);
}

export function normalizeTypographyFamilyInput(category: TypographyCategory, value: string): string {
  if (category === "code") return normalizeCustomFontFamilyInput(value);
  if (category === "data") return normalizeFontFamilyInput(value, DEFAULT_DATA_GRID_FONT_FAMILY);
  return normalizeCustomUiFontFamilyInput(value);
}

export function typographyFontFamilyForName(category: TypographyCategory, name: string): string {
  const fallback = category === "code" ? DEFAULT_MONO_FALLBACK_FONTS : TYPOGRAPHY_CATEGORIES[category].family;
  return fontFamilyWithFallback(name, fallback);
}

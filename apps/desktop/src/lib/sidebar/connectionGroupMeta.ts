import { connectionColorOptions } from "@/lib/connection/connectionColors";

export const CONNECTION_GROUP_DEFAULT_ICON = "folder" as const;

export type ConnectionGroupIconKey = "folder" | "server" | "database" | "cloud" | "shield" | "code" | "briefcase" | "globe" | "star" | "layers";

export type ConnectionGroupCustomIconKey = Exclude<ConnectionGroupIconKey, typeof CONNECTION_GROUP_DEFAULT_ICON>;

export interface ConnectionGroupColorPreset {
  value: string;
  labelKey: string;
}

export const CONNECTION_GROUP_ICON_KEYS: readonly ConnectionGroupIconKey[] = ["folder", "server", "database", "cloud", "shield", "code", "briefcase", "globe", "star", "layers"];

const ICON_KEY_SET = new Set<ConnectionGroupIconKey>(CONNECTION_GROUP_ICON_KEYS);

export const CONNECTION_GROUP_COLOR_PRESETS: readonly ConnectionGroupColorPreset[] = [
  { value: "#ef4444", labelKey: "connection.colorRed" },
  { value: "#f97316", labelKey: "connection.colorOrange" },
  { value: "#eab308", labelKey: "connection.colorYellow" },
  { value: "#22c55e", labelKey: "connection.colorGreen" },
  { value: "#14b8a6", labelKey: "connectionGroup.colorTeal" },
  { value: "#06b6d4", labelKey: "connectionGroup.colorCyan" },
  { value: "#3b82f6", labelKey: "connection.colorBlue" },
  { value: "#a855f7", labelKey: "connection.colorPurple" },
  { value: "#ec4899", labelKey: "connectionGroup.colorPink" },
  { value: "#64748b", labelKey: "connectionGroup.colorSlate" },
];

const QUICK_MENU_COLOR_VALUES = new Set(connectionColorOptions.map((option) => option.value.toLowerCase()).filter(Boolean));
const DIALOG_PRESET_COLOR_VALUES = new Set(CONNECTION_GROUP_COLOR_PRESETS.map((preset) => preset.value.toLowerCase()));

const RGB_PATTERN = /^rgb\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*\)$/i;
const RGBA_PATTERN = /^rgba\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:0|1|0?\.\d+)\s*\)$/i;

/**
 * Normalize a persisted or selected connection-group color.
 * Accepts `#rgb` / `#rrggbb` hex colors (normalized to lowercase `#rrggbb`)
 * as well as valid `rgb(...)` / `rgba(...)` strings for compatibility.
 */
export function normalizeConnectionGroupColor(color: string | null | undefined): string | undefined {
  if (!color) return undefined;
  const trimmed = color.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      const expanded = hex
        .split("")
        .map((ch) => ch + ch)
        .join("")
        .toLowerCase();
      return `#${expanded}`;
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      return `#${hex.toLowerCase()}`;
    }
    return undefined;
  }

  if (RGB_PATTERN.test(trimmed) || RGBA_PATTERN.test(trimmed)) {
    return trimmed;
  }

  return undefined;
}

/**
 * Parse a user-entered custom hex color string (with or without leading `#`).
 * Returns normalized `#rrggbb` or `null` if invalid/incomplete.
 */
export function parseConnectionGroupCustomColorInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const candidate = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  return normalizeConnectionGroupColor(candidate) ?? null;
}

/**
 * Normalize an icon preset key for persistence.
 * Default `"folder"`, empty values, and unknown keys collapse to `undefined`
 * so older/default layouts stay minimal and forward-compatible.
 */
export function normalizeConnectionGroupIcon(icon: string | null | undefined): ConnectionGroupCustomIconKey | undefined {
  if (!icon) return undefined;
  const key = icon.trim().toLowerCase() as ConnectionGroupIconKey;
  if (!key || key === CONNECTION_GROUP_DEFAULT_ICON) return undefined;
  return ICON_KEY_SET.has(key) ? (key as ConnectionGroupCustomIconKey) : undefined;
}

export function isQuickMenuPresetConnectionColor(color: string | null | undefined): boolean {
  const normalized = normalizeConnectionGroupColor(color);
  return Boolean(normalized && QUICK_MENU_COLOR_VALUES.has(normalized.toLowerCase()));
}

export function isDialogPresetConnectionGroupColor(color: string | null | undefined): boolean {
  const normalized = normalizeConnectionGroupColor(color);
  return Boolean(normalized && DIALOG_PRESET_COLOR_VALUES.has(normalized.toLowerCase()));
}

import type { Component } from "vue";
import { Briefcase, Cloud, Code2, Database, FolderClosed, FolderOpen, Globe, Layers, Server, Shield, Star } from "@lucide/vue";
import { connectionColorOptions } from "@/lib/connection/connectionColors";

export const CONNECTION_GROUP_DEFAULT_ICON = "folder" as const;

export type ConnectionGroupIconKey = "folder" | "server" | "database" | "cloud" | "shield" | "code" | "briefcase" | "globe" | "star" | "layers";

export type ConnectionGroupCustomIconKey = Exclude<ConnectionGroupIconKey, typeof CONNECTION_GROUP_DEFAULT_ICON>;

export interface ConnectionGroupIconPreset {
  value: ConnectionGroupIconKey;
  icon: Component;
  expandedIcon?: Component;
  labelKey: string;
}

export interface ConnectionGroupColorPreset {
  value: string;
  labelKey: string;
}

export const CONNECTION_GROUP_ICON_PRESETS: readonly ConnectionGroupIconPreset[] = [
  { value: "folder", icon: FolderClosed, expandedIcon: FolderOpen, labelKey: "connectionGroup.iconFolder" },
  { value: "server", icon: Server, labelKey: "connectionGroup.iconServer" },
  { value: "database", icon: Database, labelKey: "connectionGroup.iconDatabase" },
  { value: "cloud", icon: Cloud, labelKey: "connectionGroup.iconCloud" },
  { value: "shield", icon: Shield, labelKey: "connectionGroup.iconShield" },
  { value: "code", icon: Code2, labelKey: "connectionGroup.iconCode" },
  { value: "briefcase", icon: Briefcase, labelKey: "connectionGroup.iconBriefcase" },
  { value: "globe", icon: Globe, labelKey: "connectionGroup.iconGlobe" },
  { value: "star", icon: Star, labelKey: "connectionGroup.iconStar" },
  { value: "layers", icon: Layers, labelKey: "connectionGroup.iconLayers" },
];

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

const ICON_PRESET_MAP = new Map<ConnectionGroupIconKey, ConnectionGroupIconPreset>(CONNECTION_GROUP_ICON_PRESETS.map((preset) => [preset.value, preset]));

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
  return ICON_PRESET_MAP.has(key) ? (key as ConnectionGroupCustomIconKey) : undefined;
}

export function isQuickMenuPresetConnectionColor(color: string | null | undefined): boolean {
  const normalized = normalizeConnectionGroupColor(color);
  return Boolean(normalized && QUICK_MENU_COLOR_VALUES.has(normalized.toLowerCase()));
}

export function isDialogPresetConnectionGroupColor(color: string | null | undefined): boolean {
  const normalized = normalizeConnectionGroupColor(color);
  return Boolean(normalized && DIALOG_PRESET_COLOR_VALUES.has(normalized.toLowerCase()));
}

export interface ConnectionGroupIconAppearance {
  icon: Component;
  iconKey: ConnectionGroupIconKey;
  colorClass: string;
  colorStyle?: Record<string, string>;
  color?: string;
}

export function resolveConnectionGroupIconAppearance(icon: string | null | undefined, color: string | null | undefined, isExpanded = false, options?: { defaultColorClass?: string }): ConnectionGroupIconAppearance {
  const iconKey: ConnectionGroupIconKey = normalizeConnectionGroupIcon(icon) ?? CONNECTION_GROUP_DEFAULT_ICON;
  const preset = ICON_PRESET_MAP.get(iconKey) ?? CONNECTION_GROUP_ICON_PRESETS[0]!;
  const resolvedIcon = isExpanded && preset.expandedIcon ? preset.expandedIcon : preset.icon;
  const normalizedColor = normalizeConnectionGroupColor(color);

  if (normalizedColor) {
    return {
      icon: resolvedIcon,
      iconKey,
      colorClass: "",
      colorStyle: { color: normalizedColor },
      color: normalizedColor,
    };
  }

  return {
    icon: resolvedIcon,
    iconKey,
    colorClass: options?.defaultColorClass ?? "text-amber-500",
    colorStyle: undefined,
    color: undefined,
  };
}

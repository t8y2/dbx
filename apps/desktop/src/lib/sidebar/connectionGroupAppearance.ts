import type { Component } from "vue";
import { Briefcase, Cloud, Code2, Database, FolderClosed, FolderOpen, Globe, Layers, Server, Shield, Star } from "@lucide/vue";
import {
  CONNECTION_GROUP_COLOR_PRESETS,
  CONNECTION_GROUP_DEFAULT_ICON,
  CONNECTION_GROUP_ICON_KEYS,
  isDialogPresetConnectionGroupColor,
  isQuickMenuPresetConnectionColor,
  normalizeConnectionGroupColor,
  normalizeConnectionGroupIcon,
  parseConnectionGroupCustomColorInput,
  type ConnectionGroupColorPreset,
  type ConnectionGroupCustomIconKey,
  type ConnectionGroupIconKey,
} from "@/lib/sidebar/connectionGroupMeta";

export {
  CONNECTION_GROUP_COLOR_PRESETS,
  CONNECTION_GROUP_DEFAULT_ICON,
  CONNECTION_GROUP_ICON_KEYS,
  isDialogPresetConnectionGroupColor,
  isQuickMenuPresetConnectionColor,
  normalizeConnectionGroupColor,
  normalizeConnectionGroupIcon,
  parseConnectionGroupCustomColorInput,
  type ConnectionGroupColorPreset,
  type ConnectionGroupCustomIconKey,
  type ConnectionGroupIconKey,
};

export interface ConnectionGroupIconPreset {
  value: ConnectionGroupIconKey;
  icon: Component;
  expandedIcon?: Component;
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

const ICON_PRESET_MAP = new Map<ConnectionGroupIconKey, ConnectionGroupIconPreset>(CONNECTION_GROUP_ICON_PRESETS.map((preset) => [preset.value, preset]));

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

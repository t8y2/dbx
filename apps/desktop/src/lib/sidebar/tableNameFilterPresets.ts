import type { TableNameFilter } from "@/types/database";

const STORAGE_KEY = "dbx-sidebar-table-name-filter-presets-v1";

export interface TableNameFilterPreset extends TableNameFilter {
  name: string;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isTableNameFilterPreset(value: unknown): value is TableNameFilterPreset {
  if (!value || typeof value !== "object") return false;
  const preset = value as Partial<TableNameFilterPreset>;
  return typeof preset.name === "string" && preset.name.trim() !== "" && isStringArray(preset.includePatterns) && isStringArray(preset.excludePatterns);
}

export function readTableNameFilterPresets(): TableNameFilterPreset[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter(isTableNameFilterPreset) : [];
  } catch {
    return [];
  }
}

export function writeTableNameFilterPreset(name: string, filter?: TableNameFilter): TableNameFilterPreset[] {
  // Read again before writing so changes made in another window while the dialog was open are kept.
  const presets = readTableNameFilterPresets().filter((preset) => preset.name !== name);
  if (filter) presets.push({ name, ...filter });
  localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
  return presets;
}

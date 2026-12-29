import type { DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import { safeLocalStorageGet, safeLocalStorageKeys, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { sanitizeDataGridStructuredFilterRule } from "./dataGridFilterBuilderPersistence";
import type { DataGridContextFilterMode } from "./dataGridSql";

export interface DataGridFilterConfiguration {
  version: 1;
  name: string;
  rules: DataGridStructuredFilterRule[];
}

export interface DataGridFilterConfigurationScope {
  key: string;
  rules: readonly DataGridStructuredFilterRule[];
  columns: readonly string[];
  modes: readonly DataGridContextFilterMode[];
}

function configurationPrefix(scope: string): string {
  return `dbx-filter-configuration:${scope}:`;
}

export function parseDataGridFilterConfiguration(text: string): DataGridFilterConfiguration | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { version, name, rules } = value as Partial<DataGridFilterConfiguration>;
  if (version !== 1 || typeof name !== "string" || !name.trim() || !Array.isArray(rules) || !rules.length) return undefined;
  const parsed: DataGridStructuredFilterRule[] = [];
  for (const candidate of rules) {
    const rule = sanitizeDataGridStructuredFilterRule(candidate);
    if (!rule?.columnName) return undefined;
    parsed.push(rule);
  }
  return { version, name: name.trim(), rules: parsed };
}

export function readDataGridFilterConfigurations(scope: string): DataGridFilterConfiguration[] {
  const prefix = configurationPrefix(scope);
  const configurations: DataGridFilterConfiguration[] = [];
  for (const key of safeLocalStorageKeys()) {
    if (!key.startsWith(prefix)) continue;
    const configuration = parseDataGridFilterConfiguration(safeLocalStorageGet(key) ?? "");
    if (configuration && key === prefix + configuration.name) configurations.push(configuration);
  }
  return configurations.sort((left, right) => left.name.localeCompare(right.name));
}

export function saveDataGridFilterConfiguration(scope: string, configuration: DataGridFilterConfiguration): boolean {
  return safeLocalStorageSet(configurationPrefix(scope) + configuration.name, JSON.stringify(configuration));
}

export function removeDataGridFilterConfiguration(scope: string, name: string): boolean {
  return safeLocalStorageRemove(configurationPrefix(scope) + name);
}

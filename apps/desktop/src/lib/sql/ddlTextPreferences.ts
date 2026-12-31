import type { DatabaseType } from "@/types/database";

export type DdlDisplayMode = "formatted" | "original";

export const DEFAULT_DDL_DISPLAY_MODE: DdlDisplayMode = "formatted";

export function normalizeDdlDisplayMode(value: unknown): DdlDisplayMode {
  return value === "original" ? "original" : DEFAULT_DDL_DISPLAY_MODE;
}

/**
 * Resolves the initial DDL display mode when opening a dialog or tab.
 * Doris tables start in raw mode so massive partition DDLs format on demand instead of blocking open.
 */
export function resolveInitialDdlDisplayMode(preferred: DdlDisplayMode | undefined, databaseType?: DatabaseType): DdlDisplayMode {
  if (databaseType === "doris") return "original";
  return normalizeDdlDisplayMode(preferred);
}

/**
 * Per-surface DDL text choices: the storage clause, the compact SQL pass, the
 * separate-index DDL, and the schema qualifier.
 *
 * #16698: each surface used to write these switches straight into the global
 * editor settings, so flipping one in the table dialog changed the table
 * structure tab, the sidebar panel, the data grid and -- without any switch to
 * flip -- the sidebar's "Generate SQL > DDL". Every surface keeps its own copy
 * now, seeded from the editor settings when it first opens, so the choices stay
 * inside the window the user is looking at.
 */
export interface DdlTextPreferences {
  compactDdlSql: boolean;
  includeDdlStorage: boolean;
  separateDdlIndexes: boolean;
  includeDdlSchema: boolean;
}

export type DdlTextPreferenceKey = keyof DdlTextPreferences;

/** The documented defaults; `DEFAULT_EDITOR_SETTINGS` seeds the editor settings with the same values. */
export const DEFAULT_DDL_TEXT_PREFERENCES: DdlTextPreferences = {
  compactDdlSql: true,
  includeDdlStorage: false,
  separateDdlIndexes: false,
  includeDdlSchema: true,
};

/** Seeds a surface's own copy from the editor settings, falling back to the defaults above. */
export function ddlTextPreferencesFrom(options: Partial<DdlTextPreferences>): DdlTextPreferences {
  return {
    compactDdlSql: options.compactDdlSql ?? DEFAULT_DDL_TEXT_PREFERENCES.compactDdlSql,
    includeDdlStorage: options.includeDdlStorage ?? DEFAULT_DDL_TEXT_PREFERENCES.includeDdlStorage,
    separateDdlIndexes: options.separateDdlIndexes ?? DEFAULT_DDL_TEXT_PREFERENCES.separateDdlIndexes,
    includeDdlSchema: options.includeDdlSchema ?? DEFAULT_DDL_TEXT_PREFERENCES.includeDdlSchema,
  };
}

/** Returns the same object when a switch did not actually move, so `v-model`-style watchers stay quiet. */
export function applyDdlTextPreferenceUpdate(current: DdlTextPreferences, key: DdlTextPreferenceKey, value: boolean): DdlTextPreferences {
  const normalized = ddlTextPreferencesFrom(current);
  if (normalized[key] === value) return current;
  return { ...normalized, [key]: value };
}

/** Says whether two surfaces are describing the same picture. */
export function areDdlTextPreferencesEqual(left: DdlTextPreferences, right: DdlTextPreferences): boolean {
  const a = ddlTextPreferencesFrom(left);
  const b = ddlTextPreferencesFrom(right);
  return a.compactDdlSql === b.compactDdlSql && a.includeDdlStorage === b.includeDdlStorage && a.separateDdlIndexes === b.separateDdlIndexes && a.includeDdlSchema === b.includeDdlSchema;
}

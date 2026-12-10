/**
 * Per-surface DDL text choices: the storage clause, the compact SQL pass and the
 * separate-index DDL.
 *
 * #16698: each surface used to write these three switches straight into the
 * global editor settings, so flipping one in the table dialog changed the table
 * structure tab, the sidebar panel, the data grid and -- without any switch to
 * flip -- the sidebar's "Generate SQL > DDL". Every surface keeps its own copy
 * now, seeded from the editor settings when it first opens, so the choices stay
 * inside the window the user is looking at.
 */
export interface DdlTextPreferences {
  compactDdlSql: boolean;
  includeDdlStorage: boolean;
  separateDdlIndexes: boolean;
}

export type DdlTextPreferenceKey = keyof DdlTextPreferences;

/** Seeds a surface's own copy from the editor settings (the documented defaults live there). */
export function ddlTextPreferencesFrom(options: Partial<DdlTextPreferences>): DdlTextPreferences {
  return {
    compactDdlSql: options.compactDdlSql ?? true,
    includeDdlStorage: options.includeDdlStorage ?? false,
    separateDdlIndexes: options.separateDdlIndexes ?? false,
  };
}

/** Returns the same object when a switch did not actually move, so `v-model`-style watchers stay quiet. */
export function applyDdlTextPreferenceUpdate(current: DdlTextPreferences, key: DdlTextPreferenceKey, value: boolean): DdlTextPreferences {
  if (current[key] === value) return current;
  return { ...current, [key]: value };
}

/** Says whether two surfaces are describing the same picture. */
export function areDdlTextPreferencesEqual(left: DdlTextPreferences, right: DdlTextPreferences): boolean {
  return left.compactDdlSql === right.compactDdlSql && left.includeDdlStorage === right.includeDdlStorage && left.separateDdlIndexes === right.separateDdlIndexes;
}

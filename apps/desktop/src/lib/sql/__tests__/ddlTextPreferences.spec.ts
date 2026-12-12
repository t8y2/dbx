import { describe, expect, it } from "vitest";
import { DEFAULT_DDL_TEXT_PREFERENCES, applyDdlTextPreferenceUpdate, areDdlTextPreferencesEqual, ddlTextPreferencesFrom, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";

const base: DdlTextPreferences = { compactDdlSql: true, includeDdlStorage: false, separateDdlIndexes: false };

describe("DDL text preferences (#16698)", () => {
  it("copies only the three switches out of the editor settings", () => {
    const settings = { ...base, generateSqlQuoteIdentifiers: true, tableInfoActiveTab: "ddl" };
    expect(ddlTextPreferencesFrom(settings)).toEqual(base);
    expect(Object.keys(ddlTextPreferencesFrom(settings))).toEqual(["compactDdlSql", "includeDdlStorage", "separateDdlIndexes"]);
  });

  it("returns the same object when a switch did not move", () => {
    expect(applyDdlTextPreferenceUpdate(base, "includeDdlStorage", false)).toBe(base);
  });

  it("returns a changed copy and leaves the input alone", () => {
    const next = applyDdlTextPreferenceUpdate(base, "includeDdlStorage", true);
    expect(next).not.toBe(base);
    expect(next).toEqual({ ...base, includeDdlStorage: true });
    expect(base.includeDdlStorage).toBe(false);
  });

  it("compares every switch", () => {
    expect(areDdlTextPreferencesEqual(base, { ...base })).toBe(true);
    expect(areDdlTextPreferencesEqual(base, { ...base, separateDdlIndexes: true })).toBe(false);
    expect(areDdlTextPreferencesEqual(base, { ...base, compactDdlSql: false })).toBe(false);
    expect(areDdlTextPreferencesEqual(base, { ...base, includeDdlStorage: true })).toBe(false);
  });

  it("falls back to the documented defaults when a surface seeds before the settings hydrate", () => {
    expect(ddlTextPreferencesFrom({})).toEqual(DEFAULT_DDL_TEXT_PREFERENCES);
  });
});

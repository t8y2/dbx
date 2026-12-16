import { describe, expect, it } from "vitest";
import { DEFAULT_DDL_DISPLAY_MODE, DEFAULT_DDL_TEXT_PREFERENCES, applyDdlTextPreferenceUpdate, areDdlTextPreferencesEqual, ddlTextPreferencesFrom, normalizeDdlDisplayMode, resolveInitialDdlDisplayMode, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";

const base: DdlTextPreferences = { compactDdlSql: true, includeDdlStorage: false, separateDdlIndexes: false, includeDdlSchema: true };

describe("DDL text preferences (#16698, #15020)", () => {
  it("copies only the four DDL display switches out of the editor settings", () => {
    const settings = { ...base, generateSqlQuoteIdentifiers: true, tableInfoActiveTab: "ddl" };
    expect(ddlTextPreferencesFrom(settings)).toEqual(base);
    expect(Object.keys(ddlTextPreferencesFrom(settings))).toEqual(["compactDdlSql", "includeDdlStorage", "separateDdlIndexes", "includeDdlSchema"]);
  });

  it("defaults includeDdlSchema to true when reading a legacy three-key preferences object", () => {
    expect(ddlTextPreferencesFrom({ compactDdlSql: false, includeDdlStorage: true, separateDdlIndexes: true })).toEqual({
      compactDdlSql: false,
      includeDdlStorage: true,
      separateDdlIndexes: true,
      includeDdlSchema: true,
    });
  });

  it("returns the same object when a switch did not move", () => {
    expect(applyDdlTextPreferenceUpdate(base, "includeDdlStorage", false)).toBe(base);
    expect(applyDdlTextPreferenceUpdate(base, "includeDdlSchema", true)).toBe(base);
  });

  it("returns a changed copy and leaves the input alone", () => {
    const next = applyDdlTextPreferenceUpdate(base, "includeDdlStorage", true);
    expect(next).not.toBe(base);
    expect(next).toEqual({ ...base, includeDdlStorage: true });
    expect(base.includeDdlStorage).toBe(false);

    const withoutSchema = applyDdlTextPreferenceUpdate(base, "includeDdlSchema", false);
    expect(withoutSchema).not.toBe(base);
    expect(withoutSchema).toEqual({ ...base, includeDdlSchema: false });
    expect(base.includeDdlSchema).toBe(true);
  });

  it("compares every switch", () => {
    expect(areDdlTextPreferencesEqual(base, { ...base })).toBe(true);
    expect(areDdlTextPreferencesEqual(base, { ...base, separateDdlIndexes: true })).toBe(false);
    expect(areDdlTextPreferencesEqual(base, { ...base, compactDdlSql: false })).toBe(false);
    expect(areDdlTextPreferencesEqual(base, { ...base, includeDdlStorage: true })).toBe(false);
    expect(areDdlTextPreferencesEqual(base, { ...base, includeDdlSchema: false })).toBe(false);
  });

  it("falls back to the documented defaults when a surface seeds before the settings hydrate", () => {
    expect(ddlTextPreferencesFrom({})).toEqual(DEFAULT_DDL_TEXT_PREFERENCES);
  });
});

describe("DDL display mode (#16751)", () => {
  it("normalizes unknown values to the formatted default and preserves original", () => {
    expect(DEFAULT_DDL_DISPLAY_MODE).toBe("formatted");
    expect(normalizeDdlDisplayMode("original")).toBe("original");
    expect(normalizeDdlDisplayMode("formatted")).toBe("formatted");
    expect(normalizeDdlDisplayMode(undefined)).toBe("formatted");
    expect(normalizeDdlDisplayMode("raw")).toBe("formatted");
  });

  it("keeps Doris on-demand raw while honoring user preferences for other databases", () => {
    expect(resolveInitialDdlDisplayMode("formatted", "mysql")).toBe("formatted");
    expect(resolveInitialDdlDisplayMode("original", "mysql")).toBe("original");
    expect(resolveInitialDdlDisplayMode("original", "oracle")).toBe("original");
    expect(resolveInitialDdlDisplayMode("formatted", "doris")).toBe("original");
    expect(resolveInitialDdlDisplayMode("original", "doris")).toBe("original");
  });
});

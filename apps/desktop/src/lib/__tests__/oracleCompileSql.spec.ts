import { describe, expect, it } from "vitest";
import { buildOracleCompileErrorsSql, buildOracleCompileSql, buildOracleObjectStatusSql, formatOracleCompileErrors, oracleCompileStatusUnits, oracleCompileTarget, oracleDictionaryObjectType } from "@/lib/database/oracleCompileSql";

describe("oracleCompileSql", () => {
  it.each([
    ["view", "VIEW"],
    ["procedure", "PROCEDURE"],
    ["function", "FUNCTION"],
    ["package", "PACKAGE"],
    ["trigger", "TRIGGER"],
    ["type", "TYPE"],
    ["VIEW", "VIEW"],
    ["PROCEDURE", "PROCEDURE"],
    ["PACKAGE", "PACKAGE"],
  ])("maps %s to %s", (objectType, keyword) => {
    expect(oracleCompileTarget(objectType)?.keyword).toBe(keyword);
    expect(oracleCompileTarget(objectType)?.body).toBe(false);
  });

  // A package and a type have no separate body object, so the body kinds have to reach the
  // body with `COMPILE BODY` on the owning keyword.
  it.each([
    ["package-body", "PACKAGE"],
    ["PACKAGE_BODY", "PACKAGE"],
    ["type-body", "TYPE"],
    ["TYPE_BODY", "TYPE"],
  ])("compiles the body of %s through %s", (objectType, keyword) => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType, schema: "APP", name: "OBJ" })).toBe(`ALTER ${keyword} "APP"."OBJ" COMPILE BODY REUSE SETTINGS;`);
  });

  // `ALTER PACKAGE x COMPILE` recompiles the specification *and* the body, so "Recompile"
  // must not compile the specification alone: that would leave a broken body INVALID while
  // reporting success.
  it.each([
    ["package", "PACKAGE"],
    ["type", "TYPE"],
  ])("compiles the whole %s, not only its specification", (objectType, keyword) => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType, schema: "APP", name: "OBJ" })).toBe(`ALTER ${keyword} "APP"."OBJ" COMPILE REUSE SETTINGS;`);
  });

  it("quotes schema and object names while preserving mixed case", () => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "procedure", schema: "AppSchema", name: "doWork" })).toBe('ALTER PROCEDURE "AppSchema"."doWork" COMPILE REUSE SETTINGS;');
  });

  it("escapes embedded double quotes", () => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "trigger", schema: 'A"Schema', name: 'T"1' })).toBe('ALTER TRIGGER "A""Schema"."T""1" COMPILE REUSE SETTINGS;');
  });

  it("needs an owner to qualify the statement with", () => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "view", name: "V_ACTIVE" })).toBeNull();
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "view", schema: "  ", name: "V_ACTIVE" })).toBeNull();
  });

  it("returns null for unsupported object kinds or blank names", () => {
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "sequence", schema: "APP", name: "SEQ_1" })).toBeNull();
    expect(buildOracleCompileSql({ databaseType: "oracle", objectType: "procedure", schema: "APP", name: "   " })).toBeNull();
  });

  // The engine gate every other Oracle compile already used: OceanBase supports only
  // routines and packages, so a stale menu entry must not build a statement.
  it("refuses kinds the engine cannot compile", () => {
    expect(buildOracleCompileSql({ databaseType: "oceanbase-oracle", objectType: "view", schema: "APP", name: "V" })).toBeNull();
    expect(buildOracleCompileSql({ databaseType: "oceanbase-oracle", objectType: "type", schema: "APP", name: "T" })).toBeNull();
    expect(buildOracleCompileSql({ databaseType: "oceanbase-oracle", objectType: "package", schema: "APP", name: "P" })).toBe('ALTER PACKAGE "APP"."P" COMPILE;');
  });

  it("needs the verified trigger profile on OceanBase", () => {
    const triggerProfile = { contractVersion: 1, identityMode: "exact", engine: "oceanbase-oracle", engineVersion: "4.2.5.7_107" } as const;
    expect(buildOracleCompileSql({ databaseType: "oceanbase-oracle", objectType: "trigger", schema: "APP", name: "TR" })).toBeNull();
    expect(buildOracleCompileSql({ databaseType: "oceanbase-oracle", objectType: "trigger", schema: "APP", name: "TR", options: { triggerProfile } })).toBe('ALTER TRIGGER "APP"."TR" COMPILE;');
  });

  it("spells the body kinds the way the dictionary does", () => {
    expect(oracleDictionaryObjectType("package-body")).toBe("PACKAGE BODY");
    expect(oracleDictionaryObjectType("TYPE_BODY")).toBe("TYPE BODY");
    expect(oracleDictionaryObjectType("procedure")).toBe("PROCEDURE");
    expect(oracleDictionaryObjectType("sequence")).toBeNull();
  });

  // `ALTER PACKAGE … COMPILE` reaches both units, so a spec that compiles while its body
  // does not is still an INVALID object.
  it.each([
    ["package", ["PACKAGE", "PACKAGE BODY"]],
    ["type", ["TYPE", "TYPE BODY"]],
    ["package-body", ["PACKAGE BODY"]],
    ["procedure", ["PROCEDURE"]],
    ["sequence", []],
  ])("reads the status of every unit %s compiles", (objectType, units) => {
    expect(oracleCompileStatusUnits(objectType)).toEqual(units);
  });

  it("reads one unit's status back from ALL_OBJECTS", () => {
    expect(buildOracleObjectStatusSql({ schema: "APP", name: "DO_WORK", dictionaryType: "PROCEDURE" })).toBe("SELECT STATUS FROM ALL_OBJECTS WHERE OWNER = 'APP' AND OBJECT_NAME = 'DO_WORK' AND OBJECT_TYPE = 'PROCEDURE'");
    expect(buildOracleObjectStatusSql({ name: "  ", dictionaryType: "PROCEDURE" })).toBeNull();
  });

  it("reads the diagnostics of exactly one unit back from ALL_ERRORS", () => {
    expect(buildOracleCompileErrorsSql({ schema: "APP", name: "DO_WORK" })).toBe("SELECT ATTRIBUTE, LINE, POSITION, TEXT FROM ALL_ERRORS WHERE OWNER = 'APP' AND NAME = 'DO_WORK' ORDER BY SEQUENCE");
  });

  // The tree hands over the dictionary name, so the comparison stays exact: upper-casing it
  // would merge an object created with a quoted lower-case name with a different object.
  it("does not upper-case the object name and escapes quotes in both literals", () => {
    expect(buildOracleCompileErrorsSql({ schema: "a'b", name: "do'work" })).toBe("SELECT ATTRIBUTE, LINE, POSITION, TEXT FROM ALL_ERRORS WHERE OWNER = 'a''b' AND NAME = 'do''work' ORDER BY SEQUENCE");
  });

  it("drops the owner predicate when the schema is unknown", () => {
    expect(buildOracleCompileErrorsSql({ name: "DO_WORK" })).toBe("SELECT ATTRIBUTE, LINE, POSITION, TEXT FROM ALL_ERRORS WHERE NAME = 'DO_WORK' ORDER BY SEQUENCE");
    expect(buildOracleCompileErrorsSql({ name: "  " })).toBeNull();
  });

  it("renders one diagnostic per line", () => {
    expect(
      formatOracleCompileErrors([
        ["ERROR", 12, 5, "PLS-00201: identifier 'MISSING_TABLE' must be declared"],
        ["ERROR", 14, 3, "PL/SQL: SQL Statement ignored"],
      ]),
    ).toBe("LINE 12, COL 5: PLS-00201: identifier 'MISSING_TABLE' must be declared\nLINE 14, COL 3: PL/SQL: SQL Statement ignored");
  });

  it("renders a missing line or column as ? rather than dropping the diagnostic", () => {
    expect(formatOracleCompileErrors([["ERROR", null, undefined, "ORA-00942: table or view does not exist"]])).toBe("LINE ?, COL ?: ORA-00942: table or view does not exist");
  });

  // ALL_ERRORS holds WARNING rows too; a warning never makes a compile fail.
  it("drops WARNING rows when only errors decide the verdict", () => {
    const rows = [
      ["WARNING", 3, 1, "PLW-06002: Unreachable code"],
      ["ERROR", 9, 2, "PLS-00302: component must be declared"],
    ];
    expect(formatOracleCompileErrors(rows, { errorsOnly: true })).toBe("LINE 9, COL 2: PLS-00302: component must be declared");
    expect(formatOracleCompileErrors(rows)).toBe("LINE 3, COL 1: PLW-06002: Unreachable code\nLINE 9, COL 2: PLS-00302: component must be declared");
  });

  it("ignores rows that are not diagnostics and messages without text", () => {
    expect(formatOracleCompileErrors([["ERROR", 1, 1, "   "], ["ERROR", 1, 1], "not a row", null, ["ERROR", 2, 2, "PLS-00302: component must be declared"]])).toBe("LINE 2, COL 2: PLS-00302: component must be declared");
  });

  it("returns an empty message for a non-list payload", () => {
    expect(formatOracleCompileErrors(undefined)).toBe("");
    expect(formatOracleCompileErrors({ rows: 3 })).toBe("");
  });
});

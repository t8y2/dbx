import { describe, expect, it } from "vitest";
import { buildOracleCompileErrorsSql, oracleDictionaryErrorType } from "../oracleCompileSql";

describe("oracleDictionaryErrorType", () => {
  it("maps body kinds onto their own ALL_ERRORS type", () => {
    expect(oracleDictionaryErrorType("PACKAGE_BODY")).toBe("PACKAGE BODY");
    expect(oracleDictionaryErrorType("TYPE_BODY")).toBe("TYPE BODY");
  });

  it("keeps the compile keyword for whole objects", () => {
    expect(oracleDictionaryErrorType("PACKAGE")).toBe("PACKAGE");
    expect(oracleDictionaryErrorType("PROCEDURE")).toBe("PROCEDURE");
    expect(oracleDictionaryErrorType("VIEW")).toBe("VIEW");
  });

  it("returns null for kinds Oracle cannot compile", () => {
    expect(oracleDictionaryErrorType("SEQUENCE")).toBeNull();
  });
});

describe("buildOracleCompileErrorsSql", () => {
  it("filters by type so a package body read does not return the spec's errors", () => {
    const sql = buildOracleCompileErrorsSql({ schema: "APP", name: "PKG", dictionaryType: "PACKAGE BODY" });
    expect(sql).toContain("OWNER = 'APP'");
    expect(sql).toContain("NAME = 'PKG'");
    expect(sql).toContain("TYPE = 'PACKAGE BODY'");
  });

  it("leaves the type out when the caller does not name one", () => {
    const sql = buildOracleCompileErrorsSql({ schema: "APP", name: "PKG" });
    expect(sql).not.toContain("TYPE =");
  });

  it("selects ATTRIBUTE so WARNING rows can be told apart from errors", () => {
    expect(buildOracleCompileErrorsSql({ schema: "APP", name: "PKG", dictionaryType: "PACKAGE" })).toContain("SELECT ATTRIBUTE, LINE, POSITION, TEXT");
  });

  it("doubles quotes in the literal", () => {
    expect(buildOracleCompileErrorsSql({ schema: "APP", name: "O'HARA", dictionaryType: "FUNCTION" })).toContain("NAME = 'O''HARA'");
  });
});

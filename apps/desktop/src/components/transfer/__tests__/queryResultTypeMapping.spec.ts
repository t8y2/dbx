import { describe, expect, it } from "vitest";
import { queryResultTransferSqlLiteral, queryResultTransferTargetType, queryResultTransferTypeChoices, resolveTransferColumnType } from "../queryResultTransferValues";

describe("cross-database result type mapping", () => {
  it("keeps the default CLOB and allows Dameng JSON for a MySQL JSON column", () => {
    expect(queryResultTransferTargetType("json", "dameng", "mysql")).toBe("CLOB");
    expect(queryResultTransferTypeChoices("json", "dameng", "mysql")).toContain("JSON");
    expect(resolveTransferColumnType("json", "dameng", "mysql", "JSON")).toBe("JSON");
    expect(resolveTransferColumnType("json", "dameng", "mysql", "")).toBe("CLOB");
    expect(queryResultTransferSqlLiteral('{"name":"O\'Neil"}', "dameng", "json", "JSON", "mysql")).toBe("'{\"name\":\"O''Neil\"}'");
  });

  it("does not offer narrower text storage or database-specific alternatives on other targets", () => {
    expect(queryResultTransferTypeChoices("json", "mysql", "postgres")).not.toContain("TEXT");
    expect(queryResultTransferTypeChoices("varchar(30)", "sqlserver", "mysql")).toEqual([]);
    expect(queryResultTransferTypeChoices("longtext", "dameng", "mysql")).toContain("JSON");
  });

  it("restricts overrides to supported built-in types for the source and target", () => {
    expect(queryResultTransferTypeChoices("varchar(100)", "postgres", "mysql")).toContain("JSONB");
    expect(queryResultTransferTypeChoices("json", "mysql", "postgres")).toContain("LONGTEXT");
    expect(queryResultTransferTypeChoices("bigint unsigned", "dameng", "mysql")).toContain("NUMBER(38,0)");
    expect(queryResultTransferTypeChoices("blob", "dameng", "mysql")).toEqual([]);
    expect(queryResultTransferTypeChoices("text[]", "dameng", "postgres")).toEqual([]);
    expect(queryResultTransferTypeChoices("json", "mysql", "mysql")).toEqual([]);
    expect(resolveTransferColumnType("json", "dameng", "mysql", "JSON DEFAULT NULL")).toBeUndefined();
    expect(resolveTransferColumnType("blob", "dameng", "mysql", "JSON")).toBeUndefined();
  });
});

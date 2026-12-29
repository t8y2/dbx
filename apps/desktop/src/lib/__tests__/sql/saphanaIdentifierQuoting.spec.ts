import { describe, expect, it } from "vitest";
import { isSapHanaReservedKeyword, requiresSapHanaIdentifierQuote } from "@/lib/sql/sqlIdentifier";
import { qualifiedTableName, quoteTableIdentifierIfNeeded } from "@/lib/table/tableSelectSql";

describe("saphana identifier quoting predicate", () => {
  it("omits quotes for safe uppercase ASCII simple identifiers", () => {
    for (const safe of ["MANDT", "USERS", "APP", "ORDER_ID", "_SYS_BIC", "COL_1", "AMT$1", "TAG#1"]) {
      expect(requiresSapHanaIdentifierQuote(safe)).toBe(false);
      expect(quoteTableIdentifierIfNeeded("saphana", safe)).toBe(safe);
    }
  });

  it("keeps quotes for lowercase, mixed-case, reserved words, and special characters", () => {
    for (const [raw, expected] of [
      ["users", '"users"'],
      ["MixedCase", '"MixedCase"'],
      ["ORDER", '"ORDER"'],
      ["SELECT", '"SELECT"'],
      ["GROUP", '"GROUP"'],
      ["CURRENT_USER", '"CURRENT_USER"'],
      ["TABLESAMPLE", '"TABLESAMPLE"'],
      ["SYSUUID", '"SYSUUID"'],
      ["/BIC/FZTEST", '"/BIC/FZTEST"'],
      ["EVENT LOG", '"EVENT LOG"'],
      ['A"B', '"A""B"'],
      ["A-B", '"A-B"'],
      ["123ABC", '"123ABC"'],
      ["#TEMP", '"#TEMP"'],
      ["$ROWID$", '"$ROWID$"'],
      ["中文列", '"中文列"'],
    ] as const) {
      expect(requiresSapHanaIdentifierQuote(raw)).toBe(true);
      expect(quoteTableIdentifierIfNeeded("saphana", raw)).toBe(expected);
    }
  });

  it("recognizes SAP HANA reserved keywords case-insensitively", () => {
    expect(isSapHanaReservedKeyword("order")).toBe(true);
    expect(isSapHanaReservedKeyword("CURRENT_SCHEMA")).toBe(true);
    expect(isSapHanaReservedKeyword("MANDT")).toBe(false);
  });

  it("applies SAP HANA safe-unquote rules to qualified table names when quoteIdentifiers is false", () => {
    expect(qualifiedTableName({ databaseType: "saphana", schema: "APP", tableName: "USERS", quoteIdentifiers: false })).toBe("APP.USERS");
    expect(qualifiedTableName({ databaseType: "saphana", schema: "APP", tableName: "MixedCase", quoteIdentifiers: false })).toBe('APP."MixedCase"');
    expect(qualifiedTableName({ databaseType: "saphana", schema: "APP", tableName: "ORDER", quoteIdentifiers: false })).toBe('APP."ORDER"');
    expect(qualifiedTableName({ databaseType: "saphana", schema: "APP", tableName: "/BIC/FZTEST", quoteIdentifiers: false })).toBe('APP."/BIC/FZTEST"');
  });
});

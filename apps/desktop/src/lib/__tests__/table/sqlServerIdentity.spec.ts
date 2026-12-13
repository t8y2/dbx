import { describe, expect, it } from "vitest";
import en from "@/i18n/locales/en";
import zhCN from "@/i18n/locales/zh-CN";
import { hasStructuredSqlServerIdentityMetadata, isSqlServerIdentityReseedInputValid, isSqlServerIdentityReseedModified, normalizeSqlServerIdentityReseedValue, parseSqlServerIdentityInfo, translateSqlServerIdentityWarning } from "@/lib/table/sqlServerIdentity";

function makeTranslator(messages: Record<string, Record<string, string>>) {
  return (key: string, params?: Record<string, unknown>) => {
    const [section, field] = key.split(".");
    const template = messages[section]?.[field] ?? key;
    if (!params) return template;
    return Object.entries(params).reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), template);
  };
}

describe("sqlServerIdentity helpers", () => {
  it("parses structured SQL Server identity metadata and preserves NULL current value", () => {
    expect(
      hasStructuredSqlServerIdentityMetadata({
        identity_seed: "10",
        identity_increment: "2",
        identity_current: null,
      }),
    ).toBe(true);
    expect(
      parseSqlServerIdentityInfo({
        extra: "identity(10,2)",
        identity_seed: "10",
        identity_increment: "2",
        identity_current: "42",
      }),
    ).toEqual({
      seed: "10",
      increment: "2",
      currentValue: "42",
    });
    expect(
      parseSqlServerIdentityInfo({
        extra: "identity(10,2)",
        identity_seed: "10",
        identity_increment: "2",
        identity_current: null,
      }),
    ).toEqual({
      seed: "10",
      increment: "2",
      currentValue: null,
    });
  });

  it("falls back to parsing legacy identity(seed, increment) extra strings", () => {
    expect(parseSqlServerIdentityInfo({ extra: "identity(-100, 5)" })).toEqual({
      seed: "-100",
      increment: "5",
      currentValue: null,
    });
    expect(parseSqlServerIdentityInfo({ extra: "computed" })).toBeNull();
    expect(hasStructuredSqlServerIdentityMetadata({ identity_seed: null, identity_increment: null, identity_current: null })).toBe(false);
  });

  it("validates and normalizes reseed values identically to the Rust SQL builder", () => {
    expect(normalizeSqlServerIdentityReseedValue("0")).toBe("0");
    expect(normalizeSqlServerIdentityReseedValue("-0")).toBe("0");
    expect(normalizeSqlServerIdentityReseedValue(" 0075 ")).toBe("75");
    expect(normalizeSqlServerIdentityReseedValue("-0010")).toBe("-10");
    expect(normalizeSqlServerIdentityReseedValue("99999999999999999999999999999999999999")).toBe("99999999999999999999999999999999999999");

    expect(normalizeSqlServerIdentityReseedValue("")).toBeNull();
    expect(normalizeSqlServerIdentityReseedValue("-")).toBeNull();
    expect(normalizeSqlServerIdentityReseedValue("+10")).toBeNull();
    expect(normalizeSqlServerIdentityReseedValue("12.5")).toBeNull();
    expect(normalizeSqlServerIdentityReseedValue("1; DROP TABLE t")).toBeNull();
    expect(normalizeSqlServerIdentityReseedValue("123456789012345678901234567890123456789")).toBeNull();
  });

  it("tracks modification and validity for both populated and uninitialized tables", () => {
    expect(isSqlServerIdentityReseedModified("42", undefined)).toBe(false);
    expect(isSqlServerIdentityReseedModified("42", "42")).toBe(false);
    expect(isSqlServerIdentityReseedModified("42", "0042")).toBe(false);
    expect(isSqlServerIdentityReseedModified("42", "100")).toBe(true);
    expect(isSqlServerIdentityReseedModified("42", "")).toBe(true);
    expect(isSqlServerIdentityReseedModified(null, "")).toBe(false);
    expect(isSqlServerIdentityReseedModified(null, "0")).toBe(true);

    expect(isSqlServerIdentityReseedInputValid("42", "100")).toBe(true);
    expect(isSqlServerIdentityReseedInputValid("42", "")).toBe(false);
    expect(isSqlServerIdentityReseedInputValid("42", "-")).toBe(false);
    expect(isSqlServerIdentityReseedInputValid(null, "")).toBe(true);
    expect(isSqlServerIdentityReseedInputValid(null, "0")).toBe(true);
  });

  it("translates SQL Server identity backend warnings into localized messages", () => {
    const tZh = makeTranslator(zhCN as unknown as Record<string, Record<string, string>>);
    const tEn = makeTranslator(en as unknown as Record<string, Record<string, string>>);

    expect(translateSqlServerIdentityWarning(tZh, "SQL Server tables can have only one identity column.")).toBe(zhCN.structureEditor.sqlServerIdentitySingleColumn);
    expect(translateSqlServerIdentityWarning(tEn, 'SQL Server identity column "id" increment cannot be 0.')).toBe('SQL Server identity column "id" increment cannot be 0.');
    expect(translateSqlServerIdentityWarning(tZh, 'SQL Server identity column "id" reseed value must be an integer.')).toBe("SQL Server标识列“id”的重置值必须为整数。");
    expect(translateSqlServerIdentityWarning(tZh, 'Changing SQL Server IDENTITY for existing column "id" is not supported from this editor.')).toBe("暂不支持在此编辑器中修改已有列“id”的SQL Server IDENTITY属性。");
    expect(translateSqlServerIdentityWarning(tEn, "Unrelated warning")).toBe("Unrelated warning");
  });
});

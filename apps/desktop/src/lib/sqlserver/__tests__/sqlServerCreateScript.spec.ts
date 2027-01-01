import { describe, expect, it } from "vitest";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript, redactSqlServerSecrets, sqlServerDynamicStatement, sqlServerSecretLiteral, sqlServerStringLiteral } from "../sqlServerCreateScript";

describe("SQL Server create scripts", () => {
  it("escapes quotes in literals and nested dynamic statements", () => {
    expect(sqlServerStringLiteral("O'Brien")).toBe("N'O''Brien'");
    expect(sqlServerDynamicStatement("CREATE SCHEMA [a'b];", "my]db")).toBe("EXEC [my]]db].sys.sp_executesql N'CREATE SCHEMA [a''b];';");
  });

  it("masks secrets only when asked", () => {
    expect(sqlServerSecretLiteral("p'w", true)).toBe("N'******'");
    expect(sqlServerSecretLiteral("p'w", false)).toBe("N'p''w'");
  });

  it("rolls back a multi-statement script as a whole", () => {
    const batch = buildSqlServerCreateBatch({ statements: ["A;", "B;"] });
    expect(batch).toMatch(/SET XACT_ABORT ON;[\s\S]*BEGIN TRANSACTION;\nA;\nB;\nCOMMIT TRANSACTION;[\s\S]*ROLLBACK TRANSACTION;[\s\S]*THROW;/);
  });

  it("restores XACT_ABORT after success and after failure", () => {
    const batch = buildSqlServerCreateBatch({ statements: ["A;", "B;"] });
    const restore = "IF @dbx_xact_abort = 0 SET XACT_ABORT OFF;";
    expect(batch.indexOf("@@OPTIONS & 16384")).toBeLessThan(batch.indexOf("SET XACT_ABORT ON;"));
    expect(batch).toContain(`${restore}\nTHROW;`);
    expect(batch.endsWith(restore)).toBe(true);
  });

  it("leaves single and non-transactional scripts unwrapped", () => {
    expect(buildSqlServerCreateBatch({ statements: ["A;"] })).toBe("A;");
    expect(buildSqlServerCreateBatch({ statements: ["A;", "B;"], transactional: false })).toBe("A;\nB;");
  });

  it("separates the readable script with GO", () => {
    expect(formatSqlServerCreateScript({ statements: ["A;", "B;"] })).toBe("A;\nGO\n\nB;\nGO\n");
  });

  it("removes raw and escaped secrets from errors", () => {
    expect(redactSqlServerSecrets("near 'p''w' and p'w", ["p'w", ""])).toBe("near '******' and ******");
  });

  it("removes a secret that starts with another one", () => {
    expect(redactSqlServerSecrets("near abcdef and abc", ["abc", "abcdef"])).toBe("near ****** and ******");
  });
});

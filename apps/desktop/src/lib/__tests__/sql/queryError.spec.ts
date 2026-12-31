import { describe, expect, it } from "vitest";
import { isConnectionTimeoutErrorMessage, isMysqlCollationError, isQueryTimeoutErrorMessage, oracleQueryErrorHint } from "@/lib/sql/queryError";

describe("isConnectionTimeoutErrorMessage", () => {
  it("detects connection creation and handshake timeouts", () => {
    expect(isConnectionTimeoutErrorMessage("PostgreSQL connection failed: Timeout occurred while creating a new object")).toBe(true);
    expect(isConnectionTimeoutErrorMessage("MySQL connection failed: TLS handshake timed out after 10 seconds")).toBe(true);
    expect(isConnectionTimeoutErrorMessage("The connection attempt timed out")).toBe(true);
  });

  it("detects structured connect-stage timeouts", () => {
    const timeoutError = {
      version: 1,
      code: "DBX-JDBC-2001",
      messageKey: "backendErrors.jdbc.operationTimedOut",
      messageParams: { stage: "connect" },
      source: "jdbcAgent",
      operationOutcome: "not_started" as const,
    } as const;

    expect(isConnectionTimeoutErrorMessage("Database operation timed out (stage: connect).", timeoutError)).toBe(true);
  });

  it("does not classify query, pool checkout, cancellation, or syntax errors as connection timeouts", () => {
    expect(isConnectionTimeoutErrorMessage("Query timed out after 30 seconds")).toBe(false);
    expect(isConnectionTimeoutErrorMessage("PostgreSQL connection pool checkout timed out (5s)")).toBe(false);
    expect(isConnectionTimeoutErrorMessage("Cancel request timed out after 10s.")).toBe(false);
    expect(isConnectionTimeoutErrorMessage('syntax error at or near "select"')).toBe(false);
    expect(
      isConnectionTimeoutErrorMessage("Database operation timed out (stage: execute).", {
        version: 1,
        code: "DBX-JDBC-2002",
        messageKey: "backendErrors.jdbc.operationTimedOut",
        messageParams: { stage: "execute" },
        source: "jdbcAgent",
        operationOutcome: "unknown",
      }),
    ).toBe(false);
  });
});

describe("isQueryTimeoutErrorMessage", () => {
  it("detects DBX query timeout messages", () => {
    expect(isQueryTimeoutErrorMessage("Query timed out after 30 seconds")).toBe(true);
    expect(isQueryTimeoutErrorMessage("查询超时 (60s)，请检查数据库连接是否正常")).toBe(true);
    expect(isQueryTimeoutErrorMessage("查詢逾時 (60s)，請檢查資料庫連線是否正常")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Agent RPC error (-1): dm.jdbc.driver.DMException: 请求执行超时")).toBe(true);
  });

  it("detects statement timeout messages", () => {
    expect(isQueryTimeoutErrorMessage("ERROR: canceling statement due to statement timeout")).toBe(true);
    expect(isQueryTimeoutErrorMessage("ERROR: cancelling statement due to statement timeout")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Statement timed out after 10 seconds")).toBe(true);
  });

  it("detects generic query execution timeout messages", () => {
    expect(isQueryTimeoutErrorMessage("SQL execution timed out after 30s")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Execution Timeout Expired. The timeout period elapsed prior to completion of the operation.")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Query exceeded maximum execution time")).toBe(true);
  });

  it("detects agent RPC client-side timeout", () => {
    expect(isQueryTimeoutErrorMessage("Agent RPC call timed out (30s)")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Agent RPC call timed out (120s)")).toBe(true);
    expect(isQueryTimeoutErrorMessage("Agent RPC error (-1): Agent RPC call timed out (120s)")).toBe(true);
  });

  it("classifies only execute and fetch Agent RPC stages as query timeouts", () => {
    for (const stage of ["execute", "fetch"]) {
      expect(isQueryTimeoutErrorMessage(`Agent RPC call timed out at ${stage}`)).toBe(true);
    }

    for (const stage of ["request", "checkout", "connect", "validate", "cancel", "close"]) {
      expect(isQueryTimeoutErrorMessage(`Agent RPC call timed out at ${stage}`)).toBe(false);
    }

    expect(isConnectionTimeoutErrorMessage("Agent RPC call timed out at connect")).toBe(true);
  });

  it("detects structured query operation timeouts before localized text matching", () => {
    const timeoutError = {
      version: 1,
      code: "DBX-JDBC-2002",
      messageKey: "backendErrors.jdbc.operationTimedOut",
      messageParams: { stage: "execute" },
      source: "jdbcAgent",
      operationOutcome: "unknown" as const,
    } as const;

    expect(isQueryTimeoutErrorMessage("数据库操作超时（阶段：execute）。", timeoutError)).toBe(true);
    expect(isQueryTimeoutErrorMessage("Database operation timed out (stage: fetch).", { ...timeoutError, messageParams: { stage: "fetch" } })).toBe(true);
  });

  it("does not offer query timeout settings for structured infrastructure timeouts", () => {
    const timeoutError = {
      version: 1,
      code: "DBX-JDBC-2001",
      messageKey: "backendErrors.jdbc.operationTimedOut",
      messageParams: { stage: "connect" },
      source: "jdbcAgent",
      operationOutcome: "not_started" as const,
    } as const;

    expect(isQueryTimeoutErrorMessage("Database operation timed out (stage: connect).", timeoutError)).toBe(false);
  });

  it("does not classify unrelated errors as query timeouts", () => {
    expect(isQueryTimeoutErrorMessage('syntax error at or near "select"')).toBe(false);
    expect(isQueryTimeoutErrorMessage("Connection timed out while loading databases")).toBe(false);
    expect(isQueryTimeoutErrorMessage("PostgreSQL connection pool checkout timed out (5s)")).toBe(false);
    expect(isQueryTimeoutErrorMessage("Cancel request timed out after 10s.")).toBe(false);
    expect(isQueryTimeoutErrorMessage("HTTP tunnel script read timed out")).toBe(false);
    expect(isQueryTimeoutErrorMessage('invalid value for parameter "statement_timeout"')).toBe(false);
    // Agent RPC errors that are not timeouts must not trigger the action.
    expect(isQueryTimeoutErrorMessage('Agent RPC error (-1): syntax error at or near "select"')).toBe(false);
  });
});

describe("isMysqlCollationError", () => {
  it.each([1267, 1270, 1271])("matches native MySQL error %i even with a localized message", (code) => {
    expect(isMysqlCollationError("Server error: `ERROR " + code + " (HY000): 排序规则冲突' SQL text omitted")).toBe(true);
  });

  it("recognizes the native detail behind a translated DBX error", () => {
    expect(
      isMysqlCollationError("SQL failed", {
        version: 1,
        code: "DBX-JDBC-4001",
        messageKey: "backendErrors.jdbc.sqlFailed",
        messageParams: { stage: "execute" },
        source: "jdbcAgent",
        operationOutcome: "unknown",
        detail: "ERROR 1271 (HY000): Illegal mix of collations for operation 'UNION'",
      }),
    ).toBe(true);
  });

  it.each(["ERROR 12710: other", "ERROR 1064 (42000): near '1271'", "at line 1267: invalid input", "ERROR 1271 (42000): other"])("ignores unrelated messages: %s", (message) => {
    expect(isMysqlCollationError(message)).toBe(false);
  });
});

describe("oracleQueryErrorHint", () => {
  it("explains the first Oracle error without altering the server text", () => {
    const error = "ORA-00955: name is already used by an existing object\nError at position: 22";
    expect(oracleQueryErrorHint(error)).toEqual({ title: "ORA-00955", messageKey: "editor.oracleNameInUse" });
    expect(oracleQueryErrorHint("Agent RPC error (-1): java.sql.SQLSyntaxErrorException: ORA-00942: table or view does not exist")?.messageKey).toBe("editor.oracleMissingTable");
    expect(oracleQueryErrorHint("ORA-00904: invalid identifier\nORA-06512: at line 10")?.messageKey).toBe("editor.oracleInvalidIdentifier");
    expect(oracleQueryErrorHint("ORA-00001: unique constraint violated")?.messageKey).toBe("editor.oracleDuplicateKey");
  });
});

it.each(["ORA-009550: other", "ORA-06512: at line 1\nORA-00955: other", "ORA-20001: ORA-00942: nested", "SELECT 'ORA-00955: example'", "Error in identifier ORA-00904: text", " ".repeat(256) + "ORA-00001: ignored"])("ignores unrelated or nested Oracle errors: %s", (message) => {
  expect(oracleQueryErrorHint(message)).toBeUndefined();
});

it("keeps Oracle hints for old results when the locale changes without parsing arbitrary summaries", () => {
  const summaries = ["Database agent returned an unclassified error.", "数据库 Agent 返回了未分类错误。", "数据库返回了 SQL 错误（阶段：execute）。"];
  for (const summary of summaries) {
    expect(oracleQueryErrorHint(summary + "\n\nORA-00955: name is already used", summaries)?.title).toBe("ORA-00955");
  }
  expect(oracleQueryErrorHint("ORA-20001: other\n\nORA-00955: nested", summaries)).toBeUndefined();
  expect(oracleQueryErrorHint("SQL text\n\nORA-00955: sample", summaries)).toBeUndefined();
});

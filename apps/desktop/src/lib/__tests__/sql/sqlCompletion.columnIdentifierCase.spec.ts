import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";

describe("SQL completion column identifierCase (#17301)", () => {
  it("applies identifierCase=lower to alias-qualified column completions and star expansion on Oracle/Dameng", () => {
    const sql = "select u. from USERS u";
    const cursor = "select u.".length;
    const items = buildSqlCompletionItems(sql, cursor, {
      databaseType: "oracle",
      tables: [{ name: "USERS", schema: "APP", type: "table" }],
      columnsByTable: new Map([
        [
          "USERS",
          [
            { name: "USER_ID", table: "USERS", schema: "APP", dataType: "NUMBER" },
            { name: "USER_NAME", table: "USERS", schema: "APP", dataType: "VARCHAR2" },
            { name: "MixedCol", table: "USERS", schema: "APP", dataType: "VARCHAR2" },
          ],
        ],
      ]),
      keywordCase: "lower",
      functionCase: "lower",
      identifierCase: "lower",
    });

    const columns = items.filter((item) => item.type === "column");
    expect(columns.find((item) => item.label === "user_id")?.apply).toBe("user_id");
    expect(columns.find((item) => item.label === "user_name")?.apply).toBe("user_name");
    // Mixed-case Oracle columns require quoting and must keep their exact stored spelling.
    expect(columns.find((item) => item.label === "MixedCol")?.apply).toBe('"MixedCol"');

    const star = items.find((item) => item.label === "u.*");
    expect(star?.apply).toBe('user_id, u.user_name, u."MixedCol"');
  });

  it("applies identifierCase=lower to unqualified and INSERT column completions on Oracle", () => {
    const insertSql = "insert into USERS (";
    const insertItems = buildSqlCompletionItems(insertSql, insertSql.length, {
      databaseType: "oracle",
      tables: [{ name: "USERS", schema: "APP", type: "table" }],
      columnsByTable: new Map([
        [
          "USERS",
          [
            { name: "USER_ID", table: "USERS", schema: "APP", dataType: "NUMBER" },
            { name: "STATUS", table: "USERS", schema: "APP", dataType: "VARCHAR2" },
          ],
        ],
      ]),
      keywordCase: "lower",
      identifierCase: "lower",
    });

    expect(insertItems.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");
    expect(insertItems.find((item) => item.label === "USERS.*")?.apply).toBe("user_id, status) values (${1:value}, ${2:value})");
  });

  it("applies identifierCase=upper to alias-qualified columns on PostgreSQL", () => {
    const sql = "SELECT u. FROM users u";
    const cursor = "SELECT u.".length;
    const items = buildSqlCompletionItems(sql, cursor, {
      databaseType: "postgres",
      dialect: "postgres",
      tables: [{ name: "users", schema: "public", type: "table" }],
      columnsByTable: new Map([
        [
          "users",
          [
            { name: "user_id", table: "users", schema: "public", dataType: "bigint" },
            { name: "created_at", table: "users", schema: "public", dataType: "timestamptz" },
          ],
        ],
      ]),
      identifierCase: "upper",
    });

    const columns = items.filter((item) => item.type === "column");
    expect(columns.find((item) => item.label === "USER_ID")?.apply).toBe("USER_ID");
    expect(columns.find((item) => item.label === "CREATED_AT")?.apply).toBe("CREATED_AT");
  });

  it("preserves exact column casing on MySQL (non-folding dialect)", () => {
    const sql = "select u. from users u";
    const cursor = "select u.".length;
    const items = buildSqlCompletionItems(sql, cursor, {
      databaseType: "mysql",
      dialect: "mysql",
      tables: [{ name: "users", type: "table" }],
      columnsByTable: new Map([["users", [{ name: "USER_ID", table: "users", dataType: "bigint" }]]]),
      identifierCase: "lower",
    });

    const col = items.find((item) => item.type === "column");
    expect(col?.label).toBe("USER_ID");
    expect(col?.apply).toBe("USER_ID");
  });
});

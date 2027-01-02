import { describe, expect, it } from "vitest";
import { buildSelectStarExpansion, buildSqlCompletionItems, buildSqlCompletionItemsFromContext, type SqlCompletionProviderInput } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";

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

  const oracleColumns = new Map([
    [
      "USERS",
      [
        { name: "ID", table: "USERS" },
        { name: "TENANT_ID", table: "USERS" },
        { name: "MixedCol", table: "USERS" },
      ],
    ],
    [
      "ORDERS",
      [
        { name: "USER_ID", table: "ORDERS" },
        { name: "TENANT_ID", table: "ORDERS" },
      ],
    ],
  ]);
  const oracleOptions = {
    databaseType: "oracle",
    identifierCase: "lower",
    columnsByTable: oracleColumns,
    tables: [
      { name: "USERS", type: "table" },
      { name: "ORDERS", type: "table" },
    ],
  } satisfies SqlCompletionProviderInput;

  it.each([
    ["select u.* from USERS u", 'id, u.tenant_id, u."MixedCol"'],
    ['select "User".* from USERS "User"', 'id, "User".tenant_id, "User"."MixedCol"'],
    ["select * from USERS u", 'id, tenant_id, "MixedCol"'],
    ["select * from USERS u join ORDERS o on u.ID = o.USER_ID", 'u.id, u.tenant_id, u."MixedCol", o.user_id, o.tenant_id'],
  ])("applies identifier case in both star expansion entry points for %s", (sql, expected) => {
    const cursor = sql.indexOf("*") + 1;
    const { completionContext: context } = analyzeSqlCompletion({ sql, cursor, databaseType: "oracle", semanticCompletionEnabled: true });
    const items = buildSqlCompletionItemsFromContext(context, oracleOptions);
    expect(items.find((item) => item.label === "* → columns")?.apply).toBe(expected);

    expect(buildSelectStarExpansion(context, oracleColumns, undefined, context.starQualifierSql, "oracle", { identifierCase: "lower" })).toBe(expected);
  });

  it("applies identifier case to non-aggregated GROUP BY columns", () => {
    const sql = "select u.ID, u.TENANT_ID, count(*) from USERS u group by ";
    const { completionContext } = analyzeSqlCompletion({ sql, cursor: sql.length, databaseType: "oracle", semanticCompletionEnabled: true });
    const items = buildSqlCompletionItemsFromContext(completionContext, { ...oracleOptions, autoAliasTables: true });
    expect(items.filter((item) => item.detail?.startsWith("non-aggregated column")).map((item) => item.apply)).toContain("u.tenant_id");
  });

  it("applies identifier case to catalog, inferred, and composite JOIN predicates", () => {
    const sql = "select * from USERS u join ORDERS o on ";
    const heuristicItems = buildSqlCompletionItems(sql, sql.length, oracleOptions).filter((item) => item.type === "snippet");
    expect(heuristicItems).toEqual(expect.arrayContaining([expect.objectContaining({ apply: "u.id = o.user_id", detail: "JOIN condition" }), expect.objectContaining({ apply: "u.tenant_id = o.tenant_id AND u.id = o.user_id", detail: "Likely composite JOIN condition" })]));
    const catalogItems = buildSqlCompletionItems(sql, sql.length, {
      ...oracleOptions,
      foreignKeysByTable: new Map([["ORDERS", [{ name: "FK_ORDERS_USERS", column: "USER_ID", ref_table: "USERS", ref_column: "ID" }]]]),
    });
    expect(catalogItems).toContainEqual(expect.objectContaining({ apply: "o.user_id = u.id", detail: "JOIN condition from foreign key" }));
  });
});

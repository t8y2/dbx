import { describe, expect, it } from "vitest";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";
import { buildSelectStarExpansion, buildSqlCompletionItems, buildSqlCompletionItemsFromContext, type SqlCompletionColumn, type SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { DatabaseType } from "@/types/database";

const userDetailColumns: SqlCompletionColumn[] = [
  { name: "id", table: "user_detail", dataType: "bigint" },
  { name: "user_id", table: "user_detail", dataType: "bigint" },
  { name: "user_name", table: "user_detail", dataType: "varchar(64)" },
  { name: "created_at", table: "user_detail", dataType: "datetime" },
];

const ordersColumns: SqlCompletionColumn[] = [
  { name: "id", table: "orders", dataType: "bigint" },
  { name: "order_no", table: "orders", dataType: "varchar(64)" },
  { name: "amount", table: "orders", dataType: "decimal" },
];

const tables: SqlCompletionTable[] = [
  { name: "user_detail", type: "table" },
  { name: "orders", type: "table" },
];

function createColumnsMap(includeOrders = false) {
  const map = new Map<string, SqlCompletionColumn[]>([["user_detail", userDetailColumns]]);
  if (includeOrders) map.set("orders", ordersColumns);
  return map;
}

function completeAtMarker(
  markedSql: string,
  options: {
    autoAliasTables?: boolean;
    qualifyColumnCompletions?: boolean;
    databaseType?: DatabaseType;
    dialect?: "mysql" | "postgres" | "sqlite" | "sqlserver" | "oracle" | "doris" | "clickhouse";
    includeOrders?: boolean;
    semantic?: boolean;
  } = {},
) {
  const cursor = markedSql.indexOf("|");
  expect(cursor).toBeGreaterThanOrEqual(0);
  const sql = markedSql.slice(0, cursor) + markedSql.slice(cursor + 1);
  const columnsByTable = createColumnsMap(options.includeOrders);

  if (options.semantic === false) {
    const items = buildSqlCompletionItems(sql, cursor, {
      tables,
      columnsByTable,
      autoAliasTables: options.autoAliasTables ?? true,
      qualifyColumnCompletions: options.qualifyColumnCompletions ?? true,
      databaseType: options.databaseType,
      dialect: options.dialect,
    });
    return { items, analysis: null, sql, cursor, columnsByTable };
  }

  const analysis = analyzeSqlCompletion({
    sql,
    cursor,
    semanticCompletionEnabled: true,
    databaseType: options.databaseType,
    dialect: options.dialect,
  });
  const items = buildSqlCompletionItemsFromContext(analysis.completionContext, {
    tables,
    columnsByTable,
    autoAliasTables: options.autoAliasTables ?? true,
    qualifyColumnCompletions: options.qualifyColumnCompletions ?? true,
    databaseType: options.databaseType,
    dialect: options.dialect,
  });
  return { items, analysis, sql, cursor, columnsByTable };
}

describe("SQL completion auto-alias column prefixes (#16222)", () => {
  it.each([
    ["SELECT first column", "SELECT u|\nFROM user_detail t\nWHERE user_id = 610106680;", "t.user_id", "user_id"],
    ["SELECT subsequent column", "SELECT t.id, u|\nFROM user_detail t\nWHERE user_id = 610106680;", "t.user_id", "user_id"],
    ["SELECT inside function", "SELECT COALESCE(u|, '')\nFROM user_detail t;", "t.user_id", "user_id"],
    ["WHERE clause", "SELECT id, user_id, user_name, created_at\nFROM user_detail t\nWHERE u|", "t.user_id", "user_id"],
    ["WHERE AND continuation", "SELECT t.id\nFROM user_detail t\nWHERE t.id = 1 AND c|", "t.created_at", "created_at"],
    ["ORDER BY clause", "SELECT id, user_id, user_name, created_at\nFROM user_detail t\nWHERE user_id = 610106680\nORDER BY c|", "t.created_at", "created_at"],
    ["HAVING clause", "SELECT t.user_id, COUNT(*)\nFROM user_detail t\nGROUP BY t.user_id\nHAVING u|", "t.user_id", "user_id"],
    ["explicit AS alias", "SELECT * FROM user_detail AS t WHERE u|", "t.user_id", "user_id"],
  ])("prepends the single-table alias prefix in %s", (_label, markedSql, expectedLabel, expectedFilterText) => {
    for (const semantic of [true, false]) {
      const { items } = completeAtMarker(markedSql, { semantic });
      const column = items.find((item) => item.type === "column" && item.label === expectedLabel);
      expect(column, `semantic=${semantic}`).toMatchObject({
        label: expectedLabel,
        filterText: expectedFilterText,
        apply: expectedLabel,
      });
    }
  });

  it("prefixes non-aggregated GROUP BY column suggestions without emitting bare duplicates", () => {
    const emptyGroupBy = completeAtMarker("SELECT t.user_id, t.user_name, COUNT(*)\nFROM user_detail t\nGROUP BY |");
    const emptyColumns = emptyGroupBy.items.filter((item) => item.type === "column");
    expect(emptyColumns[0]).toMatchObject({ label: "t.user_id", filterText: "user_id", apply: "t.user_id" });
    expect(emptyColumns[1]).toMatchObject({ label: "t.user_name", filterText: "user_name", apply: "t.user_name" });
    expect(emptyColumns.some((item) => item.label === "user_id" || item.label === "user_name")).toBe(false);

    const prefixedGroupBy = completeAtMarker("SELECT t.user_id, COUNT(*)\nFROM user_detail t\nGROUP BY u|");
    const prefixedColumns = prefixedGroupBy.items.filter((item) => item.type === "column");
    expect(prefixedColumns.find((item) => item.label === "t.user_id")).toMatchObject({
      label: "t.user_id",
      filterText: "user_id",
      apply: "t.user_id",
    });
    expect(prefixedColumns.some((item) => item.label === "user_id")).toBe(false);

    const allAliasesGroupBy = completeAtMarker("SELECT t.user_id AS user_id, t.user_name AS user_name, COUNT(*)\nFROM user_detail t\nGROUP BY |");
    const allAliasesSnippet = allAliasesGroupBy.items.find((item) => item.dedupeKey === "group-by-all-select-aliases");
    expect(allAliasesSnippet?.apply).toBe("t.user_id, t.user_name");
  });

  it("prefixes multi-table GROUP BY non-aggregated columns including ambiguous names", () => {
    const { items } = completeAtMarker("SELECT t.id, t.user_id, o.order_no, COUNT(*)\nFROM user_detail t\nJOIN orders o ON t.id = o.id\nGROUP BY |", { includeOrders: true });
    const columns = items.filter((item) => item.type === "column");
    expect(columns.map((item) => item.apply)).toEqual(expect.arrayContaining(["t.id", "o.id", "t.user_id", "o.order_no"]));
    expect(columns.some((item) => item.apply === "id" || item.apply === "user_id" || item.apply === "order_no")).toBe(false);
  });

  it.each([
    ["postgres", "postgres", '"T"', '"T".user_id'],
    ["mysql", "mysql", "`t`", "`t`.user_id"],
    ["sqlserver", "sqlserver", "[t]", "[t].user_id"],
  ] as const)("preserves quoted table aliases (%s %s) even after typing a column prefix", (databaseType, dialect, rawAlias, expected) => {
    for (const markedSql of [`SELECT u| FROM user_detail ${rawAlias}`, `SELECT * FROM user_detail ${rawAlias} WHERE u|`, `SELECT * FROM user_detail ${rawAlias} ORDER BY u|`]) {
      const { items } = completeAtMarker(markedSql, { databaseType, dialect });
      expect(
        items.find((item) => item.type === "column" && item.label === expected),
        markedSql,
      ).toMatchObject({
        label: expected,
        filterText: "user_id",
        apply: expected,
      });
    }

    const explicitQualifier = completeAtMarker(`SELECT * FROM user_detail ${rawAlias} WHERE ${rawAlias}.u|`, { databaseType, dialect });
    expect(explicitQualifier.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");
  });

  it("preserves quoted aliases on derived tables", () => {
    const { items } = completeAtMarker('SELECT * FROM (SELECT id, user_id FROM user_detail) "T" WHERE u|', {
      databaseType: "postgres",
      dialect: "postgres",
    });
    expect(items.find((item) => item.type === "column" && item.label === '"T".user_id')).toMatchObject({
      label: '"T".user_id',
      filterText: "user_id",
      apply: '"T".user_id',
    });
  });

  it.each([
    ["parenthesized SELECT", "(SELECT u| FROM user_detail t)"],
    ["INSERT INTO ... SELECT", "INSERT INTO orders (id) SELECT u| FROM user_detail t"],
    ["CREATE VIEW AS SELECT", "CREATE VIEW v_users AS SELECT * FROM user_detail t WHERE u|"],
    ["EXPLAIN SELECT", "EXPLAIN SELECT * FROM user_detail t WHERE u|"],
    ["SELECT with trailing FOR UPDATE", "SELECT * FROM user_detail t WHERE u| FOR UPDATE"],
    ["CTE body", "WITH active AS (SELECT * FROM user_detail t WHERE u|) SELECT * FROM active"],
    ["UNION branch", "SELECT o.id FROM orders o UNION ALL SELECT u| FROM user_detail t"],
  ])("qualifies single-table aliased columns inside embedded SELECT contexts (%s)", (_label, markedSql) => {
    const { items } = completeAtMarker(markedSql, { includeOrders: true });
    expect(items.find((item) => item.type === "column" && item.label === "t.user_id")).toMatchObject({
      label: "t.user_id",
      filterText: "user_id",
      apply: "t.user_id",
    });
  });

  it("resolves comma-separated FROM tables with aliases when typing a column prefix", () => {
    const secondTable = completeAtMarker("SELECT * FROM user_detail t, orders o WHERE o|", { includeOrders: true });
    expect(secondTable.items.find((item) => item.type === "column" && item.label === "o.order_no")).toMatchObject({
      label: "o.order_no",
      filterText: "order_no",
      apply: "o.order_no",
    });

    const firstTable = completeAtMarker("SELECT u| FROM user_detail t, orders o WHERE t.id = o.id", { includeOrders: true });
    expect(firstTable.items.find((item) => item.type === "column" && item.label === "t.user_id")).toMatchObject({
      label: "t.user_id",
      filterText: "user_id",
      apply: "t.user_id",
    });
  });

  it("keeps ambiguous columns qualified and unambiguous columns bare in multi-table queries when qualifyColumnCompletions is disabled", () => {
    const { items } = completeAtMarker("SELECT * FROM user_detail t JOIN orders o ON t.id = o.id WHERE |", {
      includeOrders: true,
      autoAliasTables: true,
      qualifyColumnCompletions: false,
    });
    const columns = items.filter((item) => item.type === "column");
    expect(columns.map((item) => item.apply)).toEqual(expect.arrayContaining(["t.id", "o.id", "user_id", "order_no"]));
    expect(columns.some((item) => item.apply === "t.user_id" || item.apply === "o.order_no")).toBe(false);
  });

  it("prefixes single-table aliased SELECT * expansions when autoAliasTables is enabled", () => {
    const { items, analysis, columnsByTable } = completeAtMarker("SELECT *| FROM user_detail t", { includeOrders: true });
    const starItem = items.find((item) => item.type === "snippet" && item.label === "* → columns");
    expect(starItem?.apply).toBe("t.id, t.user_id, t.user_name, t.created_at");
    expect(starItem?.detail).toContain("4 columns");

    expect(
      buildSelectStarExpansion(analysis!.completionContext, columnsByTable, undefined, analysis!.completionContext.qualifier, undefined, {
        autoAliasTables: true,
        qualifyColumnCompletions: true,
      }),
    ).toBe("t.id, t.user_id, t.user_name, t.created_at");

    expect(
      buildSelectStarExpansion(analysis!.completionContext, columnsByTable, undefined, analysis!.completionContext.qualifier, undefined, {
        autoAliasTables: false,
        qualifyColumnCompletions: true,
      }),
    ).toBe("id, user_id, user_name, created_at");

    expect(
      buildSelectStarExpansion(analysis!.completionContext, columnsByTable, undefined, analysis!.completionContext.qualifier, undefined, {
        autoAliasTables: true,
        qualifyColumnCompletions: false,
      }),
    ).toBe("id, user_id, user_name, created_at");

    const quotedStar = completeAtMarker('SELECT *| FROM user_detail "T"', { databaseType: "postgres", dialect: "postgres" });
    expect(quotedStar.items.find((item) => item.type === "snippet" && item.label === "* → columns")?.apply).toBe('"T".id, "T".user_id, "T".user_name, "T".created_at');

    const explicitQualifierStar = completeAtMarker("SELECT t.*| FROM user_detail t");
    expect(explicitQualifierStar.items.find((item) => item.type === "snippet" && item.label === "* → columns")?.apply).toBe("id, t.user_id, t.user_name, t.created_at");

    const unaliasedStar = completeAtMarker("SELECT *| FROM user_detail");
    expect(unaliasedStar.items.find((item) => item.type === "snippet" && item.label === "* → columns")?.apply).toBe("id, user_id, user_name, created_at");
  });

  it("respects disabled toggles, explicit qualifiers, unaliased tables, DML boundaries, and suppressed literals", () => {
    const autoAliasOff = completeAtMarker("SELECT t.user_id, COUNT(*) FROM user_detail t GROUP BY |", {
      autoAliasTables: false,
      qualifyColumnCompletions: true,
    });
    expect(autoAliasOff.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");
    expect(autoAliasOff.items.some((item) => item.type === "column" && item.label === "t.user_id")).toBe(false);

    const qualifyOff = completeAtMarker("SELECT * FROM user_detail t ORDER BY c|", {
      autoAliasTables: true,
      qualifyColumnCompletions: false,
    });
    expect(qualifyOff.items.find((item) => item.type === "column" && item.label === "created_at")?.apply).toBe("created_at");

    const explicitPrefix = completeAtMarker("SELECT t.u| FROM user_detail t");
    expect(explicitPrefix.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const unaliased = completeAtMarker("SELECT * FROM user_detail WHERE u|");
    expect(unaliased.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const updateSet = completeAtMarker("UPDATE user_detail t SET u|", { databaseType: "postgres", dialect: "postgres" });
    expect(updateSet.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const updateAfterSubquery = completeAtMarker("UPDATE user_detail t SET user_name = (SELECT 'a') WHERE u|");
    expect(updateAfterSubquery.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const deleteWhere = completeAtMarker("DELETE FROM user_detail t WHERE u|");
    expect(deleteWhere.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const cteDelete = completeAtMarker("WITH cte AS (SELECT id FROM orders) DELETE FROM user_detail t WHERE u|", { includeOrders: true });
    expect(cteDelete.analysis?.completionContext.inSelectQuery).toBe(false);

    const insertColumns = completeAtMarker("INSERT INTO user_detail (u|)");
    expect(insertColumns.items.find((item) => item.type === "column" && item.label === "user_id")?.apply).toBe("user_id");

    const insideString = completeAtMarker("SELECT * FROM user_detail t WHERE t.user_name = 'u|'");
    expect(insideString.analysis?.suppressed).toBe(true);

    const insideComment = completeAtMarker("SELECT * FROM user_detail t -- u|");
    expect(insideComment.analysis?.suppressed).toBe(true);
  });
});

describe("SQL completion auto-alias in SHOW statements (#18128)", () => {
  const applied = (markedSql: string, semantic: boolean) => completeAtMarker(markedSql, { semantic, databaseType: "mysql", dialect: "mysql" }).items.find((item) => item.type === "table" && item.label === "user_detail")?.apply;

  it.each(["SHOW COLUMNS FROM user|", "SHOW FULL COLUMNS FROM |", "SHOW FIELDS FROM user|", "show index from user|", "/* schema */ SHOW KEYS FROM user|", "SELECT 1;\nSHOW COLUMNS FROM user|", "CREATE PROCEDURE p()\nBEGIN\n  SHOW COLUMNS FROM user|"])(
    "inserts the bare table name in %s",
    (markedSql) => {
      for (const semantic of [true, false]) expect(applied(markedSql, semantic), `semantic=${semantic}`).toBe("user_detail");
    },
  );

  it.each(["SELECT * FROM user|", "SHOW COLUMNS FROM orders WHERE Field IN (SELECT user_name FROM user|", "CREATE PROCEDURE p()\nBEGIN\n  SELECT * FROM user|"])("still adds an alias in %s", (markedSql) => {
    for (const semantic of [true, false]) expect(applied(markedSql, semantic), `semantic=${semantic}`).toMatch(/^user_detail \w+$/);
  });
});

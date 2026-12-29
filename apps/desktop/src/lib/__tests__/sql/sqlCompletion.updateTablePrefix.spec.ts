import { describe, expect, it } from "vitest";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";
import { buildSqlCompletionItems, buildSqlCompletionItemsFromContext, type SqlCompletionColumn, type SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { DatabaseType } from "@/types/database";

const ordersColumns: SqlCompletionColumn[] = [
  { name: "id", table: "orders", dataType: "bigint" },
  { name: "user_id", table: "orders", dataType: "bigint" },
  { name: "status", table: "orders", dataType: "varchar(32)" },
  { name: "amount", table: "orders", dataType: "decimal(10,2)" },
];

const usersColumns: SqlCompletionColumn[] = [
  { name: "id", table: "users", dataType: "bigint" },
  { name: "name", table: "users", dataType: "varchar(64)" },
  { name: "status", table: "users", dataType: "varchar(32)" },
  { name: "email", table: "users", dataType: "varchar(128)" },
];

const paymentsColumns: SqlCompletionColumn[] = [
  { name: "id", table: "payments", dataType: "bigint" },
  { name: "order_id", table: "payments", dataType: "bigint" },
  { name: "paid_at", table: "payments", dataType: "datetime" },
];

const tables: SqlCompletionTable[] = [
  { name: "orders", type: "table" },
  { name: "users", type: "table" },
  { name: "payments", type: "table" },
];

const columnsByTable = new Map<string, SqlCompletionColumn[]>([
  ["orders", ordersColumns],
  ["users", usersColumns],
  ["payments", paymentsColumns],
]);

function completeAtMarker(
  markedSql: string,
  options: {
    databaseType?: DatabaseType;
    dialect?: "mysql" | "postgres" | "sqlserver";
    autoAliasTables?: boolean;
    qualifyColumnCompletions?: boolean;
    semantic?: boolean;
    customColumnsByTable?: Map<string, SqlCompletionColumn[]>;
  } = {},
) {
  const cursor = markedSql.indexOf("|");
  expect(cursor).toBeGreaterThanOrEqual(0);
  const sql = markedSql.slice(0, cursor) + markedSql.slice(cursor + 1);
  const activeColumns = options.customColumnsByTable ?? columnsByTable;

  if (options.semantic === false) {
    const items = buildSqlCompletionItems(sql, cursor, {
      tables,
      columnsByTable: activeColumns,
      autoAliasTables: options.autoAliasTables ?? true,
      qualifyColumnCompletions: options.qualifyColumnCompletions ?? true,
      databaseType: options.databaseType,
      dialect: options.dialect,
    });
    return { items, context: null };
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
    columnsByTable: activeColumns,
    autoAliasTables: options.autoAliasTables ?? true,
    qualifyColumnCompletions: options.qualifyColumnCompletions ?? true,
    databaseType: options.databaseType,
    dialect: options.dialect,
  });
  return { items, context: analysis.completionContext };
}

describe("SQL completion UPDATE multi-table prefix handling (#16787)", () => {
  it.each([
    ["INNER JOIN ON", "UPDATE orders o INNER JOIN users u ON o.user_id = |", "u.id", "id"],
    ["LEFT JOIN SET LHS", "UPDATE orders o LEFT JOIN users u ON o.user_id = u.id SET a|", "o.amount", "amount"],
    ["JOIN SET RHS", "UPDATE orders o INNER JOIN users u ON o.user_id = u.id SET o.status = e|", "u.email", "email"],
    ["JOIN SET 2nd LHS", "UPDATE orders o INNER JOIN users u ON o.user_id = u.id SET o.status = u.status, a|", "o.amount", "amount"],
    ["JOIN WHERE", "UPDATE orders o INNER JOIN users u ON o.user_id = u.id SET o.status = 'paid' WHERE e|", "u.email", "email"],
    ["STRAIGHT_JOIN SET", "UPDATE orders o STRAIGHT_JOIN users u ON o.user_id = u.id SET a|", "o.amount", "amount"],
    ["comma UPDATE SET LHS", "UPDATE orders o, users u SET a|", "o.amount", "amount"],
    ["comma UPDATE SET RHS empty", "UPDATE orders o, users u SET o.status = |", "u.email", "email"],
    ["comma UPDATE SET RHS prefix", "UPDATE orders o, users u SET o.status = e|", "u.email", "email"],
    ["comma UPDATE SET 2nd LHS", "UPDATE orders o, users u SET o.status = u.status, a|", "o.amount", "amount"],
    ["comma UPDATE WHERE empty", "UPDATE orders o, users u SET o.status = u.status WHERE |", "u.email", "email"],
    ["comma UPDATE WHERE prefix", "UPDATE orders o, users u SET o.status = u.status WHERE e|", "u.email", "email"],
    ["comma UPDATE WHERE RHS", "UPDATE orders o, users u SET o.status = u.status WHERE o.user_id = |", "u.id", "id"],
    ["3-table comma UPDATE SET", "UPDATE orders o, users u, payments p SET p|", "p.paid_at", "paid_at"],
    ["comma then JOIN UPDATE SET", "UPDATE orders o, users u JOIN payments p ON p.order_id = o.id SET e|", "u.email", "email"],
    ["JOIN then comma UPDATE SET", "UPDATE orders o JOIN users u ON o.user_id = u.id, payments p SET p|", "p.paid_at", "paid_at"],
    ["JOIN with function comma in ON then comma table", "UPDATE orders o JOIN users u ON COALESCE(o.user_id, 0) = u.id, payments p SET p|", "p.paid_at", "paid_at"],
    ["unaliased JOIN UPDATE SET", "UPDATE orders INNER JOIN users ON orders.user_id = users.id SET a|", "orders.amount", "amount"],
    ["unaliased comma UPDATE SET", "UPDATE orders, users SET a|", "orders.amount", "amount"],
    ["unaliased comma UPDATE WHERE", "UPDATE orders, users SET orders.status = users.status WHERE e|", "users.email", "email"],
    ["quoted aliases JOIN UPDATE SET", "UPDATE orders `o` JOIN users `u` ON `o`.user_id = `u`.id SET a|", "`o`.amount", "amount"],
    ["LOW_PRIORITY IGNORE JOIN UPDATE SET", "UPDATE LOW_PRIORITY IGNORE orders o JOIN users u ON o.user_id = u.id SET a|", "o.amount", "amount"],
    ["IGNORE comma UPDATE SET", "UPDATE IGNORE orders o, users u SET e|", "u.email", "email"],
    ["LOW_PRIORITY comma UPDATE WHERE", "UPDATE LOW_PRIORITY orders o, users u SET o.status = u.status WHERE e|", "u.email", "email"],
  ])("qualifies MySQL multi-table UPDATE columns in %s", (_label, markedSql, expectedLabel, expectedFilterText) => {
    for (const semantic of [true, false]) {
      const { items } = completeAtMarker(markedSql, { databaseType: "mysql", dialect: "mysql", semantic });
      const column = items.find((item) => item.type === "column" && item.label === expectedLabel);
      expect(column, `semantic=${semantic}`).toMatchObject({
        label: expectedLabel,
        filterText: expectedFilterText,
        apply: expectedLabel,
      });
    }
  });

  it("handles unfinished comma after JOIN in UPDATE without stalling and suggests tables", () => {
    for (const semantic of [true, false]) {
      const { items } = completeAtMarker("UPDATE orders o JOIN users u ON o.user_id = u.id, |", {
        databaseType: "mysql",
        dialect: "mysql",
        semantic,
      });
      expect(
        items.some((item) => item.type === "table" && item.label === "payments"),
        `semantic=${semantic}`,
      ).toBe(true);
    }
  });

  it("auto-aliases subsequent comma-joined tables in MySQL multi-table UPDATE while keeping the first target bare", () => {
    for (const semantic of [true, false]) {
      const firstTarget = completeAtMarker("UPDATE ord|", { databaseType: "mysql", dialect: "mysql", semantic });
      expect(firstTarget.items.find((item) => item.type === "table" && item.label === "orders")?.apply, `semantic=${semantic}`).toBe("orders");

      const secondCommaTable = completeAtMarker("UPDATE orders o, us|", { databaseType: "mysql", dialect: "mysql", semantic });
      expect(secondCommaTable.items.find((item) => item.type === "table" && item.label === "users")?.apply, `semantic=${semantic}`).toBe("users us");
    }
  });

  it("keeps ambiguous columns qualified and unambiguous columns bare when qualifyColumnCompletions is disabled", () => {
    for (const markedSql of ["UPDATE orders o JOIN users u ON o.user_id = u.id SET |", "UPDATE orders o, users u SET |"]) {
      for (const semantic of [true, false]) {
        const { items } = completeAtMarker(markedSql, {
          databaseType: "mysql",
          dialect: "mysql",
          qualifyColumnCompletions: false,
          semantic,
        });
        const columns = items.filter((item) => item.type === "column").map((item) => item.apply);
        expect(columns, `${markedSql} semantic=${semantic}`).toEqual(expect.arrayContaining(["o.id", "u.id", "o.status", "u.status", "user_id", "amount", "name", "email"]));
        expect(columns, `${markedSql} semantic=${semantic}`).not.toContain("o.amount");
        expect(columns, `${markedSql} semantic=${semantic}`).not.toContain("u.email");
      }
    }
  });

  it("does not add prefixes in single-table UPDATE or double-prefix after an explicit qualifier", () => {
    for (const markedSql of ["UPDATE orders SET s|", "UPDATE orders o SET s|", "UPDATE orders o SET status = 'ok' WHERE u|", "UPDATE orders o JOIN users u ON o.user_id = u.id SET o.s|"]) {
      for (const semantic of [true, false]) {
        const { items } = completeAtMarker(markedSql, { databaseType: "mysql", dialect: "mysql", semantic });
        const columns = items.filter((item) => item.type === "column");
        expect(columns.length, `${markedSql} semantic=${semantic}`).toBeGreaterThan(0);
        expect(
          columns.every((item) => !item.label.includes(".") && !item.apply?.includes(".")),
          `${markedSql} semantic=${semantic}`,
        ).toBe(true);
      }
    }
  });

  it("does not mistake non-mutation UPDATE clauses for multi-table UPDATE table lists", () => {
    const duplicateKey = completeAtMarker("INSERT INTO orders (id, status) VALUES (1, 'a') ON DUPLICATE KEY UPDATE status = 'b', a|", {
      databaseType: "mysql",
      dialect: "mysql",
      semantic: false,
    });
    expect(duplicateKey.items.some((item) => item.label.startsWith("status."))).toBe(false);

    const forUpdate = completeAtMarker("SELECT u| FROM orders o FOR UPDATE", {
      databaseType: "mysql",
      dialect: "mysql",
      semantic: true,
    });
    expect(forUpdate.context?.referencedTables.map((table) => table.name)).toEqual(["orders"]);
  });

  it.each([
    ["postgres", "postgres"],
    ["sqlite", undefined],
    ["sqlite", "mysql"],
    ["duckdb", undefined],
  ] as const)("keeps %s (dialect=%s) UPDATE ... FROM SET LHS columns bare and target-only while qualifying RHS, WHERE, and RETURNING", (databaseType, dialect) => {
    const lhsCases = [
      "UPDATE orders o SET a| FROM users u WHERE o.user_id = u.id",
      "UPDATE orders o SET s| FROM users u WHERE o.user_id = u.id",
      "UPDATE orders o SET amount = 1, s| FROM users u WHERE o.user_id = u.id",
      "UPDATE orders o SET status = COALESCE(u.email, 'x'), a| FROM users u WHERE o.user_id = u.id",
      "UPDATE orders o SET status = CASE WHEN u.id = 1 THEN 'a' ELSE 'b' END, a| FROM users u WHERE o.user_id = u.id",
      "UPDATE orders o SET (a|, status) = (1, 'x') FROM users u WHERE o.user_id = u.id",
      "UPDATE orders SET s| FROM users u WHERE orders.user_id = u.id",
      ...(databaseType === "postgres" ? ["UPDATE ONLY orders o SET s| FROM users u WHERE o.user_id = u.id"] : []),
    ];

    for (const markedSql of lhsCases) {
      for (const semantic of [true, false]) {
        const { items } = completeAtMarker(markedSql, { databaseType, dialect, semantic });
        const columns = items.filter((item) => item.type === "column");
        expect(columns.length, `${databaseType} ${markedSql} semantic=${semantic}`).toBeGreaterThan(0);
        expect(
          columns.every((item) => !item.label.includes(".") && !item.apply?.includes(".")),
          `${databaseType} ${markedSql} semantic=${semantic}`,
        ).toBe(true);
        // Columns exclusive to the FROM table must not be suggested on SET LHS.
        expect(
          columns.some((item) => item.label === "email" || item.label === "name"),
          `${databaseType} ${markedSql} semantic=${semantic}`,
        ).toBe(false);
      }
    }

    // Alias items should also stay suppressed on SET LHS where `o.col` is invalid syntax.
    const aliasCheck = completeAtMarker("UPDATE orders o SET o| FROM users u WHERE o.user_id = u.id", { databaseType, dialect, semantic: true });
    expect(aliasCheck.items.some((item) => item.type === "text" && item.label === "o")).toBe(false);

    // SET RHS, WHERE, and RETURNING must still qualify multi-table columns.
    const rhsAndClauseCases: Array<[string, string]> = [
      ["UPDATE orders o SET status = e| FROM users u WHERE o.user_id = u.id", "u.email"],
      ["UPDATE orders o SET status = COALESCE(e|, 'x') FROM users u WHERE o.user_id = u.id", "u.email"],
      ["UPDATE orders o SET (amount, status) = (1, e|) FROM users u WHERE o.user_id = u.id", "u.email"],
      ["UPDATE orders o SET status = u.status FROM users u WHERE e|", "u.email"],
      ["UPDATE orders o SET status = u.status FROM users u WHERE o.user_id = u.id RETURNING e|", "u.email"],
    ];

    for (const [markedSql, expected] of rhsAndClauseCases) {
      for (const semantic of [true, false]) {
        const { items } = completeAtMarker(markedSql, { databaseType, dialect, semantic });
        expect(items.find((item) => item.type === "column" && item.label === expected)?.apply, `${databaseType} ${markedSql} semantic=${semantic}`).toBe(expected);
      }
    }

    // FROM after SET must suggest tables in both semantic and legacy modes.
    for (const semantic of [true, false]) {
      const fromTables = completeAtMarker("UPDATE orders o SET status = 1 FROM |", { databaseType, dialect, semantic });
      expect(
        fromTables.items.some((item) => item.type === "table" && item.label === "users"),
        `${databaseType} FROM semantic=${semantic}`,
      ).toBe(true);
    }
  });

  it("preserves PostgreSQL UPDATE ... FROM self-joins as distinct table references", () => {
    for (const semantic of [true, false]) {
      const { items } = completeAtMarker("UPDATE orders SET status = s| FROM orders o2 WHERE orders.id = o2.id", {
        databaseType: "postgres",
        dialect: "postgres",
        semantic,
      });
      const columns = items.filter((item) => item.type === "column").map((item) => item.apply);
      expect(columns, `semantic=${semantic}`).toEqual(expect.arrayContaining(["orders.status", "o2.status"]));
    }
  });

  it("deduplicates SQL Server UPDATE target references declared in FROM and qualifies multi-table columns", () => {
    for (const markedSql of ["UPDATE o SET a| FROM orders o JOIN users u ON o.user_id = u.id", "UPDATE orders SET a| FROM orders o JOIN users u ON o.user_id = u.id", "UPDATE TOP (10) o SET a| FROM orders o JOIN users u ON o.user_id = u.id"]) {
      for (const semantic of [true, false]) {
        const { items } = completeAtMarker(markedSql, { databaseType: "sqlserver", dialect: "sqlserver", semantic });
        const columns = items.filter((item) => item.type === "column").map((item) => item.apply);
        expect(columns, `${markedSql} semantic=${semantic}`).toContain("o.amount");
        expect(columns, `${markedSql} semantic=${semantic}`).not.toContain("orders.amount");
      }
    }

    // Single-table T-SQL `UPDATE o SET ... FROM orders o` must collapse to one table and stay bare.
    for (const semantic of [true, false]) {
      const { items } = completeAtMarker("UPDATE o SET a| FROM orders o", { databaseType: "sqlserver", dialect: "sqlserver", semantic });
      const columns = items.filter((item) => item.type === "column").map((item) => item.apply);
      expect(columns, `single-table T-SQL semantic=${semantic}`).toContain("amount");
      expect(columns, `single-table T-SQL semantic=${semantic}`).not.toContain("o.amount");
    }
  });
});

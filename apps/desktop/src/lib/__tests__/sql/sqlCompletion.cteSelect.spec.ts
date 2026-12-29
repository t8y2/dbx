import { describe, expect, it } from "vitest";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";
import { buildSqlCompletionItemsFromContext, type SqlCompletionProviderInput } from "@/lib/sql/sqlCompletion";

const metadata = {
  tables: [{ name: "orders" }, { name: "users" }],
  columnsByTable: new Map([
    [
      "orders",
      [
        { name: "id", table: "orders", dataType: "bigint", comment: "Order ID" },
        { name: "user_id", table: "orders", dataType: "bigint" },
        { name: "total_amount", table: "orders", dataType: "decimal(10,2)" },
      ],
    ],
    [
      "users",
      [
        { name: "id", table: "users", dataType: "bigint" },
        { name: "username", table: "users", dataType: "varchar(64)" },
      ],
    ],
  ]),
};

function completeColumns(markedSql: string, options: Partial<SqlCompletionProviderInput> = {}) {
  const cursor = markedSql.indexOf("|");
  expect(cursor).toBeGreaterThanOrEqual(0);
  const sql = markedSql.slice(0, cursor) + markedSql.slice(cursor + 1);
  const databaseType = options.databaseType ?? "mysql";
  const analysis = analyzeSqlCompletion({ sql, cursor, databaseType, semanticCompletionEnabled: true });
  const items = buildSqlCompletionItemsFromContext(analysis.completionContext, { ...metadata, databaseType, ...options });
  return {
    context: analysis.completionContext,
    tables: items.filter((item) => item.type === "table").map((item) => item.label),
    items: items.filter((item) => item.type === "column"),
    labels: items.filter((item) => item.type === "column").map((item) => item.label),
  };
}

describe("WITH CTE columns in SELECT completion (#17428)", () => {
  it.each(["*", "username"])("excludes earlier unused CTEs when the referenced CTE projects %s", (projection) => {
    for (const cursor of ["|", "b.|"]) {
      const { context, labels } = completeColumns(`WITH a AS (SELECT total_amount FROM orders), b AS (SELECT ${projection} FROM users) SELECT ${cursor} FROM b`);
      expect(context.referencedTables.map((ref) => ref.name)).toEqual(["b"]);
      expect(labels).toEqual(projection === "*" ? ["id", "username"] : ["username"]);
    }
  });

  it("limits columns to physical FROM sources but still offers available CTE names in JOIN", () => {
    const prefix = "WITH recent AS (SELECT * FROM orders) SELECT ";
    const { context, labels } = completeColumns(prefix + "| FROM users");
    expect(context.referencedTables.map((ref) => ref.name)).toEqual(["users"]);
    expect(labels).toEqual(["id", "username"]);
    expect(completeColumns(prefix + "* FROM users JOIN rec|").tables).toContain("recent");
  });

  it("expands a visible star CTE inside a derived table without exposing the outer JOIN", () => {
    const { context, labels } = completeColumns("WITH c AS (SELECT * FROM orders) SELECT * FROM (SELECT | FROM c) t JOIN users u ON t.user_id = u.id");
    expect(context.referencedTables.map((ref) => ref.name)).toEqual(["c"]);
    expect(labels).toEqual(["id", "user_id", "total_amount"]);
  });

  it.each([
    ["c(x)", "cc"],
    ["c", "cc(x)"],
  ])("expands a partially renamed star in a nested SELECT from %s as %s", (definition, alias) => {
    const { labels, items } = completeColumns(`WITH ${definition} AS (SELECT * FROM orders) SELECT * FROM (SELECT cc.| FROM c ${alias}) t`, { databaseType: "postgres" });
    expect(labels.sort()).toEqual(["total_amount", "user_id", "x"]);
    expect(items.find((item) => item.label === "x")?.comment).toBe("Order ID");
  });

  it("keeps the scoped aliases until the star width is known, then includes the trailing expression", () => {
    const sql = "WITH c AS (SELECT u.*, 1 AS tail FROM users u) SELECT * FROM (SELECT cc.| FROM c cc(x,y)) t";
    expect(completeColumns(sql, { databaseType: "postgres", columnsByTable: new Map() }).labels).toEqual(["x", "y"]);
    expect(completeColumns(sql, { databaseType: "postgres" }).labels.sort()).toEqual(["tail", "x", "y"]);
  });

  it.each(["c y(a,b) JOIN c x", "c x JOIN c y(a,b)"])("isolates column lists for non-star CTE references in %s", (join) => {
    const prefix = "WITH c AS (SELECT id, username FROM users) ";
    const options = { databaseType: "postgres" as const };
    for (const nested of [false, true]) {
      const sql = (cursor: string) => {
        const query = `SELECT ${cursor} FROM ${join} ON x.id = y.a`;
        return prefix + (nested ? `SELECT * FROM (${query}) t` : query);
      };
      expect(completeColumns(sql("x.|"), options).labels).toEqual(["id", "username"]);
      expect(completeColumns(sql("y.|"), options).labels).toEqual(["a", "b"]);
      expect(completeColumns(sql("y.b|"), options).labels).toEqual(["b"]);
    }
  });

  it("uses pre-filled CTE metadata only on matching columns", () => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set("c", [
      { name: "a", table: "c", dataType: "int" },
      { name: "b", table: "c", dataType: "varchar", comment: "Name" },
    ]);
    const sql = (alias: string) => `WITH c AS (SELECT id, username FROM users) SELECT ${alias}.| FROM c x JOIN c y(a,b) ON x.id = y.a`;
    const options = { databaseType: "postgres" as const, columnsByTable };
    const { labels } = completeColumns(sql("x"), options);
    expect(labels).toEqual(["id", "username"]);
    expect(completeColumns(sql("y"), options).items.find((item) => item.label === "b")?.comment).toBe("Name");
  });

  it("renames star columns by position even when the editor pre-populates the CTE column list", () => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set("cte", [{ name: "x", table: "cte", dataType: "bigint" }]);
    const { labels, items } = completeColumns("WITH cte(x) AS (SELECT * FROM orders) SELECT | FROM cte", { columnsByTable });
    expect(labels.sort()).toEqual(["total_amount", "user_id", "x"]);
    expect(items.find((item) => item.label === "x")?.comment).toBe("Order ID");
    expect(columnsByTable.get("cte")).toHaveLength(1);
  });

  it("applies aliases in SELECT order across mixed projections and chained stars", () => {
    const { labels } = completeColumns("WITH a(x, y) AS (SELECT 1 AS flag, o.*, 2 AS tail FROM orders o), b AS (SELECT * FROM a) SELECT b.| FROM b");
    expect(labels.sort()).toEqual(["tail", "total_amount", "user_id", "x", "y"]);
    expect(completeColumns("WITH c(x) AS (SELECT o.*, 1 AS tail FROM orders o) SELECT c.| FROM c").labels.sort()).toEqual(["tail", "total_amount", "user_id", "x"]);
    expect(completeColumns("WITH c(x) AS (SELECT * FROM orders) SELECT | FROM c", { columnsByTable: new Map() }).labels).toEqual(["x"]);
  });

  it("renames duplicate star outputs before deduplication and prefix filtering", () => {
    const prefix = "WITH c(order_key, buyer, amount, user_key) AS (SELECT o.*, u.* FROM orders o JOIN users u ON o.user_id = u.id) SELECT ";
    expect(completeColumns(prefix + "| FROM c").labels.sort()).toEqual(["amount", "buyer", "order_key", "user_key", "username"]);
    expect(completeColumns(prefix + "c.user_k| FROM c").labels).toEqual(["user_key"]);
  });

  it.each(["UNION ALL", "INTERSECT", "EXCEPT"])("uses only the first branch's star columns across %s", (operator) => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set(
      "payments",
      ["payment_id", "payer", "amount"].map((name) => ({ name, table: "payments", dataType: "bigint" })),
    );
    const { context, labels } = completeColumns(`WITH c AS (SELECT * FROM orders ${operator} SELECT * FROM payments) SELECT c.| FROM c`, { columnsByTable });
    expect(context.referencedTables[0]?.starSources?.map((ref) => ref.name)).toEqual(["orders"]);
    expect(labels).toEqual(["id", "user_id", "total_amount"]);
  });

  it("keeps JOIN sources after a nested UNION and excludes its later branches", () => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set("accounts", [
      { name: "account_id", table: "accounts", dataType: "int" },
      { name: "login", table: "accounts", dataType: "varchar" },
    ]);
    const { labels } = completeColumns("WITH c AS (SELECT * FROM (SELECT * FROM users UNION ALL SELECT * FROM accounts) x JOIN orders o ON x.id = o.user_id) SELECT c.| FROM c", { columnsByTable });
    expect(labels.sort()).toEqual(["id", "total_amount", "user_id", "username"]);
  });

  it("renames each reference's duplicate columns before deduplication and prefix filtering", () => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set("orders", [
      { name: "id", table: "orders", dataType: "bigint", comment: "Order ID" },
      { name: "amount", table: "orders", dataType: "decimal" },
    ]);
    columnsByTable.set("users", [
      { name: "id", table: "users", dataType: "bigint", comment: "User ID" },
      { name: "username", table: "users", dataType: "varchar" },
    ]);
    const prefix = "WITH c AS (SELECT o.*, u.* FROM orders o JOIN users u ON o.id = u.id) SELECT ";
    const from = " FROM c AS x(order_id, amount, user_id, username)";
    const options = { databaseType: "postgres" as const, columnsByTable };
    const { labels, items } = completeColumns(prefix + "x.|" + from, options);
    expect(labels.sort()).toEqual(["amount", "order_id", "user_id", "username"]);
    expect(items.find((item) => item.label === "user_id")?.comment).toBe("User ID");
    expect(completeColumns(prefix + "x.user_i|" + from, options).labels).toEqual(["user_id"]);
    const join = from + " JOIN c AS y(a,b,c,d) ON x.order_id = y.a";
    expect(completeColumns(prefix + "x.|" + join, options).labels.sort()).toEqual(labels);
    expect(completeColumns(prefix + "y.|" + join, options).labels.sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps unresolved slots before applying outer column aliases", () => {
    const { labels } = completeColumns("WITH c AS (SELECT m.*, 1 AS tail FROM missing m) SELECT x.| FROM c AS x(first)", { databaseType: "postgres" });
    expect(labels.sort()).toEqual(["first", "tail"]);
  });

  it("binds quoted CTE references to the matching PostgreSQL definition across chained stars", () => {
    const prefix = 'WITH "C" AS (SELECT * FROM orders), "c" AS (SELECT * FROM users)';
    const options = { databaseType: "postgres" as const };
    expect(completeColumns(prefix + ' SELECT | FROM "C"', options).labels).toEqual(["id", "user_id", "total_amount"]);
    expect(completeColumns(prefix + ' SELECT | FROM "c"', options).labels).toEqual(["id", "username"]);
    expect(completeColumns(prefix + " SELECT | FROM C", options).labels).toEqual(["id", "username"]);
    const joined = prefix + ', next_cte AS (SELECT "C".* FROM "C" JOIN "c" ON "C".user_id = "c".id) SELECT | FROM next_cte';
    expect(completeColumns(joined, options).labels).toEqual(["id", "user_id", "total_amount"]);
  });

  it.each(["oracle", "snowflake"] as const)("folds only unquoted CTE references to uppercase in %s", (databaseType) => {
    const prefix = 'WITH "c" AS (SELECT * FROM orders), "C" AS (SELECT * FROM users) SELECT | FROM ';
    expect(completeColumns(prefix + "c", { databaseType }).context.referencedTables[0]?.starSources).toMatchObject([{ name: "USERS" }]);
    expect(completeColumns(prefix + '"c"', { databaseType }).context.referencedTables[0]?.starSources).toMatchObject([{ name: "ORDERS" }]);
  });

  it("keeps MySQL CTE references case-insensitive", () => {
    expect(completeColumns("WITH Recent AS (SELECT * FROM orders) SELECT | FROM recent").labels).toEqual(["id", "user_id", "total_amount"]);
  });

  it.each(["*", "l.*, r.*"])("preserves column metadata on both sides of a CTE self-join projecting %s", (projection) => {
    const { items } = completeColumns(`WITH a AS (SELECT * FROM orders), b(first_id, first_user, first_total, second_id) AS (SELECT ${projection} FROM a l JOIN a r ON l.id = r.id) SELECT b.| FROM b`);
    for (const name of ["first_id", "second_id"]) {
      expect(items.find((item) => item.label === name)?.comment).toBe("Order ID");
    }
  });

  it("preserves a mixed-case PostgreSQL schema selected in the editor for star lookups", () => {
    const columnsByTable = new Map([["Tenant.Orders:quoted:s=1:t=1", [{ name: "tenant_id", table: "Orders" }]]]);
    const { labels } = completeColumns('WITH c AS (SELECT * FROM "Orders") SELECT c.| FROM c', { databaseType: "postgres", currentSchema: "Tenant", columnsByTable });
    expect(labels).toEqual(["tenant_id"]);
  });

  it.each(["postgres", "dameng", "oracle"] as const)("preserves quoted schema and table identity in %s star lookups", (databaseType) => {
    const key = databaseType === "oracle" ? '"Sales"."Orders"' : "Sales.Orders:quoted:s=1:t=1";
    const columnsByTable = new Map([
      ["SALES.ORDERS", [{ name: "wrong_column", table: "ORDERS" }]],
      [key, [{ name: "exact_column", table: "Orders" }]],
    ]);
    const { context, labels } = completeColumns('WITH c AS (SELECT * FROM "Sales"."Orders") SELECT | FROM c', { databaseType, columnsByTable });
    expect(context.referencedTables[0]?.starSources).toMatchObject([{ name: "Orders", nameQuoted: true, schema: "Sales", schemaQuoted: true }]);
    expect(labels).toEqual(["exact_column"]);
  });

  it("resolves an unqualified star in the current schema and respects an explicit schema", () => {
    const columnsByTable = new Map([
      ["public.orders", [{ name: "public_id", table: "orders" }]],
      ["sales.orders", [{ name: "sales_id", table: "orders" }]],
    ]);
    const options = { databaseType: "postgres" as const, currentSchema: "sales", columnsByTable };
    expect(completeColumns("WITH c AS (SELECT * FROM orders) SELECT | FROM c", options).labels).toEqual(["sales_id"]);
    expect(completeColumns("WITH c AS (SELECT * FROM public.orders) SELECT | FROM c", options).labels).toEqual(["public_id"]);
    expect(completeColumns("WITH c AS (SELECT * FROM orders) SELECT | FROM c", { columnsByTable }).labels).toEqual([]);
  });

  it("keeps an aliased CTE separate from the current schema's same-named table", () => {
    const columnsByTable = new Map(metadata.columnsByTable);
    columnsByTable.set("sales.orders", [{ name: "sales_id", table: "orders", dataType: "bigint" }]);
    const { labels } = completeColumns("WITH orders AS (SELECT * FROM users) SELECT o.| FROM orders o", { currentSchema: "sales", columnsByTable });
    expect(labels).toEqual(["id", "username"]);
  });

  it("keeps a schema-qualified physical source with the same name as the CTE", () => {
    const columnsByTable = new Map([["public.tree", [{ name: "node_id", table: "tree", schema: "public" }]]]);
    const { context, labels } = completeColumns("WITH tree AS (SELECT * FROM public.tree) SELECT | FROM tree", { columnsByTable });
    expect(context.referencedTables[0]?.starSources).toMatchObject([{ name: "tree", schema: "public" }]);
    expect(labels).toEqual(["node_id"]);
    const shadowed = completeColumns("WITH tree AS (SELECT username FROM users), b AS (SELECT * FROM public.tree) SELECT | FROM b", { columnsByTable });
    expect(shadowed.labels).toEqual(["node_id"]);
  });

  it("does not load a recursive self-reference as a physical star source", () => {
    const { context, labels } = completeColumns("WITH RECURSIVE tree AS (SELECT * FROM orders UNION ALL SELECT * FROM tree) SELECT | FROM tree");
    expect(context.referencedTables[0]?.starSources?.map((ref) => ref.name)).toEqual(["orders"]);
    expect(labels.sort()).toEqual(["id", "total_amount", "user_id"]);
  });

  it("expands SELECT * FROM physical table inside a CTE for bare, CTE-qualified, and alias-qualified SELECT completion", () => {
    for (const sql of ["WITH cte AS (SELECT * FROM orders) SELECT | FROM cte", "WITH cte AS (SELECT * FROM orders) SELECT cte.| FROM cte", "WITH cte AS (SELECT * FROM orders) SELECT c.| FROM cte c", "WITH cte AS (SELECT * FROM orders) SELECT |"]) {
      const { labels, items } = completeColumns(sql);
      expect(labels, sql).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
      expect(
        labels.some((label) => label.startsWith("orders.")),
        sql,
      ).toBe(false);
      expect(items.find((item) => item.label === "id")?.comment).toBe("Order ID");
    }
  });

  it("expands qualified alias.* inside a CTE without emitting the inner alias as a fake column", () => {
    for (const sql of ["WITH cte AS (SELECT o.* FROM orders o) SELECT | FROM cte", "WITH cte AS (SELECT o.* FROM orders o) SELECT c.| FROM cte c", "WITH cte AS (SELECT DISTINCT * FROM orders) SELECT c.| FROM cte c", "WITH cte AS (SELECT DISTINCT o.* FROM orders o) SELECT c.| FROM cte c"]) {
      const { labels } = completeColumns(sql);
      expect(labels, sql).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
      expect(labels, sql).not.toContain("o");
      expect(labels, sql).not.toContain("DISTINCT");
      expect(
        labels.some((label) => label.startsWith("o.")),
        sql,
      ).toBe(false);
    }
  });

  it("combines explicit columns and qualified star columns in a joined CTE without leaking unprojected tables", () => {
    const { labels } = completeColumns("WITH cte AS (SELECT o.*, u.username FROM orders o JOIN users u ON o.user_id = u.id) SELECT c.| FROM cte c");
    expect(labels).toEqual(expect.arrayContaining(["username", "id", "user_id", "total_amount"]));
    expect(labels).not.toContain("o");
  });

  it("propagates columns through chained CTEs with SELECT *", () => {
    const physicalChain = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT * FROM a) SELECT b.| FROM b");
    expect(physicalChain.labels).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));

    const explicitChain = completeColumns("WITH a AS (SELECT id, total_amount FROM orders), b AS (SELECT * FROM a) SELECT b.| FROM b");
    expect(explicitChain.labels).toEqual(expect.arrayContaining(["id", "total_amount"]));
    expect(explicitChain.labels).not.toContain("user_id");
  });

  it("deduplicates referenced CTEs so SELECT cte. displays bare column labels instead of cte.col", () => {
    const { labels, context } = completeColumns("WITH cte AS (SELECT id, total_amount FROM orders) SELECT cte.| FROM cte");
    expect(context.referencedTables.filter((table) => table.name === "cte")).toHaveLength(1);
    expect(labels).toEqual(["id", "total_amount"]);
  });

  it("does not loop on recursive CTEs with SELECT *", () => {
    const { labels } = completeColumns("WITH RECURSIVE tree AS (SELECT id, user_id FROM orders UNION ALL SELECT t.* FROM tree t) SELECT tree.| FROM tree");
    expect(labels).toEqual(expect.arrayContaining(["id", "user_id"]));
  });

  it("qualifies star-CTE columns by the CTE alias in a multi-source SELECT instead of leaking the inner physical table name", () => {
    const { labels } = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT id, username FROM users) SELECT | FROM a JOIN b ON a.id = b.id");
    expect(labels).toEqual(expect.arrayContaining(["a.id", "a.user_id", "a.total_amount", "b.id", "b.username"]));
    expect(labels.some((label) => label.startsWith("orders."))).toBe(false);
  });

  it("suggests an earlier star-CTE's columns inside a later CTE's SELECT list", () => {
    const { labels } = completeColumns("WITH a AS (SELECT * FROM orders), b AS (SELECT | FROM a) SELECT * FROM b");
    expect(labels).toEqual(expect.arrayContaining(["id", "user_id", "total_amount"]));
    expect(labels.some((label) => label.startsWith("orders."))).toBe(false);
  });
});

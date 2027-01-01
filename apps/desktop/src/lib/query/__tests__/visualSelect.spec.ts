import { describe, expect, it } from "vitest";
import { buildVisualSelect, suggestedJoin, type SelectDraft, type SelectTable } from "../visualSelect";

function example(): SelectDraft {
  const orders: SelectTable = {
    id: 1,
    schema: "sales",
    name: "Orders",
    columns: [
      { name: "id", data_type: "bigint", selected: true },
      { name: "customer", data_type: "int" },
      { name: "tenant", data_type: "int" },
    ],
    foreignKeys: ["customer", "tenant"].map((column, i) => ({ name: "fk", column, ref_schema: "crm", ref_table: "Clients", ref_column: i ? "tenant" : "id" })),
    join: "INNER",
    on: [],
  };
  const clients: SelectTable = {
    id: 2,
    schema: "crm",
    name: "Clients",
    columns: [
      { name: "id", data_type: "int" },
      { name: "tenant", data_type: "int" },
      { name: 'Display "name"', data_type: "text", selected: true, alias: "customer name" },
    ],
    foreignKeys: [],
    join: "LEFT",
    on: [],
  };
  clients.on = suggestedJoin([orders], clients);
  return {
    tables: [orders, clients],
    filters: [
      { field: "2:2", op: "=", value: "O'Neil", combine: "AND" },
      { field: "1:0", op: ">", value: "9007199254740993", combine: "OR" },
      { field: "2:0", op: "IS NOT NULL", value: "", combine: "AND" },
    ],
    order: [
      { field: "2:2", direction: "ASC" },
      { field: "1:0", direction: "DESC" },
    ],
    limit: "30",
  };
}

describe("visual SELECT composer", () => {
  it("pairs composite foreign keys in both directions and qualifies each source", () => {
    const draft = example();
    const [a, b] = draft.tables;
    expect(suggestedJoin([b!], a!)).toEqual([
      { left: "2:0", right: "1:1" },
      { left: "2:1", right: "1:2" },
    ]);
    expect(buildVisualSelect(draft, "postgres", true).sql).toBe(
      [
        'SELECT t1."id", t2."Display ""name""" AS "customer name"',
        'FROM "sales"."Orders" AS t1',
        'LEFT JOIN "crm"."Clients" AS t2 ON t1."customer" = t2."id" AND t1."tenant" = t2."tenant"',
        'WHERE ((t2."Display ""name""" = \'O\'\'Neil\' OR t1."id" > 9007199254740993) AND t2."id" IS NOT NULL)',
        'ORDER BY t2."Display ""name""" ASC, t1."id" DESC',
        "LIMIT 30;",
      ].join("\n"),
    );
  });

  it("never guesses a schema, partial composite key or competing FK", () => {
    const [a, b] = example().tables;
    expect(suggestedJoin([a!], { ...b!, schema: "archive" })).toEqual([]);
    expect(suggestedJoin([a!], { ...b!, columns: b!.columns.slice(0, 1) })).toEqual([]);
    a!.foreignKeys.push({ ...a!.foreignKeys[0]!, name: "another" });
    expect(suggestedJoin([a!], b!)).toEqual([]);
  });

  it.each(["missing", "self", "stale", "limit", "number", "column", "alias"] as const)("withholds SQL for %s", (problem) => {
    const draft = example();
    if (problem === "missing") draft.tables[1]!.on = [];
    if (problem === "self") draft.tables[1]!.on[0]!.left = "2:0";
    if (problem === "stale") draft.filters[0]!.field = "8:0";
    if (problem === "limit") draft.limit = "10; SELECT 2";
    if (problem === "number") draft.filters[1]!.value = "4 OR 1=1";
    if (problem === "column") draft.tables.forEach((t) => t.columns.forEach((c) => (c.selected = false)));
    if (problem === "alias") draft.tables[1]!.columns[2]!.alias = "id";
    const preview = buildVisualSelect(draft, "postgres", true);
    expect(preview.sql).toBe("");
    expect(preview.error).toBeTruthy();
  });

  it("matches MySQL keys against the selected database even if SQL omits that prefix", () => {
    const draft = example();
    const [orders, clients] = draft.tables;
    orders!.schema = clients!.schema = "shop";
    orders!.foreignKeys.forEach((key) => (key.ref_schema = "shop"));
    clients!.on = suggestedJoin([orders!], clients!);
    expect(clients!.on).toHaveLength(2);
    expect(buildVisualSelect(draft, "mysql", true, false).sql).toContain("FROM `Orders` AS t1");
    expect(buildVisualSelect(draft, "mysql", true, true).sql).toContain("FROM `shop`.`Orders` AS t1");
    orders!.foreignKeys.forEach((key) => (key.ref_schema = "archive"));
    expect(suggestedJoin([orders!], clients!)).toEqual([]);
  });

  it("quotes literal values by dialect and places SQL Server TOP before the projection", () => {
    const draft = example();
    draft.filters[0]!.value = "a\\' OR 1=1 --";
    expect(buildVisualSelect(draft, "mysql", true).sql).toContain("CONVERT(X'");
    expect(buildVisualSelect(draft, "postgres", false).sql).toContain("E'a\\\\'' OR 1=1 --'");
    const sql = buildVisualSelect(draft, "sqlserver", true).sql;
    expect(sql).toMatch(/^SELECT TOP \(30\) t1\.\[id\]/);
    expect(sql).not.toContain("LIMIT");
    expect(sql).toContain("N'a\\'' OR 1=1 --'");
    expect(buildVisualSelect(draft, "sqlite", true).sql).toContain("LIMIT 30;");
  });
});

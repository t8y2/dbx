import { describe, expect, it } from "vitest";
import { MAX_LOCAL_SCHEMA_SQL_LENGTH } from "@/lib/sql/semantic/localSchema";
import { parseLocalDdlDiagram } from "../localDdlDiagram";

describe("local SQL relationship diagram", () => {
  it("uses quoted MySQL columns in composite key order and ignores comments, strings and data", () => {
    const diagram = parseLocalDdlDiagram(
      `
      -- CREATE TABLE fake (id int);
      CREATE TABLE IF NOT EXISTS \`order.items\` (
        order_id int, shop_id int, amount decimal(10,2), note varchar(80) DEFAULT 'a,b; FOREIGN KEY (x)',
        CONSTRAINT fk_order FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop, id)
      ) ENGINE=InnoDB;
      INSERT INTO orders VALUES (1,2);
      CREATE TABLE orders (id int, shop int, PRIMARY KEY (shop,id));
    `,
      "mysql",
    );
    expect(diagram.tables.map((table) => table.name)).toEqual(["order.items", "orders"]);
    expect(diagram.tables[0].columns.map((column) => column.name)).toEqual(["order_id", "shop_id", "amount", "note"]);
    expect(diagram.tables[1].columns.every((column) => column.is_primary_key)).toBe(true);
    expect(diagram.relationships.map((rel) => [rel.sourceColumn, rel.targetColumn])).toEqual([
      ["shop_id", "shop"],
      ["order_id", "id"],
    ]);
    expect(diagram.skipped).toBe(1);
  });

  it("keeps same-name tables separate and resolves inline and deferred constraints", () => {
    const diagram = parseLocalDdlDiagram(
      `
      CREATE TABLE a.accounts (id int PRIMARY KEY);
      CREATE TABLE "B".accounts ("ID" int);
      CREATE TABLE a.lines (local_id int REFERENCES a.accounts(id), remote_id int);
      ALTER TABLE ONLY "B".accounts ADD CONSTRAINT acc_pk PRIMARY KEY ("ID");
      ALTER TABLE ONLY a.lines ADD CONSTRAINT remote_fk FOREIGN KEY (remote_id) REFERENCES "B".accounts ("ID");
    `,
      "postgres",
    );
    expect(diagram.tables[1].columns[0].is_primary_key).toBe(true);
    expect(diagram.relationships.map((rel) => [rel.targetTable, rel.targetColumn])).toEqual([
      ["a.accounts", "id"],
      ["B.accounts", "ID"],
    ]);
    expect(diagram.skipped).toBe(0);
  });

  it("does not link an unresolved reference to another schema or guess a missing column", () => {
    const result = parseLocalDdlDiagram("CREATE TABLE a.t (id int); CREATE TABLE b.s (id int REFERENCES t(id), x int REFERENCES a.t(missing));", "postgres");
    expect(result.relationships).toEqual([]);
    expect(result.skipped).toBe(2);
  });

  it("resolves omitted targets in declared primary key order even when the parent comes last", () => {
    const diagram = parseLocalDdlDiagram("CREATE TABLE child (a int, b int, FOREIGN KEY (a,b) REFERENCES parent); CREATE TABLE parent (PRIMARY KEY(y,x), x int, y int);", "postgres");
    expect(diagram.relationships.map((rel) => rel.targetColumn)).toEqual(["y", "x"]);
  });

  it.each(["SELECT 1", "CREATE TABLE t (id int", "CREATE TABLE t (id int); CREATE TABLE t (x int)", "CREATE TABLE t (id int, id text)", "CREATE TABLE t AS SELECT 1", "CREATE TABLE t (id int DEFAULT 'x)", " ".repeat(MAX_LOCAL_SCHEMA_SQL_LENGTH + 1)])(
    "rejects invalid, ambiguous or oversized input %#",
    (sql) => {
      expect(() => parseLocalDdlDiagram(sql, "postgres")).toThrow();
    },
  );
});

it("matches MySQL column references without changing the display case or guessing table name case", () => {
  const result = parseLocalDdlDiagram("CREATE TABLE t (id int, PRIMARY KEY (ID)); CREATE TABLE c (TId int, FOREIGN KEY (tid) REFERENCES t(ID), bad int REFERENCES T(id));", "mysql");
  expect(result.tables[0].columns[0]).toMatchObject({ name: "id", is_primary_key: true });
  expect(result.relationships).toMatchObject([{ sourceColumn: "TId", targetColumn: "id", targetTable: "t" }]);
  expect(result.skipped).toBe(1);
  expect(() => parseLocalDdlDiagram("CREATE TABLE t (id int, ID int)", "mysql")).toThrow();
});

it("resolves unqualified pairs beside schema-qualified tables with identical names", () => {
  const result = parseLocalDdlDiagram("CREATE TABLE public.d (id int); CREATE TABLE c (d_id int REFERENCES d(id), ref int REFERENCES public.d(id)); CREATE TABLE d (id int);", "postgres");
  expect(result.relationships.map((r) => [r.sourceColumn, r.targetTable])).toEqual([
    ["d_id", "d"],
    ["ref", "public.d"],
  ]);
  expect(result.skipped).toBe(0);
});

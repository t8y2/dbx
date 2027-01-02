import { describe, expect, it, vi } from "vitest";
import { createSchemaCounters, recordSchemaCounter } from "../schemaDiffAutoIncrement";
import { convertToSchemaDiffObjects, injectColumnRenameSql, selectSchemaDiffInput, type SchemaDiffPreparation, type TableDiff } from "../schemaDiff";
import { loadSchemaDetails } from "../schemaDiffMetadataLoad";
import type { SchemaDiffSessionConfig } from "@/composables/useSchemaDiffSession";
import { normalizeSchemaDiffCompareOptions } from "@/types/schemaDiff";

const config: SchemaDiffSessionConfig = {
  sourceConnectionId: "A",
  sourceDatabase: "Orders_DB",
  sourceSchema: "",
  sourceDbType: "mysql",
  sourceDriverProfile: "mariadb",
  targetConnectionId: "B",
  targetDatabase: "db2",
  targetSchema: "",
  targetDbType: "mysql",
  options: normalizeSchemaDiffCompareOptions({ tables: true, autoIncrementMode: "sync" }, "mysql"),
  ignoreComments: false,
  label: "",
};

const context = { connectionId: "A", database: "Orders_DB", schema: "", dbType: "mysql", options: config.options };
const tables = [
  { name: "t", table_type: "TABLE" },
  { name: "v", table_type: "VIEW" },
];

function api() {
  return {
    getMysqlTableAutoIncrement: vi.fn(async () => "18446744073709551615" as string | null),
    getTableDdl: vi.fn(async () => ""),
    getColumns: vi.fn(async () => []),
    listIndexes: vi.fn(async () => []),
    listForeignKeys: vi.fn(async () => []),
    listTriggers: vi.fn(async () => []),
  };
}

describe("MySQL and MariaDB counter policy", () => {
  it("keeps old configurations and unrelated drivers free from metadata reads", async () => {
    const reader = api();
    for (const options of [{ options: { ...config.options, autoIncrementMode: undefined } }, { targetDriverProfile: "doris" }, { sourceDbType: "postgres" }, { options: { ...config.options, tables: false } }]) {
      const counters = createSchemaCounters({ ...config, ...options });
      await loadSchemaDetails(tables, { ...context, counters: counters?.source }, reader);
      expect(counters).toBeUndefined();
    }
    expect(reader.getMysqlTableAutoIncrement).not.toHaveBeenCalled();
  });

  it("reloads lossless counters on both sides through the fresh-status API, skipping views", async () => {
    const reader = api();
    const first = createSchemaCounters(config)!;
    await loadSchemaDetails(tables, { ...context, counters: first.source }, reader);
    expect(reader.getMysqlTableAutoIncrement).toHaveBeenCalledExactlyOnceWith("A", "Orders_DB", "t");
    reader.getMysqlTableAutoIncrement.mockResolvedValueOnce("42");
    await loadSchemaDetails(tables, { ...context, connectionId: "B", database: "db2", counters: first.target }, reader);
    expect(JSON.parse(JSON.stringify(first))).toEqual({ mode: "sync", source: { t: "18446744073709551615" }, target: { t: "42" } });
    const second = createSchemaCounters({ ...config, options: { ...config.options, autoIncrementMode: "reset" } })!;
    reader.getMysqlTableAutoIncrement.mockResolvedValueOnce("200").mockResolvedValueOnce(null);
    await loadSchemaDetails(tables, { ...context, counters: second.source }, reader);
    await loadSchemaDetails(tables, { ...context, connectionId: "B", database: "db2", counters: second.target }, reader);
    expect(JSON.parse(JSON.stringify(second))).toEqual({ mode: "reset", source: { t: "200" }, target: {} });
    expect(first.target.t).toBe("42");
  });

  it("preserves literal table names and refuses incomplete or invalid metadata", async () => {
    const counters = createSchemaCounters(config)!.source;
    recordSchemaCounter(counters, "__proto__", "10");
    expect(JSON.stringify(counters)).toBe('{"__proto__":"10"}');
    for (const invalid of ["1; DELETE", "0", "18446744073709551616", "1.2", "01"]) expect(() => recordSchemaCounter(counters, "t", invalid)).toThrow(/AUTO_INCREMENT/);
    const reader = api();
    reader.getMysqlTableAutoIncrement.mockRejectedValueOnce(new Error("stats refresh failed"));
    await expect(loadSchemaDetails(tables, { ...context, counters }, reader)).rejects.toThrow("stats refresh failed");
  });

  it("honors deselection for counter-only changes and for newly installed columns", () => {
    const result: SchemaDiffPreparation = { diffs: [{ type: "modified", name: "t", targetName: "renamed_target", autoIncrementChange: { next: "100", previous: "42" } }], syncSql: "" };
    const objects = convertToSchemaDiffObjects(result.diffs);
    expect(selectSchemaDiffInput(result, objects).diffs[0]?.autoIncrementChange).toEqual({ next: "100", previous: "42" });
    objects[0].children![0].selected = false;
    expect(selectSchemaDiffInput(result, objects).diffs).toEqual([]);

    const change = { next: "43", requiresColumn: "new_id" };
    const added = { diffs: [{ type: "modified", name: "t", columns: [{ type: "added", name: "new_id" }], autoIncrementChange: change }], syncSql: "" } satisfies SchemaDiffPreparation;
    const selection = convertToSchemaDiffObjects(added.diffs);
    expect(selectSchemaDiffInput(added, selection).diffs[0].autoIncrementChange).toEqual(change);
    selection[0].children![0].selected = false;
    expect(selectSchemaDiffInput(added, selection).diffs).toEqual([]);
    selection[0].children![0].selected = true;
    selection[0].children![1].selected = false;
    expect(selectSchemaDiffInput(added, selection).diffs[0].autoIncrementChange).toBeUndefined();
  });

  it("never shows or submits counters on atomic table rename candidates", () => {
    const result: SchemaDiffPreparation = { diffs: [{ type: "renamed", name: "t", targetName: "old", autoIncrementChange: { next: "100", previous: "42" } }], syncSql: "" };
    const objects = convertToSchemaDiffObjects(result.diffs);
    expect(objects[0].children || []).toHaveLength(0);
    expect(selectSchemaDiffInput(result, objects).diffs[0].autoIncrementChange).toBeUndefined();
  });
});

describe("AUTO_INCREMENT with column rename detection enabled", () => {
  const table: TableDiff = {
    name: "source",
    targetName: "orders",
    type: "modified",
    columns: [
      { type: "removed", name: "order_keys" },
      { type: "added", name: "order_key" },
    ],
    autoIncrementChange: { next: "18446744073709551615", previous: "42" },
  };

  it.each([false, true])("preserves the server's column decisions and following statements (rollback=%s)", (reverse) => {
    const clauses = reverse ? "  ADD COLUMN `order_keys` text,\n  DROP COLUMN `order_key`;" : "  DROP COLUMN `order_keys`,\n  ADD COLUMN `order_key` int AFTER `id`;";
    const counter = reverse ? "42" : "18446744073709551615";
    const sql = ["-- Alter table: source", "ALTER TABLE `db`.`orders`", clauses, "", "ALTER TABLE `db`.`orders` COMMENT = 'literal; AUTO_INCREMENT = 9';", "ALTER TABLE `db`.`orders` AUTO_INCREMENT = " + counter + ";", "ALTER TABLE `db`.`other` ADD COLUMN `quantity` int;"].join("\n");
    expect(injectColumnRenameSql(sql, [table], 0.75, reverse)).toBe(sql);
    expect(injectColumnRenameSql(sql, [table], 0, reverse)).toBe(sql);
  });

  it("keeps a selected primary key and its counter together and never invents a rollback counter", () => {
    const install = { ...table, autoIncrementChange: { next: "100", requiresColumn: "order_key" } };
    const original = { diffs: [install], syncSql: "" };
    const objects = convertToSchemaDiffObjects(original.diffs);
    const children = objects[0].children!;
    children.forEach((child) => (child.selected = true));
    const selected = () => selectSchemaDiffInput(original, objects).diffs;
    const ddl = "ALTER TABLE `orders`\n  DROP COLUMN `order_keys`,\n  ADD COLUMN `order_key` bigint AUTO_INCREMENT,\n  ADD PRIMARY KEY (`order_key`);";
    const sql = ddl + "\nALTER TABLE `orders` AUTO_INCREMENT = 100;";
    const rollback = "ALTER TABLE `orders`\n  ADD COLUMN `order_keys` text,\n  DROP COLUMN `order_key`;";
    expect(injectColumnRenameSql(sql, selected(), 0.75)).toBe(sql);
    expect(injectColumnRenameSql(rollback, selected(), 0.75, true)).toBe(rollback);
    children[2].selected = false;
    expect(selected()[0].autoIncrementChange).toBeUndefined();
    expect(injectColumnRenameSql(ddl, selected(), 0.75, false, original.diffs)).toBe(ddl);
    children[2].selected = true;
    children[1].selected = false;
    expect(selected()[0].autoIncrementChange).toBeUndefined();
    const drop = "ALTER TABLE `orders`\n  DROP COLUMN `order_keys`;";
    expect(injectColumnRenameSql(drop, selected(), 0.75, false, original.diffs)).toBe(drop);
  });

  it("protects the mapped table even when another table still has rename candidates", () => {
    const other: TableDiff = { ...table, targetName: "other", autoIncrementChange: undefined };
    const sql = ["ALTER TABLE `db`.`orders`", "  CHANGE COLUMN `old` `new` int,", "  DROP COLUMN `order_keys`,", "  ADD COLUMN `order_key` int;", "ALTER TABLE `db`.`orders` AUTO_INCREMENT = 101;", "ALTER TABLE `db`.`other` COMMENT = 'unchanged';", ""].join("\r\n");
    expect(injectColumnRenameSql(sql, [other, table], 0.75)).toBe(sql);
  });

  it("does not consume inline ALTER statements or another table sharing a name prefix", () => {
    const unrelated: TableDiff = { ...table, autoIncrementChange: undefined };
    for (const sql of [
      "ALTER TABLE `db`.`orders` AUTO_INCREMENT = 42;\nALTER TABLE `orders` COMMENT = 'ok';",
      "ALTER TABLE `db`.`orders``old`\n  ADD COLUMN `order_key` int;\nALTER TABLE `db`.`orders``old` AUTO_INCREMENT = 42;",
      'ALTER TABLE "public"."orders"\n  DROP COLUMN "order_keys",\n  ADD COLUMN "order_key" int;',
      "ALTER TABLE [dbo].[orders] DROP COLUMN [order_keys];\nALTER TABLE [dbo].[orders] ADD [order_key] int;",
    ]) {
      expect(injectColumnRenameSql(sql, [unrelated], 0.75)).toBe(sql);
    }
  });
});

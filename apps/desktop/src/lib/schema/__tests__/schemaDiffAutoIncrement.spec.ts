import { describe, expect, it, vi } from "vitest";
import { addSchemaCounterChanges, appendSchemaCounterSql } from "../schemaDiffAutoIncrement";
import { convertToSchemaDiffObjects, selectSchemaDiffInput, type SchemaDiffPreparation } from "../schemaDiff";
import type { SchemaDiffSessionConfig } from "@/composables/useSchemaDiffSession";
import { normalizeSchemaDiffCompareOptions } from "@/types/schemaDiff";

const config: SchemaDiffSessionConfig = {
  sourceConnectionId: "A",
  sourceDatabase: "db'1",
  sourceSchema: "",
  sourceDbType: "mysql",
  sourceDriverProfile: "mariadb",
  targetConnectionId: "B",
  targetDatabase: "db2",
  targetSchema: "",
  targetDbType: "mysql",
  options: normalizeSchemaDiffCompareOptions({ tables: true, autoIncrementMode: "reset" }, "mysql"),
  ignoreComments: false,
  label: "",
};
const tables = [
  { name: "t", table_type: "TABLE" },
  { name: "v", table_type: "VIEW" },
];
const signal = new AbortController().signal;

describe("MySQL and MariaDB counter policy", () => {
  it("keeps old configurations and unrelated drivers free from metadata reads", async () => {
    const read = vi.fn();
    for (const options of [{ options: { ...config.options, autoIncrementMode: undefined } }, { targetDriverProfile: "doris" }, { sourceDbType: "postgres" }, { options: { ...config.options, tables: false } }]) {
      await addSchemaCounterChanges({ diffs: [], syncSql: "" }, { ...config, ...options }, tables, tables, read, signal);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("shows an independent change on an otherwise identical table and honors deselection", async () => {
    const result: SchemaDiffPreparation = { diffs: [], syncSql: "" };
    const read = vi.fn(async (id: string, _db: string, _sql: string) => ({ rows: [["t", id === "A" ? "100" : "32"]] }));
    await addSchemaCounterChanges(result, config, tables, tables, read, signal);
    expect(read.mock.calls[0][2]).not.toContain("db'1");
    expect(read.mock.calls[0][2]).toContain("CAST(AUTO_INCREMENT AS CHAR)");
    const objects = convertToSchemaDiffObjects(result.diffs);
    const selected = selectSchemaDiffInput(result, objects);
    expect(appendSchemaCounterSql("", selected.diffs, "db2")).toBe("ALTER TABLE `db2`.`t` AUTO_INCREMENT = 1;");
    expect(appendSchemaCounterSql("", selected.diffs, "", true)).toBe("ALTER TABLE `t` AUTO_INCREMENT = 32;");
    objects[0].children![0].selected = false;
    expect(selectSchemaDiffInput(result, objects).diffs).toEqual([]);
  });

  it("applies mapped targets, preserves BIGINT precision and skips non-counter tables", async () => {
    const result: SchemaDiffPreparation = { diffs: [], syncSql: "" };
    const read = vi.fn(async (id: string) => ({ rows: id === "A" ? [["t", "18446744073709551614"]] : [["t`2", "9"]] }));
    await addSchemaCounterChanges(result, { ...config, options: { ...config.options, selectedTables: ["t"], tableMappings: [{ sourceTable: "t", targetTable: "t`2" }], autoIncrementMode: "sync" } }, tables, [{ name: "t`2", table_type: "TABLE" }], read, signal);
    expect(appendSchemaCounterSql("SELECT 1;", result.diffs, "")).toBe("SELECT 1;\nALTER TABLE `t``2` AUTO_INCREMENT = 18446744073709551614;");
  });

  it("never applies an extra change on rollback of newly created tables, drops, or views", async () => {
    const result: SchemaDiffPreparation = {
      diffs: [
        { name: "t", type: "added" },
        { name: "removed", type: "removed" },
        { name: "v", type: "added", objectType: "view" },
      ],
      syncSql: "",
    };
    await addSchemaCounterChanges(result, config, tables, [], async () => ({ rows: [["t", "555"]] }), signal);
    expect(appendSchemaCounterSql("", result.diffs, "")).toBe("ALTER TABLE `t` AUTO_INCREMENT = 1;");
    expect(appendSchemaCounterSql("", result.diffs, "", true)).toBe("");
  });

  it("refuses incomplete catalogs and invalid counter values", async () => {
    for (const invalid of [{ rows: [], truncated: true }, { rows: [["t", "10; DELETE"]] }]) {
      await expect(addSchemaCounterChanges({ diffs: [], syncSql: "" }, config, tables, tables, async () => invalid, signal)).rejects.toThrow(/AUTO_INCREMENT/);
    }
  });
});

import { describe, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { buildSqlCompletionItems } from "@/lib/sql/sqlCompletion";
import { createSqlCompletion } from "@/stores/connection/sqlCompletion";
import type { TreeNode } from "@/types/database";

function table(name: string, overrides: Partial<TreeNode> = {}): TreeNode {
  return { id: name, label: name, type: "table", connectionId: "c", database: "db", schema: "app", ...overrides };
}

function completion(nodes: TreeNode[]) {
  return createSqlCompletion({
    getConfig: () => ({ id: "c", db_type: "oracle", host: "localhost", port: 1521, name: "db", username: "app", password: "" }),
    treeNodes: shallowRef(nodes),
    connectedIds: shallowRef(new Set<string>()),
    invalidateMetadataCaches: vi.fn(),
    ensureConnected: vi.fn(),
    findConnectionNode: vi.fn(),
    setDatabaseCompatibilityModesFromDatabases: vi.fn(),
    isSchemaAwareDatabase: () => true,
    metadataQuerySchema: vi.fn(),
  });
}

describe("local table completion ranking", () => {
  it("keeps camel-case initials ahead of loose matches before cutting off the editor's first 200 tables", () => {
    const weak = Array.from({ length: 201 }, (_, i) => table("aaxuxp" + i));
    const { lookupLocalCompletionTables } = completion([...weak, table("accountUserProfile")]);
    const matches = lookupLocalCompletionTables("c", "db", " AuP ");
    expect(matches).toHaveLength(200);
    expect(matches[0].name).toBe("accountUserProfile");
  });

  it("keeps exact and prefix matches first, including with segment and comment matches", () => {
    const { lookupLocalCompletionTables: lookup } = completion([table("aaxuxp"), table("AupIndex"), table("AUP"), table("tx", { comment: "accountUserProfile" }), table("auto_use_plan"), table("rent", { comment: "总租金" })]);
    expect(lookup("c", "db", "aup").map((t) => t.name)).toEqual(["AUP", "AupIndex", "auto_use_plan", "tx", "aaxuxp"]);
    expect(lookup("c", "db", "zzj").map((t) => t.name)).toEqual(["rent"]);
    expect(lookup("c", "db", "nomatch")).toEqual([]);
    expect(lookup("c", "db", "", 0)).toEqual([]);
  });

  it("handles mixed separators, digit boundaries and empty segments", () => {
    const { lookupLocalCompletionTables: lookup } = completion([table("--api2User__Profile-"), table("aaxuxp"), table("---")]);
    expect(lookup("c", "db", "aup", 1)[0].name).toBe("--api2User__Profile-");
    expect(lookup("c", "db", "user").map((t) => t.name)).toEqual(["--api2User__Profile-"]);
  });

  it("merges indexed and tree metadata without losing the last unique result or leaking other scopes", () => {
    const { lookupLocalCompletionTables: lookup, indexCompletionTables } = completion([table("orders", { type: "materialized_view", comment: "current" }), table("users"), table("orders", { schema: "other" }), table("abc", { catalog: "external" })]);
    indexCompletionTables("c", "db", "app", [{ name: "orders", type: "view" }]);
    expect(lookup("c", "db", "", 2, "APP")).toMatchObject([{ name: "orders", type: "materialized_view", comment: "current" }, { name: "users" }]);
    expect(lookup("c", "db", "orders").map((t) => t.schema)).toEqual(["app", "other"]);
    expect(lookup("c", "db", "", 2, "app", "external").map((t) => t.name)).toEqual(["abc"]);
  });
});

describe("Oracle 同名表补全 (#17226)", () => {
  const sql = "SELECT * FROM tabl";

  it("侧栏先加载其他模式时仍优先选中当前表，并保留其他模式及表注释", () => {
    const { lookupLocalCompletionTables } = completion([table("TABLE_NAME", { schema: "HISTORY", comment: "归档" }), table("TABLE_NAME", { schema: "APP" })]);
    const tables = lookupLocalCompletionTables("c", "db", "tabl");
    const items = buildSqlCompletionItems(sql, sql.length, { databaseType: "oracle", currentSchema: "APP", tables, columnsByTable: new Map() }).filter((item) => item.type === "table");

    expect(items.map(({ detail, apply }) => [detail, apply])).toEqual([
      ["APP.TABLE_NAME", "TABLE_NAME"],
      ["HISTORY.TABLE_NAME  → 归档", "HISTORY.TABLE_NAME"],
    ]);
  });

  it("切换模式后不复用旧模式的插入文本和排序，也不改写共享索引", () => {
    const { indexCompletionTables, lookupLocalCompletionTables } = completion([]);
    indexCompletionTables("c", "db", "HISTORY", [
      { name: "TABLE_NAME", schema: "HISTORY", type: "table", applyName: "TABLE_NAME", detail: "HISTORY · table", boost: 2400 },
      { name: "TABLE_NAME", schema: "APP", type: "table", applyName: "APP.TABLE_NAME", detail: "APP · table", boost: 0 },
    ]);
    const tables = lookupLocalCompletionTables("c", "db", "tabl");
    const suggestions = (currentSchema: string) =>
      buildSqlCompletionItems(sql, sql.length, { databaseType: "oracle", currentSchema, tables, columnsByTable: new Map() })
        .filter((item) => item.type === "table")
        .map(({ detail, apply }) => [detail, apply]);

    expect(suggestions("APP")).toEqual([
      ["APP · table", "TABLE_NAME"],
      ["HISTORY · table", "HISTORY.TABLE_NAME"],
    ]);
    expect(suggestions("HISTORY")).toEqual([
      ["HISTORY · table", "TABLE_NAME"],
      ["APP · table", "APP.TABLE_NAME"],
    ]);
    expect(tables.map((table) => table.applyName)).toEqual(["TABLE_NAME", "APP.TABLE_NAME"]);
  });

  it.each([
    ["collision", ["TABLE_NAME", "HISTORY.TABLE_NAME"]],
    ["never", ["TABLE_NAME", "TABLE_NAME"]],
    ["always", ["APP.TABLE_NAME", "HISTORY.TABLE_NAME"]],
  ] as const)("两个模式各自缓存了裸表名时仍保留两个目标，遵循 %s 设置", (tableCompletionSchemaQualification, expected) => {
    const { indexCompletionTables, lookupLocalCompletionTables } = completion([]);
    for (const schema of ["HISTORY", "APP"]) {
      indexCompletionTables("c", "db", schema, [{ name: "TABLE_NAME", schema, type: "table", applyName: "TABLE_NAME", boost: 2400 }]);
    }
    const tables = lookupLocalCompletionTables("c", "db", "tabl");
    const items = buildSqlCompletionItems(sql, sql.length, { databaseType: "oracle", currentSchema: "APP", tables, columnsByTable: new Map(), tableCompletionSchemaQualification }).filter((item) => item.type === "table");

    expect(items.map((item) => item.apply)).toEqual(expected);
  });

  it("保留显式数据库链接，已输入模式时不重复添加限定", () => {
    const { indexCompletionTables, lookupLocalCompletionTables } = completion([table("TABLE_NAME", { schema: "APP" })]);
    indexCompletionTables("c", "db", "HISTORY", [{ name: "TABLE_NAME", schema: "HISTORY", type: "table", applyName: "HISTORY.TABLE_NAME@ARCHIVE" }]);
    const options = { databaseType: "oracle" as const, currentSchema: "APP", columnsByTable: new Map() };
    const tables = lookupLocalCompletionTables("c", "db", "tabl");
    const items = buildSqlCompletionItems(sql, sql.length, { ...options, tables }).filter((item) => item.type === "table");
    expect(items.map((item) => item.apply)).toEqual(["TABLE_NAME", "HISTORY.TABLE_NAME@ARCHIVE"]);

    const scopedSql = "SELECT * FROM APP.tabl";
    const scoped = lookupLocalCompletionTables("c", "db", "tabl", 200, "APP");
    const scopedItems = buildSqlCompletionItems(scopedSql, scopedSql.length, { ...options, tables: scoped, tableCompletionSchemaQualification: "always" }).filter((item) => item.type === "table");
    expect(scopedItems.map((item) => item.apply)).toEqual(["TABLE_NAME"]);
  });
});

import { describe, it, expect } from "vitest";
import { buildOracleCompileSql, oracleCompileUnsupportedReason, readAllOracleInvalidObjects } from "../oracleInvalidObjects";
import { damengInvalidObjectsTarget } from "../damengCompileSql";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const config = { id: "dm", db_type: "dameng" } as ConnectionConfig;
const node = { type: "schema", database: "MAIN", schema: "App", connectionId: "dm" } as TreeNode;
describe("达梦无效对象", () => {
  it("选择模式时保留连接数据库，库节点取当前库并拒绝只读连接", () => {
    expect(damengInvalidObjectsTarget(config, node)).toEqual({ connectionId: "dm", database: "MAIN", schema: "App" });
    expect(damengInvalidObjectsTarget(config, { ...node, type: "database", schema: undefined })?.schema).toBe("MAIN");
    expect(damengInvalidObjectsTarget({ ...config, read_only: true }, node)).toBeNull();
    expect(damengInvalidObjectsTarget(config, { ...node, type: "table" })).toBeNull();
    expect(damengInvalidObjectsTarget({ ...config, db_type: "oracle" }, node)).toBeNull();
  });
  it("限定编译类型并转义所有者和对象名称", () => {
    for (const type of ["PROCEDURE", "FUNCTION", "VIEW"]) expect(buildOracleCompileSql("dameng", 'S"1', { type, name: "P.1" })).toBe(`ALTER ${type} "S""1"."P.1" COMPILE`);
    for (const type of ["TRIGGER", "TYPE BODY", "SYNONYM", "PACKAGE BODY", "MATERIALIZED VIEW"]) expect(oracleCompileUnsupportedReason("dameng", type)).toBe("unsupported-on-engine");
  });
  it("只读取所选模式中的无效对象", async () => {
    const found = await readAllOracleInvalidObjects(async (sql) => {
      expect(sql).toContain("OWNER = 'App' AND STATUS = 'INVALID'");
      return { affected_rows: 0, execution_time_ms: 1, columns: ["OWNER", "OBJECT_NAME", "OBJECT_TYPE", "OBJECT_ID", "LAST_DDL_TIME"], rows: [["App", "P", "PROCEDURE", "81", "2026-10-01 18:00:00"]] };
    }, "App");
    expect(found[0]).toMatchObject({ owner: "App", name: "P", objectId: "81" });
  });
});

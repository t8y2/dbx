// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { it, expect, afterEach } from "vitest";
import { acceptsSqlTarget } from "@/lib/sql/mixedExecutionTargets";
import { useSqlExecutionTargetGroupStore } from "../sqlExecutionTargetGroupStore";
import type { DatabaseType } from "@/types/database";
afterEach(() => {
  localStorage.clear();
  setActivePinia(undefined);
});
it("keeps normal groups homogeneous and excludes non-SQL or unresolved targets", () => {
  expect(acceptsSqlTarget("mysql", "oracle")).toBe(false);
  expect(acceptsSqlTarget("redis", "redis")).toBe(true);
  expect(acceptsSqlTarget("mysql", "oracle", true)).toBe(true);
  expect(acceptsSqlTarget("oracle", "dameng", true)).toBe(true);
  expect(acceptsSqlTarget("mysql", "redis", true)).toBe(false);
  expect(acceptsSqlTarget("mongodb", "mysql", true)).toBe(false);
  expect(acceptsSqlTarget("mysql", undefined, true)).toBe(false);
});
it("restores and clones explicitly mixed targets without exposing them as ordinary groups", () => {
  setActivePinia(createPinia());
  const store = useSqlExecutionTargetGroupStore();
  const targets = ["mysql", "oracle", "gaussdb", "dameng"].map((connectionId) => ({ connectionId, database: "demo" }));
  const resolveDatabaseType = (item: { connectionId: string }) => item.connectionId as DatabaseType;
  const input = { name: "demo", databaseType: "mysql" as const, targets, resolveDatabaseType };
  expect(() => store.createGroup(input)).toThrow();
  const group = store.createGroup({ ...input, mixedDatabaseTypes: true });
  expect(store.getGroupsByDatabaseType("mysql")).toHaveLength(0);
  expect(store.cloneGroup(group.id, "copy", undefined, resolveDatabaseType)?.mixedDatabaseTypes).toBe(true);
  expect(() => store.updateGroup(group.id, { targets, resolveDatabaseType: () => "redis" })).toThrow();
  setActivePinia(createPinia());
  const restored = useSqlExecutionTargetGroupStore().getGroup(group.id);
  expect(restored?.mixedDatabaseTypes).toBe(true);
  expect(restored?.targets.map((t) => t.connectionId)).toEqual(["mysql", "oracle", "gaussdb", "dameng"]);
});

it("uses shared execution and SQL script capabilities for mixed targets", () => {
  for (const type of ["clickhouse", "duckdb", "redshift", "doris", "starrocks", "highgo", "vastbase", "db2", "informix", "saphana", "teradata", "snowflake", "trino", "hive", "jdbc"] as const) expect(acceptsSqlTarget("mysql", type, true), type).toBe(true);
  for (const type of ["redis", "mongodb", "neo4j", "nebula", "etcd"] as const) expect(acceptsSqlTarget(type, "mysql", true), type).toBe(false);
});

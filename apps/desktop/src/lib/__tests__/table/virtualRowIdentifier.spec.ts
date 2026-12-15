// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import {
  applyVirtualRowIdentifier,
  declaredRowIdentifierColumns,
  effectiveVirtualRowIdentifierColumns,
  inspectStoredVirtualRowIdentifier,
  isStaleVirtualRowIdentifier,
  loadVirtualRowIdentifier,
  mergeRowIdentifierColumns,
  pruneUnresolvableVirtualRowIdentifier,
  readStoredVirtualRowIdentifier,
  readVirtualRowIdentifier,
  snapshotStoredVirtualRowIdentifier,
  removeVirtualRowIdentifier,
  saveVirtualRowIdentifier,
  supportsAdditionalVirtualRowIdentifier,
  tableDataVirtualRowIdentifierScope,
  virtualRowIdentifierScopeKey,
} from "@/lib/table/virtualRowIdentifier";
import type { ColumnInfo } from "@/types/database";

const scope = {
  connectionId: "db2-1",
  database: "MAXIMO",
  schema: "APP",
  tableName: "MAFAPPDATA",
};

function column(name: string): ColumnInfo {
  return { name, data_type: "VARCHAR", is_nullable: true, column_default: null, is_primary_key: false, extra: null };
}

describe("virtualRowIdentifier", () => {
  beforeEach(() => localStorage.clear());

  it("persists a composite key for one exact table scope", () => {
    const columns = [column("TENANT_ID"), column("APP_ID"), column("APP")];

    expect(saveVirtualRowIdentifier(scope, ["TENANT_ID", "APP_ID"], columns)).toBe(true);
    expect(loadVirtualRowIdentifier(scope, columns)).toEqual(["TENANT_ID", "APP_ID"]);
    expect(loadVirtualRowIdentifier({ ...scope, tableName: "OTHER_TABLE" }, columns)).toEqual([]);
    expect(virtualRowIdentifierScopeKey(scope)).not.toBe(virtualRowIdentifierScopeKey({ ...scope, catalog: "ARCHIVE" }));
  });

  it("canonicalizes unambiguous casing and removes a key when a column disappears", () => {
    expect(saveVirtualRowIdentifier(scope, ["app_id"], [column("app_id")])).toBe(true);
    expect(loadVirtualRowIdentifier(scope, [column("APP_ID")])).toEqual(["APP_ID"]);
    expect(loadVirtualRowIdentifier(scope, [column("OTHER_ID")])).toEqual([]);
    expect(loadVirtualRowIdentifier(scope, [column("APP_ID")])).toEqual([]);
  });

  it("rejects empty, duplicate, and unknown column selections", () => {
    const columns = [column("ID"), column("NAME")];

    expect(saveVirtualRowIdentifier(scope, [], columns)).toBe(false);
    expect(saveVirtualRowIdentifier(scope, ["ID", "ID"], columns)).toBe(false);
    expect(saveVirtualRowIdentifier(scope, ["MISSING"], columns)).toBe(false);
    expect(loadVirtualRowIdentifier(scope, columns)).toEqual([]);
  });

  it("saves a MySQL table data tab key under the scope its metadata load reads", () => {
    const tabScope = { connectionId: "mysql-1", database: "shop", tableName: "orders" };
    const columns = [column("k1"), column("k2")];

    expect(saveVirtualRowIdentifier(tableDataVirtualRowIdentifierScope({ db_type: "mysql" }, tabScope), ["k1"], columns)).toBe(true);

    // Data tab metadata loads send the MySQL database name as the schema.
    expect(loadVirtualRowIdentifier({ ...tabScope, schema: "shop" }, columns)).toEqual(["k1"]);
  });

  it("keeps an explicit schema for schema-aware table data tabs", () => {
    const tabScope = { connectionId: "pg-1", database: "app", schema: "sales", tableName: "orders" };

    expect(tableDataVirtualRowIdentifierScope({ db_type: "postgres" }, tabScope)).toEqual(tabScope);
  });

  it("clears a persisted key", () => {
    const columns = [column("ID")];
    expect(saveVirtualRowIdentifier(scope, ["ID"], columns)).toBe(true);

    removeVirtualRowIdentifier(scope);

    expect(loadVirtualRowIdentifier(scope, columns)).toEqual([]);
  });

  it("appends virtual columns after the automatic identifier with case-insensitive dedupe", () => {
    expect(mergeRowIdentifierColumns(["ID"], ["email", "id"], [column("ID"), column("email")])).toEqual(["ID", "email"]);
    // PostgreSQL can hold both quoted "ID" and unquoted id as distinct columns.
    expect(mergeRowIdentifierColumns(["ID"], ["id"], [column("ID"), column("id")])).toEqual(["ID", "id"]);
    expect(applyVirtualRowIdentifier(["id"], ["tenant_id", "ID"], [column("id"), column("tenant_id")], "postgres", "TABLE")).toEqual(["id", "tenant_id"]);
  });

  it("keeps virtual columns as the complete identifier for keyless tables", () => {
    expect(applyVirtualRowIdentifier([], ["tenant_id", "code"], [column("tenant_id"), column("code")], "postgres", "TABLE")).toEqual(["tenant_id", "code"]);
    expect(effectiveVirtualRowIdentifierColumns([], ["tenant_id"], "postgres", "TABLE")).toEqual(["tenant_id"]);
  });

  it("does not append virtual columns to synthetic or custom locators", () => {
    expect(supportsAdditionalVirtualRowIdentifier("oracle", ["__DBX_ROWID"], "TABLE")).toBe(false);
    expect(supportsAdditionalVirtualRowIdentifier("postgres", ["__DBX_ROWID"], "TABLE")).toBe(false);
    expect(supportsAdditionalVirtualRowIdentifier("salesforce", ["Id"], "TABLE")).toBe(false);
    expect(supportsAdditionalVirtualRowIdentifier("mysql", [], "TABLE")).toBe(false);
    expect(supportsAdditionalVirtualRowIdentifier("mysql", ["id"], "TABLE")).toBe(true);

    expect(applyVirtualRowIdentifier(["__DBX_ROWID"], ["email"], [column("email")], "oracle", "TABLE")).toEqual(["__DBX_ROWID"]);
    expect(applyVirtualRowIdentifier(["Id"], ["email"], [column("email")], "salesforce", "TABLE")).toEqual(["Id"]);
    expect(effectiveVirtualRowIdentifierColumns(["__DBX_ROWID"], ["email"], "oracle", "TABLE")).toEqual([]);
  });

  it("separates declared primary keys from merged effective predicates", () => {
    expect(declaredRowIdentifierColumns({ primaryKeys: ["id", "email"], automaticRowIdentifier: ["id"] })).toEqual(["id"]);
    expect(declaredRowIdentifierColumns({ primaryKeys: ["email"], automaticRowIdentifier: [] })).toEqual(["email"]);
    expect(declaredRowIdentifierColumns({ primaryKeys: ["id", "email"] })).toEqual(["id", "email"]);
  });

  it("reads persisted columns without deleting a key for a partial column projection", () => {
    const columns = [column("ID"), column("EMAIL")];
    expect(saveVirtualRowIdentifier(scope, ["EMAIL"], columns)).toBe(true);

    expect(readStoredVirtualRowIdentifier(scope)).toEqual(["EMAIL"]);
    expect(loadVirtualRowIdentifier(scope, columns)).toEqual(["EMAIL"]);
    expect(readStoredVirtualRowIdentifier({ ...scope, tableName: "OTHER" })).toEqual([]);
  });

  it("flags stored virtual key changes and unresolvable entries against rendered metadata", () => {
    const columns = [column("ID"), column("EMAIL"), column("CODE")];
    const target = { columns, automaticRowIdentifier: ["ID"], primaryKeys: ["ID", "EMAIL"], virtualPrimaryKeys: ["EMAIL"] };

    saveVirtualRowIdentifier(scope, ["EMAIL"], columns);
    expect(isStaleVirtualRowIdentifier(scope, target, "postgres")).toBe(false);

    saveVirtualRowIdentifier(scope, ["EMAIL", "CODE"], columns);
    expect(isStaleVirtualRowIdentifier(scope, target, "postgres")).toBe(true);

    const partialColumns = [column("ID"), column("EMAIL")];
    expect(inspectStoredVirtualRowIdentifier(scope, partialColumns)).toEqual({ present: true, columns: ["EMAIL", "CODE"], resolvable: false });
    expect(isStaleVirtualRowIdentifier(scope, { columns: partialColumns, automaticRowIdentifier: ["ID"], virtualPrimaryKeys: ["EMAIL"] }, "postgres")).toBe(true);

    removeVirtualRowIdentifier(scope);
    expect(isStaleVirtualRowIdentifier(scope, target, "postgres")).toBe(true);
  });

  it("reads unresolvable keys non-destructively and prunes only an unchanged snapshot", () => {
    const columns = [column("ID"), column("EMAIL"), column("CODE")];
    const partialColumns = [column("ID"), column("EMAIL")];

    saveVirtualRowIdentifier(scope, ["CODE"], columns);
    expect(readVirtualRowIdentifier(scope, partialColumns)).toEqual([]);
    expect(readStoredVirtualRowIdentifier(scope)).toEqual(["CODE"]);

    // Another tab replaced the configuration after this load snapshot started.
    const staleSnapshot = snapshotStoredVirtualRowIdentifier(scope);
    saveVirtualRowIdentifier(scope, ["EMAIL", "CODE"], columns);
    expect(pruneUnresolvableVirtualRowIdentifier(scope, partialColumns, staleSnapshot)).toBe(false);
    expect(readStoredVirtualRowIdentifier(scope)).toEqual(["EMAIL", "CODE"]);

    const currentSnapshot = snapshotStoredVirtualRowIdentifier(scope);
    expect(pruneUnresolvableVirtualRowIdentifier(scope, [column("ID"), column("EMAIL")], currentSnapshot)).toBe(true);
    expect(readStoredVirtualRowIdentifier(scope)).toEqual([]);
  });

  it("never prunes a stored key from an empty column list", () => {
    const columns = [column("ID"), column("EMAIL")];
    expect(saveVirtualRowIdentifier(scope, ["EMAIL"], columns)).toBe(true);

    // An empty metadata response proves nothing about the configured column, so
    // even an unchanged snapshot must not delete the entry.
    expect(pruneUnresolvableVirtualRowIdentifier(scope, [], snapshotStoredVirtualRowIdentifier(scope))).toBe(false);
    expect(readStoredVirtualRowIdentifier(scope)).toEqual(["EMAIL"]);
    expect(pruneUnresolvableVirtualRowIdentifier(scope, [], null)).toBe(false);
    expect(readStoredVirtualRowIdentifier(scope)).toEqual(["EMAIL"]);
  });
});

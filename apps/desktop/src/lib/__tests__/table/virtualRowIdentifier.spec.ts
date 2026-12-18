// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import {
  applyVirtualRowIdentifier,
  canonicalVirtualRowIdentifierScope,
  confirmedVirtualRowIdentifierScopeForColumns,
  declaredRowIdentifierColumns,
  hasVirtualRowIdentifierCanonicalCandidate,
  effectiveVirtualRowIdentifierColumns,
  inspectStoredVirtualRowIdentifier,
  inspectVirtualRowIdentifier,
  isStaleVirtualRowIdentifier,
  loadVirtualRowIdentifier,
  markVirtualRowIdentifierCleared,
  mergeRowIdentifierColumns,
  pruneUnresolvableVirtualRowIdentifier,
  readStoredVirtualRowIdentifier,
  readVirtualRowIdentifier,
  removeVirtualRowIdentifier,
  resolveVirtualRowIdentifierScope,
  snapshotStoredVirtualRowIdentifier,
  saveVirtualRowIdentifier,
  supportsAdditionalVirtualRowIdentifier,
  supportsVirtualRowIdentifierConfiguration,
  tableDataVirtualRowIdentifierScope,
  virtualRowIdentifierScopeForColumns,
  virtualRowIdentifierScopeKey,
  virtualRowIdentifierScopeResolutionForColumns,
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

  it("resolves one canonical scope across engine defaults and resolved schemas", () => {
    const unqualified = { connectionId: "resolved-1", database: "app", tableName: "orders" };

    expect(canonicalVirtualRowIdentifierScope({ db_type: "postgres" }, unqualified, "sales")).toEqual({ ...unqualified, schema: "sales" });
    expect(canonicalVirtualRowIdentifierScope({ db_type: "postgres" }, { ...unqualified, schema: "explicit" }, "sales")).toEqual({ ...unqualified, schema: "explicit" });
    expect(canonicalVirtualRowIdentifierScope({ db_type: "sqlserver" }, { ...unqualified, schema: "dbo" })).toEqual({ ...unqualified, schema: "dbo" });
    expect(canonicalVirtualRowIdentifierScope({ db_type: "sqlserver" }, unqualified, "sales")).toEqual({ ...unqualified, schema: "sales" });
    expect(canonicalVirtualRowIdentifierScope({ db_type: "mysql" }, unqualified)).toEqual({ ...unqualified, schema: "app" });
    // Without connection metadata and without an explicit/resolved schema the
    // plain scope is preserved (query-result/joined surfaces rely on this).
    expect(canonicalVirtualRowIdentifierScope(undefined, unqualified)).toEqual(unqualified);
    expect(virtualRowIdentifierScopeForColumns({ db_type: "postgres" }, unqualified, [{ resolved_schema: "sales" }])).toEqual({ ...unqualified, schema: "sales" });
  });

  it("treats unresolved schema-aware empty schemas as unconfirmed but keeps legitimate empty schemas", () => {
    const unqualified = { connectionId: "resolved-1", database: "app", tableName: "orders" };

    expect(resolveVirtualRowIdentifierScope({ db_type: "postgres" }, unqualified)).toEqual({
      scope: { ...unqualified, schema: "" },
      confirmed: false,
    });
    expect(confirmedVirtualRowIdentifierScopeForColumns({ db_type: "postgres" }, unqualified, [{ resolved_schema: "sales" }])).toEqual({ ...unqualified, schema: "sales" });
    expect(confirmedVirtualRowIdentifierScopeForColumns({ db_type: "postgres" }, unqualified, [{ resolved_schema: undefined }])).toBeUndefined();
    expect(virtualRowIdentifierScopeResolutionForColumns({ db_type: "kwdb" }, unqualified, [{ resolved_schema: undefined }]).confirmed).toBe(false);
    // Schema-aware non-tree engines resolve unqualified relations in their own
    // session namespace; the metadata fallback (service/database name, dbo) is
    // not proof of the relation's owner schema.
    for (const connection of [{ db_type: "oracle" }, { db_type: "dameng" }, { db_type: "sqlserver" }, { db_type: "sqlserver", driver_profile: "sqlserver-legacy" }] as const) {
      expect(resolveVirtualRowIdentifierScope(connection, unqualified)).toEqual({
        scope: { ...unqualified, schema: "" },
        confirmed: false,
      });
    }
    // Spanner's default GoogleSQL schema is legitimately empty.
    expect(resolveVirtualRowIdentifierScope({ db_type: "spanner" }, unqualified)).toEqual({
      scope: { ...unqualified, schema: "" },
      confirmed: true,
    });
    expect(resolveVirtualRowIdentifierScope({ db_type: "mysql" }, unqualified)).toEqual({
      scope: { ...unqualified, schema: "app" },
      confirmed: true,
    });
  });

  it("treats unresolved schema-aware empty schemas as unconfirmed but keeps legitimate empty schemas and explicit owner schemas", () => {
    const unqualified = { connectionId: "resolved-1", database: "app", tableName: "orders" };
    const columns = [column("id"), column("email")];
    saveVirtualRowIdentifier({ ...unqualified, schema: "SCOTT" }, ["email"], columns);

    const oracleResolution = resolveVirtualRowIdentifierScope({ db_type: "oracle" }, unqualified);
    expect(oracleResolution).toEqual({ scope: { ...unqualified, schema: "" }, confirmed: false });
    expect(hasVirtualRowIdentifierCanonicalCandidate(oracleResolution.scope)).toBe(true);
    expect(resolveVirtualRowIdentifierScope({ db_type: "oracle" }, { ...unqualified, schema: "SCOTT" })).toEqual({
      scope: { ...unqualified, schema: "SCOTT" },
      confirmed: true,
    });
    expect(virtualRowIdentifierScopeForColumns({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" }, unqualified, [{ resolved_schema: "sales" }])).toEqual({
      ...unqualified,
      schema: "sales",
    });
  });

  it("keeps an unresolved schema-aware empty-schema entry pending instead of canonical", () => {
    const columns = [column("id"), column("email")];
    const unresolved = { connectionId: "pg-1", database: "app", schema: "", tableName: "users" };
    expect(saveVirtualRowIdentifier(unresolved, ["email"], columns)).toBe(true);

    const lookup = inspectVirtualRowIdentifier(unresolved, columns, [], { canonicalConfirmed: false });

    expect(lookup.state.present).toBe(false);
    expect(lookup.legacyPending).toBe(true);
    expect(lookup.legacyColumns).toEqual(["email"]);

    // Once the real schema arrives, the shared empty-schema entry stays pending.
    const resolved = { ...unresolved, schema: "sales" };
    expect(inspectVirtualRowIdentifier(resolved, columns, [unresolved])).toMatchObject({
      legacyPending: true,
      legacyColumns: ["email"],
    });
  });

  it("detects canonical candidates under another schema for unresolved relations", () => {
    const columns = [column("id"), column("tenant_id")];
    const unresolved = { connectionId: "pg-1", database: "app", schema: "", tableName: "users" };
    const unresolvedOrders = { ...unresolved, tableName: "orders" };
    expect(saveVirtualRowIdentifier({ ...unresolved, schema: "sales" }, ["tenant_id"], columns)).toBe(true);
    expect(hasVirtualRowIdentifierCanonicalCandidate(unresolved)).toBe(true);
    expect(hasVirtualRowIdentifierCanonicalCandidate(unresolvedOrders)).toBe(false);
    // A legacy empty-schema entry is not a confirmed canonical candidate.
    expect(saveVirtualRowIdentifier(unresolvedOrders, ["tenant_id"], columns)).toBe(true);
    expect(hasVirtualRowIdentifierCanonicalCandidate(unresolvedOrders)).toBe(false);
    removeVirtualRowIdentifier({ ...unresolved, schema: "sales" });
    expect(hasVirtualRowIdentifierCanonicalCandidate(unresolved)).toBe(false);
  });

  it("matches case-variant canonical candidates for SQL Server unresolved relations", () => {
    const columns = [column("id"), column("tenant_id")];
    const queryScope = { connectionId: "mssql-1", database: "app", schema: "", tableName: "users" };
    saveVirtualRowIdentifier({ ...queryScope, schema: "sales", tableName: "Users" }, ["tenant_id"], columns);

    // Case-sensitive engines keep distinct relations apart; SQL Server
    // identifiers may resolve case-insensitively (collation-dependent), so the
    // guard must still fail closed.
    expect(hasVirtualRowIdentifierCanonicalCandidate(queryScope)).toBe(false);
    expect(hasVirtualRowIdentifierCanonicalCandidate(queryScope, { caseInsensitiveTableName: true })).toBe(true);
  });

  it("limits virtual key configuration to keyless tables and supported additional predicates", () => {
    expect(supportsVirtualRowIdentifierConfiguration("postgres", [], "TABLE")).toBe(true);
    expect(supportsVirtualRowIdentifierConfiguration("postgres", ["id"], "TABLE")).toBe(true);
    expect(supportsVirtualRowIdentifierConfiguration("mysql", ["id"], "TABLE")).toBe(true);
    expect(supportsVirtualRowIdentifierConfiguration("oracle", ["__DBX_ROWID"], "TABLE")).toBe(false);
    expect(supportsVirtualRowIdentifierConfiguration("mongodb", ["_id"], "COLLECTION")).toBe(false);
  });

  it("keeps legacy empty-schema configs pending until explicitly confirmed or cleared", () => {
    const columns = [column("id"), column("email"), column("status")];
    const canonical = { connectionId: "pg-1", database: "app", schema: "public", tableName: "users" };
    const legacy = { ...canonical, schema: "" };

    expect(saveVirtualRowIdentifier(legacy, ["email"], columns)).toBe(true);
    // Legacy entries are reported, never applied automatically.
    expect(readVirtualRowIdentifier(canonical, columns)).toEqual([]);
    expect(inspectVirtualRowIdentifier(canonical, columns, [legacy])).toMatchObject({
      legacyPending: true,
      legacyColumns: ["email"],
      legacyResolvable: true,
    });

    // Explicit confirmation writes the canonical scope and clears pending.
    expect(saveVirtualRowIdentifier(canonical, ["status"], columns)).toBe(true);
    expect(readVirtualRowIdentifier(canonical, columns)).toEqual(["status"]);
    expect(inspectVirtualRowIdentifier(canonical, columns, [legacy])).toMatchObject({ legacyPending: false });
    // The ambiguous legacy entry is left untouched for other schemas.
    expect(readStoredVirtualRowIdentifier(legacy)).toEqual(["email"]);

    // Explicit clear tombstones the canonical scope and cannot resurrect legacy.
    expect(markVirtualRowIdentifierCleared(canonical)).toBe(true);
    expect(readVirtualRowIdentifier(canonical, columns)).toEqual([]);
    expect(inspectVirtualRowIdentifier(canonical, columns, [legacy])).toMatchObject({ legacyPending: false });
    expect(readStoredVirtualRowIdentifier(legacy)).toEqual(["email"]);

    // Re-applying after a clear removes the tombstone.
    expect(saveVirtualRowIdentifier(canonical, ["status"], columns)).toBe(true);
    expect(readVirtualRowIdentifier(canonical, columns)).toEqual(["status"]);
    expect(inspectVirtualRowIdentifier(canonical, columns, [legacy])).toMatchObject({ legacyPending: false });
  });

  it("does not let legacy empty-schema configs leak across same-named schemas", () => {
    const columns = [column("id"), column("email"), column("status")];
    const sales = { connectionId: "pg-1", database: "app", schema: "sales", tableName: "users" };
    const other = { ...sales, schema: "other" };
    const legacy = { ...sales, schema: "" };

    expect(saveVirtualRowIdentifier(legacy, ["email"], columns)).toBe(true);
    expect(inspectVirtualRowIdentifier(sales, columns, [legacy])).toMatchObject({ legacyPending: true, legacyColumns: ["email"] });
    expect(inspectVirtualRowIdentifier(other, columns, [legacy])).toMatchObject({ legacyPending: true, legacyColumns: ["email"] });
    expect(readVirtualRowIdentifier(sales, columns)).toEqual([]);
    expect(readVirtualRowIdentifier(other, columns)).toEqual([]);

    // Clearing one schema leaves the legacy entry and other schema pending.
    expect(markVirtualRowIdentifierCleared(sales)).toBe(true);
    expect(inspectVirtualRowIdentifier(sales, columns, [legacy])).toMatchObject({ legacyPending: false });
    expect(inspectVirtualRowIdentifier(other, columns, [legacy])).toMatchObject({ legacyPending: true });
    expect(readStoredVirtualRowIdentifier(legacy)).toEqual(["email"]);

    // Confirmations are isolated per canonical scope.
    expect(saveVirtualRowIdentifier(other, ["status"], columns)).toBe(true);
    expect(readVirtualRowIdentifier(other, columns)).toEqual(["status"]);
    expect(readVirtualRowIdentifier(sales, columns)).toEqual([]);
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

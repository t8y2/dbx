import { describe, expect, it } from "vitest";
import {
  completionColumnNamesMatch,
  isMissingTableMetadataError,
  isSqlServerTempTableName,
  overlaySessionCompletionColumns,
  sessionObjectCacheSuffix,
  sessionObjectQuerySchema,
  sessionTempResolution,
  sessionTempTableDetail,
  sessionTempTableSchema,
  supportsSessionObjectColumns,
} from "@/lib/sql/sessionObjectCompletion";
import { clearSessionTempTables, completionInvalidationNamesAfterSql, isSessionTempTable, pendingOnCommitDropTableNames, rememberSessionTempTablesAfterSql, sessionTempTableNames } from "@/lib/sql/sessionTempTableLifecycle";

describe("sessionObjectCompletion", () => {
  it("limits session-object column reads to engines with session temp tables", () => {
    expect(supportsSessionObjectColumns("mysql")).toBe(true);
    expect(supportsSessionObjectColumns("postgres")).toBe(true);
    expect(supportsSessionObjectColumns("sqlite")).toBe(true);
    expect(supportsSessionObjectColumns("sqlserver")).toBe(true);
    expect(supportsSessionObjectColumns("oracle")).toBe(false);
  });

  it("detects SQL Server local and global temp table names", () => {
    expect(isSqlServerTempTableName("#stage")).toBe(true);
    expect(isSqlServerTempTableName("##global_stage")).toBe(true);
    expect(isSqlServerTempTableName("[#stage]")).toBe(true);
    expect(isSqlServerTempTableName("orders")).toBe(false);
  });

  it("scopes session-object cache keys by tab session", () => {
    expect(sessionObjectCacheSuffix({ clientSessionId: "tab-1", sessionObject: true })).toBe(":session:tab-1:unqualified");
    expect(sessionObjectCacheSuffix({ clientSessionId: "tab-1", sessionObject: true, unqualified: false })).toBe(":session:tab-1:qualified");
    expect(sessionObjectCacheSuffix({ clientSessionId: "tab-1" })).toBe("");
  });

  it("uses empty schema for unqualified PostgreSQL session-object lookups", () => {
    expect(sessionObjectQuerySchema("postgres", "public", true)).toBe("");
    expect(sessionObjectQuerySchema("postgres", "analytics", false)).toBe("analytics");
    expect(sessionObjectQuerySchema("mysql", "app", true)).toBe("app");
    expect(sessionObjectQuerySchema("sqlite", "main", true)).toBe("");
    expect(sessionObjectQuerySchema("sqlite", "main", false)).toBe("main");
    expect(sessionObjectQuerySchema("postgres", "pg_temp", false)).toBe("pg_temp");
    expect(sessionObjectQuerySchema("sqlite", "temp", false)).toBe("temp");
  });

  it("keeps qualification in temp-table resolution for PostgreSQL and SQLite, but not MySQL", () => {
    expect(sessionTempResolution("postgres", "events", "public", true)).toBe("session-first");
    expect(sessionTempResolution("postgres", "events", "public", false)).toBe("catalog");
    expect(sessionTempResolution("postgres", "events", "pg_temp", false)).toBe("session-first");
    expect(sessionTempResolution("sqlite", "events", "main", true)).toBe("session-first");
    expect(sessionTempResolution("sqlite", "events", "main", false)).toBe("catalog");
    expect(sessionTempResolution("sqlite", "events", "temp", false)).toBe("session-first");
    expect(sessionTempResolution("sqlite", "events", "", true)).toBe("session-first");
    expect(sessionTempResolution("sqlite", "events", undefined, true)).toBe("session-first");
    expect(sessionTempResolution("sqlite", "events", "", false)).toBe("catalog");
    expect(sessionTempResolution("sqlite", "events", undefined, false)).toBe("catalog");
    expect(sessionTempResolution("mysql", "events", "app", true)).toBe("session-first");
    expect(sessionTempResolution("mysql", "events", "app", false)).toBe("session-first");
    expect(sessionTempTableSchema("sqlite")).toBe("temp");
    expect(sessionTempTableSchema("postgres")).toBe("pg_temp");
    expect(sessionTempTableDetail("sqlite", "events")).toBe("temp.events");
    expect(sessionTempTableDetail("mysql", "events")).toBe("temporary table");
    expect(completionColumnNamesMatch([{ name: "temp_id" }], [{ name: "perm_id" }])).toBe(false);
  });

  it("recognizes missing-table metadata errors and ignores timeouts", () => {
    expect(isMissingTableMetadataError(new Error("Table 'app.tmp_live' doesn't exist"))).toBe(true);
    expect(isMissingTableMetadataError(new Error("ERROR 1146 (42S02)"))).toBe(true);
    expect(isMissingTableMetadataError(new Error("metadata request timed out"))).toBe(false);
  });

  it("overlays this tab's session columns onto the shared diagnostic keys", () => {
    const columnsByTable = new Map<string, { name: string }[]>([
      ["perm_orders", [{ name: "id" }]],
      ["tmp_live:unqualified:session:tab-1", [{ name: "amount" }]],
      ["tmp_live:unqualified:quoted:s=0:t=1:session:tab-1", [{ name: "quoted" }]],
      ["tmp_live:session:tab-2:unqualified", [{ name: "other" }]],
    ]);
    const overlay = overlaySessionCompletionColumns(columnsByTable, "tab-1");
    expect(overlay.get("tmp_live")).toEqual([{ name: "quoted" }]);
    expect(overlay.get("perm_orders")).toEqual([{ name: "id" }]);
    expect(columnsByTable.has("tmp_live")).toBe(false);
  });
});

describe("sessionTempTableLifecycle", () => {
  it("keeps ON COMMIT DROP tables until the transaction ends", () => {
    expect(
      completionInvalidationNamesAfterSql({
        connectionId: "pg-1",
        clientSessionId: "tab-1",
        sql: "CREATE TEMP TABLE events (temp_id int) ON COMMIT DROP;",
        ddlNames: ["events"],
        transactionStillOpen: true,
      }),
    ).toEqual(["events"]);
    expect(pendingOnCommitDropTableNames("pg-1", "tab-1")).toEqual(["events"]);
    expect(
      completionInvalidationNamesAfterSql({
        connectionId: "pg-1",
        clientSessionId: "tab-1",
        sql: "COMMIT;",
        ddlNames: [],
        transactionStillOpen: false,
      }),
    ).toEqual(["events"]);
    expect(pendingOnCommitDropTableNames("pg-1", "tab-1")).toEqual([]);
    completionInvalidationNamesAfterSql({
      connectionId: "pg-1",
      clientSessionId: "tab-3",
      sql: "BEGIN;",
      ddlNames: [],
      transactionStillOpen: false,
    });
    completionInvalidationNamesAfterSql({
      connectionId: "pg-1",
      clientSessionId: "tab-3",
      sql: "CREATE TEMP TABLE events (temp_id int) ON COMMIT DROP;",
      ddlNames: ["events"],
      transactionStillOpen: false,
    });
    expect(pendingOnCommitDropTableNames("pg-1", "tab-3")).toEqual(["events"]);
    expect(
      completionInvalidationNamesAfterSql({
        connectionId: "pg-1",
        clientSessionId: "tab-3",
        sql: "ROLLBACK TO SAVEPOINT s1;",
        ddlNames: [],
        transactionStillOpen: true,
      }),
    ).toEqual(["events"]);
    expect(pendingOnCommitDropTableNames("pg-1", "tab-3")).toEqual([]);
  });

  it("drops autocommit ON COMMIT DROP tables as soon as the statement finishes", () => {
    expect(
      completionInvalidationNamesAfterSql({
        connectionId: "pg-1",
        clientSessionId: "tab-2",
        sql: "CREATE TEMP TABLE drop_now (id int) ON COMMIT DROP;",
        ddlNames: ["drop_now"],
        transactionStillOpen: false,
      }),
    ).toEqual(["drop_now"]);
    expect(pendingOnCommitDropTableNames("pg-1", "tab-2")).toEqual([]);
  });

  it("remembers session temp tables until they are dropped", () => {
    expect(rememberSessionTempTablesAfterSql("sqlite-1", "tab-temp", "CREATE TEMPORARY TABLE events(temp_id INT);")).toEqual(["events"]);
    expect(sessionTempTableNames("sqlite-1", "tab-temp")).toEqual(["events"]);
    expect(rememberSessionTempTablesAfterSql("sqlite-1", "tab-temp", "DROP TABLE events;")).toEqual([]);
    expect(sessionTempTableNames("sqlite-1", "tab-temp")).toEqual([]);
  });

  it("applies temp-table DDL in statement order and ignores drops of other schemas", () => {
    expect(rememberSessionTempTablesAfterSql("pg-order", "tab", "DROP TABLE IF EXISTS events; CREATE TEMP TABLE events (id int);")).toEqual(["events"]);
    expect(rememberSessionTempTablesAfterSql("pg-order", "tab", "DROP TABLE public.events;")).toEqual(["events"]);
    expect(rememberSessionTempTablesAfterSql("pg-order", "tab", 'CREATE TEMP TABLE "Audit" (id int);')).toEqual(["events", "Audit"]);
    expect(isSessionTempTable("pg-order", "tab", "audit")).toBe(true);
    expect(rememberSessionTempTablesAfterSql("pg-order", "tab", "DROP TABLE pg_temp.events;")).toEqual(["Audit"]);
    clearSessionTempTables("pg-order", "tab");
    expect(sessionTempTableNames("pg-order", "tab")).toEqual([]);
  });

  it("forgets temp tables removed by ROLLBACK or ON COMMIT DROP", () => {
    const sql = "BEGIN; CREATE TEMP TABLE rolled (id int); ROLLBACK;";
    rememberSessionTempTablesAfterSql("pg-tx", "tab", sql);
    completionInvalidationNamesAfterSql({ connectionId: "pg-tx", clientSessionId: "tab", sql, ddlNames: ["rolled"], transactionStillOpen: false });
    expect(sessionTempTableNames("pg-tx", "tab")).toEqual([]);

    const dropNow = "CREATE TEMP TABLE drop_now (id int) ON COMMIT DROP;";
    rememberSessionTempTablesAfterSql("pg-tx", "tab", dropNow);
    completionInvalidationNamesAfterSql({ connectionId: "pg-tx", clientSessionId: "tab", sql: dropNow, ddlNames: ["drop_now"], transactionStillOpen: false });
    expect(sessionTempTableNames("pg-tx", "tab")).toEqual([]);

    rememberSessionTempTablesAfterSql("pg-tx", "other", "CREATE TEMP TABLE kept (id int);");
    clearSessionTempTables("pg-tx");
    expect(sessionTempTableNames("pg-tx", "other")).toEqual([]);
  });
});

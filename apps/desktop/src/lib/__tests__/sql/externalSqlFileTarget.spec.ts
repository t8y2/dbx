// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import {
  activeTabExternalSqlFileTarget,
  EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY,
  EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY,
  forgetExternalSqlFolderTarget,
  forgetExternalSqlFolderTargets,
  formatExternalSqlTargetLabel,
  getExternalSqlFolderTarget,
  listExternalSqlFolderTargets,
  MAX_EXTERNAL_SQL_FILE_TARGETS,
  forgetExternalSqlFileTarget,
  moveExternalSqlFileTarget,
  moveExternalSqlFolderTargets,
  rememberExternalSqlFileTarget,
  rememberExternalSqlFileTargets,
  rememberExternalSqlFolderTarget,
  resolveExternalSqlFileTarget,
  resolveExternalSqlFileTargetForActiveTab,
  resolveExternalSqlFolderTarget,
  unassociatedExternalSqlFileTarget,
} from "@/lib/sql/externalSqlFileTarget";

describe("external SQL file targets", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("rejects an over-capacity batch without altering selected or unselected targets", () => {
    const oldTarget = { connectionId: "original", database: "sales" };
    const newTarget = { connectionId: "replacement", database: "reports" };
    const paths = Array.from({ length: MAX_EXTERNAL_SQL_FILE_TARGETS }, (_, index) => `/work/${index}.sql`);
    expect(rememberExternalSqlFileTargets(paths, oldTarget)).toBe("saved");
    const originalStorage = localStorage.getItem(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY);

    expect(rememberExternalSqlFileTargets([paths[0]!, "/work/new.sql"], newTarget)).toBe("capacity");
    expect(localStorage.getItem(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY)).toBe(originalStorage);
    expect(resolveExternalSqlFileTarget(paths[1]!, () => true, unassociatedExternalSqlFileTarget())).toMatchObject(oldTarget);

    expect(rememberExternalSqlFileTargets([paths[0]!, paths[2]!], newTarget)).toBe("saved");
    expect(resolveExternalSqlFileTarget(paths[0]!, () => true, unassociatedExternalSqlFileTarget())).toMatchObject(newTarget);
    expect(resolveExternalSqlFileTarget(paths[1]!, () => true, unassociatedExternalSqlFileTarget())).toMatchObject(oldTarget);
  });

  it("restores the saved data source across normalized file paths", () => {
    rememberExternalSqlFileTarget(" C:\\work\\report.sql ", { connectionId: "saved-connection", database: "sales", catalog: "hive" });

    expect(resolveExternalSqlFileTarget("C:/work/report.sql", () => true, { connectionId: "fallback", database: "default" })).toEqual({
      connectionId: "saved-connection",
      database: "sales",
      catalog: "hive",
    });
  });

  it("prefers a remembered target over the active SQL tab", () => {
    rememberExternalSqlFileTarget("/work/report.sql", { connectionId: "saved-connection", database: "saved_db", catalog: "saved_catalog", schema: "saved_schema" });
    const tabs = [{ id: "active-tab", connectionId: "active-connection", database: "active_db", catalog: "active_catalog", schema: "active_schema", mode: "query" as const }];

    expect(
      resolveExternalSqlFileTargetForActiveTab("/work/report.sql", tabs, "active-tab", (connectionId) => {
        if (connectionId === "saved-connection" || connectionId === "active-connection") return { db_type: "postgres" };
        return undefined;
      }),
    ).toEqual({
      connectionId: "saved-connection",
      database: "saved_db",
      catalog: "saved_catalog",
      schema: "saved_schema",
    });
  });

  it("uses the active SQL tab context for a previously unassociated file", () => {
    const tabs = [{ id: "active-tab", connectionId: "active-connection", database: "analytics", catalog: "hive", schema: "reporting", mode: "query" as const }];

    expect(resolveExternalSqlFileTargetForActiveTab("/work/new.sql", tabs, "active-tab", () => ({ db_type: "postgres" }))).toEqual({
      connectionId: "active-connection",
      database: "analytics",
      catalog: "hive",
      schema: "reporting",
    });
  });

  it("reuses the active MongoDB tab context for a script file only when explicitly allowed", () => {
    const tabs = [{ id: "mongo-tab", connectionId: "mongo-connection", database: "app_db", mode: "query" as const }];
    const lookup = () => ({ db_type: "mongodb" as const });
    const target = { connectionId: "mongo-connection", database: "app_db", catalog: undefined, schema: undefined };

    expect(activeTabExternalSqlFileTarget(tabs, "mongo-tab", lookup)).toEqual(unassociatedExternalSqlFileTarget());
    expect(resolveExternalSqlFileTargetForActiveTab("/work/query.js", tabs, "mongo-tab", lookup)).toEqual(unassociatedExternalSqlFileTarget());
    expect(activeTabExternalSqlFileTarget(tabs, "mongo-tab", lookup, { allowMongoScripts: true })).toEqual(target);
    expect(resolveExternalSqlFileTargetForActiveTab("/work/query.js", tabs, "mongo-tab", lookup, { allowMongoScripts: true })).toEqual(target);
    expect(activeTabExternalSqlFileTarget(tabs, "mongo-tab", () => ({ db_type: "redis" }), { allowMongoScripts: true })).toEqual(unassociatedExternalSqlFileTarget());
  });

  it("keeps the fallback unassociated without an active tab", () => {
    const tabs = [{ id: "inactive-tab", connectionId: "sql-connection", database: "analytics", mode: "query" as const }];

    expect(activeTabExternalSqlFileTarget(tabs, null, () => ({ db_type: "postgres" }))).toEqual(unassociatedExternalSqlFileTarget());
    expect(activeTabExternalSqlFileTarget(tabs, "missing-tab", () => ({ db_type: "postgres" }))).toEqual(unassociatedExternalSqlFileTarget());
  });

  it.each(["mq", "zookeeper", "plugin", "redis", "mongodb"] as const)("does not reuse a non-SQL %s tab target", (dbType) => {
    const tabs = [{ id: "active-tab", connectionId: "non-sql-connection", database: "invalid", catalog: "invalid", schema: "invalid", mode: "query" as const }];

    expect(activeTabExternalSqlFileTarget(tabs, "active-tab", () => ({ db_type: dbType }))).toEqual(unassociatedExternalSqlFileTarget());
  });

  it.each(["plugin-workbench", "plugin-filesystem"] as const)("does not reuse a SQL connection borrowed by a %s tab", (mode) => {
    const tabs = [{ id: "plugin-tab", connectionId: "sql-connection", database: "invalid", mode }];

    expect(activeTabExternalSqlFileTarget(tabs, "plugin-tab", () => ({ db_type: "postgres" }))).toEqual(unassociatedExternalSqlFileTarget());
  });

  it("keeps same-named databases in different catalogs distinct", () => {
    rememberExternalSqlFileTarget("/work/hive.sql", { connectionId: "saved-connection", database: "sales", catalog: "hive" });
    rememberExternalSqlFileTarget("/work/iceberg.sql", { connectionId: "saved-connection", database: "sales", catalog: "iceberg" });

    expect(resolveExternalSqlFileTarget("/work/hive.sql", () => true, unassociatedExternalSqlFileTarget()).catalog).toBe("hive");
    expect(resolveExternalSqlFileTarget("/work/iceberg.sql", () => true, unassociatedExternalSqlFileTarget()).catalog).toBe("iceberg");
  });

  it("restores the schema the file was saved from", () => {
    // Reopening a .sql file used to drop the schema, leaving the tab on the
    // connection default: sidebar locate then looked for the table in the wrong
    // namespace and silently did nothing (issue #7648).
    rememberExternalSqlFileTarget("/work/report.sql", { connectionId: "saved-connection", database: "dbx_test", schema: "analytics" });

    expect(resolveExternalSqlFileTarget("/work/report.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "saved-connection",
      database: "dbx_test",
      catalog: undefined,
      schema: "analytics",
    });
  });

  it("treats historical records without a schema as unset", () => {
    localStorage.setItem(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY, JSON.stringify([{ path: "/work/legacy.sql", connectionId: "saved-connection", database: "sales", updatedAt: 1 }]));

    expect(resolveExternalSqlFileTarget("/work/legacy.sql", () => true, unassociatedExternalSqlFileTarget()).schema).toBeUndefined();
  });

  it("treats historical records without catalog as the default catalog", () => {
    localStorage.setItem(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY, JSON.stringify([{ path: "/work/legacy.sql", connectionId: "saved-connection", database: "sales", updatedAt: 1 }]));

    expect(resolveExternalSqlFileTarget("/work/legacy.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "saved-connection",
      database: "sales",
      catalog: undefined,
    });
  });

  it("keeps a new file path unassociated", () => {
    expect(resolveExternalSqlFileTarget("/work/new.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "",
      database: "",
      catalog: undefined,
    });
  });

  it("falls back when the saved connection no longer exists", () => {
    rememberExternalSqlFileTarget("/work/report.sql", { connectionId: "deleted-connection", database: "analytics" });

    expect(resolveExternalSqlFileTarget("/work/report.sql", () => false, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "",
      database: "",
      catalog: undefined,
    });
  });

  it("moves and removes saved targets when a managed file is renamed or deleted", () => {
    rememberExternalSqlFileTarget("C:\\work\\draft.sql", { connectionId: "saved-connection", database: "sales" });

    moveExternalSqlFileTarget("C:/work/draft.sql", "C:/work/report.sql");
    expect(resolveExternalSqlFileTarget("C:/work/draft.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
    expect(resolveExternalSqlFileTarget("C:/work/report.sql", () => true, unassociatedExternalSqlFileTarget())).toMatchObject({
      connectionId: "saved-connection",
      database: "sales",
    });

    forgetExternalSqlFileTarget("C:/work/report.sql");
    expect(resolveExternalSqlFileTarget("C:/work/report.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
  });

  it("removes persisted targets for every file in a deleted folder subtree", () => {
    rememberExternalSqlFileTarget("/work/archive/open.sql", { connectionId: "open-connection", database: "sales" });
    rememberExternalSqlFileTarget("/work/archive/closed.sql", { connectionId: "closed-connection", database: "analytics" });
    rememberExternalSqlFileTarget("/work/keep.sql", { connectionId: "keep-connection", database: "default" });

    forgetExternalSqlFolderTargets("/work/archive");

    expect(resolveExternalSqlFileTarget("/work/archive/open.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
    expect(resolveExternalSqlFileTarget("/work/archive/closed.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
    expect(resolveExternalSqlFileTarget("/work/keep.sql", () => true, unassociatedExternalSqlFileTarget())).toMatchObject({ connectionId: "keep-connection" });
  });

  it("ignores malformed persisted state", () => {
    localStorage.setItem(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY, "not-json");

    expect(resolveExternalSqlFileTarget("/work/report.sql", () => true, { connectionId: "fallback", database: "default" })).toEqual({
      connectionId: "fallback",
      database: "default",
    });
  });

  it("keeps only the most recently saved targets", () => {
    for (let index = 0; index <= MAX_EXTERNAL_SQL_FILE_TARGETS; index += 1) {
      rememberExternalSqlFileTarget(`/work/report-${index}.sql`, { connectionId: `connection-${index}`, database: `database-${index}` });
    }

    expect(resolveExternalSqlFileTarget("/work/report-0.sql", () => true, { connectionId: "fallback", database: "default" })).toEqual({
      connectionId: "fallback",
      database: "default",
    });
    expect(resolveExternalSqlFileTarget(`/work/report-${MAX_EXTERNAL_SQL_FILE_TARGETS}.sql`, () => true, { connectionId: "fallback", database: "default" })).toEqual({
      connectionId: `connection-${MAX_EXTERNAL_SQL_FILE_TARGETS}`,
      database: `database-${MAX_EXTERNAL_SQL_FILE_TARGETS}`,
      catalog: undefined,
    });
  });

  it("resolves folder bindings with precedence: file override > nearest folder > ancestor folder > fallback", () => {
    rememberExternalSqlFolderTarget("/work", { connectionId: "root-conn", database: "root_db", schema: "public" });
    rememberExternalSqlFolderTarget("/work/orders", { connectionId: "orders-conn", database: "orders_db", schema: "sales" });
    rememberExternalSqlFileTarget("/work/orders/special.sql", { connectionId: "file-conn", database: "custom_db", catalog: "hive", schema: "custom_schema" });

    const tabs = [{ id: "active-tab", connectionId: "active-conn", database: "active_db", mode: "query" as const }];
    const lookup = (connectionId: string) => (["root-conn", "orders-conn", "file-conn", "active-conn"].includes(connectionId) ? { db_type: "postgres" as const } : undefined);

    // 1. Explicit file binding wins over nearest bound folder and active tab
    expect(resolveExternalSqlFileTargetForActiveTab("/work/orders/special.sql", tabs, "active-tab", lookup)).toEqual({
      connectionId: "file-conn",
      database: "custom_db",
      catalog: "hive",
      schema: "custom_schema",
    });

    // 2. Nearest bound subfolder wins over ancestor folder and active tab
    expect(resolveExternalSqlFileTargetForActiveTab("/work/orders/daily/new.sql", tabs, "active-tab", lookup)).toEqual({
      connectionId: "orders-conn",
      database: "orders_db",
      catalog: undefined,
      schema: "sales",
    });

    // 3. Unbound subfolder inherits from bound ancestor folder rather than active tab
    expect(resolveExternalSqlFileTargetForActiveTab("/work/analytics/q1.sql", tabs, "active-tab", lookup)).toEqual({
      connectionId: "root-conn",
      database: "root_db",
      catalog: undefined,
      schema: "public",
    });

    // 4. Unbound directory outside any bound folder falls back to active tab
    expect(resolveExternalSqlFileTargetForActiveTab("/other/q1.sql", tabs, "active-tab", lookup)).toEqual({
      connectionId: "active-conn",
      database: "active_db",
      catalog: undefined,
      schema: undefined,
    });
  });

  it("normalizes Windows paths and prevents sibling folder prefix leakage", () => {
    rememberExternalSqlFolderTarget("C:\\sql\\prod\\", { connectionId: "prod-conn", database: "app_db" });

    expect(getExternalSqlFolderTarget("C:/sql/prod")).toEqual({
      connectionId: "prod-conn",
      database: "app_db",
      catalog: undefined,
      schema: undefined,
    });
    expect(resolveExternalSqlFileTarget("C:/sql/prod/nested/report.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "prod-conn",
      database: "app_db",
      catalog: undefined,
      schema: undefined,
    });
    expect(resolveExternalSqlFileTarget("C:/sql/prod2/report.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
  });

  it("gracefully ignores deleted connections on file or child folder bindings and falls back cleanly", () => {
    rememberExternalSqlFolderTarget("/work", { connectionId: "root-conn", database: "root_db" });
    rememberExternalSqlFolderTarget("/work/stale-sub", { connectionId: "deleted-sub-conn", database: "stale_db" });
    rememberExternalSqlFileTarget("/work/stale-file.sql", { connectionId: "deleted-file-conn", database: "stale_file_db" });
    rememberExternalSqlFolderTarget("/only-deleted", { connectionId: "deleted-only-conn", database: "gone_db" });

    const exists = (connectionId: string) => connectionId === "root-conn";

    // Stale file binding falls through to valid ancestor folder binding
    expect(resolveExternalSqlFileTarget("/work/stale-file.sql", exists, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "root-conn",
      database: "root_db",
      catalog: undefined,
      schema: undefined,
    });

    // Stale child folder binding falls through to valid parent folder binding
    expect(resolveExternalSqlFileTarget("/work/stale-sub/q.sql", exists, unassociatedExternalSqlFileTarget())).toEqual({
      connectionId: "root-conn",
      database: "root_db",
      catalog: undefined,
      schema: undefined,
    });

    // Folder with only a deleted connection falls through to fallback
    expect(resolveExternalSqlFileTarget("/only-deleted/q.sql", exists, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
  });

  it("clears a direct folder binding without removing nested subfolder bindings", () => {
    rememberExternalSqlFolderTarget("/work", { connectionId: "root-conn", database: "root_db" });
    rememberExternalSqlFolderTarget("/work/sub", { connectionId: "sub-conn", database: "sub_db" });

    expect(forgetExternalSqlFolderTarget("/work")).toBe(true);
    expect(getExternalSqlFolderTarget("/work")).toBeUndefined();
    expect(getExternalSqlFolderTarget("/work/sub")).toMatchObject({ connectionId: "sub-conn", database: "sub_db" });
    expect(resolveExternalSqlFileTarget("/work/a.sql", () => true, unassociatedExternalSqlFileTarget())).toEqual(unassociatedExternalSqlFileTarget());
    expect(resolveExternalSqlFileTarget("/work/sub/b.sql", () => true, unassociatedExternalSqlFileTarget())).toMatchObject({ connectionId: "sub-conn", database: "sub_db" });
  });

  it("migrates and cleans up folder bindings and nested subfolder bindings on folder rename or delete", () => {
    rememberExternalSqlFolderTarget("/work/legacy", { connectionId: "legacy-conn", database: "legacy_db" });
    rememberExternalSqlFolderTarget("/work/legacy/reports", { connectionId: "reports-conn", database: "reports_db" });
    rememberExternalSqlFolderTarget("/work/legacy2", { connectionId: "sibling-conn", database: "sibling_db" });
    rememberExternalSqlFolderTarget("/work/current", { connectionId: "stale-dest-conn", database: "stale_db" });

    moveExternalSqlFolderTargets("/work/legacy", "/work/current");

    expect(getExternalSqlFolderTarget("/work/legacy")).toBeUndefined();
    expect(getExternalSqlFolderTarget("/work/legacy/reports")).toBeUndefined();
    expect(getExternalSqlFolderTarget("/work/current")).toMatchObject({ connectionId: "legacy-conn", database: "legacy_db" });
    expect(getExternalSqlFolderTarget("/work/current/reports")).toMatchObject({ connectionId: "reports-conn", database: "reports_db" });
    expect(getExternalSqlFolderTarget("/work/legacy2")).toMatchObject({ connectionId: "sibling-conn", database: "sibling_db" });

    forgetExternalSqlFolderTargets("/work/current");
    expect(listExternalSqlFolderTargets()).toEqual({
      "/work/legacy2": { connectionId: "sibling-conn", database: "sibling_db", catalog: undefined, schema: undefined },
    });
  });

  it("resolves nearest ancestor for a subfolder itself and formats target labels cleanly", () => {
    rememberExternalSqlFolderTarget("/work", { connectionId: "pg", database: "dw", schema: "analytics" });

    expect(resolveExternalSqlFolderTarget("/work/sub/deep", () => true)).toEqual({
      folderPath: "/work",
      target: { connectionId: "pg", database: "dw", catalog: undefined, schema: "analytics" },
    });
    expect(resolveExternalSqlFolderTarget("/work", () => true)).toBeUndefined();
    expect(resolveExternalSqlFolderTarget("/work", () => true, { includeSelf: true })?.folderPath).toBe("/work");

    expect(formatExternalSqlTargetLabel("Prod MySQL", { database: "" })).toBe("Prod MySQL");
    expect(formatExternalSqlTargetLabel("Prod MySQL", { database: "orders" })).toBe("Prod MySQL / orders");
    expect(formatExternalSqlTargetLabel("Analytics PG", { database: "dw", schema: "reporting" })).toBe("Analytics PG / dw.reporting");
    expect(formatExternalSqlTargetLabel("Doris", { catalog: "hive", database: "sales" })).toBe("Doris / hive.sales");
  });

  it("ignores malformed folder target storage safely", () => {
    localStorage.setItem(EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY, "not-valid-json");

    expect(listExternalSqlFolderTargets()).toEqual({});
    expect(resolveExternalSqlFileTarget("/work/report.sql", () => true, { connectionId: "fallback", database: "default" })).toEqual({
      connectionId: "fallback",
      database: "default",
    });
  });
});

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from "vitest";
import {
  EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY,
  forgetExternalSqlFolderTarget,
  forgetExternalSqlFolderTargets,
  formatExternalSqlTargetLabel,
  getExternalSqlFolderTarget,
  listExternalSqlFolderTargets,
  moveExternalSqlFolderTargets,
  rememberExternalSqlFileTarget,
  rememberExternalSqlFolderTarget,
  resolveExternalSqlFileTarget,
  resolveExternalSqlFileTargetForActiveTab,
  resolveExternalSqlFolderTarget,
  unassociatedExternalSqlFileTarget,
} from "@/lib/sql/externalSqlFileTarget";

describe("external SQL folder targets", () => {
  beforeEach(() => {
    localStorage.clear();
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

// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { getExternalSqlFolderTarget, rememberExternalSqlFileTarget, rememberExternalSqlFolderTarget } from "@/lib/sql/externalSqlFileTarget";
import { saveSqlFileDisplayMode } from "@/lib/sqlFile/sqlFileUiState";
import type { ConnectionConfig } from "@/types/database";
import type { SqlFileEntry } from "@/lib/backend/api";

const mocks = vi.hoisted(() => ({
  entries: [] as SqlFileEntry[],
  readExternalSqlFileSnapshot: vi.fn(),
  renameSqlFolderInFolder: vi.fn(),
  deleteSqlFolderInFolder: vi.fn(),
  listDatabases: vi.fn(),
  listSchemas: vi.fn(),
}));

vi.mock("@/lib/sqlFile/sqlFileFolders", () => ({
  getSqlFileFilter: () => "(?i)\\.(sql|ddl)$",
  getSqlFileFolderPaths: () => ["/sql"],
  saveSqlFileFilter: vi.fn(),
  saveSqlFileFolderPaths: vi.fn(),
  notifySqlFileFoldersChanged: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listSqlFilesInFolder: vi.fn(async () => mocks.entries),
  readExternalSqlFileSnapshot: mocks.readExternalSqlFileSnapshot,
  renameSqlFolderInFolder: mocks.renameSqlFolderInFolder,
  deleteSqlFolderInFolder: mocks.deleteSqlFolderInFolder,
  listDatabases: mocks.listDatabases,
  listSchemas: mocks.listSchemas,
}));

import SqlFilePanel from "../SqlFilePanel.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];

function sampleConnections(): ConnectionConfig[] {
  return [
    {
      id: "mysql-prod",
      name: "Prod MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "",
      database: "orders",
      color: "#22c55e",
    },
    {
      id: "pg-analytics",
      name: "Analytics PG",
      db_type: "postgres",
      host: "127.0.0.1",
      port: 5432,
      username: "postgres",
      password: "",
      database: "dw",
      default_schema: "reporting",
      color: "#3b82f6",
    },
    {
      id: "other-mysql",
      name: "Other MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3307,
      username: "root",
      password: "",
      database: "scratch",
    },
  ] as ConnectionConfig[];
}

function defaultEntries(): SqlFileEntry[] {
  return [
    {
      name: "reports",
      path: "/sql/reports",
      is_dir: true,
      children: [
        { name: "daily.sql", path: "/sql/reports/daily.sql", is_dir: false, children: [] },
        { name: "override.sql", path: "/sql/reports/override.sql", is_dir: false, children: [] },
      ],
    },
    { name: "root.sql", path: "/sql/root.sql", is_dir: false, children: [] },
  ];
}

async function mountPanel(options: { connections?: ConnectionConfig[]; waitForText?: string } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionStore = useConnectionStore();
  connectionStore.connections = options.connections ?? sampleConnections();
  vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
  const queryStore = useQueryStore();

  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(SqlFilePanel);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await vi.waitFor(() => expect(host.textContent).toContain(options.waitForText ?? "root.sql"));
  return { app, host, connectionStore, queryStore };
}

function openContextMenu(element: HTMLElement) {
  element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
}

async function clickMenuItem(labelSubstring: string) {
  const button = await vi.waitFor(() => {
    const match = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes(labelSubstring));
    expect(match).toBeDefined();
    return match!;
  });
  button.click();
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
  i18n.global.locale.value = "en";
  mocks.entries = defaultEntries();
  mocks.readExternalSqlFileSnapshot.mockReset().mockResolvedValue({
    content: "SELECT 1;",
    version: { sizeBytes: 9, modifiedNs: "1", contentHash: "abc" },
    encoding: "utf-8",
  });
  mocks.renameSqlFolderInFolder.mockReset().mockResolvedValue("/sql/renamed-reports");
  mocks.deleteSqlFolderInFolder.mockReset().mockResolvedValue(undefined);
  mocks.listDatabases.mockReset().mockResolvedValue([{ name: "orders" }, { name: "billing" }]);
  mocks.listSchemas.mockReset().mockResolvedValue(["public", "reporting"]);
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("SqlFilePanel folder default connection/database binding (issue #15960)", () => {
  it("binds a folder via context menu dialog, shows the badge, and opens new SQL files with inherited target", async () => {
    const { host, queryStore } = await mountPanel();
    // Create an unrelated active tab so we verify folder binding beats active tab fallback.
    queryStore.createTab("other-mysql", "scratch", "Active Scratch");

    const folderHeader = host.querySelector<HTMLElement>('[data-sql-file-drop-path="/sql"]')!;
    openContextMenu(folderHeader);
    await clickMenuItem(i18n.global.t("sqlFileTree.setFolderDefaultTarget"));

    const dialog = await vi.waitFor(() => {
      const content = document.querySelector<HTMLElement>("[data-sql-folder-target-dialog]");
      expect(content).not.toBeNull();
      return content!;
    });
    const confirmButton = dialog.querySelector<HTMLButtonElement>("[data-sql-folder-target-confirm]")!;
    expect(confirmButton.disabled).toBe(false);
    confirmButton.click();

    await vi.waitFor(() => {
      const badge = folderHeader.querySelector<HTMLElement>("[data-sql-folder-target-badge]");
      expect(badge).not.toBeNull();
      expect(badge!.textContent).toContain("Prod MySQL / orders");
    });
    expect(getExternalSqlFolderTarget("/sql")).toEqual({
      connectionId: "mysql-prod",
      database: "orders",
      catalog: undefined,
      schema: undefined,
    });

    // Opening a brand-new SQL file directly under the bound folder inherits Prod MySQL / orders.
    const rootFile = host.querySelector<HTMLElement>('[data-sql-file-path="/sql/root.sql"]')!;
    rootFile.click();
    await vi.waitFor(() => expect(queryStore.tabs.some((tab) => tab.externalSqlPath === "/sql/root.sql")).toBe(true));
    expect(queryStore.tabs.find((tab) => tab.externalSqlPath === "/sql/root.sql")).toMatchObject({
      connectionId: "mysql-prod",
      database: "orders",
    });

    // Expand nested unbound subfolder and open both an unbound file and an explicitly bound file.
    rememberExternalSqlFileTarget("/sql/reports/override.sql", { connectionId: "pg-analytics", database: "dw", schema: "reporting" });
    host.querySelector<HTMLElement>('[data-sql-file-path="/sql/reports"]')!.click();
    await nextTick();

    host.querySelector<HTMLElement>('[data-sql-file-path="/sql/reports/daily.sql"]')!.click();
    await vi.waitFor(() => expect(queryStore.tabs.some((tab) => tab.externalSqlPath === "/sql/reports/daily.sql")).toBe(true));
    expect(queryStore.tabs.find((tab) => tab.externalSqlPath === "/sql/reports/daily.sql")).toMatchObject({
      connectionId: "mysql-prod",
      database: "orders",
    });

    host.querySelector<HTMLElement>('[data-sql-file-path="/sql/reports/override.sql"]')!.click();
    await vi.waitFor(() => expect(queryStore.tabs.some((tab) => tab.externalSqlPath === "/sql/reports/override.sql")).toBe(true));
    expect(queryStore.tabs.find((tab) => tab.externalSqlPath === "/sql/reports/override.sql")).toMatchObject({
      connectionId: "pg-analytics",
      database: "dw",
      schema: "reporting",
    });
  });

  it("shows inherited parent info on a subfolder dialog and allows clearing bindings via dialog and context menu", async () => {
    rememberExternalSqlFolderTarget("/sql", { connectionId: "mysql-prod", database: "orders" });
    const { host } = await mountPanel();

    const subRow = host.querySelector<HTMLElement>('[data-sql-file-path="/sql/reports"]')!;
    openContextMenu(subRow);
    await clickMenuItem(i18n.global.t("sqlFileTree.setFolderDefaultTarget"));

    const dialog = await vi.waitFor(() => {
      const content = document.querySelector<HTMLElement>("[data-sql-folder-target-dialog]");
      expect(content).not.toBeNull();
      return content!;
    });
    const inheritedNotice = dialog.querySelector<HTMLElement>("[data-sql-folder-target-inherited]");
    expect(inheritedNotice).not.toBeNull();
    expect(inheritedNotice!.textContent).toContain("sql");
    expect(inheritedNotice!.textContent).toContain("Prod MySQL / orders");

    // Save a direct binding on the subfolder, then clear it via context menu.
    dialog.querySelector<HTMLButtonElement>("[data-sql-folder-target-confirm]")!.click();
    await vi.waitFor(() => expect(subRow.querySelector("[data-sql-folder-target-badge]")).not.toBeNull());

    openContextMenu(subRow);
    await clickMenuItem(i18n.global.t("sqlFileTree.clearFolderDefaultTarget"));
    await vi.waitFor(() => expect(subRow.querySelector("[data-sql-folder-target-badge]")).toBeNull());
    expect(getExternalSqlFolderTarget("/sql/reports")).toBeUndefined();
    // Parent folder binding remains intact.
    expect(getExternalSqlFolderTarget("/sql")).toMatchObject({ connectionId: "mysql-prod", database: "orders" });

    // Clear parent folder binding through the dialog Clear button (opened by clicking its badge).
    const parentHeader = host.querySelector<HTMLElement>('[data-sql-file-drop-path="/sql"]')!;
    parentHeader.querySelector<HTMLButtonElement>("[data-sql-folder-target-badge]")!.click();
    const clearButton = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>("[data-sql-folder-target-clear]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    clearButton.click();
    await vi.waitFor(() => expect(parentHeader.querySelector("[data-sql-folder-target-badge]")).toBeNull());
    expect(getExternalSqlFolderTarget("/sql")).toBeUndefined();
  });

  it("migrates a subfolder binding on rename and removes it on delete", async () => {
    rememberExternalSqlFolderTarget("/sql/reports", { connectionId: "pg-analytics", database: "dw", schema: "reporting" });
    const { host } = await mountPanel();

    const subRow = host.querySelector<HTMLElement>('[data-sql-file-path="/sql/reports"]')!;
    expect(subRow.querySelector("[data-sql-folder-target-badge]")?.textContent).toContain("Analytics PG / dw.reporting");

    // Rename subfolder -> binding moves to /sql/renamed-reports.
    mocks.entries = [
      {
        name: "renamed-reports",
        path: "/sql/renamed-reports",
        is_dir: true,
        children: [{ name: "daily.sql", path: "/sql/renamed-reports/daily.sql", is_dir: false, children: [] }],
      },
      { name: "root.sql", path: "/sql/root.sql", is_dir: false, children: [] },
    ];
    openContextMenu(subRow);
    await clickMenuItem(i18n.global.t("sqlFileTree.renameFolder"));
    const renameDialog = await vi.waitFor(() => {
      const content = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
      expect(content).not.toBeNull();
      return content!;
    });
    const input = renameDialog.querySelector<HTMLInputElement>("input")!;
    input.value = "renamed-reports";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const confirmRename = Array.from(renameDialog.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes(i18n.global.t("sqlFileTree.renameFolder")))!;
    confirmRename.click();

    await vi.waitFor(() => expect(mocks.renameSqlFolderInFolder).toHaveBeenCalledWith("/sql", "/sql/reports", "renamed-reports"));
    expect(getExternalSqlFolderTarget("/sql/reports")).toBeUndefined();
    expect(getExternalSqlFolderTarget("/sql/renamed-reports")).toMatchObject({ connectionId: "pg-analytics", database: "dw", schema: "reporting" });
    await vi.waitFor(() => {
      const renamedRow = host.querySelector<HTMLElement>('[data-sql-file-path="/sql/renamed-reports"]');
      expect(renamedRow?.querySelector("[data-sql-folder-target-badge]")?.textContent).toContain("Analytics PG / dw.reporting");
    });

    // Delete renamed subfolder -> binding is cleaned up.
    const renamedRow = host.querySelector<HTMLElement>('[data-sql-file-path="/sql/renamed-reports"]')!;
    openContextMenu(renamedRow);
    await clickMenuItem(i18n.global.t("sqlFileTree.deleteFolder"));
    const deleteDialog = await vi.waitFor(() => {
      const content = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
      expect(content).not.toBeNull();
      return content!;
    });
    const confirmDelete = Array.from(deleteDialog.querySelectorAll<HTMLButtonElement>("button")).find((btn) => btn.textContent?.includes(i18n.global.t("dangerDialog.deleteConfirm")))!;
    confirmDelete.click();

    await vi.waitFor(() => expect(mocks.deleteSqlFolderInFolder).toHaveBeenCalledWith("/sql", "/sql/renamed-reports"));
    expect(getExternalSqlFolderTarget("/sql/renamed-reports")).toBeUndefined();
  });

  it("hides stale badges when a bound connection is deleted and groups inherited files under their bound connection", async () => {
    rememberExternalSqlFolderTarget("/sql", { connectionId: "mysql-prod", database: "orders" });
    const { host, connectionStore, queryStore } = await mountPanel();

    const folderHeader = host.querySelector<HTMLElement>('[data-sql-file-drop-path="/sql"]')!;
    expect(folderHeader.querySelector("[data-sql-folder-target-badge]")).not.toBeNull();

    // Remove the bound connection -> badge disappears and opening a file falls back cleanly.
    connectionStore.connections = connectionStore.connections.filter((connection) => connection.id !== "mysql-prod");
    await nextTick();
    expect(folderHeader.querySelector("[data-sql-folder-target-badge]")).toBeNull();

    host.querySelector<HTMLElement>('[data-sql-file-path="/sql/root.sql"]')!.click();
    await vi.waitFor(() => expect(queryStore.tabs.some((tab) => tab.externalSqlPath === "/sql/root.sql")).toBe(true));
    expect(queryStore.tabs.find((tab) => tab.externalSqlPath === "/sql/root.sql")).toMatchObject({
      connectionId: "",
      database: "",
    });
  });

  it("groups newly placed files under their bound folder connection in connection display mode", async () => {
    saveSqlFileDisplayMode("connection");
    rememberExternalSqlFolderTarget("/sql", { connectionId: "mysql-prod", database: "orders" });
    const { host } = await mountPanel({ waitForText: "Prod MySQL" });

    const prodGroup = host.querySelector<HTMLElement>('[data-sql-file-connection="mysql-prod"]');
    expect(prodGroup).not.toBeNull();
    expect(prodGroup!.textContent).toContain("Prod MySQL");
    expect(prodGroup!.textContent).toContain("(3)");
    expect(host.querySelector('[data-sql-file-connection="unassociated"]')).toBeNull();

    prodGroup!.click();
    await nextTick();
    expect(host.textContent).toContain("root.sql");
    expect(host.textContent).toContain("daily.sql");
  });
});

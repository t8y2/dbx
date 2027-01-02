// @vitest-environment happy-dom
import { createPinia, disposePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import i18n from "@/i18n";
import { executeQuery, executeScript } from "@/lib/backend/api";
import { canPlanSqlServerBackup, sqlServerBackupDraft } from "@/lib/sidebar/sqlServerBackup";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import type { TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  executeQuery: vi.fn(),
  executeScript: vi.fn(),
}));

const database = "销售]部";
const path = "D:\\DB backups\\O'Brien.bak";
const disk = "DISK = N'D:\\DB backups\\O''Brien.bak'";
const moves = [
  { name: "O'Brien", path: "/data/orders.mdf" },
  { name: "extra", path: "/data/extra.ndf" },
  { name: "log", path: "/log/orders.ldf" },
];
const form = { database, path, position: "3", target: "归档']库", moves };

describe("SQL Server native backup drafts", () => {
  it("offers only local databases on a writable native connection", () => {
    const node = { type: "database" as const, connectionId: "a", database };
    const config = { db_type: "sqlserver" as const, driver_profile: "sqlserver", read_only: false };
    expect(canPlanSqlServerBackup(node, config)).toBe(true);
    expect(canPlanSqlServerBackup(node, { ...config, id: "other" })).toBe(false);
    expect(canPlanSqlServerBackup({ ...node, linkedServer: "remote" }, config)).toBe(false);
    expect(canPlanSqlServerBackup({ ...node, type: "schema" }, config)).toBe(false);
    expect(canPlanSqlServerBackup({ ...node, database: "TempDB" }, config)).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, read_only: true })).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, driver_profile: "sqlserver-legacy" })).toBe(false);
    expect(canPlanSqlServerBackup(node, { ...config, db_type: "jdbc" })).toBe(false);
  });

  it("rechecks the temporary write window when opening the dialog and the draft", async () => {
    const pinia = createPinia();
    const node: TreeNode = { id: "a:db", type: "database", connectionId: "a", database, label: database };
    const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
    const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node, depth: 0 }) })
      .use(pinia)
      .use(i18n);
    const connections = useConnectionStore(pinia);
    connections.connections = [{ id: "a", name: "SQL Server", db_type: "sqlserver", host: "", port: 1433, username: "", password: "", read_only: true }];
    const unlock = useReadOnlyUnlockStore(pinia);
    const createTab = vi.spyOn(useQueryStore(pinia), "createTab").mockReturnValue("draft");
    app.mount(document.createElement("div"));
    onTestFinished(() => {
      app.unmount();
      disposePinia(pinia);
    });
    const menu = () => host.value!.buildContextMenu(node).find((item) => item.sidebarActionId === "sqlServerBackup.title");
    const input = () => document.querySelector<HTMLInputElement>("#bak-path");
    const open = async () => {
      const item = menu();
      expect(item?.action).toBeTypeOf("function");
      item!.action!();
      await vi.waitFor(() => expect(input()).not.toBeNull(), { timeout: 5000 });
      const field = input()!;
      field.value = path;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === i18n.global.t("grid.openSqlInNewQuery"));
      expect(button?.disabled).toBe(false);
      return button!;
    };

    unlock.rememberWindow("other", 60_000);
    expect(menu()).toBeUndefined();
    unlock.rememberWindow("a", 60_000);
    const stale = menu()!;
    const draft = await open();
    draft.click();
    await nextTick();
    expect(createTab).toHaveBeenCalledExactlyOnceWith("a", "master", i18n.global.t("sqlServerBackup.title"), "query", undefined, sqlServerBackupDraft("backup", form), undefined, { forceNew: true });
    unlock.rememberWindow("a", 0);
    expect(menu()).toBeUndefined();
    stale.action!();
    await nextTick();
    expect(input()).toBeNull();

    unlock.rememberWindow("a", 60_000);
    const opened = await open();
    unlock.rememberWindow("a", 0);
    opened.click();
    await nextTick();
    expect(createTab).toHaveBeenCalledTimes(1);
    expect(connections.getConfig("a")?.read_only).toBe(true);
    expect(executeQuery).not.toHaveBeenCalled();
    expect(executeScript).not.toHaveBeenCalled();
  });

  it("quotes the whole database and appends a copy-only backup", () => {
    expect(sqlServerBackupDraft("backup", form)).toBe(`BACKUP DATABASE [销售]]部] TO ${disk} WITH COPY_ONLY, NOINIT, CHECKSUM, STATS = 10;`);
    expect(sqlServerBackupDraft("backup", { ...form, path: "/srv/data.bak" })).toContain("N'/srv/data.bak'");
    expect(sqlServerBackupDraft("backup", { ...form, path: "D:/Backup/copy.BAK" })).toContain("N'D:/Backup/copy.BAK'");
  });

  it("keeps UNC shares and Linux colons in quoted media and MOVE paths", () => {
    const unc = "\\\\files.example\\DB backups$\\O'Brien.bak";
    const linux = "/var/opt/mssql/销售:12:30.bak";
    expect(sqlServerBackupDraft("header", { ...form, path: unc })).toBe("RESTORE HEADERONLY FROM DISK = N'\\\\files.example\\DB backups$\\O''Brien.bak';");
    expect(sqlServerBackupDraft("backup", { ...form, path: linux })).toBe("BACKUP DATABASE [销售]]部] TO DISK = N'/var/opt/mssql/销售:12:30.bak' WITH COPY_ONLY, NOINIT, CHECKSUM, STATS = 10;");
    const files = [
      { name: "data", path: "\\\\files\\share\\O'Brien.mdf" },
      { name: "log", path: "/var/opt/mssql/data/log:01.ldf" },
    ];
    const restore = sqlServerBackupDraft("restore", { ...form, path: unc, moves: files });
    expect(restore).toContain("MOVE N'data' TO N'\\\\files\\share\\O''Brien.mdf',\n  MOVE N'log' TO N'/var/opt/mssql/data/log:01.ldf'");
    expect(splitSqlStatementRanges(restore, "sqlserver")).toHaveLength(1);
    expect(sqlServerBackupDraft("verify", { ...form, path: unc, moves: [...files, { name: "other", path: unc.toUpperCase() }] })).toBe("");
  });

  it.each([
    ["D:\\DB backups\\clients'-2026.bak", "D:\\DB backups\\clients''-2026.bak"],
    ["D:\\DB backups\\clients'--2026.bak", "D:\\DB backups\\clients''--2026.bak"],
    ["D:\\DB backups\\clients';2026.bak", "D:\\DB backups\\clients'';2026.bak"],
    ["D:\\DB backups\\clients'+partners.bak", "D:\\DB backups\\clients''+partners.bak"],
    ["/data/clients'-2026.bak", "/data/clients''-2026.bak"],
    ["/data/clients'--2026.bak", "/data/clients''--2026.bak"],
    ["/data/clients';2026.bak", "/data/clients'';2026.bak"],
    ["/data/clients'+partners.bak", "/data/clients''+partners.bak"],
    ["/data/a'; SELECT 1; --.bak", "/data/a''; SELECT 1; --.bak"],
    ["/data/a' + N'b.bak", "/data/a'' + N''b.bak"],
  ])("keeps punctuation after apostrophes inside quoted media and MOVE paths %j", (value, escaped) => {
    const header = sqlServerBackupDraft("header", { ...form, path: value });
    expect(header).toBe(`RESTORE HEADERONLY FROM DISK = N'${escaped}';`);
    expect(splitSqlStatementRanges(header, "sqlserver")).toHaveLength(1);

    for (const extension of [".mdf", ".bak"]) {
      const destination = { name: "other", path: value.replace(".bak", extension) };
      const restore = sqlServerBackupDraft("restore", { ...form, moves: [...moves, destination] });
      expect(restore).toContain(`MOVE N'other' TO N'${escaped.replace(".bak", extension)}', STATS = 10;`);
      expect(splitSqlStatementRanges(restore, "sqlserver")).toHaveLength(1);
    }
  });

  it.each([
    "\\\\server\\share.bak",
    "\\\\server\\\\file.bak",
    "\\\\\\share\\file.bak",
    "\\\\server\\share\\..\\file.bak",
    "\\\\?\\UNC\\server\\share\\file.bak",
    "\\\\?\\C:\\file.bak",
    "\\\\.\\pipe\\file.bak",
    "\\\\server\\pipe\\file.bak",
    "\\\\server\\IPC$\\file.bak",
    "\\\\server\\share\\folder\\file?.bak",
    "\\\\server\\share\\file:stream.bak",
    "C:/backup/file:stream.bak",
    "C:\\backup\\NUL.bak",
    "C:\\backup\\.. \\file.bak",
    "/data//file.bak",
    "/data/./file.bak",
    "/data/..\\file.bak",
    "/data/a\tb.bak",
    "/data/a\u007fb.bak",
    "/data/a\u2028b.bak",
  ])("rejects unsafe media and MOVE paths %j", (value) => {
    expect(sqlServerBackupDraft("header", { ...form, path: value })).toBe("");
    expect(sqlServerBackupDraft("restore", { ...form, moves: [...moves, { name: "other", path: value }] })).toBe("");
  });

  it.each(["/", "C:\\", "\\\\server\\share", "\\\\server\\share\\", "/data/", "relative.mdf", "C:relative.mdf", "/data/.."])("requires a destination file for MOVE %j", (value) => {
    expect(sqlServerBackupDraft("verify", { ...form, moves: [...moves, { name: "other", path: value }] })).toBe("");
  });

  it.each(["local.bak", "/srv/../x.bak", "//share/a.bak", "D:\\x\\bad\nfile.bak", "/srv/file.sql", "D:relative.bak", "/srv/a.bak "])("rejects invalid path %s", (value) => {
    expect(sqlServerBackupDraft("backup", { ...form, path: value })).toBe("");
  });

  it("inspects the media before picking a backup set and checks the exact MOVE plan", () => {
    expect(sqlServerBackupDraft("header", { ...form, position: "" })).toBe(`RESTORE HEADERONLY FROM ${disk};`);
    expect(sqlServerBackupDraft("files", form)).toBe(`RESTORE FILELISTONLY FROM ${disk} WITH FILE = 3;`);
    const source = `FROM ${disk} WITH FILE = 3,\n  MOVE N'O''Brien' TO N'/data/orders.mdf',\n  MOVE N'extra' TO N'/data/extra.ndf',\n  MOVE N'log' TO N'/log/orders.ldf'`;
    expect(sqlServerBackupDraft("verify", form)).toBe(`RESTORE VERIFYONLY ${source};`);
    expect(splitSqlStatementRanges(sqlServerBackupDraft("restore", form), "sqlserver")).toHaveLength(1);
    expect(sqlServerBackupDraft("restore", form)).toBe(`IF DB_ID(N'归档'']库') IS NOT NULL\n  RAISERROR (N'DB_ID IS NOT NULL', 16, 1)\nELSE\n  RESTORE DATABASE [归档']]库] ${source}, STATS = 10;`);
  });

  it.each(["", "0", "-1", "1; SELECT 1", "1.2", "999999"])("requires a valid backup set for %s", (position) => {
    expect(sqlServerBackupDraft("files", { ...form, position })).toBe("");
  });

  it("does not offer overwrite, incomplete or conflicting destination plans", () => {
    for (const target of ["", "msdb", database, "a\tb", "abc\n", "x".repeat(129)]) expect(sqlServerBackupDraft("restore", { ...form, target })).toBe("");
    for (const incomplete of [[], [moves[0]], [...moves, { name: "", path: "file" }], [...moves, { name: "log", path: "/log/new.ldf" }], [...moves, { name: "new", path: "/DATA/ORDERS.mdf" }], [...moves, { name: "new", path }]]) {
      expect(sqlServerBackupDraft("restore", { ...form, moves: incomplete })).toBe("");
    }
  });
});

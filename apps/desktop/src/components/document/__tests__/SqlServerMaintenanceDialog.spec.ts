// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlServerMaintenanceSource } from "@/lib/database/sqlServerMaintenanceSql";

const { api, store, guard } = vi.hoisted(() => ({
  api: { executeQuery: vi.fn(), cancelQuery: vi.fn(), closeDatabaseConnection: vi.fn(), closeClientConnectionSession: vi.fn() },
  store: { getConfig: vi.fn(), ensureConnected: vi.fn(), loadDatabases: vi.fn() },
  guard: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => store }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionContextGuard: guard }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string, args?: { position?: number; data?: string; log?: string }) => (args?.position ? `${key}:${args.position}` : args?.data ? `${key}:${args.data}:${args.log}` : key) }) }));
import SqlServerMaintenanceDialog from "../SqlServerMaintenanceDialog.vue";

let app: App | undefined;
let target: [string, number] | undefined;
let caseSensitive: boolean;
let targetState: number;
let targetRecoveryModel: string;
let targetAccess: number;
let catalog: [number, string][];
let catalogVisibility: number;
let fileProbe: (number | null)[];
let headerRows: Array<[string, number, number, string?]>;
let changePosition: number | undefined;
let addedFilePosition: number | undefined;
const guid = (n: number) => `fdaedf6d-cf3a-4e27-834c-${String(n).padStart(12, "0")}`;
const key = (suffix: string) => `sqlServerMaintenance.${suffix}`;
const calls = () => api.executeQuery.mock.calls.map((args) => args[2] as string);
const mutations = () => api.executeQuery.mock.calls.filter((args) => args[5]?.clientSessionId);
const statements = () => mutations().map((args) => args[2] as string);
const destinationList = () => document.querySelector<HTMLSelectElement>('select[id$="-backup-devices"]')!;

async function chooseOption(suffix: string, value: string) {
  const select = document.querySelector<HTMLSelectElement>(`select[id$="-${suffix}"]`)!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

async function chooseRadio(value: string) {
  document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!.click();
  await settle();
}

async function settle() {
  for (let i = 0; i < 64; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function button(text: string) {
  const element = Array.from(document.querySelectorAll("button")).find((node) => node.textContent?.trim() === text);
  if (!element) throw new Error(`Missing button: ${text}`);
  return element;
}

function buttonByLabel(label: string) {
  const element = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}

function input(suffix: string) {
  const element = document.querySelector<HTMLInputElement>(`input[id$="-${suffix}"]`);
  if (!element) throw new Error(`Missing input: ${suffix}`);
  return element;
}

async function fill(suffix: string, text: string) {
  const field = input(suffix);
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

async function click(text: string) {
  button(text).click();
  await settle();
}

async function tab(name: string) {
  button(key(name)).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  await settle();
}

async function consent() {
  if ([...document.querySelectorAll('[role="tab"]')].some((node) => node.textContent?.trim() === key("options"))) await tab("options");
  document.querySelector<HTMLInputElement>('[data-slot="maintenance-confirmation"] input')!.click();
  await settle();
}

async function openBrowser() {
  await click(key("browse"));
}

const openBackupBrowser = () => click(key("backupAdd"));

async function selectDestination(index: number) {
  const list = destinationList();
  list.selectedIndex = index;
  list.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

async function removeSuggestedDestination() {
  await selectDestination(0);
  await click(key("backupRemove"));
}

async function pick(name: string, confirm = "useFile") {
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((node) => node.textContent?.trim() === name);
  if (!option) throw new Error(`Missing file: ${name}`);
  option.click();
  await settle();
  await click(key(confirm));
}

function setCheckbox(position: number) {
  return document.querySelector<HTMLInputElement>(`input[aria-label="${key("selectPosition")}:${position}"]`)!;
}

async function mount(source: SqlServerMaintenanceSource) {
  app = createApp(SqlServerMaintenanceDialog, { source });
  app.mount(document.body);
  await settle();
}

async function chooseRestore(file = "app.bak") {
  await mount({ connectionId: "c1", mode: "restore" });
  await openBrowser();
  await pick(file);
}

async function changeRecovery(value: string) {
  const select = document.querySelector<HTMLSelectElement>('select[id$="-recovery-state"]')!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

beforeEach(() => {
  vi.resetAllMocks();
  target = undefined;
  caseSensitive = false;
  targetState = 0;
  targetRecoveryModel = "FULL";
  targetAccess = 0;
  catalog = [
    [1, "D:\\master\\master.mdf"],
    [7, "d:/DATA/APP.MDF"],
    [7, "D:\\log\\app.ldf"],
  ];
  fileProbe = [0, 0, 1];
  catalogVisibility = 1;
  headerRows = [["app", 1, 1]];
  changePosition = undefined;
  addedFilePosition = undefined;
  api.closeClientConnectionSession.mockResolvedValue(true);
  store.getConfig.mockReturnValue({ name: "Example", db_type: "sqlserver", read_only: false });
  guard.mockImplementation(async ({ execute }: { execute: () => Promise<unknown> }) => execute());
  api.executeQuery.mockImplementation(async (_connection: string, _database: string, sql: string) => {
    if (sql.includes("AS default_backup")) return { columns: ["default_backup", "default_data", "default_log", "data_file", "log_file"], rows: [["D:\\Backup", "D:\\Data", "D:\\Log", null, null]] };
    if (sql.includes("xp_fixeddrives")) return { columns: ["drive", "MB free"], rows: [["D", 1000]] };
    if (sql.startsWith("DBCC CHECKPRIMARYFILE"))
      return {
        columns: ["status", "fileid", "name", "filename"],
        rows: [
          [2, 1, "App", "Q:\\old\\app.mdf"],
          [1048642, 2, "AppLog", "Q:\\old\\App_Log.ldf"],
          [2, 3, "AppData", "Q:\\old\\extra.ndf"],
        ],
      };
    if (sql.includes("DBCC CHECKPRIMARYFILE")) return { columns: ["property", "value"], rows: [["Database name", "original_db"]] };
    if (sql.includes("xp_dirtree"))
      return {
        columns: ["subdirectory", "depth", "file"],
        rows: [
          ["folder", 1, false],
          ["app.bak", 1, true],
          ["app.mdf", 1, true],
          ["app.ldf", 1, true],
          ["app.trn", 1, true],
          ["app.LOG", 1, true],
          ["app.txt", 1, true],
        ],
      };
    if (sql.includes("source_database_id IS NULL"))
      return {
        columns: ["name", "database_id", "recovery_model_desc"],
        rows: [
          ["master", 1, "SIMPLE"],
          ["app", 7, "FULL"],
          ["simple", 8, "SIMPLE"],
        ],
      };
    if (sql.includes("AS product_version")) return { columns: ["product_version", "edition", "media_retention", "server_date"], rows: [["17.0.1.0", "Developer Edition", 7, "2026-12-04"]] };
    if (sql.includes("sys.backup_devices")) return { columns: ["name", "type", "physical_name"], rows: [["Nightly", 2, "D:\\Backup\\nightly.bak"]] };
    if (sql.includes("xp_get_tape_devices")) return { columns: ["Tape Device Name"], rows: [["\\\\.\\TAPE0"]] };
    if (sql.includes("sys.certificates"))
      return {
        columns: ["kind", "name"],
        rows: [
          ["certificate", "Backup Cert"],
          ["asymmetric", "Backup EKM"],
        ],
      };
    if (sql.includes("AS filegroup_name"))
      return {
        columns: ["filegroup_name", "is_read_only", "file_name"],
        rows: [
          ["PRIMARY", false, "app_data"],
          ["Archive", true, "Archive_Data"],
        ],
      };
    if (sql.startsWith("RESTORE LABELONLY")) return { columns: ["MediaSetId", "MediaFamilyId"], rows: [[guid(40), guid(sql.includes("app.bak") ? 41 : 42)]] };
    if (sql.startsWith("RESTORE HEADERONLY")) {
      const full = Math.max(0, ...headerRows.filter(([, , type]) => type === 1).map(([, position]) => position));
      return {
        columns: ["DatabaseName", "Position", "BackupType", "BackupSetGUID", "BackupFinishDate", "BackupSize", "FirstLSN", "LastLSN", "FamilyGUID", "FirstRecoveryForkID", "RecoveryForkID", "DifferentialBaseLSN", "DifferentialBaseGUID", "IsDamaged"],
        rows: headerRows.map(([name, position, type, identity]) => [
          name,
          position,
          type,
          identity ?? guid(position),
          "2026-12-02 12:34:56",
          "12345",
          String(type === 2 ? 1 : position * 10),
          String(position * 10 + 5),
          guid(900),
          guid(901),
          guid(901),
          type === 5 ? String(full * 10) : null,
          type === 5 ? guid(full) : null,
          false,
        ]),
      };
    }
    if (sql.startsWith("RESTORE FILELISTONLY")) {
      const rows = [
        ["Data", "Q:\\source\\app.mdf", "D"],
        ["Log", "Q:\\source\\app.ldf", "L"],
      ];
      if (Number(sql.match(/WITH FILE = (\d+)/)?.[1]) === addedFilePosition) rows.push(["New", "Q:\\source\\new.ndf", "D"]);
      return { columns: ["LogicalName", "PhysicalName", "Type"], rows };
    }
    if (sql.includes("LEFT JOIN sys.databases AS d")) {
      const inputName = sql.match(/ON d.name = N'([^']+)'/)?.[1];
      const normalize = (name: string | undefined) => (caseSensitive ? name : name?.toLowerCase());
      const current = normalize(inputName) === normalize(target?.[0]) ? target : undefined;
      return { columns: ["name", "database_id", "state", "recovery_model_desc", "is_in_standby", "user_access"], rows: [current ? [...current, targetState, targetRecoveryModel, false, targetAccess] : [null, null, null, null, null, null]] };
    }
    if (sql.includes("FROM sys.master_files")) {
      if (changePosition !== undefined) headerRows = headerRows.map(([name, position, type]) => [name, position, type, position === changePosition ? guid(999) : undefined]);
      return { columns: ["database_id", "physical_name", "can_view_all"], rows: catalog.filter(([id]) => id !== 7 || target).map((row) => [...row, catalogVisibility]) };
    }
    if (sql.includes("xp_fileexist")) return { columns: ["File Exists", "File is a Directory", "Parent Directory Exists"], rows: [fileProbe] };
    return { rows: [] };
  });
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
});

describe("SQL Server maintenance dialog", () => {
  it.each(["attach", "restore"] as const)("keeps the current directory when switching %s to all files", async (mode) => {
    await mount({ connectionId: "c1", mode });
    expect(document.querySelector('[role="tree"]')).toBeNull();
    await openBrowser();
    const start = mode === "attach" ? "D:\\Data" : "D:\\Backup";
    expect(input("address").value).toBe(start);
    const tree = document.querySelector('[role="tree"]')!;
    const list = document.querySelector('[role="listbox"]')!;
    expect(tree.querySelector('[aria-selected="true"]')?.getAttribute("title")).toBe(start);
    expect(tree.textContent).not.toContain("app.mdf");
    expect(list.textContent).not.toContain("folder");
    expect(list.textContent).not.toContain("app.txt");
    expect(list.textContent).toContain(mode === "attach" ? "app.mdf" : "app.trn");
    if (mode === "restore") expect(list.textContent).toContain("app.LOG");
    const count = calls().length;
    const select = document.querySelector<HTMLSelectElement>("select")!;
    select.selectedIndex = 1;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(list.textContent).toContain("app.txt");
    expect(input("address").value).toBe(start);
    expect(calls()).toHaveLength(count);
  });

  it.each([
    ["restore", "app.LOG", " P.LO "],
    ["attach", "app.mdf", " P.MD "],
  ] as const)("filters %s files by name without replacing the filename or querying the server", async (mode, name, search) => {
    await mount({ connectionId: "c1", mode });
    await openBrowser();
    const picker = document.querySelector('[data-slot="sqlserver-file-picker"]')!;
    const options = () => [...picker.querySelectorAll('[role="option"]')].map((option) => option.textContent?.trim());
    const initialOptions = options();
    const directory = input("address").value;
    const count = calls().length;

    await fill("file-search", "app.txt");
    expect(options()).toEqual([]);
    expect(picker.querySelector('[role="status"]')?.textContent).toBe("common.noMatches");
    expect(button(key("useFile")).disabled).toBe(true);

    await chooseOption("file-type", "true");
    expect(options()).toEqual(["app.txt"]);
    await chooseOption("file-type", "false");
    await fill("file-search", "");
    expect(options()).toEqual(initialOptions);

    const searchInput = input("file-search");
    searchInput.focus();
    await fill("file-search", search);
    expect(options()).toEqual([name]);
    expect(picker.querySelector('[role="option"][tabindex="0"], [role="listbox"][tabindex="0"]')).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);
    expect(input("file").value).toBe("");
    expect(input("address").value).toBe(directory);
    expect(calls()).toHaveLength(count);
    await pick(name);
    expect(picker.isConnected).toBe(false);
    expect(calls().some((sql) => sql.includes(`${directory}\\${name}`))).toBe(true);
  });

  it("shows no matches without hiding the partial directory warning", async () => {
    const execute = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation(async (...args) => {
      const result = await execute(...args);
      return args[2].includes("xp_dirtree") ? { ...result, truncated: true } : result;
    });
    await mount({ connectionId: "c1", mode: "restore" });
    await openBrowser();
    await fill("file-search", "missing");
    const picker = document.querySelector('[data-slot="sqlserver-file-picker"]')!;
    expect(picker.textContent).toContain(key("listingTruncated"));
    expect(picker.querySelector('[role="status"]')?.textContent).toBe("common.noMatches");
  });

  it("keeps the folder tree expanded while the selected folder controls the file list", async () => {
    await mount({ connectionId: "c1", mode: "attach" });
    await openBrowser();
    const tree = document.querySelector('[role="tree"]')!;
    const root = tree.querySelector<HTMLElement>('[aria-level="1"]')!;
    expect(root.getAttribute("aria-expanded")).toBe("true");
    root.click();
    await settle();
    expect(root.getAttribute("aria-expanded")).toBe("true");
    expect(input("address").value).toBe("D:\\");
    root.querySelector<HTMLElement>('[data-slot="folder-toggle"]')!.click();
    await settle();
    expect(root.getAttribute("aria-expanded")).toBe("false");
    expect(input("address").value).toBe("D:\\");
  });

  it("keeps the focused filename input editable with a populated right pane", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await openBackupBrowser();
    expect(document.querySelector('[role="option"]')).not.toBeNull();
    const name = input("file");
    name.focus();
    await fill("file", "new");
    expect(document.activeElement).toBe(name);
    await fill("file", "new.bak");
    expect(document.activeElement).toBe(name);
    await click(key("usePath"));
    expect([...destinationList().options].map((option) => option.text)).toEqual([expect.stringMatching(/app-\d{14}\.bak$/), "D:\\Backup\\new.bak"]);
  });

  it.each(["append", "overwrite"] as const)("requires confirmation before %s to an existing backup file", async (media) => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await removeSuggestedDestination();
    await openBackupBrowser();
    expect(input("address").value).toBe("D:\\Backup");
    expect(document.body.textContent).not.toContain("app.mdf");
    fileProbe = [1, 0, 1];
    await pick("app.bak", "usePath");
    expect(destinationList().options[0]?.text).toBe("D:\\Backup\\app.bak");
    if (media === "overwrite") {
      await tab("mediaOptions");
      await chooseRadio("overwrite");
    }
    expect(button(key("backup")).disabled).toBe(true);
    await click(key("backup"));
    expect(statements()).toEqual([]);
    await consent();
    await click(key("backup"));
    const sql = `BACKUP DATABASE [app] TO DISK = N'D:\\Backup\\app.bak' WITH ${media === "overwrite" ? "INIT, SKIP" : "NOINIT"}, NAME = N'${key("defaultSetName")}', RETAINDAYS = 7, STATS = 10;`;
    expect(statements()).toHaveLength(1);
    expect(statements()[0]).toContain(sql);
    if (media === "overwrite") expect(statements()[0]).toContain(`media_family_id = '${guid(41)}'`);
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ scope: "connection", reviewText: statements()[0] }));
    expect(api.closeClientConnectionSession).toHaveBeenCalledWith("c1", "master", mutations()[0]?.[5]?.clientSessionId);
  });

  it("prefills a dated path and blocks invalid and uncertain destinations", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    expect(destinationList().options[0]?.text).toMatch(/app-\d{14}\.bak$/);
    expect(button(key("backup")).disabled).toBe(false);
    expect(document.body.textContent).not.toContain(key("backupScript"));
    expect(document.body.textContent).not.toContain(key("backupHelp"));
    await removeSuggestedDestination();
    await openBackupBrowser();
    await fill("file", "../escape.bak");
    expect(button(key("usePath")).disabled).toBe(true);
    fileProbe = [null, null, null];
    await fill("file", "custom.bak");
    await click(key("usePath"));
    expect(button(key("backup")).disabled).toBe(true);
    expect(document.body.textContent).toContain(key("confirmAppend"));
    await tab("mediaOptions");
    await chooseRadio("overwrite");
    expect(document.body.textContent).toContain(key("backupOverwriteUnverified"));
    expect(button(key("backup")).disabled).toBe(true);
    expect(statements()).toHaveLength(0);
  });

  it("offers log backups only for compatible recovery models and suggests a log filename", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await chooseOption("backup-type", "log");
    expect(destinationList().options[0]?.text).toMatch(/app-\d{14}\.trn$/);
    await click(key("backup"));
    expect(statements()[0]).toMatch(/^BACKUP LOG \[app\] .*\.trn' WITH NOINIT/);
  });

  it("shows recovery restrictions when changing the source database", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await chooseOption("backup-database", "simple");
    expect(document.querySelector<HTMLOptionElement>('option[value="log"]')?.disabled).toBe(true);
    expect(document.body.textContent).toContain(key("logBackupUnavailable"));
    await chooseOption("backup-database", "master");
    expect(document.querySelector<HTMLOptionElement>('option[value="differential"]')?.disabled).toBe(true);
    expect(buttonByLabel(key("selectBackupFiles")).matches(":disabled")).toBe(true);
  });

  it("rechecks a proposed new backup path after guard approval", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    expect(button(key("backup")).disabled).toBe(false);
    fileProbe = [1, 0, 1];
    await click(key("backup"));
    expect(statements()).toEqual([]);
    expect(button(key("backup")).disabled).toBe(true);
  });

  it("executes the reviewed backup with the selected filegroup, devices, media and options", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    buttonByLabel(key("selectBackupFiles")).click();
    await settle();
    const archive = [...document.querySelectorAll("label")].find((label) => label.querySelector("span")?.textContent === "Archive");
    expect(archive).toBeDefined();
    archive!.querySelector("input")!.click();
    await settle();
    await click("common.confirm");
    await openBackupBrowser();
    await fill("file", "second.bak");
    await click(key("usePath"));

    await tab("backupOptions");
    expect(input("encrypt-backup").disabled).toBe(true);
    await tab("mediaOptions");
    await chooseRadio("true");
    await fill("new-media-name", "Media A");
    await fill("new-media-description", "Daily backups");
    input("backup-verify").click();
    input("backup-checksum").click();
    input("backup-continue").click();
    await tab("backupOptions");
    await fill("set-name", "Night's backup");
    await fill("set-description", "Nightly filegroup");
    await fill("retention-days", "100000");
    expect(document.body.textContent).toContain(key("invalidRetentionDays"));
    await chooseRadio("date");
    await fill("retention-date", "2028-02-29");
    await chooseOption("compression", "on");
    input("encrypt-backup").click();
    await settle();
    await chooseOption("backup-algorithm", "AES_256");
    await chooseOption("backup-encryptor", "1");
    expect(button(key("backup")).disabled).toBe(true);

    expect(statements()).toEqual([]);
    await consent();
    await click(key("backup"));
    const [sql] = statements();
    expect(statements()).toHaveLength(1);
    expect(sql).toContain("BACKUP DATABASE [app] FILEGROUP = N'Archive'");
    expect(sql).toContain("DISK = N'D:\\Backup\\second.bak' WITH FORMAT, MEDIANAME = N'Media A', MEDIADESCRIPTION = N'Daily backups', CHECKSUM, CONTINUE_AFTER_ERROR");
    expect(sql).toContain("NAME = N'Night''s backup', DESCRIPTION = N'Nightly filegroup', EXPIREDATE = '20280229', COMPRESSION, ENCRYPTION (ALGORITHM = AES_256, SERVER ASYMMETRIC KEY = [Backup EKM])");
    expect(sql).toContain("RESTORE VERIFYONLY");
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ reviewText: sql }));
    expect(mutations()[0]?.[5]?.executionMode).toBe("simple");
  });

  it("uses tape unload only for tape and omits disk media and retention options for Azure URL", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await tab("mediaOptions");
    expect(input("tape-unload").disabled).toBe(true);
    await chooseRadio("true");
    await fill("new-media-name", "Tape media");
    await tab("general");
    await chooseOption("backup-to", "tape");
    await openBackupBrowser();
    await chooseOption("backup-device-choice", "\\\\.\\TAPE0");
    const addFromPopup = async () => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')];
      const add = [...dialogs.at(-1)!.querySelectorAll("button")].find((node) => node.textContent?.trim() === key("backupAdd"))!;
      expect(add.disabled).toBe(false);
      add.click();
      await settle();
    };
    await addFromPopup();
    await tab("mediaOptions");
    input("tape-unload").click();
    await settle();
    expect(input("tape-rewind").checked).toBe(true);
    expect(input("tape-rewind").disabled).toBe(true);
    guard.mockResolvedValueOnce(undefined);
    await consent();
    await click(key("backup"));
    const tapeSql = guard.mock.lastCall?.[0].reviewText;
    expect(tapeSql).toContain("TO TAPE = N'\\\\.\\TAPE0' WITH FORMAT, MEDIANAME = N'Tape media'");
    expect(tapeSql).toContain(", UNLOAD, STATS");
    expect(statements()).toEqual([]);

    await tab("general");
    await chooseOption("backup-to", "url");
    await openBackupBrowser();
    await fill("backup-url", "https://account.blob.core.windows.net/container/app.bak?sig=example");
    expect(document.body.textContent).toContain(key("invalidBackupUrl"));
    await fill("backup-url", "https://account.blob.core.windows.net/container/app.bak");
    await addFromPopup();
    expect(button(key("backupContents")).disabled).toBe(true);
    await tab("mediaOptions");
    expect(input("tape-unload").disabled).toBe(true);
    expect(input("new-media-name").closest("fieldset")?.parentElement?.hasAttribute("disabled")).toBe(true);
    await tab("backupOptions");
    expect(input("retention-days").closest("fieldset")?.disabled).toBe(true);
    await click(key("backup"));
    expect(statements()).toEqual([expect.stringContaining("TO URL = N'https://account.blob.core.windows.net/container/app.bak'")]);
    expect(statements()[0]).not.toMatch(/\b(FORMAT|MEDIANAME|UNLOAD|RETAINDAYS|NOINIT)\b/);
  });

  it("asks for separate confirmation before a tail-log backup leaves the source restoring", async () => {
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await chooseOption("backup-type", "log");
    await tab("mediaOptions");
    await chooseRadio("tail");
    expect(button(key("backup")).disabled).toBe(true);
    input("confirm-tail-log").click();
    await settle();
    await click(key("backup"));
    expect(statements()[0]).toMatch(/^BACKUP LOG \[app\].*NO_TRUNCATE, NORECOVERY/);
    expect(document.body.textContent).toContain(key("backupTailState"));
  });

  it("reports a written but unverified backup without offering a second write", async () => {
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[5]?.clientSessionId ? Promise.reject(new Error("DBX_BACKUP_VERIFY_FAILED: checksum mismatch")) : implementation(...args)));
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await tab("mediaOptions");
    input("backup-verify").click();
    await settle();
    await click(key("backup"));
    expect(document.body.textContent).toContain(key("backupVerifyFailed"));
    expect(document.body.textContent).toContain("checksum mismatch");
    expect(document.body.textContent).not.toContain("DBX_BACKUP_VERIFY_FAILED");
    expect([...document.querySelectorAll("button")].some((element) => element.textContent?.trim() === key("backup"))).toBe(false);
    expect(statements()).toHaveLength(1);
  });

  it("preselects the latest complete set and waits for both ordered restore commands", async () => {
    headerRows = [
      ["app", 5, 5],
      ["app", 1, 1],
      ["app", 3, 1],
    ];
    await chooseRestore();
    expect(input("database").value).toBe("app");
    expect(setCheckbox(1).checked).toBe(false);
    expect(setCheckbox(3).checked).toBe(true);
    expect(setCheckbox(5).checked).toBe(false);
    setCheckbox(5).click();
    await fill("database", "copy");
    expect(document.body.textContent).toContain("D:\\Data:D:\\Log");
    await click(key("restore"));
    const move = "MOVE N'Data' TO N'D:\\Data\\app.mdf', MOVE N'Log' TO N'D:\\Log\\app.ldf'";
    expect(statements()).toEqual([`RESTORE DATABASE [copy] FROM DISK = N'D:\\Backup\\app.bak' WITH FILE = 3, NORECOVERY, STATS = 10, ${move};`, `RESTORE DATABASE [copy] FROM DISK = N'D:\\Backup\\app.bak' WITH FILE = 5, RECOVERY, STATS = 10, ${move};`]);
    expect(mutations().map((args) => args[1])).toEqual(["master", "master"]);
    expect(new Set(mutations().map((args) => args[5].clientSessionId)).size).toBe(1);
    expect(new Set(mutations().map((args) => args[4])).size).toBe(2);
    expect(calls().filter((sql) => sql.startsWith("RESTORE HEADERONLY"))).toHaveLength(2);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    expect(store.loadDatabases).toHaveBeenCalledWith("c1", { force: true });
  });

  it("does not restore a file with no full set; extension alone never selects a log restore", async () => {
    headerRows = [["app", 1, 2]];
    await chooseRestore("app.trn");
    expect(setCheckbox(1).checked).toBe(false);
    await fill("database", "app");
    expect(button(key("restore")).disabled).toBe(true);
    expect(document.body.textContent).toContain(key("fullOnly"));
    expect(statements()).toEqual([]);
  });

  it("requires the lowest selected position to be a full backup", async () => {
    headerRows = [
      ["app", 1, 5],
      ["app", 2, 1],
    ];
    await chooseRestore();
    setCheckbox(1).click();
    await settle();
    expect(button(key("restore")).disabled).toBe(true);
    expect(document.body.textContent).toContain(key("fullFirst"));
  });

  it("restores a selected log set only after the full set and keeps its established file locations", async () => {
    headerRows = [
      ["app", 2, 1],
      ["app", 3, 2],
    ];
    await chooseRestore("app.trn");
    setCheckbox(3).click();
    await settle();
    await click(key("restore"));
    expect(statements()).toEqual([expect.stringMatching(/^RESTORE DATABASE \[app\].*FILE = 2, NORECOVERY.*MOVE/), "RESTORE LOG [app] FROM DISK = N'D:\\Backup\\app.trn' WITH FILE = 3, RECOVERY, STATS = 10;"]);
  });

  it("blocks a later backup set with files not covered by the original mapping", async () => {
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 2],
    ];
    addedFilePosition = 2;
    await chooseRestore();
    setCheckbox(2).click();
    await settle();
    await click(key("restore"));
    expect(statements()).toEqual([]);
    expect(document.body.textContent).toContain(key("changedRestoreFiles"));
  });

  it("uses the overwrite checkbox as confirmation, closes the actual target pool, and restores multi-user after recovery", async () => {
    target = ["app", 7];
    await chooseRestore();
    await fill("database", "APP");
    await click(key("restore"));
    expect(document.body.textContent).toContain(key("targetExists"));
    expect(statements()).toEqual([]);
    await consent();
    expect(button(key("restore")).disabled).toBe(false);
    await click(key("restore"));
    expect(statements()).toEqual([
      "ALTER DATABASE [app] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;",
      "RESTORE DATABASE [app] FROM DISK = N'D:\\Backup\\app.bak' WITH FILE = 1, RECOVERY, STATS = 10, MOVE N'Data' TO N'D:\\Data\\app.mdf', MOVE N'Log' TO N'D:\\Log\\app.ldf', REPLACE;",
      "ALTER DATABASE [app] SET MULTI_USER WITH ROLLBACK IMMEDIATE;",
    ]);
    expect(api.closeDatabaseConnection).toHaveBeenCalledWith("c1", "app");
    const singleIndex = calls().indexOf(statements()[0]!);
    expect(api.closeDatabaseConnection.mock.invocationCallOrder[0]!).toBeLessThan(api.executeQuery.mock.invocationCallOrder[singleIndex]!);
  });

  it("does not carry overwrite consent to a different target database", async () => {
    target = ["app", 7];
    await chooseRestore();
    await consent();
    await tab("general");
    target = ["another_db", 8];
    await fill("database", "another_db");
    await click(key("restore"));
    expect(document.body.textContent).toContain(key("targetExists"));
    expect(statements()).toEqual([]);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    await tab("options");
    expect(document.querySelector<HTMLInputElement>('[data-slot="maintenance-confirmation"] input')?.checked).toBe(false);
  });

  it("does not start or disconnect sessions for a differential derived from a different full backup", async () => {
    target = ["app", 7];
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 1],
      ["app", 3, 5],
    ];
    await chooseRestore();
    setCheckbox(2).click();
    await settle();
    setCheckbox(1).click();
    await settle();
    setCheckbox(3).click();
    await settle();
    expect([1, 2, 3].filter((position) => setCheckbox(position).checked)).toEqual([1, 3]);
    await consent();
    await click(key("restore"));
    expect(statements()).toEqual([]);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    await tab("general");
    expect(document.body.textContent).toContain(key("incompatibleRestoreChain"));
  });

  it("waits for the first restore before clearing single-user access and stops the remaining sets", async () => {
    target = ["app", 7];
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    const implementation = api.executeQuery.getMockImplementation()!;
    let finish: (value: unknown) => void = () => {};
    api.executeQuery.mockImplementation((...args) => (args[2].startsWith("RESTORE DATABASE") && args[2].includes("FILE = 1") ? new Promise((resolve) => (finish = resolve)) : implementation(...args)));
    await chooseRestore();
    setCheckbox(2).click();
    await consent();
    await click(key("restore"));
    await click(key("stopRestore"));
    expect(statements()).toHaveLength(2);
    expect(api.closeClientConnectionSession).not.toHaveBeenCalled();
    finish({ rows: [] });
    await settle();
    expect(statements().slice(2)).toEqual([expect.stringContaining("state = 0 AND user_access = 1")]);
    expect(statements().some((sql) => sql.includes("FILE = 2"))).toBe(false);
    expect(document.body.textContent).toContain(key("restoreLeftRestoring"));
  });

  it("removes single-user access when the in-flight first restore fails after a stop request", async () => {
    target = ["app", 7];
    const implementation = api.executeQuery.getMockImplementation()!;
    let fail: (value: unknown) => void = () => {};
    api.executeQuery.mockImplementation((...args) => (args[2].startsWith("RESTORE DATABASE") ? new Promise((resolve) => (fail = resolve)) : implementation(...args)));
    await chooseRestore();
    await consent();
    await click(key("restore"));
    await click(key("stopRestore"));
    expect(statements()).toHaveLength(2);
    fail({ execution_error: true });
    await settle();
    expect(statements().slice(2)).toEqual([expect.stringContaining("state = 0 AND user_access = 1")]);
    expect(document.body.textContent).toContain(key("restoreStateWarning"));
    expect(document.body.textContent).not.toContain(key("restoreCompletedBeforeStop"));
  });

  it("blocks the entire sequence when any selected backup set changes", async () => {
    target = ["app", 7];
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    changePosition = 2;
    await chooseRestore();
    setCheckbox(2).click();
    await consent();
    await click(key("restore"));
    expect(calls().filter((statement) => statement.startsWith("RESTORE HEADERONLY"))).toHaveLength(2);
    expect(statements()).toEqual([]);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(key("replaceBackupChanged"));
  });

  it("treats a case-only name as new on a case-sensitive instance", async () => {
    caseSensitive = true;
    target = ["app", 7];
    await chooseRestore();
    await fill("database", "APP");
    await click(key("restore"));
    expect(statements()).toEqual([expect.stringMatching(/^RESTORE DATABASE \[APP\].*MOVE/)]);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
  });

  it.each(["unknown", "hidden-catalog", "other-owner"] as const)("checks replacement destinations: %s", async (scenario) => {
    target = ["app", 7];
    if (scenario === "other-owner") catalog.push([8, "d:/data/app.mdf"]);
    else catalog.splice(1, 1, [7, "d:/data/different.mdf"]);
    if (scenario === "unknown") fileProbe = [0, 0, 0];
    if (scenario === "hidden-catalog") catalogVisibility = 0;
    await chooseRestore();
    await consent();
    await click(key("restore"));
    if (scenario === "other-owner") {
      expect(statements()[1]).toContain("TO N'D:\\Data\\app_Data.mdf'");
    } else {
      expect(statements()).toEqual([]);
      expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(key(scenario === "hidden-catalog" ? "replaceVerification" : "replaceUnsafePath"));
    }
  });

  it("stops subsequent statements on a server execution error and reports the target state", async () => {
    target = ["app", 7];
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[2].startsWith("RESTORE DATABASE") ? Promise.resolve({ execution_error: true }) : implementation(...args)));
    await chooseRestore();
    setCheckbox(2).click();
    await consent();
    await click(key("restore"));
    expect(statements().filter((sql) => sql.startsWith("RESTORE DATABASE"))).toHaveLength(1);
    expect(statements().at(-1)).toContain("state = 0 AND user_access = 1");
    expect(document.body.textContent).toContain(key("restoreStateWarning"));
    expect(store.loadDatabases).not.toHaveBeenCalled();
  });

  it.each(["existing", "new", "recovery fails"] as const)("finalizes a partially restored database when the next set fails: %s", async (scenario) => {
    if (scenario === "existing") target = ["app", 7];
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    const recovery = "RESTORE DATABASE [app] WITH RECOVERY;";
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => {
      const sql = args[2];
      if (sql.startsWith("RESTORE DATABASE") && (sql.includes("FILE = 2") || (sql === recovery && scenario === "recovery fails"))) {
        return Promise.resolve({ execution_error: true });
      }
      return implementation(...args);
    });
    await chooseRestore();
    setCheckbox(2).click();
    if (target) await consent();
    await settle();
    await click(key("restore"));
    const sql = statements();
    const first = sql.findIndex((statement) => statement.startsWith("RESTORE DATABASE"));
    expect(sql.slice(first, first + 3)).toEqual([expect.stringContaining("FILE = 1, NORECOVERY"), expect.stringContaining("FILE = 2, RECOVERY"), recovery]);
    expect(sql.slice(first + 3)).toEqual(scenario === "existing" ? [expect.stringContaining("SET MULTI_USER")] : []);
    expect(new Set(mutations().map((args) => args[5].clientSessionId)).size).toBe(1);
    expect(document.body.textContent).toContain(key(scenario === "recovery fails" ? "restoreStateWarning" : "restorePartiallyRecovered"));
    if (scenario === "recovery fails") expect(document.body.textContent).not.toContain(key("restorePartiallyRecovered"));
    expect(document.body.textContent).not.toContain(key("done"));
  });

  it.each(["failed", "completed"] as const)("closes the stopped restore session after settling the last restore: %s", async (outcome) => {
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    const implementation = api.executeQuery.getMockImplementation()!;
    let settleSecond: () => void = () => {};
    api.executeQuery.mockImplementation((...args) =>
      args[2].startsWith("RESTORE DATABASE") && args[2].includes("FILE = 2")
        ? new Promise((resolve, reject) => {
            settleSecond = () => (outcome === "failed" ? reject(new Error("server failed")) : resolve({ rows: [] }));
          })
        : implementation(...args),
    );
    await chooseRestore();
    setCheckbox(2).click();
    await settle();
    await click(key("restore"));
    const options = mutations()[1]![5];
    await click(key("stopRestore"));
    expect(api.cancelQuery).not.toHaveBeenCalled();
    expect(api.closeClientConnectionSession).not.toHaveBeenCalled();
    settleSecond();
    await settle();
    if (outcome === "failed") {
      expect(mutations()).toHaveLength(2);
      expect(document.body.textContent).toContain(key("restoreLeftRestoring"));
    } else {
      expect(mutations()).toHaveLength(2);
      expect(document.body.textContent).toContain(key("restoreCompletedBeforeStop"));
      expect(document.body.textContent).not.toContain(key("restorePartiallyRecovered"));
    }
    expect(api.closeClientConnectionSession).toHaveBeenCalledExactlyOnceWith("c1", "master", options.clientSessionId);
    expect(api.closeClientConnectionSession.mock.invocationCallOrder[0]!).toBeGreaterThan(api.executeQuery.mock.invocationCallOrder.at(-1)!);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(key("done"));
  });

  it("auto-fills the detached database name, original paths and relocated data/log files", async () => {
    fileProbe = [1, 0, 1];
    await mount({ connectionId: "c1", mode: "attach" });
    await openBrowser();
    await pick("app.mdf");
    expect(input("database").value).toBe("original_db");
    expect(document.body.textContent).toContain("Q:\\old\\App_Log.ldf");
    expect([...document.querySelectorAll('[data-slot="attach-path"]')].map((row) => row.textContent)).toEqual(["D:\\Data\\app.mdf", "D:\\Data\\App_Log.ldf", "D:\\Data\\extra.ndf"]);
    await consent();
    await click(key("attach"));
    expect(statements()).toEqual(["CREATE DATABASE [original_db] ON (FILENAME = N'D:\\Data\\app.mdf'), (FILENAME = N'D:\\Data\\App_Log.ldf'), (FILENAME = N'D:\\Data\\extra.ndf') FOR ATTACH;"]);
  });

  it("finds associated files in the instance data and log folders when the MDF is elsewhere", async () => {
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[2].includes("xp_fileexist") && (args[2].includes("D:\\Log\\App_Log.ldf") || args[2].includes("D:\\Data\\extra.ndf")) ? Promise.resolve({ columns: ["a", "b", "c"], rows: [[1, 0, 1]] }) : implementation(...args)));
    await mount({ connectionId: "c1", mode: "attach" });
    await openBrowser();
    await fill("address", "D:\\Drop");
    await click(key("goTo"));
    await pick("app.mdf");
    expect([...document.querySelectorAll('[data-slot="attach-path"]')].map((row) => row.textContent)).toEqual(["D:\\Drop\\app.mdf", "D:\\Log\\App_Log.ldf", "D:\\Data\\extra.ndf"]);
  });

  it("never rebuilds a log by default, and missing data cannot be ignored", async () => {
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[2].includes("xp_fileexist") && args[2].includes("\\extra.ndf") ? Promise.resolve({ columns: ["a", "b", "c"], rows: [[1, 0, 1]] }) : implementation(...args)));
    await mount({ connectionId: "c1", mode: "attach" });
    await openBrowser();
    await pick("app.mdf");
    expect(document.body.textContent).toContain(key("fileMissing"));
    expect(button(key("attach")).disabled).toBe(true);
    expect(statements()).toHaveLength(0);
  });

  it("falls back to a manual server path and respects the production guard after inspection", async () => {
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[2].includes("xp_fixeddrives") || args[2].includes("xp_dirtree") ? Promise.reject(new Error("permission denied")) : implementation(...args)));
    guard.mockResolvedValueOnce(undefined);
    fileProbe = [1, 0, 1];
    await mount({ connectionId: "c1", mode: "attach" });
    await openBrowser();
    expect(document.body.textContent).toContain("permission denied");
    await click(key("manualPath"));
    await fill("file", "/mnt/sql/app.mdf");
    await click(key("useFile"));
    await consent();
    await click(key("attach"));
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ reviewText: expect.stringContaining("FOR ATTACH;") }));
    expect(statements()).toEqual([]);
  });

  it("previews a relocated restore file using the exact paths that will run", async () => {
    await chooseRestore();
    await fill("database", "copy");
    await tab("files");
    const filePath = () => document.querySelector<HTMLInputElement>('[data-slot="restore-file-path"] input')?.value;
    expect(filePath()).toBe("D:\\Data\\app.mdf");
    await openBrowser();
    expect(input("address").value).toBe("D:\\Data");
    await fill("address", "D:\\Relocated");
    await click(key("goTo"));
    await click(key("useDirectory"));
    expect(filePath()).toBe("D:\\Relocated\\app.mdf");
    const logFolder = input("log-directory");
    logFolder.value = "D:\\RelocatedLog";
    logFolder.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    await click(key("restore"));
    expect(statements()[0]).toContain("MOVE N'Data' TO N'D:\\Relocated\\app.mdf', MOVE N'Log' TO N'D:\\RelocatedLog\\app.ldf'");
  });

  it("keeps the paths recorded in the backup when bulk relocation is off, with per-file overrides", async () => {
    await chooseRestore();
    await tab("files");
    input("relocate-all").click();
    await settle();
    expect(input("data-directory").disabled).toBe(true);
    const [data, log] = [...document.querySelectorAll<HTMLInputElement>('[data-slot="restore-file-path"] input')];
    expect(data?.value).toBe("Q:\\source\\app.mdf");
    expect(log?.value).toBe("Q:\\source\\app.ldf");
    data!.value = "D:\\Custom\\renamed.mdf";
    data!.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(document.body.textContent).toContain("Q:\\source\\app.mdf");
    await click(key("restore"));
    expect(statements()[0]).toContain("MOVE N'Data' TO N'D:\\Custom\\renamed.mdf', MOVE N'Log' TO N'Q:\\source\\app.ldf'");
  });

  it("returns to the file preview without restoring when a planned path becomes occupied", async () => {
    await chooseRestore();
    await tab("files");
    await tab("options");
    catalog.push([8, "D:\\Data\\app.mdf"]);
    await click(key("restore"));
    expect(statements()).toEqual([]);
    expect(document.body.textContent).toContain(key("restoreDestinationsChanged"));
    expect(document.querySelector<HTMLInputElement>('[data-slot="restore-file-path"] input')?.value).toBe("D:\\Data\\app_Data.mdf");
  });

  it("does not silently reuse a folder the user cleared, and can reset it", async () => {
    await chooseRestore();
    await tab("files");
    const folder = input("data-directory");
    folder.value = "";
    folder.dispatchEvent(new Event("input", { bubbles: true }));
    folder.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(folder.value).toBe("");
    expect(document.body.textContent).toContain(key("directoriesUnavailable"));
    document.querySelector<HTMLButtonElement>(`button[aria-label="${key("resetFolder")}"]`)!.click();
    await settle();
    expect(folder.value).toBe("D:\\Data");
    expect(document.body.textContent).not.toContain(key("directoriesUnavailable"));
  });

  it("leaves NORECOVERY restores in restoring state and does not disconnect when unchecked", async () => {
    target = ["app", 7];
    await chooseRestore();
    await consent();
    await changeRecovery("NORECOVERY");
    input("close-connections").click();
    await settle();
    expect(input("keep-replication").disabled).toBe(true);
    expect(input("restricted-user").disabled).toBe(true);
    await click(key("restore"));
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    expect(statements()).toEqual([expect.stringMatching(/^RESTORE DATABASE \[app\].*FILE = 1, NORECOVERY.*REPLACE;/)]);
    expect(document.body.textContent).toContain(key("noRecoveryHint"));
  });

  it("uses instance defaults for an existing target and shows the source files even if the original directory is missing", async () => {
    target = ["app", 7];
    catalog.splice(1, 1, [7, "Z:\\custom\\app.mdf"]);
    await chooseRestore();
    await tab("files");
    expect(input("data-directory").value).toBe("D:\\Data");
    expect(input("log-directory").value).toBe("D:\\Log");
    fileProbe = [0, 0, 0];
    input("relocate-all").click();
    await settle();
    expect(document.body.textContent).toContain(key("replaceUnsafePath"));
    expect(document.querySelectorAll('[data-slot="restore-file-path"] input')).toHaveLength(2);
    expect(statements()).toEqual([]);
  });

  it("requires a new undo file for STANDBY and never overwrites the selected backup", async () => {
    await chooseRestore();
    await tab("options");
    input("keep-replication").click();
    await settle();
    expect(input("keep-replication").checked).toBe(true);
    await changeRecovery("STANDBY");
    expect(input("keep-replication").checked).toBe(false);
    await fill("standby-file", "undo.tuf");
    expect(button(key("restore")).disabled).toBe(true);
    await fill("standby-file", "d:/backup/APP.BAK");
    await click(key("restore"));
    expect(document.body.textContent).toContain(key("newRestoreFileRequired"));
    expect(statements()).toEqual([]);
    await fill("standby-file", "D:\\Backup\\app.tuf");
    await click(key("restore"));
    expect(statements()[0]).toContain("FILE = 1, STANDBY = N'D:\\Backup\\app.tuf'");
    expect(statements()[0]).not.toContain("KEEP_REPLICATION");
    expect(document.body.textContent).toContain(key("standbyHint"));
  });

  it("takes a tail-log backup before replacement and preserves restricted access after recovery", async () => {
    target = ["app", 7];
    await chooseRestore();
    await consent();
    input("backup-tail").click();
    input("keep-replication").click();
    input("restricted-user").click();
    await settle();
    expect(input("tail-no-recovery").checked).toBe(true);
    await fill("tail-log-file", "D:\\Backup\\tail.trn");
    await click(key("restore"));
    expect(statements()).toEqual(["ALTER DATABASE [app] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;", "BACKUP LOG [app] TO DISK = N'D:\\Backup\\tail.trn' WITH NOINIT, NORECOVERY, STATS = 10;", expect.stringMatching(/^RESTORE DATABASE \[app\].*RECOVERY.*REPLACE, KEEP_REPLICATION, RESTRICTED_USER;/)]);
    expect(api.closeDatabaseConnection).toHaveBeenCalledWith("c1", "app");
  });

  it("returns the target to restricted access if the tail-log backup fails before restoring", async () => {
    target = ["app", 7];
    targetAccess = 2;
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (args[2].startsWith("BACKUP LOG") ? Promise.resolve({ execution_error: true }) : implementation(...args)));
    await chooseRestore();
    await consent();
    input("backup-tail").click();
    await settle();
    await click(key("restore"));
    expect(statements()).toEqual([expect.stringContaining("SET SINGLE_USER"), expect.stringContaining("BACKUP LOG"), expect.stringContaining("SET RESTRICTED_USER")]);
  });

  it("does not offer a tail-log backup for a database in the SIMPLE recovery model", async () => {
    target = ["app", 7];
    targetRecoveryModel = "SIMPLE";
    await chooseRestore();
    await tab("options");
    expect(input("backup-tail").disabled).toBe(true);
  });

  it.each(["continueRestore", "stopAtPrompt", "target changed"] as const)("waits between backups and handles %s", async (action) => {
    headerRows = [
      ["app", 1, 1],
      ["app", 2, 5],
    ];
    const implementation = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => {
      if (args[2].startsWith("RESTORE DATABASE") && args[2].includes("FILE = 1")) {
        target = ["app", 7];
        targetState = 1;
      }
      return implementation(...args);
    });
    await chooseRestore();
    setCheckbox(2).click();
    await tab("options");
    input("prompt-before-backup").click();
    await settle();
    await click(key("restore"));
    expect(document.body.textContent).toContain(key("restorePaused"));
    expect(statements()).toEqual([expect.stringContaining("FILE = 1, NORECOVERY")]);
    if (action === "target changed") catalog.splice(1, 1, [7, "Z:\\moved\\app.mdf"]);
    await click(key(action === "target changed" ? "continueRestore" : action));
    if (action === "continueRestore") {
      expect(statements()[1]).toContain("FILE = 2, RECOVERY");
      expect(document.body.textContent).toContain(key("done"));
    } else {
      expect(statements()).toHaveLength(1);
      expect(document.body.textContent).toContain(key(action === "target changed" ? "restoreTargetChanged" : "restoreLeftRestoring"));
    }
    expect(api.closeClientConnectionSession).toHaveBeenCalledTimes(1);
  });

  it("can still stop waiting for a standalone backup on its dedicated session", async () => {
    const implementation = api.executeQuery.getMockImplementation()!;
    let finish: (value: unknown) => void = () => {};
    api.executeQuery.mockImplementation((...args) => (args[2].startsWith("BACKUP DATABASE") ? new Promise((resolve) => (finish = resolve)) : implementation(...args)));
    await mount({ connectionId: "c1", mode: "backup", database: "app" });
    await click(key("backup"));
    const [, , , , runningId, options] = mutations()[0]!;
    await click(key("cancelWait"));
    finish({ rows: [] });
    await settle();
    expect(api.cancelQuery).toHaveBeenCalledWith(runningId);
    expect(api.closeClientConnectionSession).toHaveBeenCalledExactlyOnceWith("c1", "master", options.clientSessionId);
    expect(api.closeDatabaseConnection).not.toHaveBeenCalled();
    expect(statements()).toHaveLength(1);
    expect(document.body.textContent).toContain(key("stopped"));
    expect(button("common.close").disabled).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  attachDatabaseSql,
  backupDatabaseSql,
  backupTailLogSql,
  comparableRestorePath,
  defaultBackupFileName,
  isBackupFileName,
  isServerPath,
  inspectPrimaryFileSql,
  listServerDirectorySql,
  planRestoreMoves,
  readInstanceDirectories,
  readLegacyBackupDirectory,
  readPrimaryDatabaseName,
  readPrimaryFiles,
  readRestoreTarget,
  readRestoreHeader,
  readServerDirectory,
  readServerFileStatus,
  readServerPathStatus,
  serverDirectoryTrail,
  restoreFileExistsSql,
  restoreFileListSql,
  restoreSequenceSql,
  restoreTargetSql,
  backupWithVerificationSql,
  type BackupOptions,
  type RestoreBackupSet,
} from "../sqlServerMaintenanceSql";

const set = (position: number, type: number): RestoreBackupSet => ({
  position,
  type,
  database: "app",
  finish: "",
  size: "",
  identity: `guid:test-${position}`,
  chain: {
    familyGuid: "family",
    firstFork: "fork",
    lastFork: "fork",
    firstLsn: (90071992547409930000n + BigInt(type === 2 ? 1 : position * 10 - 5)).toString(),
    lastLsn: (90071992547409930000n + BigInt(position * 10)).toString(),
    baseGuid: type === 5 ? "test-6" : undefined,
    baseLsn: type === 5 ? "90071992547409930055" : undefined,
  },
});

const disk = (path: string): BackupOptions["devices"][number] => ({ kind: "disk", path });
const backup = (path = "/backups/app.bak", options: Partial<BackupOptions> = {}): BackupOptions => ({ kind: "full", media: "append", devices: [disk(path)], ...options });

describe("SQL Server maintenance SQL", () => {
  it("escapes identifiers and Unicode paths and distinguishes append, check and overwrite", () => {
    expect(backupDatabaseSql("订单]库", backup("D:\\O'Brien\\订单.bak", { media: "overwrite" }))).toBe("BACKUP DATABASE [订单]]库] TO DISK = N'D:\\O''Brien\\订单.bak' WITH INIT, SKIP, STATS = 10;");
    expect(backupDatabaseSql("app", backup())).toContain("WITH NOINIT");
    expect(backupDatabaseSql("app", backup(undefined, { media: "overwrite", checkMedia: true, mediaName: "O'Brien" }))).toContain("WITH INIT, NOSKIP, MEDIANAME = N'O''Brien'");
    expect(listServerDirectorySql("D:\\O'Brien")).toBe("EXEC master.dbo.xp_dirtree N'D:\\O''Brien', 1, 1;");
  });

  it("generates differential, copy-only and transaction log backups without initializing the media", () => {
    expect(backupDatabaseSql("app", backup(undefined, { kind: "differential", copyOnly: true }))).toBe("BACKUP DATABASE [app] TO DISK = N'/backups/app.bak' WITH NOINIT, DIFFERENTIAL, STATS = 10;");
    expect(backupDatabaseSql("app", backup(undefined, { copyOnly: true }))).toContain("WITH NOINIT, COPY_ONLY");
    expect(backupDatabaseSql("app", backup("/backups/app.trn", { kind: "log" }))).toBe("BACKUP LOG [app] TO DISK = N'/backups/app.trn' WITH NOINIT, STATS = 10;");
    expect(defaultBackupFileName("app", new Date(2026, 0, 2, 3, 4, 5), "log")).toBe("app-20260102030405.trn");
  });

  it("writes file components, stripes, backup metadata, encryption and reliability settings", () => {
    const settings = backup(undefined, {
      devices: [disk("/backups/stripe-A"), disk("/backups/stripe-B")],
      components: [
        { kind: "file", name: "Data'1" },
        { kind: "group", name: "Archive" },
      ],
      media: "format",
      mediaName: "Weekly",
      mediaDescription: "DB's stripes",
      checksum: true,
      continueOnError: true,
      name: "Night's backup",
      description: "描述",
      expiration: { date: "2028-02-29" },
      compression: "on",
      encryption: { algorithm: "AES_256", encryptor: { kind: "certificate", name: "cert]name" } },
    });
    expect(backupDatabaseSql("app", settings)).toBe(
      "BACKUP DATABASE [app] FILE = N'Data''1', FILEGROUP = N'Archive' TO DISK = N'/backups/stripe-A', DISK = N'/backups/stripe-B' WITH FORMAT, MEDIANAME = N'Weekly', MEDIADESCRIPTION = N'DB''s stripes', CHECKSUM, CONTINUE_AFTER_ERROR, NAME = N'Night''s backup', DESCRIPTION = N'描述', EXPIREDATE = '20280229', COMPRESSION, ENCRYPTION (ALGORITHM = AES_256, SERVER CERTIFICATE = [cert]]name]), STATS = 10;",
    );
    const batch = backupWithVerificationSql("app", { ...settings, media: "append", encryption: undefined });
    expect(batch).toContain("b.backup_set_id > @dbx_before");
    expect(batch).toContain("JOIN @dbx_written_label AS l ON l.media_set_id = m.media_uuid");
    expect(batch).toContain("m.media_family_count = 2");
    expect(batch).toContain("RESTORE VERIFYONLY FROM DISK = N'/backups/stripe-A', DISK = N'/backups/stripe-B' WITH FILE = @dbx_position, STOP_ON_ERROR, CHECKSUM;");
  });

  it("supports tape and Azure devices without putting incompatible options in their SQL", () => {
    const tape = backup(undefined, { kind: "log", tail: true, copyOnly: true, devices: [{ kind: "tape", path: "\\\\.\\TAPE0" }], unloadTape: true, expiration: { days: 7 }, compression: "off" });
    expect(backupDatabaseSql("app", tape)).toBe("BACKUP LOG [app] TO TAPE = N'\\\\.\\TAPE0' WITH NOINIT, NO_TRUNCATE, NORECOVERY, RETAINDAYS = 7, NO_COMPRESSION, UNLOAD, STATS = 10;");
    const tapeVerification = backupWithVerificationSql("app", tape);
    expect(tapeVerification).toContain("NO_COMPRESSION, NOUNLOAD, STATS = 10;");
    expect(tapeVerification).toContain("WITH FILE = @dbx_position, STOP_ON_ERROR, UNLOAD;");
    const url = backup(undefined, { devices: [{ kind: "url", path: "https://account.blob.core.windows.net/container/app.bak" }], expiration: { days: 7 } });
    expect(backupDatabaseSql("app", url)).toBe("BACKUP DATABASE [app] TO URL = N'https://account.blob.core.windows.net/container/app.bak' WITH STATS = 10;");
    expect(backupWithVerificationSql("app", url)).not.toContain("FILE =");
    expect(() => backupDatabaseSql("app", { ...url, media: "format" })).toThrow();
    expect(() => backupDatabaseSql("app", { ...url, devices: [{ kind: "url", path: `${url.devices[0]!.path}?sig=example` }] })).toThrow();
  });

  it("rejects inconsistent options and duplicate or mixed media", () => {
    for (const options of [
      backup(undefined, { expiration: { days: 100000 } }),
      backup(undefined, { expiration: { date: "2026-02-29" } }),
      backup(undefined, { devices: [disk("D:\\Backup\\x.bak"), disk("d:/backup/x.bak")] }),
      backup(undefined, { devices: [disk("/backups/x.bak"), { kind: "tape", path: "\\\\.\\TAPE0" }] }),
      backup(undefined, { kind: "log", components: [{ kind: "group", name: "PRIMARY" }] }),
      backup(undefined, { encryption: { algorithm: "AES_128", encryptor: { kind: "certificate", name: "cert" } } }),
    ])
      expect(() => backupDatabaseSql("app", options)).toThrow();
  });

  it("backs up the tail independently of the final recovery state", () => {
    expect(backupTailLogSql("app", "D:\\logs\\tail.trn", false, false)).toContain("WITH NOINIT, STATS = 10;");
    expect(backupTailLogSql("app", "D:\\logs\\tail.bak", true, true)).toContain("WITH NOINIT, NO_TRUNCATE, NORECOVERY, STATS = 10;");
    expect(() => backupTailLogSql("app", "D:\\logs\\..\\tail.bak", true, false)).toThrow();
  });

  it("rejects invalid paths and invalid backup basenames", () => {
    for (const path of ["", "  ", "C:relative.bak", "/backups/../app.bak", "D:\\Backup\\NUL.bak", "D:\\Backup\\?.bak"]) expect(() => backupDatabaseSql("app", backup(path))).toThrow();
    expect(backupDatabaseSql("app", backup("/backups/data.txt"))).toContain("/backups/data.txt");
    for (const name of ["", ".bak", "one.log", "../one.bak", "x\\one.bak", "C:one.bak", "one\0.bak", "one.bak ", "o?ne.bak"]) expect(isBackupFileName(name)).toBe(false);
    expect(isBackupFileName("DB copy.BAK")).toBe(true);
    expect(defaultBackupFileName("a/b", new Date(2026, 0, 2, 3, 4, 5))).toBe("a_b-20260102030405.bak");
    expect(isServerPath("/var/opt/mssql/app.bak")).toBe(true);
    expect(isServerPath("\\\\host\\share\\app.bak")).toBe(true);
  });

  it("uses explicit positions, maps the same files for database restores and recovers only on the final step", () => {
    const moves = [{ logicalName: "D'ata", physicalName: "D:\\app.mdf" }];
    const path = "D:\\app.bak";
    expect(restoreFileListSql(path, 6)).toBe("RESTORE FILELISTONLY FROM DISK = N'D:\\app.bak' WITH FILE = 6;");
    expect(restoreSequenceSql("app", path, [set(6, 1), set(9, 5), set(12, 2)], moves, true)).toEqual([
      "RESTORE DATABASE [app] FROM DISK = N'D:\\app.bak' WITH FILE = 6, NORECOVERY, STATS = 10, MOVE N'D''ata' TO N'D:\\app.mdf', REPLACE;",
      "RESTORE DATABASE [app] FROM DISK = N'D:\\app.bak' WITH FILE = 9, NORECOVERY, STATS = 10, MOVE N'D''ata' TO N'D:\\app.mdf';",
      "RESTORE LOG [app] FROM DISK = N'D:\\app.bak' WITH FILE = 12, RECOVERY, STATS = 10;",
    ]);
    expect(restoreSequenceSql("app", path, [set(6, 1)], moves, false)[0]).toContain("FILE = 6, RECOVERY");
    expect(() => restoreSequenceSql("app", path, [set(6, 5)], moves, true)).toThrow();
    expect(() => restoreSequenceSql("app", path, [set(6, 1)], [], true)).toThrow();
  });

  it("applies the requested recovery state and compatible options only on the final step", () => {
    const full = set(6, 1);
    const log = set(12, 2);
    const moves = [{ logicalName: "Data", physicalName: "D:\\app.mdf" }];
    const path = "D:\\app.bak";
    expect(restoreSequenceSql("app", path, [full, log], moves, false, { recovery: "NORECOVERY" }).every((sql) => sql.includes(", NORECOVERY,"))).toBe(true);
    expect(restoreSequenceSql("app", path, [full, log], moves, false, { recovery: "STANDBY", standbyFile: "D:\\O'Brien.tuf" })).toEqual([
      expect.stringContaining(", NORECOVERY, STATS = 10, MOVE "),
      "RESTORE LOG [app] FROM DISK = N'D:\\app.bak' WITH FILE = 12, STANDBY = N'D:\\O''Brien.tuf', STATS = 10;",
    ]);
    expect(restoreSequenceSql("app", path, [full, log], moves, false, { recovery: "RECOVERY", keepReplication: true, restrictedUser: true })).toEqual([expect.not.stringMatching(/KEEP_REPLICATION|RESTRICTED_USER/), expect.stringContaining("RECOVERY, STATS = 10, KEEP_REPLICATION, RESTRICTED_USER;")]);
    expect(() => restoreSequenceSql("app", path, [full], moves, false, { recovery: "NORECOVERY", keepReplication: true })).toThrow();
    expect(() => restoreSequenceSql("app", path, [full], moves, false, { recovery: "STANDBY", standbyFile: "D:\\" })).toThrow();
  });

  it("rejects an unverifiable or discontinuous log sequence before generating restore SQL", () => {
    const full = set(1, 1);
    const log = set(2, 2);
    const moves = [{ logicalName: "Data", physicalName: "D:\\app.mdf" }];
    expect(() => restoreSequenceSql("app", "D:\\app.bak", [full, { ...log, chain: undefined }], moves, true)).toThrow();
    const gap = { ...log, chain: { ...log.chain!, firstLsn: "90071992547409930011" } };
    expect(() => restoreSequenceSql("app", "D:\\app.bak", [full, gap], moves, true)).toThrow();
    const foreign = { ...log, chain: { ...log.chain!, familyGuid: "other" } };
    expect(() => restoreSequenceSql("app", "D:\\app.bak", [full, foreign], moves, true)).toThrow();
    expect(() => restoreSequenceSql("app", "D:\\app.bak", [full, set(2, 1)], moves, true)).toThrow();
  });

  it("quotes catalog names and distinguishes occupied, free, and unknown destinations", () => {
    expect(restoreTargetSql("O'Brien")).toContain("ON d.name = N'O''Brien'");
    expect(restoreFileExistsSql("D:\\O'Brien.mdf")).toBe("EXEC master.dbo.xp_fileexist N'D:\\O''Brien.mdf';");
    const columns = ["File Exists", "File is a Directory", "Parent Directory Exists"];
    expect(readServerPathStatus({ columns, rows: [[0, 0, 1]] })).toBe("free");
    expect(readServerPathStatus({ columns, rows: [[0, null, 1]] })).toBe("unknown");
    expect(readServerPathStatus({ columns, rows: [[0, 1, 1]] })).toBe("occupied");
    expect(readServerPathStatus({ columns, rows: [[0, 0, 1]], truncated: true })).toBe("unknown");
    expect(readServerFileStatus({ columns: ["文件存在", "文件是目录", "父目录存在"], rows: [[1, 0, 1]] })).toBe("file");
  });

  it("reads the target database state and distinguishes missing targets from eligible tail-log sources", () => {
    const columns = ["name", "database_id", "state", "recovery_model_desc", "is_in_standby", "user_access"];
    expect(readRestoreTarget({ columns, rows: [[null, null, null, null, null, null]] })).toEqual({ database: null });
    expect(readRestoreTarget({ columns, rows: [["app", 7, 6, "FULL", false, 0]] })?.database).toMatchObject({ offline: true, logBackupSupported: true });
    expect(readRestoreTarget({ columns, rows: [["app", 7, 0, "SIMPLE", false, 2]] })?.database).toMatchObject({ access: "RESTRICTED_USER", online: true, logBackupSupported: false });
  });

  it("moves every file to the supplied data or log directory and disambiguates occupied paths", async () => {
    const occupied = new Set(["d:\\data\\old.mdf", "d:\\data\\new_a'b.mdf"]);
    const moves = await planRestoreMoves(
      "New",
      [
        { logicalName: "A'B", physicalName: "Q:\\source\\old.mdf", type: "D" },
        { logicalName: "C", physicalName: "Q:\\source\\duplicate.ndf", type: "D" },
        { logicalName: "logs", physicalName: "/source/old.ldf", type: "L" },
        { logicalName: "fullText", physicalName: "/source/catalog", type: "F" },
        { logicalName: "stream", physicalName: "/source/DUPLICATE.ndf", type: "S" },
      ],
      { data: "D:\\data", log: "/new-log" },
      async (path) => !occupied.has(comparableRestorePath(path)),
    );
    expect(moves.map(({ physicalName }) => physicalName)).toEqual(["D:\\data\\New_A'B_2.mdf", "D:\\data\\duplicate.ndf", "/new-log/old.ldf", "D:\\data\\catalog", "D:\\data\\New_stream.ndf"]);
  });

  it("builds attach SQL for all files and requires an explicit log rebuild", () => {
    expect(attachDatabaseSql("app]", ["D:\\app.mdf"])).toBe("CREATE DATABASE [app]]] ON (FILENAME = N'D:\\app.mdf') FOR ATTACH;");
    expect(attachDatabaseSql("app", ["D:\\app.mdf", "D:\\extra.ndf", "D:\\app.ldf"])).toBe("CREATE DATABASE [app] ON (FILENAME = N'D:\\app.mdf'), (FILENAME = N'D:\\extra.ndf'), (FILENAME = N'D:\\app.ldf') FOR ATTACH;");
    expect(attachDatabaseSql("app", ["/app.mdf"], true)).toContain("FOR ATTACH_REBUILD_LOG");
    expect(() => attachDatabaseSql("app", ["D:\\app.mdf", "d:/APP.MDF"])).toThrow();
    expect(() => attachDatabaseSql("app", [""])).toThrow();
  });

  it("reads instance defaults and builds directory trails for Windows, UNC and Linux", () => {
    const columns = ["default_backup", "default_data", "default_log", "data_file", "log_file"];
    expect(readInstanceDirectories({ columns, rows: [[null, null, "D:\\log", "C:\\Data\\master.mdf", null]] })).toEqual({ backup: "", data: "C:\\Data\\", log: "D:\\log" });
    expect(readLegacyBackupDirectory({ columns: ["Value", "Data"], rows: [["BackupDirectory", "D:\\SQL Server\\Backup"]] })).toBe("D:\\SQL Server\\Backup");
    expect(serverDirectoryTrail("D:/SQL Server/Backup/")).toEqual(["D:\\", "D:\\SQL Server", "D:\\SQL Server\\Backup"]);
    expect(serverDirectoryTrail("\\\\host\\share\\Backups")).toEqual(["\\\\host\\share", "\\\\host\\share\\Backups"]);
    expect(serverDirectoryTrail("/var/opt/../data/")).toEqual(["/", "/var", "/var/data"]);
  });

  it("reads exact associated filenames from MDF metadata without relying on extensions", () => {
    const columns = ["status", "fileid", "name", "filename"];
    const rows = [
      ["1048642", 2, "Log", "D:\\Data\\log.dat  "],
      [2, 1, "App", "D:\\Data\\app.mdf "],
      [2, 3, "Extra", "D:\\Data\\extra.ndf"],
    ];
    expect(readPrimaryFiles({ columns, rows })).toEqual([
      { id: 1, kind: "primary", originalPath: "D:\\Data\\app.mdf" },
      { id: 2, kind: "log", originalPath: "D:\\Data\\log.dat" },
      { id: 3, kind: "data", originalPath: "D:\\Data\\extra.ndf" },
    ]);
    expect(readPrimaryFiles({ columns, rows, truncated: true })).toBeUndefined();
    expect(readPrimaryFiles({ columns, rows: [...rows, rows[0]] })).toBeUndefined();
    expect(readPrimaryDatabaseName({ columns: ["property", "value"], rows: [["Database name", "original"]] })).toBe("original");
    expect(inspectPrimaryFileSql("D:\\O'Brien.mdf", 3)).toContain("N'D:\\O''Brien.mdf'");
    expect(inspectPrimaryFileSql("D:\\O'Brien.mdf", 2)).toContain("N''''D:\\O''''''''Brien.mdf''''");
    expect(inspectPrimaryFileSql("D:\\O'Brien.mdf", 2)).toMatch(/^EXEC sys\.sp_executesql N'SET NOCOUNT ON;/);
  });

  it("parses all backup types in position order and rejects truncated results", () => {
    const columns = ["Position", "BackupType", "DatabaseName"];
    const rows = [
      ["8", 2, "app"],
      [2, 1, "app"],
      [1, 5, "app"],
      [9, 8, "app"],
    ];
    expect(readRestoreHeader({ columns, rows })?.map(({ position, type }) => [position, type])).toEqual([
      [1, 5],
      [2, 1],
      [8, 2],
      [9, 8],
    ]);
    expect(readRestoreHeader({ columns, rows, truncated: true })).toBeUndefined();
  });

  it("prefers the set GUID and uses exact legacy metadata only when that column is absent", () => {
    const columns = ["Position", "BackupType", "DatabaseName", "BackupFinishDate", "BackupSize"];
    const row = [1, 1, "app", "2026-12-02 12:15:30.000", "90071992547409931"];
    const legacy = readRestoreHeader({ columns, rows: [row] })?.[0];
    expect(legacy?.identity).toBe(JSON.stringify([1, row[3], row[4]]));
    expect(legacy?.size).toBe(row[4]);
    expect(readRestoreHeader({ columns, rows: [[1, 1, "app", row[3], "90071992547409932"]] })?.[0]?.identity).not.toBe(legacy?.identity);
    expect(readRestoreHeader({ columns: [...columns, "BackupSetGUID"], rows: [[...row, "FDAEDF6D-CF3A-4E27-834C-F3790BC6D647"]] })?.[0]?.identity).toBe("guid:fdaedf6d-cf3a-4e27-834c-f3790bc6d647");
    expect(readRestoreHeader({ columns: [...columns, "BackupSetGUID"], rows: [[...row, null]] })?.[0]?.identity).toBeUndefined();
    expect(readRestoreHeader({ columns, rows: [[1, 1, "app", null, row[4]]] })?.[0]?.identity).toBeUndefined();
  });

  it("filters direct entries by any enabled extension, or keeps all file types", () => {
    const result = {
      columns: ["subdirectory", "depth", "file"],
      rows: [
        ["d", 1, false],
        ["app.BAK", 1, true],
        ["app.TrN", 1, true],
        ["app.LOG", 1, true],
        ["app.mdf", 1, true],
        ["deep.bak", 2, true],
        ["..", 1, false],
      ],
    };
    expect(readServerDirectory(result, [".bak", ".trn", ".log"]).map(({ name }) => name)).toEqual(["d", "app.BAK", "app.TrN", "app.LOG"]);
    expect(readServerDirectory(result).map(({ name }) => name)).toEqual(["d", "app.BAK", "app.TrN", "app.LOG", "app.mdf"]);
  });
});

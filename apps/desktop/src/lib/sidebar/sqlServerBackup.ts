import { SQLSERVER_NATIVE_DRIVER_PROFILE } from "@/lib/connection/sqlServerLegacyCompatibility";
import { quoteSqlString } from "@/lib/database/databaseUserAdmin";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isSqlServerLinkedNode, quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import type { ConnectionConfig, TreeNode } from "@/types/database";

type BackupNode = Pick<TreeNode, "type" | "connectionId" | "database" | "linkedServer" | "linkedCatalog" | "linkedSchema" | "schema">;
type BackupConnection = Pick<ConnectionConfig, "db_type" | "driver_profile" | "read_only"> & Partial<Pick<ConnectionConfig, "id">>;

export function canPlanSqlServerBackup(node: BackupNode, connection?: BackupConnection): boolean {
  if (node.type !== "database" || !node.connectionId || !node.database || isSqlServerLinkedNode(node) || !userDatabase(node.database)) return false;
  if (connection?.db_type !== "sqlserver" || (connection.id && connection.id !== node.connectionId)) return false;
  return (!connection.driver_profile || connection.driver_profile === SQLSERVER_NATIVE_DRIVER_PROFILE) && !connectionIsEffectivelyReadOnly(connection);
}

const controlCharacters = /[\p{Cc}\u2028\u2029]/u;

function validName(value: string): boolean {
  return !!value && value.length <= 128 && value.trim() === value && !controlCharacters.test(value);
}

function userDatabase(value: string): boolean {
  return validName(value) && !/^(?:master|tempdb|model|msdb)$/i.test(value);
}

function serverPath(value: string): boolean {
  if (value !== value.trim() || controlCharacters.test(value) || /'\s*(?:[;+]|--|\/\*)/.test(value)) return false;
  // Linux文件名允许冒号，Windows路径中的冒号只能出现在盘符后。
  if (value.startsWith("/")) {
    const parts = value.slice(1).split("/");
    return !value.includes("\\") && parts.every((part) => part && part !== "." && part !== "..");
  }

  const unc = value.startsWith("\\\\");
  if (!unc && !/^[a-z]:[\\/]/i.test(value)) return false;
  const parts = value.slice(unc ? 2 : 3).split(/[\\/]/);
  // UNC需要主机、共享名和文件，命名管道和设备不能用作磁盘文件。
  if (unc && (parts.length < 3 || /\s/.test(parts[0]!) || /^(?:pipe|mailslot|ipc\$)$/i.test(parts[1]!))) return false;
  const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;
  return parts.every((part) => part && !/[<>:"|?*]|[. ]$/.test(part) && !deviceName.test(part));
}

export type BackupAction = "backup" | "header" | "files" | "verify" | "restore";
interface BackupForm {
  database: string;
  path: string;
  position: string;
  target: string;
  moves: { name: string; path: string }[];
}

export function sqlServerBackupDraft(action: BackupAction, { database, path, position, target, moves }: BackupForm): string {
  if (!userDatabase(database) || !serverPath(path) || !/\.bak$/i.test(path)) return "";
  const disk = `DISK = N${quoteSqlString(path)}`;
  if (action === "backup") return `BACKUP DATABASE ${quoteSqlServerIdentifier(database)} TO ${disk} WITH COPY_ONLY, NOINIT, CHECKSUM, STATS = 10;`;
  if (action === "header") return `RESTORE HEADERONLY FROM ${disk};`;

  // 追加备份的介质可能含多个备份集，不能默认还原第一个。
  if (!/^[1-9]\d*$/.test(position) || Number(position) > 32767) return "";
  const source = `FROM ${disk} WITH FILE = ${position}`;
  if (action === "files") return `RESTORE FILELISTONLY ${source};`;
  if (moves.length < 2) return "";
  const names = new Set<string>();
  const pathKey = (value: string) => value.replaceAll("\\", "/").toLowerCase();
  const paths = new Set([pathKey(path)]);
  const clauses: string[] = [];
  for (const file of moves) {
    const name = file.name.toLowerCase();
    const destination = pathKey(file.path);
    if (!validName(file.name) || !serverPath(file.path) || names.has(name) || paths.has(destination)) return "";
    names.add(name);
    paths.add(destination);
    clauses.push(`MOVE N${quoteSqlString(file.name)} TO N${quoteSqlString(file.path)}`);
  }
  const plan = `${source},\n  ${clauses.join(",\n  ")}`;
  if (action === "verify") return `RESTORE VERIFYONLY ${plan};`;
  if (!userDatabase(target) || target.toLowerCase() === database.toLowerCase()) return "";
  return `IF DB_ID(N${quoteSqlString(target)}) IS NOT NULL\n  RAISERROR (N'DB_ID IS NOT NULL', 16, 1)\nELSE\n  RESTORE DATABASE ${quoteSqlServerIdentifier(target)} ${plan}, STATS = 10;`;
}

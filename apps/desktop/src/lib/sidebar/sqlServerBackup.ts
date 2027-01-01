import { SQLSERVER_NATIVE_DRIVER_PROFILE } from "@/lib/connection/sqlServerLegacyCompatibility";
import { quoteSqlString } from "@/lib/database/databaseUserAdmin";
import { isSqlServerLinkedNode, quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import type { ConnectionConfig, TreeNode } from "@/types/database";

type BackupNode = Pick<TreeNode, "type" | "connectionId" | "database" | "linkedServer" | "linkedCatalog" | "linkedSchema" | "schema">;
type BackupConnection = Pick<ConnectionConfig, "db_type" | "driver_profile" | "read_only">;

export function canPlanSqlServerBackup(node: BackupNode, connection?: BackupConnection): boolean {
  return !!(node.type === "database" && node.connectionId && node.database && !isSqlServerLinkedNode(node) && connection?.db_type === "sqlserver" && !connection.read_only && (!connection.driver_profile || connection.driver_profile === SQLSERVER_NATIVE_DRIVER_PROFILE) && userDatabase(node.database));
}

function validName(value: string): boolean {
  return !!value && value.length <= 128 && value.trim() === value && !/[\r\n\0]/.test(value);
}

function userDatabase(value: string): boolean {
  return validName(value) && !/^(?:master|tempdb|model|msdb)$/i.test(value);
}

function serverPath(value: string): boolean {
  if (value !== value.trim() || /[\r\n\0]/.test(value)) return false;
  const prefix = /^(?:[a-z]:[\\/]|\/)/i.exec(value);
  if (!prefix) return false;
  return value
    .slice(prefix[0].length)
    .split(/[\\/]/)
    .every((part) => part && part !== "." && part !== ".." && !part.includes(":"));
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

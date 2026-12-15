import type { DatabaseType, ObjectSourceKind } from "@/types/database";

export type RoutineBackupObjectType = Extract<ObjectSourceKind, "PROCEDURE" | "FUNCTION">;

/** MySQL-compatible engines share the SHOW CREATE / CREATE routine semantics. */
const MYSQL_FAMILY_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "goldendb"]);

export function supportsRoutineBackup(databaseType: DatabaseType | undefined): databaseType is DatabaseType {
  return !!databaseType && MYSQL_FAMILY_DATABASE_TYPES.has(databaseType);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/**
 * Navicat-style backup name: `<original>_YYYYMMDDHHMMSS`. Milliseconds are
 * only appended when that exact name already exists (see chooseRoutineBackupName).
 */
export function routineBackupName(name: string, now: Date = new Date()): string {
  const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${name}_${timestamp}`;
}

/** Add 3-digit milliseconds to a backup name that is already taken. */
export function withRoutineBackupMillis(name: string, now: Date = new Date()): string {
  return `${name}${pad(now.getMilliseconds(), 3)}`;
}

/** Prefill the shortest non-colliding name; only add milliseconds on a real duplicate. */
export function chooseRoutineBackupName(name: string, exists: (candidate: string) => boolean, now: Date = new Date()): string {
  const base = routineBackupName(name, now);
  return exists(base) ? withRoutineBackupMillis(base, now) : base;
}

// Mirrors `strip_mysql_definer` in crates/dbx-core/src/data/transfer.rs so a
// cross-connection paste does not carry an account that cannot be created there.
const mysqlDefinerClause = /\bDEFINER\s*=\s*`(?:``|[^`])*`@`(?:``|[^`])*`\s*/gi;

/** Remove `DEFINER=`user`@`host`` from a routine definition for cross-connection paste. */
export function stripRoutineDefiner(source: string): string {
  return source.replace(mysqlDefinerClause, "");
}

export function isValidRoutineBackupName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && !trimmed.includes("\0");
}

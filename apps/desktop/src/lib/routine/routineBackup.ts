import type { DatabaseType, ObjectSourceKind } from "@/types/database";

export type RoutineBackupObjectType = Extract<ObjectSourceKind, "PROCEDURE" | "FUNCTION">;

/** MySQL-compatible engines share the SHOW CREATE / CREATE routine semantics. */
const MYSQL_FAMILY_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "goldendb"]);

export function supportsRoutineBackup(databaseType: DatabaseType | undefined): boolean {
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

// Mirrors the backend MySQL routine declaration parser:
// `CREATE [DEFINER = account] {PROCEDURE|FUNCTION} name (`.
const mysqlRoutineDeclaration = /^(\s*CREATE\s+(?:DEFINER\s*=\s*(?:(?:`(?:``|[^`])+`|'(?:''|[^'])+'|\S+)\s*@\s*(?:`(?:``|[^`])+`|'(?:''|[^'])+'|\S+)|CURRENT_USER(?:\(\))?)\s+)?)(PROCEDURE|FUNCTION)(\s+)(`(?:``|[^`])+`|[A-Za-z_][\w$]*)(\s*\()/i;

/**
 * Rewrite only the routine name in a `SHOW CREATE` result. DEFINER, parameters,
 * characteristics and the whole body stay byte-for-byte identical so the
 * backup can be restored exactly like the original (no self-reference rewrite).
 */
export function rewriteRoutineCreateName(source: string, newName: string, objectType: RoutineBackupObjectType): string | null {
  const match = mysqlRoutineDeclaration.exec(source);
  if (!match || match[2].toUpperCase() !== objectType) return null;
  const quotedName = `\`${newName.replaceAll("`", "``")}\``;
  const end = match.index + match[0].length;
  return source.slice(0, match.index) + match[1] + match[2] + match[3] + quotedName + match[5] + source.slice(end);
}

export function isValidRoutineBackupName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && !trimmed.includes("\0");
}

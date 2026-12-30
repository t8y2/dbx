import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

const STORAGE_KEY = "dbx-sql-global-variables";

// 全局值跨连接复用，仅允许单个标识符或数字，避免把SQL片段隐式带到其他查询。
export function parseSqlGlobalVariables(source: string): Map<string, string> | null {
  const values = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*=\s*([\p{L}_][\p{L}\p{N}_]*|\d+(?:\.\d+)?)\s*$/u.exec(line);
    if (!match) return null;
    const name = match[1].toLowerCase();
    if (values.has(name)) return null;
    values.set(name, match[2]);
  }
  return values;
}

export function loadSqlGlobalVariables(): string {
  return safeLocalStorageGet(STORAGE_KEY) ?? "";
}

export function saveSqlGlobalVariables(source: string): boolean {
  return safeLocalStorageSet(STORAGE_KEY, source);
}

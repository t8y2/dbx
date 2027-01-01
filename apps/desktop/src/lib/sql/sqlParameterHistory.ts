import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import type { SqlParameterInput } from "@/lib/sql/sqlParameters";

const STORAGE_KEY = "dbx-sql-parameter-history";
export const MAX_SQL_PARAMETER_HISTORY = 8;

interface StoredSqlParameterHistory {
  version: 1;
  parameters: Record<string, SqlParameterInput[]>;
}

function emptyHistory(): StoredSqlParameterHistory {
  return { version: 1, parameters: {} };
}

function readHistory(): StoredSqlParameterHistory {
  const raw = safeLocalStorageGet(STORAGE_KEY);
  if (!raw) return emptyHistory();
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSqlParameterHistory>;
    if (parsed.version !== 1 || !parsed.parameters || typeof parsed.parameters !== "object") return emptyHistory();
    return { version: 1, parameters: parsed.parameters };
  } catch {
    return emptyHistory();
  }
}

function writeHistory(history: StoredSqlParameterHistory) {
  safeLocalStorageSet(STORAGE_KEY, JSON.stringify(history));
}

function normalizeParameterName(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeInput(input: SqlParameterInput): SqlParameterInput | null {
  if (input.kind === "null") return { kind: "null", value: "NULL" };
  const value = input.value.trim();
  if (!value) return null;
  return { kind: input.kind, value };
}

function historyEntries(history: StoredSqlParameterHistory, name: string): SqlParameterInput[] {
  const entries = history.parameters[normalizeParameterName(name)];
  return Array.isArray(entries) ? entries.slice(0, MAX_SQL_PARAMETER_HISTORY) : [];
}

export function loadSqlParameterHistory(name: string): SqlParameterInput[] {
  return historyEntries(readHistory(), name);
}

export function loadSqlParameterHistories(names: string[]): Record<string, SqlParameterInput[]> {
  const history = readHistory();
  return Object.fromEntries(names.map((name) => [name, historyEntries(history, name)]));
}

export function rememberSqlParameterValue(name: string, input: SqlParameterInput): SqlParameterInput[] {
  return rememberSqlParameterValues({ [name]: input })[name];
}

export function rememberSqlParameterValues(values: Record<string, SqlParameterInput>): Record<string, SqlParameterInput[]> {
  // 参数共用一份历史记录，批量提交只解析和序列化一次。
  const history = readHistory();
  const result: Record<string, SqlParameterInput[]> = Object.create(null);
  let changed = false;
  for (const [name, input] of Object.entries(values)) {
    const normalized = normalizeInput(input);
    const previous = historyEntries(history, name);
    if (!normalized) {
      result[name] = previous;
      continue;
    }
    const entries = [normalized, ...previous.filter((entry) => entry.value !== normalized.value || entry.kind !== normalized.kind)].slice(0, MAX_SQL_PARAMETER_HISTORY);
    history.parameters[normalizeParameterName(name)] = entries;
    result[name] = entries;
    changed = true;
  }
  if (changed) writeHistory(history);
  return result;
}

/**
 * Drop every remembered parameter value (#14894).
 *
 * Writes the empty store rather than removing the key: `safeLocalStorageSet` is
 * the only storage primitive this module uses, and leaving a valid empty document
 * keeps `readHistory` on its fast path instead of re-parsing `null` every open.
 */
export function clearSqlParameterHistory(): void {
  writeHistory(emptyHistory());
}

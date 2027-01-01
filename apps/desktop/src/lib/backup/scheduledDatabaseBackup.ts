import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { isSystemDatabaseName } from "@/lib/database/visibleDatabases";
import type { DatabaseType } from "@/types/database";

export const DATABASE_BACKUP_SCHEDULES_STORAGE_KEY = "dbx-database-backup-schedules";
export const DATABASE_BACKUP_RUNS_STORAGE_KEY = "dbx-database-backup-runs";
export const DATABASE_BACKUP_CONFIG_CHANGED_EVENT = "dbx:database-backup-config-changed";
export const MAX_DATABASE_BACKUP_HISTORY = 200;
export const DEFAULT_DATABASE_BACKUP_RUN_DIRECTORY_PATTERN = "dbx-backup__{schedule}__{timestamp}__{runId}";
export const DEFAULT_DATABASE_BACKUP_FILE_NAME_PATTERN = "dbx-backup__{schedule}__{timestamp}__{database}__{runId}";

export type DatabaseBackupFrequency = "hourly" | "daily" | "weekly";
export type DatabaseBackupExportStatus = "Running" | "Done" | "Error" | "Cancelled";
export type DatabaseBackupRunStatus = "running" | "success" | "failed" | "cancelled";
export type DatabaseBackupRunTrigger = "manual" | "scheduled";
/** `imported` runs list backup files created outside DBX; DBX never deletes their files. */
export type DatabaseBackupRunSource = "scheduled" | "one-shot" | "imported";
export type DatabaseBackupTableFilterMode = "all" | "include" | "exclude" | "selected";
/** Output format of a backup file: plain SQL, gzipped SQL, or a Navicat `.nb3` archive. */
export type DatabaseBackupOutputCompression = "none" | "gzip" | "nb3";

const DATABASE_BACKUP_FILE_SUFFIXES: Record<DatabaseBackupOutputCompression, string> = { none: ".sql", gzip: ".sql.gz", nb3: ".nb3" };

export function normalizeDatabaseBackupOutputCompression(value: unknown): DatabaseBackupOutputCompression {
  return value === "gzip" || value === "nb3" ? value : "none";
}

const CONSISTENT_BACKUP_DATABASE_TYPES = new Set(["mysql", "postgres", "opengauss", "kingbase", "dameng"]);
// The backend writes and restores Navicat `.nb3` archives for MySQL and PostgreSQL only
// (`navicat_nb3.rs`); openGauss, Kingbase and Dameng backups must use plain or gzipped SQL.
const NAVICAT_BACKUP_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "postgres"]);

export class DatabaseBackupConnectionQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(connectionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(connectionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(connectionId, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.tails.get(connectionId) === tail) this.tails.delete(connectionId);
    }
  }
}

export function databaseBackupAggregateExportStatus(status: DatabaseBackupExportStatus, isFinal: boolean): DatabaseBackupExportStatus {
  return isFinal ? status : "Running";
}

export function supportsScheduledDatabaseBackup(databaseType: string | undefined): boolean {
  return !!databaseType && CONSISTENT_BACKUP_DATABASE_TYPES.has(databaseType);
}

/** Navicat `.nb3` archives are only supported when every selected connection is MySQL or PostgreSQL. */
export function supportsNavicatBackupFormat(databaseTypes: readonly (DatabaseType | undefined)[]): boolean {
  return databaseTypes.length > 0 && databaseTypes.every((databaseType) => !!databaseType && NAVICAT_BACKUP_DATABASE_TYPES.has(databaseType));
}

export function resolveScheduledDatabaseBackupTargets(configuredDatabases: readonly string[], availableDatabases: readonly string[], databaseType?: DatabaseType): string[] {
  const userTargetsOnly = databaseType === "dameng" || databaseType === "kingbase";
  const excludeSystem = userTargetsOnly || configuredDatabases.length === 0;
  const names = userTargetsOnly ? availableDatabases : availableDatabases.map((database) => database.trim());
  const available = [...new Set(names.filter((database) => database.trim() && !(excludeSystem && isSystemDatabaseName(databaseType, database))))];
  if (configuredDatabases.length === 0) return available;

  const missing = configuredDatabases.filter((database) => !available.includes(database));
  if (missing.length > 0) {
    throw new Error(`Configured backup databases are unavailable: ${missing.join(", ")}`);
  }
  return [...configuredDatabases];
}

export interface DatabaseBackupTableScope {
  includedTables: string[];
  selectedTables?: string[];
  excludedTables?: string[];
}

export function normalizeDatabaseBackupTablePatterns(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;\n]+/) : [];
  return [...new Set(values.map((pattern) => stringValue(pattern).trim()).filter(Boolean))];
}

function tablePatternRegex(pattern: string, caseSensitive: boolean): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, caseSensitive ? "u" : "iu");
}

export function databaseBackupTableMatchesPattern(table: string, patterns: readonly string[], database = "", schema = "", caseSensitive = true): boolean {
  const candidates = [table];
  if (schema) candidates.push(`${schema}.${table}`);
  if (database && schema) candidates.push(`${database}.${schema}.${table}`);
  return patterns.some((pattern) => {
    const matcher = tablePatternRegex(pattern, caseSensitive);
    return candidates.some((candidate) => matcher.test(candidate));
  });
}

export function databaseBackupTableNamesAreCaseSensitive(databaseType: DatabaseType | undefined, mysqlLowerCaseTableNames: unknown): boolean {
  if (databaseType !== "mysql") return true;
  const value = typeof mysqlLowerCaseTableNames === "number" ? mysqlLowerCaseTableNames : typeof mysqlLowerCaseTableNames === "string" ? Number(mysqlLowerCaseTableNames.trim()) : Number.NaN;
  return value !== 1 && value !== 2;
}

export function resolveScheduledDatabaseBackupTableScope(mode: DatabaseBackupTableFilterMode, patterns: readonly string[], availableTables: readonly string[], database = "", schema = "", caseSensitive = true): DatabaseBackupTableScope {
  const available = [...new Set(availableTables.map((table) => table.trim()).filter(Boolean))];
  if (mode === "all") return { includedTables: available };
  if (mode === "selected") throw new Error("Exact table selection requires database and schema identities");

  const normalizedPatterns = normalizeDatabaseBackupTablePatterns(patterns);
  const matching = available.filter((table) => databaseBackupTableMatchesPattern(table, normalizedPatterns, database, schema, caseSensitive));
  if (mode === "include") return { includedTables: matching, selectedTables: matching };

  const matchingSet = new Set(matching);
  return {
    includedTables: available.filter((table) => !matchingSet.has(table)),
    excludedTables: matching,
  };
}

export interface DatabaseBackupTableTarget {
  database: string;
  schema: string;
  table: string;
}

export interface DatabaseBackupTableSelectionState {
  scopeKey: string;
  ready: boolean;
}

export function databaseBackupTableTargetKey(target: DatabaseBackupTableTarget): string {
  return JSON.stringify([target.database, target.schema, target.table]);
}

export function databaseBackupTableSelectionScopeKey(connectionId: string, databaseType: string | undefined, databases: readonly string[]): string {
  return JSON.stringify([connectionId, databaseType ?? "", [...new Set(databases)].sort()]);
}

export function normalizeDatabaseBackupTableTargets(value: unknown): DatabaseBackupTableTarget[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("Invalid selected backup tables");
  const result: DatabaseBackupTableTarget[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid selected backup table");
    const { database, schema, table } = entry as Record<string, unknown>;
    if (typeof database !== "string" || typeof schema !== "string" || typeof table !== "string" || !database.trim() || !schema.trim() || !table.trim()) throw new Error("Invalid selected backup table identity");
    const target = { database, schema, table };
    const key = databaseBackupTableTargetKey(target);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(target);
    }
  }
  return result;
}

export interface DatabaseBackupExecutionConfig {
  connectionId: string;
  databases: string[];
  tableFilterMode: DatabaseBackupTableFilterMode;
  tablePatterns: string[];
  selectedTables?: DatabaseBackupTableTarget[];
  destinationDirectory: string;
  includeStructure: boolean;
  includeData: boolean;
  includeObjects: boolean;
  dropTableIfExists: boolean;
  outputCompression: DatabaseBackupOutputCompression;
  /** File-name template for each database target. The final extension is added automatically. */
  fileNamePattern?: string;
}

export interface DatabaseBackupSchedule extends DatabaseBackupExecutionConfig {
  timeZone?: string;
  id: string;
  name: string;
  enabled: boolean;
  frequency: DatabaseBackupFrequency;
  intervalHours: number;
  timeOfDay: string;
  weekday: number;
  retentionCount: number;
  /** Relative directory template used to group the files created by one scheduled run. */
  runDirectoryPattern?: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastRunStatus?: Exclude<DatabaseBackupRunStatus, "running">;
}

export function toDatabaseBackupExecutionConfig(schedule: DatabaseBackupSchedule): DatabaseBackupExecutionConfig {
  return {
    connectionId: schedule.connectionId,
    databases: [...schedule.databases],
    tableFilterMode: schedule.tableFilterMode,
    tablePatterns: [...schedule.tablePatterns],
    ...(schedule.tableFilterMode === "selected" ? { selectedTables: normalizeDatabaseBackupTableTargets(schedule.selectedTables) } : {}),
    destinationDirectory: schedule.destinationDirectory,
    includeStructure: schedule.includeStructure,
    includeData: schedule.includeData,
    includeObjects: schedule.includeObjects,
    dropTableIfExists: schedule.dropTableIfExists,
    outputCompression: schedule.outputCompression,
    fileNamePattern: schedule.fileNamePattern,
  };
}

export interface DatabaseBackupFile {
  database: string;
  schema: string;
  displayName: string;
  filePath: string;
}

export interface DatabaseBackupRun {
  id: string;
  scheduleId?: string;
  scheduleName: string;
  displayName?: string;
  connectionId: string;
  connectionName: string;
  /** Selected root used to constrain cleanup of custom-named backup files. */
  destinationDirectory?: string;
  trigger: DatabaseBackupRunTrigger;
  source: DatabaseBackupRunSource;
  status: DatabaseBackupRunStatus;
  desktopFallback?: boolean;
  startedAt: string;
  completedAt?: string;
  files: DatabaseBackupFile[];
  progressPercent?: number;
  error?: string;
}

export interface DatabaseBackupProgressInput {
  completedDatabases: number;
  totalDatabases: number;
  completedExports: number;
  totalExports: number;
  currentObjectIndex?: number;
  currentTotalObjects?: number;
  currentExportComplete?: boolean;
  backupComplete?: boolean;
}

type UnknownRecord = Record<string, unknown>;

function recordValue(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return fallback;
  return Math.max(min, Math.min(max, Math.round(numberValue)));
}

function validIsoDate(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return fallback;
  return value;
}

export function normalizeDatabaseBackupTime(value: unknown): string {
  const text = stringValue(value).trim();
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text) ? text : "02:00";
}

export function normalizeDatabaseBackupRetention(value: unknown): number {
  return boundedInteger(value, 10, 0, 1000);
}

export function normalizeDatabaseBackupSchedule(value: unknown, now = new Date()): DatabaseBackupSchedule | null {
  const input = recordValue(value);
  const id = stringValue(input.id).trim();
  const connectionId = stringValue(input.connectionId).trim();
  const destinationDirectory = stringValue(input.destinationDirectory).trim();
  if (!id || !connectionId || !destinationDirectory) return null;

  let selectedTables: DatabaseBackupTableTarget[] | undefined;
  if (input.tableFilterMode === "selected") {
    try {
      selectedTables = normalizeDatabaseBackupTableTargets(input.selectedTables);
    } catch {
      return null;
    }
  }
  const nowIso = now.toISOString();
  const frequency: DatabaseBackupFrequency = input.frequency === "daily" || input.frequency === "weekly" ? input.frequency : "hourly";
  const schedule: DatabaseBackupSchedule = {
    id,
    name: stringValue(input.name).trim() || "Database backup",
    enabled: booleanValue(input.enabled, true),
    connectionId,
    databases: Array.isArray(input.databases) ? [...new Set(input.databases.map((database) => stringValue(database).trim()).filter(Boolean))] : [],
    tableFilterMode: input.tableFilterMode === "include" || input.tableFilterMode === "exclude" || input.tableFilterMode === "selected" ? input.tableFilterMode : "all",
    tablePatterns: normalizeDatabaseBackupTablePatterns(input.tablePatterns),
    ...(selectedTables ? { selectedTables } : {}),
    destinationDirectory,
    frequency,
    intervalHours: boundedInteger(input.intervalHours, 6, 1, 168),
    timeOfDay: normalizeDatabaseBackupTime(input.timeOfDay),
    timeZone: typeof input.timeZone === "string" ? input.timeZone : undefined,
    weekday: boundedInteger(input.weekday, 1, 0, 6),
    includeStructure: booleanValue(input.includeStructure, true),
    includeData: booleanValue(input.includeData, true),
    includeObjects: booleanValue(input.includeObjects, true),
    dropTableIfExists: booleanValue(input.dropTableIfExists, false),
    outputCompression: normalizeDatabaseBackupOutputCompression(input.outputCompression),
    fileNamePattern: normalizeDatabaseBackupFileNamePattern(input.fileNamePattern),
    retentionCount: normalizeDatabaseBackupRetention(input.retentionCount),
    runDirectoryPattern: normalizeDatabaseBackupRunDirectoryPattern(input.runDirectoryPattern),
    createdAt: validIsoDate(input.createdAt, nowIso),
    updatedAt: validIsoDate(input.updatedAt, nowIso),
    nextRunAt: validIsoDate(input.nextRunAt, ""),
    lastRunAt: typeof input.lastRunAt === "string" && Number.isFinite(Date.parse(input.lastRunAt)) ? input.lastRunAt : undefined,
    lastRunStatus: input.lastRunStatus === "success" || input.lastRunStatus === "failed" || input.lastRunStatus === "cancelled" ? input.lastRunStatus : undefined,
  };

  if (!schedule.nextRunAt) schedule.nextRunAt = nextDatabaseBackupRunAt(schedule, now).toISOString();
  return schedule;
}

export function nextDatabaseBackupRunAt(schedule: Pick<DatabaseBackupSchedule, "frequency" | "intervalHours" | "timeOfDay" | "weekday">, after = new Date()): Date {
  if (schedule.frequency === "hourly") {
    return new Date(after.getTime() + boundedInteger(schedule.intervalHours, 6, 1, 168) * 60 * 60 * 1000);
  }

  const [hours, minutes] = normalizeDatabaseBackupTime(schedule.timeOfDay).split(":").map(Number);
  const next = new Date(after);
  next.setSeconds(0, 0);
  next.setHours(hours!, minutes!, 0, 0);

  if (schedule.frequency === "daily") {
    if (next.getTime() <= after.getTime()) next.setDate(next.getDate() + 1);
    return next;
  }

  const weekday = boundedInteger(schedule.weekday, 1, 0, 6);
  let daysAhead = (weekday - next.getDay() + 7) % 7;
  if (daysAhead === 0 && next.getTime() <= after.getTime()) daysAhead = 7;
  next.setDate(next.getDate() + daysAhead);
  return next;
}

export function databaseBackupScheduleIsDue(schedule: DatabaseBackupSchedule, now = new Date()): boolean {
  return schedule.enabled && Date.parse(schedule.nextRunAt) <= now.getTime();
}

function normalizeDatabaseBackupFile(value: unknown): DatabaseBackupFile | null {
  const input = recordValue(value);
  const filePath = stringValue(input.filePath).trim();
  if (!filePath) return null;
  return {
    database: stringValue(input.database).trim(),
    schema: stringValue(input.schema).trim(),
    displayName: stringValue(input.displayName).trim() || stringValue(input.database).trim(),
    filePath,
  };
}

export function normalizeDatabaseBackupRun(value: unknown): DatabaseBackupRun | null {
  const input = recordValue(value);
  const id = stringValue(input.id).trim();
  const scheduleId = stringValue(input.scheduleId).trim() || undefined;
  const startedAt = validIsoDate(input.startedAt, "");
  if (!id || !startedAt) return null;
  const status: DatabaseBackupRunStatus = input.status === "success" || input.status === "failed" || input.status === "cancelled" ? input.status : "failed";
  return {
    id,
    scheduleId,
    scheduleName: stringValue(input.scheduleName).trim() || "Database backup",
    displayName: stringValue(input.displayName).trim() || undefined,
    connectionId: stringValue(input.connectionId).trim(),
    connectionName: stringValue(input.connectionName).trim(),
    destinationDirectory: stringValue(input.destinationDirectory).trim() || undefined,
    trigger: input.trigger === "scheduled" ? "scheduled" : "manual",
    source: input.source === "one-shot" || input.source === "imported" ? input.source : "scheduled",
    status,
    startedAt,
    completedAt: typeof input.completedAt === "string" && Number.isFinite(Date.parse(input.completedAt)) ? input.completedAt : undefined,
    files: Array.isArray(input.files) ? input.files.map(normalizeDatabaseBackupFile).filter((file): file is DatabaseBackupFile => !!file) : [],
    progressPercent: input.progressPercent === undefined ? undefined : boundedInteger(input.progressPercent, 0, 0, 100),
    error: stringValue(input.error).trim() || undefined,
  };
}

export function databaseBackupProgressPercent(input: DatabaseBackupProgressInput): number {
  if (input.backupComplete) return 100;

  const totalDatabases = Math.max(1, Math.round(input.totalDatabases));
  const completedDatabases = Math.max(0, Math.min(totalDatabases, Math.round(input.completedDatabases)));
  const totalExports = Math.max(0, Math.round(input.totalExports));
  const completedExports = Math.max(0, Math.min(totalExports, Math.round(input.completedExports)));
  const totalObjects = Math.max(0, Math.round(input.currentTotalObjects ?? 0));
  const objectIndex = Math.max(0, Math.min(totalObjects, Math.round(input.currentObjectIndex ?? 0)));
  const currentExportFraction = input.currentExportComplete ? 1 : totalObjects > 0 ? objectIndex / totalObjects : 0;
  const currentDatabaseFraction = totalExports > 0 ? Math.min(1, (completedExports + currentExportFraction) / totalExports) : 0;
  const overallFraction = Math.min(1, (completedDatabases + currentDatabaseFraction) / totalDatabases);

  return Math.min(99, Math.max(0, Math.round(overallFraction * 100)));
}

function parseStoredArray(key: string): unknown[] {
  const stored = safeLocalStorageGet(key);
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function readDatabaseBackupSchedules(): DatabaseBackupSchedule[] {
  return parseStoredArray(DATABASE_BACKUP_SCHEDULES_STORAGE_KEY)
    .map((schedule) => normalizeDatabaseBackupSchedule(schedule))
    .filter((schedule): schedule is DatabaseBackupSchedule => !!schedule);
}

export function writeDatabaseBackupSchedules(schedules: readonly DatabaseBackupSchedule[]) {
  safeLocalStorageSet(DATABASE_BACKUP_SCHEDULES_STORAGE_KEY, JSON.stringify(schedules));
}

export function readDatabaseBackupRuns(): DatabaseBackupRun[] {
  return parseStoredArray(DATABASE_BACKUP_RUNS_STORAGE_KEY)
    .map(normalizeDatabaseBackupRun)
    .filter((run): run is DatabaseBackupRun => !!run)
    .slice(0, MAX_DATABASE_BACKUP_HISTORY);
}

export function writeDatabaseBackupRuns(runs: readonly DatabaseBackupRun[]) {
  safeLocalStorageSet(DATABASE_BACKUP_RUNS_STORAGE_KEY, JSON.stringify(runs.slice(0, MAX_DATABASE_BACKUP_HISTORY)));
}

export function databaseBackupRunsToPrune(runs: readonly DatabaseBackupRun[], scheduleId: string, retentionCount: number): DatabaseBackupRun[] {
  const normalizedRetention = normalizeDatabaseBackupRetention(retentionCount);
  if (normalizedRetention === 0) return [];
  return runs
    .filter((run) => run.scheduleId === scheduleId && run.status === "success")
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
    .slice(normalizedRetention);
}

export function sanitizeDatabaseBackupFileSegment(value: string): string {
  const printableValue = Array.from(value, (character) => (character.charCodeAt(0) < 32 ? "_" : character)).join("");
  const sanitized = printableValue
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  // Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）不能作为文件名主体，补下划线规避。
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(sanitized)) {
    return `${sanitized}_`;
  }
  return sanitized || "database";
}

/**
 * A run directory is always relative to the directory selected in the native
 * file picker. Empty and legacy schedules keep the stable default template.
 */
export function normalizeDatabaseBackupRunDirectoryPattern(value: unknown): string {
  return stringValue(value).trim() || DEFAULT_DATABASE_BACKUP_RUN_DIRECTORY_PATTERN;
}

function renderDatabaseBackupRunDirectoryPattern(pattern: string, scheduleName: string, startedAt: Date | string, runId: string, timeZone?: string): string {
  const timestamp = databaseBackupTimestamp(startedAt, timeZone);
  const compactTimestamp = timestamp.replace("-", "");
  return normalizeDatabaseBackupRunDirectoryPattern(pattern).replaceAll("{schedule}", sanitizeDatabaseBackupFileSegment(scheduleName)).replaceAll("{date}", timestamp.slice(0, 8)).replaceAll("{timestamp}", compactTimestamp).replaceAll("{runId}", sanitizeDatabaseBackupFileSegment(runId).slice(0, 8));
}

export function databaseBackupRunDirectory(directory: string, pattern: string, scheduleName: string, startedAt: Date | string, runId: string, timeZone?: string): string {
  const normalizedPattern = normalizeDatabaseBackupRunDirectoryPattern(pattern);
  const rendered = renderDatabaseBackupRunDirectoryPattern(normalizedPattern, scheduleName, startedAt, runId, timeZone);
  if (!rendered || /^[\\/]|^[a-zA-Z]:/.test(rendered) || /[\\/]$/.test(rendered)) {
    throw new Error("Backup run directory template must be a relative path.");
  }

  const segments = rendered.split(/[\\/]+/);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Backup run directory template cannot contain . or .. path segments.");
  }

  return segments.reduce((path, segment) => joinDatabaseBackupPath(path, sanitizeDatabaseBackupFileSegment(segment)), directory);
}

export function databaseBackupRunDirectoryPatternIsValid(pattern: string): boolean {
  try {
    databaseBackupRunDirectory("/backups", pattern, "database-backup", new Date(2026, 0, 2, 3, 4, 5), "12345678");
    return true;
  } catch {
    return false;
  }
}

/**
 * A file-name template stays within the selected output directory. Empty and
 * legacy configurations retain the previous file-name format.
 */
export function normalizeDatabaseBackupFileNamePattern(value: unknown): string {
  return stringValue(value).trim() || DEFAULT_DATABASE_BACKUP_FILE_NAME_PATTERN;
}

/** Only `{runId}` is unique per run, so it is what keeps several runs started together from writing the same file. */
export function databaseBackupFileNamePatternHasRunId(pattern: unknown): boolean {
  return normalizeDatabaseBackupFileNamePattern(pattern).includes("{runId}");
}

export function databaseBackupFileNamePatternIsValid(pattern: string): boolean {
  const raw = stringValue(pattern);
  if (!raw.trim()) return true;
  return raw === raw.trim() && !/[\\/:*?"<>|]/.test(raw) && !/[. ]$/.test(raw);
}

function renderDatabaseBackupFileNamePattern(pattern: string, scheduleName: string, fileStem: string, startedAt: Date | string, runId: string, timeZone?: string): string {
  const normalized = normalizeDatabaseBackupFileNamePattern(pattern);
  const timestamp = databaseBackupTimestamp(startedAt, timeZone);
  const variables = {
    "{schedule}": sanitizeDatabaseBackupFileSegment(scheduleName),
    "{date}": timestamp.slice(0, 8),
    "{timestamp}": timestamp,
    "{database}": sanitizeDatabaseBackupFileSegment(fileStem),
    "{runId}": sanitizeDatabaseBackupFileSegment(runId).slice(0, 8),
  };
  const rendered = Object.entries(variables).reduce((value, [token, replacement]) => value.replaceAll(token, replacement), normalized);
  const requiredSuffixes = [normalized.includes("{database}") ? "" : variables["{database}"]].filter(Boolean);
  return [sanitizeDatabaseBackupFileSegment(rendered), ...requiredSuffixes].join("__");
}

export function databaseBackupTimestamp(value: Date | string, timeZone?: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (timeZone) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(date);
    const part = (name: string) => parts.find((item) => item.type === name)?.value || "";
    return `${part("year")}${part("month")}${part("day")}-${part("hour")}${part("minute")}${part("second")}`;
  }
  const part = (number: number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}${part(date.getMonth() + 1)}${part(date.getDate())}-${part(date.getHours())}${part(date.getMinutes())}${part(date.getSeconds())}`;
}

export function joinDatabaseBackupPath(directory: string, fileName: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${fileName}`;
}

export function databaseBackupFilePath(directory: string, scheduleName: string, fileStem: string, startedAt: Date | string, runId: string, outputCompression: DatabaseBackupOutputCompression = "none", fileNamePattern?: string, timeZone?: string): string {
  const suffix = DATABASE_BACKUP_FILE_SUFFIXES[outputCompression] ?? ".sql";
  const fileName = `${renderDatabaseBackupFileNamePattern(fileNamePattern ?? DEFAULT_DATABASE_BACKUP_FILE_NAME_PATTERN, scheduleName, fileStem, startedAt, runId, timeZone)}${suffix}`;
  return joinDatabaseBackupPath(directory, fileName);
}

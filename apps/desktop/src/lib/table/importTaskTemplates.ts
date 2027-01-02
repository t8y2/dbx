import type { TableImportConflictPolicy, TableImportJsonShape, TableImportMode, TableImportSourceFormat, TableImportTextEncoding } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

type Strings = Record<string, string>;

export interface SavedImportTask {
  // Index into the user's new file selection. Never persist a path, upload reference or sampled rows.
  fileIndex: number;
  selected: boolean;
  format: TableImportSourceFormat;
  sheetName: string;
  tableName: string;
  columns: string[];
  columnMapping: Strings;
  columnGenerators: Strings;
  skippedTargets: Strings;
  columnDataTypes: Strings;
  generatedColumns: { id: string; targetColumn: string; generator: string; targetDataType?: string }[];
}

export interface ImportTaskTemplate {
  name: string;
  schema: string;
  targetMode: "existing" | "create";
  tasks: SavedImportTask[];
  mode: TableImportMode;
  conflictPolicy: TableImportConflictPolicy;
  batchSize: number;
  continueOnError: boolean;
  dateTimeFormat: string;
  delimiters: Partial<Record<TableImportSourceFormat, string>>;
  decimalSeparator: "." | ",";
  encoding: TableImportTextEncoding;
  titleRow: number;
  dataStartRow: number;
  lastDataRow: number;
  trimValues: boolean;
  emptyStringAsNull: boolean;
  jsonShape: TableImportJsonShape;
  previewLimit: number;
}

function strings(value: unknown): value is Strings {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string");
}

function validTask(task: SavedImportTask) {
  return (
    !!task &&
    Number.isSafeInteger(task.fileIndex) &&
    task.fileIndex >= 0 &&
    typeof task.selected === "boolean" &&
    ["csv", "tsv", "delimited", "json", "excel", "sql", "parquet"].includes(task.format) &&
    typeof task.sheetName === "string" &&
    typeof task.tableName === "string" &&
    (!task.selected || !!task.tableName.trim()) &&
    Array.isArray(task.columns) &&
    task.columns.every((column) => typeof column === "string") &&
    strings(task.columnMapping) &&
    strings(task.columnGenerators) &&
    strings(task.skippedTargets) &&
    strings(task.columnDataTypes) &&
    Array.isArray(task.generatedColumns) &&
    task.generatedColumns.every((item) => item && typeof item.id === "string" && typeof item.targetColumn === "string" && typeof item.generator === "string" && (item.targetDataType === undefined || typeof item.targetDataType === "string"))
  );
}

export function validImportTaskTemplate(template: ImportTaskTemplate) {
  if (!template || typeof template.name !== "string" || !template.name.trim() || typeof template.schema !== "string" || !["existing", "create"].includes(template.targetMode)) return false;
  if (!Array.isArray(template.tasks) || !template.tasks.every(validTask) || !template.tasks.some((task) => task.selected)) return false;
  if (template.targetMode === "existing" && template.tasks.length !== 1) return false;
  if (template.targetMode === "create" && template.mode !== "append") return false;
  const indices = new Set<number>();
  for (const task of template.tasks) {
    if (task.fileIndex > indices.size) return false;
    indices.add(task.fileIndex);
  }
  return (
    ["append", "truncate"].includes(template.mode) &&
    ["skip", "error", "updateExisting"].includes(template.conflictPolicy) &&
    ["auto", "utf8", "gbk", "windows1252", "utf16Le", "utf16Be"].includes(template.encoding) &&
    ["auto", "objects", "arrays"].includes(template.jsonShape) &&
    [".", ","].includes(template.decimalSeparator) &&
    strings(template.delimiters) &&
    typeof template.dateTimeFormat === "string" &&
    [template.titleRow, template.dataStartRow, template.lastDataRow, template.previewLimit, template.batchSize].every((value) => Number.isSafeInteger(value) && value >= 0) &&
    template.dataStartRow > template.titleRow &&
    template.previewLimit > 0 &&
    template.batchSize > 0 &&
    [template.continueOnError, template.trimValues, template.emptyStringAsNull].every((value) => typeof value === "boolean")
  );
}

export function taskTemplateStorageKey(connectionId: string, database: string) {
  return "dbx-import-tasks:v1:" + JSON.stringify([connectionId, database]);
}

export function readImportTaskTemplates(key: string): ImportTaskTemplate[] {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorageGet(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(validImportTaskTemplate) : [];
  } catch {
    return [];
  }
}

export function writeImportTaskTemplates(key: string, templates: ImportTaskTemplate[]) {
  const names = new Set(templates.map((template) => template.name.trim().toLowerCase()));
  return names.size === templates.length && templates.every(validImportTaskTemplate) && safeLocalStorageSet(key, JSON.stringify(templates));
}

export function matchesImportTask(task: SavedImportTask, columns: string[], targets?: string[]) {
  if (task.columns.length !== columns.length || !task.columns.every((column, index) => column === columns[index])) return false;
  if (!targets) return true;
  const mapped = [...Object.values(task.columnMapping), ...task.generatedColumns.map((item) => item.targetColumn.trim())];
  return mapped.every((name) => !name || targets.includes(name));
}

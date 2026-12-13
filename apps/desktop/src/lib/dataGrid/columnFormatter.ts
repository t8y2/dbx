import { displayCellValue, type CellValue } from "@/lib/dataGrid/cellValue";
import { formatBinaryColumnValue, isBinaryColumnFormat, type BinaryColumnFormat } from "@/lib/dataGrid/binaryCellDownload";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import dayjs, { Dayjs } from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(customParseFormat);
dayjs.extend(utc);
dayjs.extend(timezone);

export type DateTimeFormatterUnit = "seconds" | "milliseconds" | "auto";
export type IoTDBTimestampPrecision = "ms" | "us" | "ns";
const DEFAULT_DATETIME_PATTERN = "YYYY-MM-DD HH:mm:ss";
export const DateTimePatterns = [
  "YYYY-MM-DD",
  "YYYY/MM/DD",
  "YYYY/M/D",
  "DD/MM/YYYY",
  "HH:mm:ss",
  "HH:mm:ss.SSS",
  "YYYY-MM-DD HH:mm:ss",
  "YYYY-MM-DD HH:mm:ss.SSS",
  "YYYY/MM/DD HH:mm:ss",
  "YYYY/MM/DD HH:mm:ss.SSS",
  "YYYY/M/D HH:mm:ss",
  "DD/MM/YYYY HH:mm:ss",
  "YYYY-MM-DDTHH:mm:ssZ",
  "YYYY-MM-DDTHH:mm:ss.SSSZ",
  "YYYY/MM/DDTHH:mm:ssZ",
  "YYYY/MM/DDTHH:mm:ss.SSSZ",
];
// Keep global date-time formats compatible with the backend; the data grid can
// additionally render Day.js 12-hour display patterns locally.
export const DataGridDateTimePatterns = [...DateTimePatterns, "YYYY-MM-DD hh:mm:ss A"];
const SUPPORTED_DATE_TIME_PATTERN_TOKENS = ["YYYY", "SSS", "ZZ", "MM", "DD", "HH", "mm", "ss", "M", "D", "H", "m", "s", "Z"];
const STRICT_LOCAL_DATETIME_INPUT_PATTERNS = [
  "YYYY-MM-DD",
  "YYYY-M-D",
  "YYYY/MM/DD",
  "YYYY/M/D",
  "YYYY-MM-DD HH:mm:ss",
  "YYYY-M-D H:m:s",
  "YYYY-MM-DD HH:mm:ss.SSS",
  "YYYY-M-D H:m:s.SSS",
  "YYYY/MM/DD HH:mm:ss",
  "YYYY/M/D H:m:s",
  "YYYY/MM/DD HH:mm:ss.SSS",
  "YYYY/M/D H:m:s.SSS",
  "YYYY-MM-DDTHH:mm:ss",
  "YYYY-M-DTH:m:s",
  "YYYY-MM-DDTHH:mm:ss.SSS",
  "YYYY-M-DTH:m:s.SSS",
  "YYYY/MM/DDTHH:mm:ss",
  "YYYY/M/DTH:m:s",
  "YYYY/MM/DDTHH:mm:ss.SSS",
  "YYYY/M/DTH:m:s.SSS",
];
const ISO_OFFSET_DATETIME_PATTERN = /^(\d{4})([-/])(\d{2})\2(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const FRACTIONAL_LOCAL_DATETIME_PATTERN = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})([ T])(\d{1,2}):(\d{1,2}):(\d{1,2})\.(\d{1,9})$/;
const MONGO_SHELL_DATE_PATTERN = /^(?:ISODate|new Date)\(\s*(["'])(.+)\1\s*\)$/;

export interface CustomColumnFormatterConfig {
  id: string;
  name: string;
  template: string;
}

export interface ForeignKeyDisplayKeyPair {
  sourceColumn: string;
  refColumn: string;
}

export interface ForeignKeyDisplayFilterConfig {
  column: string;
  mode: DataGridContextFilterMode;
  value?: string;
  endValue?: string;
}

interface IntlTimeZoneSupport {
  supportedValuesOf?: (key: "timeZone") => string[];
}

const TIME_ZONE_DISPLAY_ALIASES: Record<string, string> = {
  "Asia/Calcutta": "Asia/Kolkata",
};

export function displayTimeZoneOption(timeZone: string): string {
  return TIME_ZONE_DISPLAY_ALIASES[timeZone] ?? timeZone;
}

export function getSupportedTimeZoneOptions(intl: IntlTimeZoneSupport, fallbackTimeZone = "UTC"): string[] {
  try {
    const timeZones = intl.supportedValuesOf?.("timeZone");
    if (timeZones?.length) return timeZones;
  } catch {}
  // Older WebViews may omit or throw from this API, so keep the detected timezone selectable.
  return [fallbackTimeZone || "UTC"];
}

export function normalizeSupportedDateTimePattern(value: string): string {
  const pattern = value.trim();
  if (!pattern || pattern.length > 100 || pattern.includes("%")) return "";

  let index = 0;
  while (index < pattern.length) {
    const remaining = pattern.slice(index);
    if (remaining.startsWith("[")) {
      const closeIndex = remaining.indexOf("]");
      if (closeIndex < 0) return "";
      index += closeIndex + 1;
      continue;
    }

    const token = SUPPORTED_DATE_TIME_PATTERN_TOKENS.find((candidate) => remaining.startsWith(candidate));
    if (token) {
      index += token.length;
      continue;
    }

    if (/[A-Za-z]/.test(pattern[index])) return "";
    index += 1;
  }

  return pattern;
}

export type ColumnFormatterConfig =
  | { kind: "datetime"; unit: DateTimeFormatterUnit; pattern: string; timezone: string | undefined }
  | { kind: "iotdb-timestamp"; precision: IoTDBTimestampPrecision; timezone: string }
  | { kind: "json-path"; path: string }
  | { kind: "mask"; prefix: number; suffix: number }
  | { kind: "number"; useGrouping: boolean; decimalPlaces?: number }
  | { kind: BinaryColumnFormat }
  | {
      kind: "foreign-key-display";
      referenceMode?: "foreign-key" | "manual";
      refSchema?: string;
      refTable: string;
      /** Ordered sourceColumn -> refColumn pairs (length >= 1; single-column or composite). */
      keyPairs: ForeignKeyDisplayKeyPair[];
      displayColumn: string;
      filter?: ForeignKeyDisplayFilterConfig;
    }
  | { kind: "custom-template"; template: string }
  | { kind: "custom-ref"; formatterId: string };

export interface ColumnFormatterKeyParts {
  connectionId: string;
  database?: string;
  schema?: string;
  tableName: string;
  column: string;
}

export function buildColumnFormatterKey(parts: ColumnFormatterKeyParts): string {
  return [parts.connectionId, parts.database ?? "", parts.schema ?? "", parts.tableName, parts.column].join("::");
}

export function columnNameFromFormatterKey(key: string): string | undefined {
  const parts = key.split("::");
  if (parts.length < 5) return undefined;
  const column = parts.slice(4).join("::").trim();
  return column || undefined;
}

export interface NormalizeColumnFormatterOptions {
  /** Fallback source column derived from the persisted formatter map key when migrating legacy single-column `refColumn` configs. */
  fallbackSourceColumn?: string;
}

export interface ColumnFormatterKeyContext {
  connectionId: string;
  database?: string;
  schema?: string;
  databaseType?: string;
  /** Result-column label (may be an alias). */
  resultColumn: string;
  /** Physical source column label when the grid already knows it. */
  sourceColumn?: string;
  /** Resolved physical source identity of a query result column, when known. */
  displaySource?: {
    database?: string;
    schema?: string;
    tableName?: string;
    sourceColumn?: string;
  };
  tableMeta?: {
    database?: string;
    schema?: string;
    tableName: string;
  };
}

// Ordered formatter-key candidates for one grid column. keys[0] is the write
// key: always the physical source identity, never the current tab namespace,
// so a same-named table in another database or schema must not inherit this
// column's formatter. Remaining keys are read/clear fallbacks for configs
// saved by other surfaces or older versions.
//
// MySQL-family query metadata mirrors the database into the schema slot while
// table-view keys have always used an empty schema. Keep the shared
// empty-schema key first so a formatter saved from a query result is written
// to (and read by) the table view too, and retain the mirrored spelling only
// as a read fallback for configs saved by older versions.
export function columnFormatterKeys(context: ColumnFormatterKeyContext): string[] {
  const { connectionId, database, schema, databaseType, resultColumn } = context;
  const displaySource = context.displaySource;
  // A joined-result source key is only meaningful within one query. Do not
  // guess a formatter key for cached legacy mappings that lack a physical table.
  if (displaySource && !displaySource.tableName) return [];

  const tableMeta = displaySource?.tableName
    ? {
        database: displaySource.database,
        schema: displaySource.schema,
        tableName: displaySource.tableName,
      }
    : context.tableMeta;
  if (!tableMeta?.tableName) return [];

  const sourceColumn = displaySource?.sourceColumn || context.sourceColumn || resultColumn;
  const keys = new Set<string>();
  const primaryDatabase = tableMeta.database?.trim() || database;
  const primarySchema = tableMeta.schema ?? schema;
  const isMysql = databaseType === "mysql";
  const mirroredSchema = isMysql ? primaryDatabase : undefined;
  const addKey = (keyDatabase: string | undefined, keySchema: string | undefined, column: string) => {
    keys.add(
      buildColumnFormatterKey({
        connectionId,
        database: keyDatabase,
        schema: keySchema,
        tableName: tableMeta.tableName,
        column,
      }),
    );
  };

  if (isMysql) addKey(primaryDatabase, "", sourceColumn);
  addKey(primaryDatabase, primarySchema, sourceColumn);
  if (displaySource?.tableName) return [...keys];

  const databases = [...new Set([primaryDatabase, database, context.tableMeta?.database])];
  const schemas = [...new Set([primarySchema, schema, context.tableMeta?.schema, "", mirroredSchema])];
  const columns = [...new Set([sourceColumn, resultColumn])];
  for (const keyDatabase of databases) {
    for (const keySchema of schemas) {
      for (const column of columns) addKey(keyDatabase, keySchema, column);
    }
  }
  return [...keys];
}

export function normalizeColumnFormatter(value: unknown, options?: NormalizeColumnFormatterOptions): ColumnFormatterConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const config = value as Record<string, any>;

  if (config.kind === "datetime") {
    return config.unit === "seconds" || config.unit === "milliseconds" || config.unit === "auto"
      ? {
          kind: "datetime",
          unit: config.unit,
          pattern: normalizeDateTimePattern(config.pattern),
          timezone: config.timezone,
        }
      : undefined;
  }

  if (config.kind === "json-path") {
    return typeof config.path === "string" && isSupportedJsonPath(config.path) ? { kind: "json-path", path: config.path } : undefined;
  }

  if (config.kind === "mask") {
    if (!Number.isInteger(config.prefix) || !Number.isInteger(config.suffix)) return undefined;
    if ((config.prefix as number) < 0 || (config.suffix as number) < 0) return undefined;
    return { kind: "mask", prefix: config.prefix as number, suffix: config.suffix as number };
  }

  if (config.kind === "number") {
    if (typeof config.useGrouping !== "boolean") return undefined;
    if (config.decimalPlaces !== undefined && (!Number.isInteger(config.decimalPlaces) || config.decimalPlaces < 0 || config.decimalPlaces > 20)) return undefined;
    return { kind: "number", useGrouping: config.useGrouping, decimalPlaces: config.decimalPlaces };
  }

  if (isBinaryColumnFormat(config.kind)) return { kind: config.kind };

  if (config.kind === "foreign-key-display") {
    if (typeof config.refTable !== "string" || !config.refTable.trim()) return undefined;
    if (typeof config.displayColumn !== "string" || !config.displayColumn.trim()) return undefined;
    const fallbackSourceColumn = typeof options?.fallbackSourceColumn === "string" ? options.fallbackSourceColumn.trim() : "";
    const keyPairs = config.keyPairs !== undefined ? normalizeForeignKeyDisplayKeyPairs(config.keyPairs, fallbackSourceColumn) : typeof config.refColumn === "string" && config.refColumn.trim() ? [{ sourceColumn: fallbackSourceColumn, refColumn: config.refColumn.trim() }] : undefined;
    if (!keyPairs) return undefined;
    const filter = normalizeForeignKeyDisplayFilter(config.filter);
    if (config.filter !== undefined && !filter) return undefined;
    return {
      kind: "foreign-key-display",
      ...(config.referenceMode === "manual" || config.referenceMode === "foreign-key" ? { referenceMode: config.referenceMode } : {}),
      refSchema: typeof config.refSchema === "string" && config.refSchema.trim() ? config.refSchema.trim() : undefined,
      refTable: config.refTable.trim(),
      keyPairs,
      displayColumn: config.displayColumn.trim(),
      ...(filter ? { filter } : {}),
    };
  }

  if (config.kind === "custom-template") {
    return typeof config.template === "string" && config.template.trim() ? { kind: "custom-template", template: config.template.slice(0, 500) } : undefined;
  }

  if (config.kind === "custom-ref") {
    return typeof config.formatterId === "string" && config.formatterId.trim() ? { kind: "custom-ref", formatterId: config.formatterId } : undefined;
  }

  return undefined;
}

const FOREIGN_KEY_DISPLAY_FILTER_MODES = new Set<DataGridContextFilterMode>([
  "equals",
  "not-equals",
  "is-null",
  "is-not-null",
  "is-blank",
  "is-not-blank",
  "like",
  "not-like",
  "ilike",
  "not-ilike",
  "begins-with",
  "ends-with",
  "not-begins-with",
  "not-ends-with",
  "less-than",
  "less-than-or-equal",
  "greater-than",
  "greater-than-or-equal",
  "in",
  "not-in",
  "between",
  "not-between",
]);

function normalizeForeignKeyDisplayKeyPairs(value: unknown, fallbackSourceColumn = ""): ForeignKeyDisplayKeyPair[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const normalized: ForeignKeyDisplayKeyPair[] = [];
  const seenSource = new Set<string>();
  const seenRef = new Set<string>();
  const singleEntry = value.length === 1;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if (typeof record.sourceColumn !== "string") return undefined;
    const sourceColumn = record.sourceColumn.trim() || (singleEntry ? fallbackSourceColumn : "");
    if (!sourceColumn && !singleEntry) return undefined;
    if (typeof record.refColumn !== "string" || !record.refColumn.trim()) return undefined;
    const refColumn = record.refColumn.trim();
    if ((sourceColumn && seenSource.has(sourceColumn)) || seenRef.has(refColumn)) return undefined;
    if (sourceColumn) seenSource.add(sourceColumn);
    seenRef.add(refColumn);
    normalized.push({ sourceColumn, refColumn });
  }
  return normalized;
}

function normalizeForeignKeyDisplayFilter(value: unknown): ForeignKeyDisplayFilterConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const filter = value as Record<string, unknown>;
  if (typeof filter.column !== "string" || !filter.column.trim()) return undefined;
  if (typeof filter.mode !== "string" || !FOREIGN_KEY_DISPLAY_FILTER_MODES.has(filter.mode as DataGridContextFilterMode)) return undefined;
  const mode = filter.mode as DataGridContextFilterMode;
  const rawValue = typeof filter.value === "string" ? filter.value.trim() : "";
  const rawEndValue = typeof filter.endValue === "string" ? filter.endValue.trim() : "";
  if (mode !== "is-null" && mode !== "is-not-null" && mode !== "is-blank" && mode !== "is-not-blank" && !rawValue) return undefined;
  if ((mode === "between" || mode === "not-between") && !rawEndValue) return undefined;
  return {
    column: filter.column.trim(),
    mode,
    value: rawValue || undefined,
    endValue: rawEndValue || undefined,
  };
}

export function normalizeCustomColumnFormatter(value: unknown): CustomColumnFormatterConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const config = value as Record<string, unknown>;
  if (typeof config.id !== "string" || !config.id.trim()) return undefined;
  if (typeof config.name !== "string" || !config.name.trim()) return undefined;
  if (typeof config.template !== "string" || !config.template.trim()) return undefined;
  return {
    id: config.id.trim(),
    name: config.name.trim().slice(0, 80),
    template: config.template.slice(0, 500),
  };
}

export function normalizeGlobalDateTimePattern(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 100) : "";
}

export function isTemporalColumnType(dataType: string | null | undefined): boolean {
  const normalized = String(dataType || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!normalized) return false;
  const base = normalized.split(/[(:]/)[0]?.trim() ?? "";
  return (
    ["date", "date32", "daten", "time", "time64", "timen", "timetz", "datetime", "datetime2", "datetime4", "datetime64", "datetimen", "datetimeoffset", "datetimeoffsetn", "smalldatetime", "timestamp", "timestampdty", "timestamptz"].includes(base) ||
    base.startsWith("timestamp_") ||
    normalized.startsWith("timestamp with ") ||
    normalized.startsWith("timestamp without ") ||
    normalized.startsWith("time with ") ||
    normalized.startsWith("time without ")
  );
}

export function resolveColumnFormatter(formatter: ColumnFormatterConfig | undefined, customFormatters: Record<string, CustomColumnFormatterConfig>, globalDateTime?: { pattern?: string; columnType?: string | null }): ColumnFormatterConfig | undefined {
  if (!formatter) {
    const pattern = normalizeGlobalDateTimePattern(globalDateTime?.pattern);
    return pattern && isTemporalColumnType(globalDateTime?.columnType) ? { kind: "datetime", unit: "auto", pattern, timezone: undefined } : undefined;
  }
  if (formatter.kind !== "custom-ref") return formatter;
  const customFormatter = customFormatters[formatter.formatterId];
  return customFormatter ? { kind: "custom-template", template: customFormatter.template } : undefined;
}

export function defaultIoTDBTimestampFormatter(databaseType: string | undefined, columnType: string | null | undefined, urlParams: string | undefined): ColumnFormatterConfig | undefined {
  const precision = iotdbTimestampPrecision(databaseType, columnType);
  if (!precision) return undefined;
  const timezone = iotdbTimestampTimeZone(urlParams);
  return { kind: "iotdb-timestamp", precision, timezone };
}

export function formatIoTDBTimestampEditorValue(value: CellValue, databaseType: string | undefined, columnType: string | null | undefined, urlParams: string | undefined): string | undefined {
  const formatter = defaultIoTDBTimestampFormatter(databaseType, columnType, urlParams);
  if (!formatter || formatter.kind !== "iotdb-timestamp") return undefined;
  return formatIoTDBTimestamp(value, formatter.precision, formatter.timezone);
}

export function parseIoTDBTimestampEditorValue(value: string, databaseType: string | undefined, columnType: string | null | undefined, urlParams: string | undefined): string | null | undefined {
  const precision = iotdbTimestampPrecision(databaseType, columnType);
  if (!precision) return undefined;
  const text = value.trim();
  if (!text || text.toUpperCase() === "NULL") return null;
  if (isIntegerString(text)) {
    try {
      return BigInt(text).toString();
    } catch {
      return undefined;
    }
  }

  const offsetMatch = text.match(ISO_OFFSET_DATETIME_PATTERN);
  if (offsetMatch) {
    const [, year, separator, month, day, hour, minute, second, fraction = "", zone] = offsetMatch;
    if (!isValidDateTimeParts(year, month, day, hour, minute, second) || !isValidOffset(zone)) return undefined;
    const baseMilliseconds = Date.parse(`${year}${separator}${month}${separator}${day}T${hour}:${minute}:${second}${zone}`);
    if (!Number.isFinite(baseMilliseconds)) return undefined;
    return iotdbRawTimestamp(baseMilliseconds, fraction.slice(1), precision);
  }

  const match = text.match(FRACTIONAL_LOCAL_DATETIME_PATTERN) ?? text.match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})([ T])(\d{1,2}):(\d{1,2}):(\d{1,2})$/);
  if (!match) return undefined;
  const [, year, , month, day, , hour, minute, second] = match;
  if (!isValidDateTimeParts(year, month, day, hour, minute, second)) return undefined;
  const fraction = match.length > 9 ? String(match[9] ?? "") : "";
  const normalized = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T${hour.padStart(2, "0")}:${minute.padStart(2, "0")}:${second.padStart(2, "0")}`;
  const pattern = "YYYY-MM-DDTHH:mm:ss";
  try {
    const parsed = dayjs.tz(normalized, pattern, iotdbTimestampTimeZone(urlParams));
    return parsed.isValid() && parsed.format(pattern) === normalized ? iotdbRawTimestamp(parsed.valueOf(), fraction, precision) : undefined;
  } catch {
    return undefined;
  }
}

export function iotdbTimestampPrecision(databaseType: string | undefined, columnType: string | null | undefined): IoTDBTimestampPrecision | undefined {
  if (databaseType !== "iotdb") return undefined;
  const match = columnType?.trim().match(/^TIMESTAMP\((ms|us|ns)\)$/i);
  return match?.[1]?.toLowerCase() as IoTDBTimestampPrecision | undefined;
}

export function iotdbTimestampFractionDigits(precision: IoTDBTimestampPrecision): number {
  return precision === "ms" ? 3 : precision === "us" ? 6 : 9;
}

function iotdbTimestampTimeZone(urlParams: string | undefined): string {
  const params = new URLSearchParams(urlParams ?? "");
  // Keep display aligned with the IoTDB Go client's default session zone.
  // Otherwise an unconfigured connection interprets SQL literals in
  // Asia/Shanghai but the grid renders the returned epoch in UTC.
  const candidate = params.get("time_zone") || params.get("timezone") || params.get("zone_id") || "Asia/Shanghai";
  try {
    dayjs(0).tz(candidate);
    return candidate;
  } catch {
    return "Asia/Shanghai";
  }
}

export function formatTemporalRowsForExport<T extends CellValue>(rows: readonly (readonly T[])[], columnTypes: readonly (string | null | undefined)[], pattern: string): T[][] {
  const normalizedPattern = normalizeGlobalDateTimePattern(pattern);
  if (!normalizedPattern) return rows.map((row) => [...row]);
  return rows.map((row) =>
    row.map((value, index) => {
      if (value === null || !isTemporalColumnType(columnTypes[index])) return value;
      return formatTemporalValueForExport(value, normalizedPattern) as T;
    }),
  );
}

function formatTemporalValueForExport(value: CellValue, pattern: string): string {
  if (typeof value === "string") {
    const match = value.match(ISO_OFFSET_DATETIME_PATTERN);
    if (match) {
      const [, year, separator, month, day, hour, minute, second, fraction = "", zone] = match;
      if (!isValidDateTimeParts(year, month, day, hour, minute, second) || !isValidOffset(zone)) {
        return displayCellValue(value);
      }
      const normalizedFraction = fraction ? `.${fraction.slice(1, 4).padEnd(3, "0")}` : "";
      const localValue = `${year}${separator}${month}${separator}${day}T${hour}:${minute}:${second}${normalizedFraction}`;
      const inputPattern = `${separator === "-" ? "YYYY-MM-DD" : "YYYY/MM/DD"}THH:mm:ss${fraction ? ".SSS" : ""}`;
      const parsed = dayjs(localValue, inputPattern, true);
      if (parsed.isValid()) {
        const offsetMinutes = zone === "Z" ? 0 : (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
        return parsed.utcOffset(offsetMinutes, true).format(pattern);
      }
    }
  }
  return applyColumnFormatter(value, { kind: "datetime", unit: "auto", pattern, timezone: undefined });
}

export function applyColumnFormatter(value: CellValue, formatter: ColumnFormatterConfig | undefined): string {
  if (!formatter) return displayCellValue(value);

  try {
    if (formatter.kind === "iotdb-timestamp") return formatIoTDBTimestamp(value, formatter.precision, formatter.timezone) ?? displayCellValue(value);
    if (formatter.kind === "datetime") return formatDateTime(value, formatter.unit, formatter.pattern, formatter.timezone);
    if (formatter.kind === "json-path") return formatJsonPath(value, formatter.path);
    if (formatter.kind === "mask") return formatMask(value, formatter);
    if (formatter.kind === "number") return formatNumber(value, formatter);
    if (isBinaryColumnFormat(formatter.kind)) return formatBinaryColumnValue(value, formatter.kind) ?? displayCellValue(value);
    if (formatter.kind === "custom-template") return formatCustomTemplate(value, formatter.template);
    return displayCellValue(value);
  } catch {
    return displayCellValue(value);
  }
}

function formatNumber(value: CellValue, formatter: Extract<ColumnFormatterConfig, { kind: "number" }>): string {
  if (typeof value !== "number" && typeof value !== "string") return displayCellValue(value);
  if (formatter.decimalPlaces !== undefined && (!Number.isInteger(formatter.decimalPlaces) || formatter.decimalPlaces < 0 || formatter.decimalPlaces > 20)) return displayCellValue(value);
  const text = String(value).trim();
  // Bound work before expanding exponents or parsing arbitrary numeric text.
  if (text.length > 1000) return displayCellValue(value);
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return displayCellValue(value);
  const [, sign, integerDigits, fractionDigits = "", exponentText = "0"] = match;
  if (!integerDigits && !fractionDigits) return displayCellValue(value);
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return displayCellValue(value);

  // Keep DECIMAL/BIGINT text exact instead of converting it through a double.
  const digits = integerDigits + fractionDigits;
  const point = integerDigits.length + exponent;
  let integer = digits.slice(0, Math.max(0, point)).padEnd(Math.max(0, point), "0").replace(/^0+/, "") || "0";
  let fraction = "0".repeat(Math.max(0, -point)) + digits.slice(Math.max(0, point));
  if (formatter.decimalPlaces !== undefined) {
    const places = formatter.decimalPlaces;
    const kept = fraction.slice(0, places).padEnd(places, "0");
    // Round half away from zero, including a carry into the integer part.
    const rounded = (BigInt(integer + kept) + (Number(fraction[places] ?? "0") >= 5 ? 1n : 0n)).toString().padStart(places + 1, "0");
    integer = rounded.slice(0, rounded.length - places);
    fraction = places ? rounded.slice(-places) : "";
  }
  if (formatter.useGrouping) integer = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign === "-" ? "-" : ""}${integer}${fraction ? `.${fraction}` : ""}`;
}

function formatDateTime(value: CellValue, unit: DateTimeFormatterUnit, pattern: string, timezone: string | undefined): string {
  if (value === null) return displayCellValue(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "object") return JSON.stringify(value);
  const parsed: Dayjs | undefined = resolveDateTimeValue(value, unit);
  if (parsed) {
    const template = pattern || DEFAULT_DATETIME_PATTERN;
    return timezone ? parsed.tz(timezone).format(template) : parsed.format(template);
  } else {
    return displayCellValue(value);
  }
}

function resolveDateTimeValue(value: string | number, unit: DateTimeFormatterUnit) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const mongoShellDate = unwrapMongoShellDate(trimmed);
    if (mongoShellDate !== undefined) {
      return parseStrictDateTimeString(mongoShellDate);
    }

    const timestamp = parseTimestampMilliseconds(trimmed, unit);
    if (timestamp !== undefined) {
      const parsedTimestamp = dayjs(timestamp);
      return parsedTimestamp.isValid() ? parsedTimestamp : undefined;
    }
    if (isIntegerString(trimmed)) return undefined;

    return parseStrictDateTimeString(trimmed);
  }

  const timestamp = parseTimestampMilliseconds(value, unit);
  if (timestamp === undefined) return undefined;

  const parsedTimestamp = dayjs(timestamp);
  return parsedTimestamp.isValid() ? parsedTimestamp : undefined;
}

function unwrapMongoShellDate(value: string): string | undefined {
  return value.match(MONGO_SHELL_DATE_PATTERN)?.[2];
}

function normalizeDateTimePattern(pattern: unknown): string {
  return typeof pattern === "string" && pattern.trim() ? pattern : DEFAULT_DATETIME_PATTERN;
}

function parseStrictDateTimeString(value: string): Dayjs | undefined {
  const parsedIsoOffset = parseIsoOffsetDateTimeString(value);
  if (parsedIsoOffset) return parsedIsoOffset;

  const fractionalLocalMatch = value.match(FRACTIONAL_LOCAL_DATETIME_PATTERN);
  if (fractionalLocalMatch) {
    const [, yearText, , monthText, dayText, , hourText, minuteText, secondText, fractionText] = fractionalLocalMatch;
    if (isValidDateTimeParts(yearText, monthText, dayText, hourText, minuteText, secondText)) {
      const normalized = `${yearText}-${monthText.padStart(2, "0")}-${dayText.padStart(2, "0")}T${hourText.padStart(2, "0")}:${minuteText.padStart(2, "0")}:${secondText.padStart(2, "0")}.${fractionText.slice(0, 3).padEnd(3, "0")}`;
      const parsed = dayjs(normalized, "YYYY-MM-DDTHH:mm:ss.SSS", true);
      if (parsed.isValid()) return parsed;
    }
  }

  for (const pattern of STRICT_LOCAL_DATETIME_INPUT_PATTERNS) {
    // Day.js non-strict parsing normalizes overflow dates such as 2022-01-33.
    // Keep cell text strict so invalid values fall back unchanged.
    const parsed = dayjs(value, pattern, true);
    if (parsed.isValid()) return parsed;
  }
  return undefined;
}

function parseIsoOffsetDateTimeString(value: string): Dayjs | undefined {
  const match = value.match(ISO_OFFSET_DATETIME_PATTERN);
  if (!match) return undefined;

  const [, yearText, , monthText, dayText, hourText, minuteText, secondText, fractionText = "", zoneText] = match;
  if (!isValidDateTimeParts(yearText, monthText, dayText, hourText, minuteText, secondText)) return undefined;
  if (!isValidOffset(zoneText)) return undefined;

  const normalizedFraction = fractionText ? `.${fractionText.slice(1, 4).padEnd(3, "0")}` : "";
  const normalized = `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${secondText}${normalizedFraction}${zoneText}`;
  const parsed = dayjs(normalized);
  return parsed.isValid() ? parsed : undefined;
}

function isValidDateTimeParts(yearText: string, monthText: string, dayText: string, hourText: string, minuteText: string, secondText: string): boolean {
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (!Number.isInteger(year) || year < 1) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth) return false;
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function isValidOffset(offset: string): boolean {
  if (offset === "Z") return true;
  const match = offset.match(/^([+-])(\d{2}):(\d{2})$/);
  if (!match) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

function parseTimestampMilliseconds(value: string | number, unit: DateTimeFormatterUnit): number | undefined {
  const numeric = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(numeric)) {
    return undefined;
  }
  if (unit === "seconds" || unit === "milliseconds") {
    return convertToMilliseconds(numeric, unit);
  }
  return isAutoTimestampValue(value, numeric) ? convertToMilliseconds(numeric, unit) : undefined;
}

function formatIoTDBTimestamp(value: CellValue, precision: IoTDBTimestampPrecision, timezone: string): string | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !isIntegerString(value))) return undefined;
  let raw: bigint;
  try {
    raw = BigInt(value);
  } catch {
    return undefined;
  }
  const fractionDigits = iotdbTimestampFractionDigits(precision);
  const factor = 10n ** BigInt(fractionDigits);
  let seconds = raw / factor;
  let fraction = raw % factor;
  if (fraction < 0) {
    seconds -= 1n;
    fraction += factor;
  }
  const milliseconds = seconds * 1000n + (fraction * 1000n) / factor;
  const numericMilliseconds = Number(milliseconds);
  if (!Number.isSafeInteger(numericMilliseconds)) return undefined;
  const parsed = dayjs(numericMilliseconds);
  if (!parsed.isValid()) return undefined;
  try {
    const zoned = parsed.tz(timezone);
    return `${zoned.format("YYYY-MM-DDTHH:mm:ss")}.${fraction.toString().padStart(fractionDigits, "0")}${zoned.format("Z")}`;
  } catch {
    return undefined;
  }
}

function iotdbRawTimestamp(baseMilliseconds: number, fraction: string, precision: IoTDBTimestampPrecision): string | undefined {
  if (!Number.isSafeInteger(baseMilliseconds) || baseMilliseconds % 1000 !== 0) return undefined;
  const digits = iotdbTimestampFractionDigits(precision);
  if (fraction.length > digits && /[1-9]/.test(fraction.slice(digits))) return undefined;
  const normalizedFraction = fraction.slice(0, digits).padEnd(digits, "0");
  return (BigInt(baseMilliseconds / 1000) * 10n ** BigInt(digits) + BigInt(normalizedFraction || "0")).toString();
}

function convertToMilliseconds(value: number, unit: DateTimeFormatterUnit): number {
  return unit === "seconds" || (unit === "auto" && Math.abs(value) < 100_000_000_000) ? value * 1000 : value;
}

function isAutoTimestampValue(originalValue: string | number, numericValue: number): boolean {
  if (!Number.isInteger(numericValue)) {
    return false;
  }
  const digits = getTimestampDigits(originalValue);
  if (digits !== 10 && digits !== 13) {
    return false;
  }
  const yearFromTimestamp = dayjs(digits === 10 ? numericValue * 1000 : numericValue).year();
  return yearFromTimestamp >= 1970 && yearFromTimestamp <= 2100;
}

function getTimestampDigits(value: string | number): number | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!isIntegerString(trimmed)) return undefined;
    return trimmed.startsWith("-") ? trimmed.length - 1 : trimmed.length;
  } else if (!Number.isInteger(value)) {
    return undefined;
  } else {
    return Math.abs(value).toString().length;
  }
}

function isIntegerString(value: string): boolean {
  return /^-?\d+$/.test(value);
}

function formatJsonPath(value: CellValue, path: string): string {
  if (value === null) return displayCellValue(value);
  if (typeof value !== "string") return displayCellValue(value);
  const parsed = JSON.parse(value);
  const tokens = parseJsonPath(path);
  let current: unknown = parsed;

  for (const token of tokens) {
    if (current == null) return "";
    if (typeof token === "number") {
      if (!Array.isArray(current)) return "";
      current = current[token];
    } else {
      if (typeof current !== "object" || Array.isArray(current)) return "";
      current = (current as Record<string, unknown>)[token];
    }
  }

  if (current === undefined) return "";
  if (current === null) return "NULL";
  if (typeof current === "object") return JSON.stringify(current);
  return String(current);
}

function formatMask(value: CellValue, formatter: Extract<ColumnFormatterConfig, { kind: "mask" }>): string {
  if (value === null) return displayCellValue(value);
  const text = displayCellValue(value);
  const visibleCount = formatter.prefix + formatter.suffix;
  if (text.length <= visibleCount) return "*".repeat(text.length);
  return `${text.slice(0, formatter.prefix)}${"*".repeat(text.length - visibleCount)}${text.slice(text.length - formatter.suffix)}`;
}

function formatCustomTemplate(value: CellValue, template: string): string {
  const text = displayCellValue(value);
  return template.replaceAll("${value}", text).replaceAll("${upper}", text.toUpperCase()).replaceAll("${lower}", text.toLowerCase()).replaceAll("${length}", String(text.length));
}

function isSupportedJsonPath(path: string): boolean {
  if (!path.startsWith("$")) return false;
  try {
    parseJsonPath(path);
    return true;
  } catch {
    return false;
  }
}

function parseJsonPath(path: string): Array<string | number> {
  const tokens: Array<string | number> = [];
  let index = 1;

  while (index < path.length) {
    if (path[index] === ".") {
      const match = path.slice(index + 1).match(/^[A-Za-z_$][\w$]*/);
      if (!match) throw new Error("Invalid JSON path");
      tokens.push(match[0]);
      index += match[0].length + 1;
      continue;
    }
    if (path[index] === "[") {
      const match = path.slice(index).match(/^\[(\d+)\]/);
      if (!match) throw new Error("Invalid JSON path");
      tokens.push(Number(match[1]));
      index += match[0].length;
      continue;
    }
    throw new Error("Invalid JSON path");
  }

  return tokens;
}

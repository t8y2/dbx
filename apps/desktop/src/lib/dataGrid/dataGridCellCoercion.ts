import type { GridCellValue } from "@/lib/dataGrid/dataGridSql";
import type { DatabaseType, ColumnInfo } from "@/types/database";
import { binaryCellBytesToHexValue, binaryCellUtf8Text, decodeBinaryUuidText, isBinaryCellTextEditable } from "@/lib/dataGrid/binaryCellDownload";
import { isNumericColumnType, isUuidColumnType, resolveDataGridTypeVisualKind } from "@/lib/dataGrid/dataGridColumnType";
import { isBooleanColumnType } from "@/lib/dataGrid/dataGridBooleanColumn";
import { isLosslessJsonNumber, parseJsonPreservingLargeNumbers, stringifyJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";

export interface CoerceDataGridCellValueOptions {
  binaryFileImport?: boolean;
  value: string;
  oldValue: GridCellValue | undefined;
  databaseType: DatabaseType | undefined;
  columnInfo: Pick<ColumnInfo, "data_type"> | undefined;
  numberFormat?: NumericInputNumberFormat;
  preserveEmptyString?: boolean;
  /** Treat an empty inline bulk edit as SQL NULL before type coercion. */
  emptyStringAsNull?: boolean;
}

export interface NumericInputNumberFormat {
  groupSeparator?: string;
  decimalSeparator?: string;
}

let cachedRuntimeNumberFormat: NumericInputNumberFormat | undefined;

export function coerceDataGridCellValue(options: CoerceDataGridCellValueOptions): GridCellValue {
  const { value, oldValue } = options;
  // A file is already encoded as hex even when the previous BLOB displayed as UTF-8.
  if (options.binaryFileImport) return value;
  if (value === "" && options.emptyStringAsNull) return null;
  if (value === "" && oldValue === null && !keepsEmptyStringInColumn(options)) return null;
  const uuidValue = coerceUuidTextValue(options);
  if (uuidValue !== undefined) return uuidValue;
  const blobValue = coerceBlobTextValue(options);
  if (blobValue !== undefined) return blobValue;
  const postgresArrayValue = coercePostgresArrayValue(options);
  if (postgresArrayValue !== undefined) return postgresArrayValue;
  // Excel-pasted values often carry separators that make Number() return NaN
  // and the literal fail to convert on the server. Use the runtime number
  // format to resolve single-comma values, then keep the normalized text for
  // the precision checks below so exact values survive as text.
  const useSampledValueType = normalizeDataType(options.columnInfo?.data_type) === "";
  const numericInput = isNumericColumnType(options.columnInfo?.data_type) || (useSampledValueType && typeof oldValue === "number");
  // A cleared numeric cell is SQL NULL; Number("") and Number(" ") would
  // otherwise silently turn it into zero (#13755).
  if (numericInput && value.trim() === "") return null;
  const numericText = normalizeGroupedNumberText(value, options.columnInfo, oldValue, options.numberFormat ?? runtimeNumberFormat());
  // Neo4j INTEGER is always signed 64-bit. Keep its input as text until the
  // Cypher builder validates it, including values outside JavaScript's range.
  if (options.databaseType === "neo4j" && ["integer", "long", "int"].includes(normalizeDataType(options.columnInfo?.data_type))) return numericText.trim();
  if (isBooleanInputColumn(options) || (useSampledValueType && typeof oldValue === "boolean")) {
    // MySQL exposes TINYINT(1) as an integer in the grid. Keep its numeric
    // 0/1 edits numeric while still accepting explicit TRUE/FALSE aliases.
    const booleanValue = parseBooleanInput(numericText, !isMysqlTinyintOneColumn(options));
    if (booleanValue !== undefined) return booleanValue;
  }
  if (numericInput) {
    const num = Number(numericText);
    if (!Number.isNaN(num)) {
      if (shouldPreserveNumericText(options, num, numericText)) {
        // Keep precision-sensitive numeric edits as text; JS Number rounds 64-bit integers.
        const text = numericText.trim();
        if (oldValue !== undefined && text === String(oldValue)) return oldValue;
        return text;
      }
      return num;
    }
  }
  return normalizeSmartQuotedJsonInput(numericText);
}

// A literal empty string only exists in columns that store text. Every other
// type — numeric, boolean, temporal, uuid, JSON, binary, arrays — has no ''
// value of its own, so a blank cell in one of them has to stay NULL instead of
// coercing to 0 / false / '' (issue #12727). Types the grid cannot classify
// stay on the conservative NULL side as well.
function keepsEmptyStringInColumn(options: CoerceDataGridCellValueOptions): boolean {
  if (!options.preserveEmptyString) return false;
  return resolveDataGridTypeVisualKind(options.columnInfo?.data_type, options.databaseType) === "string";
}

function isBooleanInputColumn(options: CoerceDataGridCellValueOptions): boolean {
  if (isBooleanColumnType(options.columnInfo?.data_type, options.databaseType)) return true;
  return options.databaseType === "mysql" && options.columnInfo?.data_type.trim().toLowerCase() === "tinyint(1)";
}

function isMysqlTinyintOneColumn(options: CoerceDataGridCellValueOptions): boolean {
  return options.databaseType === "mysql" && options.columnInfo?.data_type.trim().toLowerCase() === "tinyint(1)";
}

function parseBooleanInput(value: string, allowNumericAliases: boolean): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  if (allowNumericAliases && normalized === "1") return true;
  if (allowNumericAliases && normalized === "0") return false;
  return undefined;
}

export function dataGridCellEditorText(options: { value: GridCellValue | undefined; databaseType: DatabaseType | undefined; columnInfo: Pick<ColumnInfo, "data_type"> | undefined }): string {
  const value = options.value ?? null;
  if (value === null) return "";
  const uuidText = decodeBinaryUuidText(value, options.columnInfo?.data_type);
  if (uuidText !== null) return uuidText;
  if (isBinaryCellTextEditable(options.columnInfo?.data_type, options.databaseType)) {
    const text = binaryCellUtf8Text(value, options.columnInfo?.data_type, options.databaseType);
    if (text !== null) return text;
  }
  if (Array.isArray(value) && options.databaseType === "postgres" && isPostgresArrayColumn(options.columnInfo, value)) {
    return formatPostgresArrayText(value);
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function coerceUuidTextValue(options: CoerceDataGridCellValueOptions): GridCellValue | undefined {
  if (!isUuidColumnType(options.columnInfo?.data_type)) return undefined;
  const originalUuid = decodeBinaryUuidText(options.oldValue, options.columnInfo?.data_type);
  if (originalUuid !== null) {
    if (options.value === originalUuid) return options.oldValue;
    if (options.value.trim() === "") return null;
    return options.value.trim();
  }
  if (typeof options.oldValue === "string") {
    if (options.value === options.oldValue) return options.oldValue;
    if (options.value.trim() === "") return null;
    return options.value.trim();
  }
  if (options.value.trim() === "") return null;
  return options.value.trim();
}

function coerceBlobTextValue(options: CoerceDataGridCellValueOptions): GridCellValue | undefined {
  if (!isBinaryCellTextEditable(options.columnInfo?.data_type, options.databaseType)) return undefined;
  const originalText = binaryCellUtf8Text(options.oldValue, options.columnInfo?.data_type, options.databaseType);
  if (originalText === null) return undefined;
  if (options.value === originalText) return options.oldValue;
  return binaryCellBytesToHexValue(new TextEncoder().encode(options.value));
}

export function dataGridCellDisplayText(options: { value: GridCellValue; databaseType: DatabaseType | undefined; columnInfo: Pick<ColumnInfo, "data_type"> | undefined }): string | undefined {
  if (Array.isArray(options.value) && options.databaseType === "postgres" && isPostgresArrayColumn(options.columnInfo, options.value)) {
    return formatPostgresArrayText(options.value);
  }
  if (typeof options.value === "string") {
    const timestampDisplay = normalizeTimestampFractionDisplayText(options.value, options.columnInfo?.data_type);
    if (timestampDisplay !== options.value) return timestampDisplay;
  }
  if (typeof options.value === "string" && isOracleDateColumn(options.databaseType, options.columnInfo)) {
    return formatOracleDateDisplayText(options.value);
  }
  return undefined;
}

function normalizeTimestampFractionDisplayText(value: string, dataType: string | undefined): string {
  if (!/^timestamp(?:\s*\([^)]*\))?(?:\s+(?:with|without)\s+time\s+zone)?$/i.test(dataType?.trim() ?? "")) return value;
  const match = value.match(/^(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{1,2}:\d{1,2})\.(\d{1,2})(Z|[+-]\d{2}:?\d{2})?$/);
  return match ? `${match[1]}.${match[2].padEnd(3, "0")}${match[3] ?? ""}` : value;
}

function coercePostgresArrayValue(options: CoerceDataGridCellValueOptions): unknown[] | undefined {
  if (options.databaseType !== "postgres") return undefined;
  if (!isPostgresArrayColumn(options.columnInfo, options.oldValue)) return undefined;
  const trimmed = options.value.trim();

  if (trimmed.startsWith("[")) {
    try {
      let parsed: unknown;
      try {
        parsed = parseJsonPreservingLargeNumbers(trimmed);
      } catch {
        parsed = parseJsonPreservingLargeNumbers(normalizeSmartQuotes(trimmed));
      }
      if (!Array.isArray(parsed)) return undefined;
      const values = postgresJsonArrayElements(parsed);
      return Array.isArray(options.oldValue) && deepEqual(values, options.oldValue) ? options.oldValue : values;
    } catch {
      return undefined;
    }
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = parsePostgresArrayText(trimmed, {
        numericDataType: postgresArrayElementDataType(options.columnInfo?.data_type),
      });
      if (Array.isArray(options.oldValue) && deepEqual(parsed, options.oldValue)) {
        return options.oldValue;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

function postgresJsonArrayElements(values: unknown[]): unknown[] {
  return values.map((value) => {
    if (isLosslessJsonNumber(value)) return value.raw;
    if (Array.isArray(value)) return postgresJsonArrayElements(value);
    if (value !== null && typeof value === "object") {
      const json = stringifyJsonPreservingLargeNumbers(value);
      // JSON array elements can be serialized as PostgreSQL element text without rounding their numbers.
      const ordinary = JSON.stringify(value);
      return json === ordinary ? value : json;
    }
    return value;
  });
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isPostgresArrayColumn(columnInfo: Pick<ColumnInfo, "data_type"> | undefined, oldValue: GridCellValue | undefined): boolean {
  return Array.isArray(oldValue) || isPostgresArrayType(columnInfo?.data_type);
}

function isPostgresArrayType(dataType: string | undefined): boolean {
  const type = dataType?.trim().toLowerCase() ?? "";
  return type === "array" || type.endsWith("[]") || type.startsWith("_");
}

export function isDecodedPostgresArray(value: unknown, databaseType: DatabaseType | undefined, dataType: string | undefined): value is unknown[] {
  return databaseType === "postgres" && Array.isArray(value) && isPostgresArrayType(dataType);
}

function shouldPreserveNumericText(options: CoerceDataGridCellValueOptions, parsedNumber: number, text: string): boolean {
  if (!isNumericLiteralText(text)) return false;
  return shouldPreserveNumericTextForType(options.columnInfo?.data_type, text, parsedNumber);
}

function normalizeGroupedNumberText(value: string, columnInfo: Pick<ColumnInfo, "data_type"> | undefined, oldValue: GridCellValue | undefined, numberFormat: NumericInputNumberFormat): string {
  const useSampledNumberType = normalizeDataType(columnInfo?.data_type) === "" && typeof oldValue === "number";
  if (!isNumericColumnType(columnInfo?.data_type) && !useSampledNumberType) return value;
  return normalizeCommaSeparatedNumberText(value, numberFormat);
}

function normalizeCommaSeparatedNumberText(value: string, numberFormat: NumericInputNumberFormat): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^([+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?)([eE][+-]?\d+)?$/);
  if (!match) return value;
  const mantissa = match[1];
  const exponent = match[2] ?? "";
  if (/^[+-]?\d{1,3},\d{3}$/.test(mantissa)) {
    if (numberFormat.groupSeparator === "," && numberFormat.decimalSeparator !== ",") {
      return `${mantissa.replace(",", "")}${exponent}`;
    }
    if (numberFormat.decimalSeparator === ",") {
      return `${mantissa.replace(",", ".")}${exponent}`;
    }
    return value;
  }
  return `${mantissa.replace(/,/g, "")}${exponent}`;
}

function runtimeNumberFormat(): NumericInputNumberFormat {
  if (cachedRuntimeNumberFormat) return cachedRuntimeNumberFormat;
  const parts = new Intl.NumberFormat().formatToParts(12345.6);
  cachedRuntimeNumberFormat = {
    groupSeparator: parts.find((part) => part.type === "group")?.value,
    decimalSeparator: parts.find((part) => part.type === "decimal")?.value,
  };
  return cachedRuntimeNumberFormat;
}

function postgresArrayElementDataType(dataType: string | undefined): string {
  const normalized = normalizeDataType(dataType);
  if (normalized.startsWith("_")) return normalized.slice(1);
  if (normalized.endsWith("[]")) return normalized.slice(0, -2).trim();
  return normalized;
}

function shouldPreserveNumericTextForType(dataType: string | undefined, text: string, parsedNumber: number): boolean {
  const normalized = normalizeDataType(dataType);
  if (isExactDecimalDataType(normalized)) return true;
  if (isLargeIntegerDataType(normalized)) return !Number.isSafeInteger(parsedNumber);
  return numericTextWouldLosePrecision(text, parsedNumber);
}

function normalizeDataType(dataType: string | undefined): string {
  return (dataType ?? "").trim().toLowerCase();
}

function isOracleDateColumn(databaseType: DatabaseType | undefined, columnInfo: Pick<ColumnInfo, "data_type"> | undefined): boolean {
  if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle") return false;
  const base = normalizeDataType(columnInfo?.data_type).split(/[()\s\t\n]/)[0] ?? "";
  return base === "date";
}

function formatOracleDateDisplayText(value: string): string | undefined {
  const parts = parseOracleDateLikeText(value);
  if (!parts) return undefined;
  if (parts.time === "00:00:00" && !parts.fraction) return parts.date;
  return `${parts.date} ${parts.time}${parts.fraction ?? ""}`;
}

function parseOracleDateLikeText(value: string): { date: string; time: string; fraction?: string } | undefined {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return undefined;
  const date = value.slice(0, 10);
  if (value.length === 10) return { date, time: "00:00:00" };
  const separator = value[10];
  if (separator !== "T" && separator !== " ") return undefined;
  if (!/^\d{2}:\d{2}:\d{2}/.test(value.slice(11))) return undefined;
  const time = value.slice(11, 19);
  let rest = value.slice(19);
  let fraction: string | undefined;
  if (rest.startsWith(".")) {
    const match = rest.match(/^(\.\d{1,9})(.*)$/);
    if (!match) return undefined;
    fraction = match[1];
    rest = match[2];
  }
  if (rest && !/^z$/i.test(rest) && !/^[+-]\d{2}:\d{2}$/.test(rest)) return undefined;
  return { date, time, fraction };
}

function isExactDecimalDataType(dataType: string): boolean {
  return /\b(?:decimal|numeric|number|dec|money|smallmoney|bigdecimal|bignumeric|big_numeric|fixed)\b/.test(dataType);
}

function isLargeIntegerDataType(dataType: string): boolean {
  return /\b(?:bigint|int8|int64|uint64|u64|bigserial|serial8|int128|uint128|int256|uint256)\b/.test(dataType);
}

function numericTextWouldLosePrecision(text: string, parsedNumber: number): boolean {
  if (isIntegerLiteralText(text)) return !Number.isSafeInteger(parsedNumber);
  return significantDigitCount(text) > 15;
}

function isNumericLiteralText(text: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text);
}

function isIntegerLiteralText(text: string): boolean {
  return /^[+-]?\d+$/.test(text);
}

function significantDigitCount(text: string): number {
  const mantissa = text.replace(/^[+-]/, "").split(/[eE]/)[0].replace(".", "");
  const withoutLeadingZeros = mantissa.replace(/^0+/, "");
  return withoutLeadingZeros.length;
}

function normalizeSmartQuotedJsonInput(value: string): string {
  // Check for smart double quotes that input methods might insert.
  // U+201C, U+201D, U+201E, U+201F, U+FF02
  if (!hasSmartDoubleQuotes(value)) return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;

  try {
    JSON.parse(value);
    return value;
  } catch {
    // Input methods can turn JSON delimiters into smart quotes.
  }

  // Input methods (especially on macOS and with Chinese IME) can turn JSON delimiters
  // into smart quotes. Normalize them to standard ASCII quotes.
  const normalized = normalizeSmartQuotes(value);
  try {
    JSON.parse(normalized);
    return normalized;
  } catch {
    return value;
  }
}

function hasSmartDoubleQuotes(value: string): boolean {
  // Check for smart double quotes: U+201C, U+201D, U+201E, U+201F, U+FF02
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x201c || code === 0x201d || code === 0x201e || code === 0x201f || code === 0xff02) {
      return true;
    }
  }
  return false;
}

function normalizeSmartQuotes(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x201c || code === 0x201d || code === 0x201e || code === 0x201f || code === 0xff02) {
      // Convert to standard double quote
      result += '"';
    } else {
      result += value[i];
    }
  }
  return result;
}

function formatPostgresArrayText(value: unknown[]): string {
  return `{${value.map(formatPostgresArrayElement).join(",")}}`;
}

function formatPostgresArrayElement(value: unknown): string {
  if (Array.isArray(value)) return formatPostgresArrayText(value);
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return "";
  if (!needsQuotedPostgresArrayElement(text)) return text;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function needsQuotedPostgresArrayElement(value: string): boolean {
  return value === "" || /[\s,"{}\\]/.test(value) || value.toUpperCase() === "NULL";
}

function parsePostgresArrayText(value: string, options: { numericDataType?: string } = {}): unknown[] {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error("Invalid PG array literal");
  }
  const inner = trimmed.slice(1, -1);
  if (inner.length === 0) return [];

  const elements: unknown[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && inner[i] === " ") i++;
    if (i >= inner.length) break;

    let element: unknown;
    if (inner[i] === '"') {
      i++;
      let str = "";
      while (i < inner.length) {
        if (inner[i] === "\\" && i + 1 < inner.length) {
          i++;
          str += inner[i];
          i++;
        } else if (inner[i] === '"') {
          i++;
          break;
        } else {
          str += inner[i];
          i++;
        }
      }
      element = str;
    } else if (inner[i] === "{") {
      let depth = 0;
      const start = i;
      while (i < inner.length) {
        if (inner[i] === "{") depth++;
        else if (inner[i] === "}") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      element = parsePostgresArrayText(inner.slice(start, i), options);
    } else {
      let start = i;
      while (i < inner.length && inner[i] !== "," && inner[i] !== "}") i++;
      const token = inner.slice(start, i).trim();
      if (token.toUpperCase() === "NULL") {
        element = null;
      } else if (/^(true|false)$/i.test(token)) {
        element = token.toLowerCase() === "true";
      } else if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(token)) {
        const num = Number(token);
        // JS numbers cannot carry 64-bit integer or high-precision decimal array elements exactly.
        element = shouldPreserveNumericTextForType(options.numericDataType, token, num) ? token : num;
      } else {
        element = token;
      }
    }

    elements.push(element);

    while (i < inner.length && inner[i] === " ") i++;
    if (i < inner.length && inner[i] === ",") i++;
  }

  return elements;
}

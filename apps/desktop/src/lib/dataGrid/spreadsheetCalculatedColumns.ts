import type { DataGridExtractRequest, DataGridExtractResult } from "@/lib/dataGrid/dataGridCopyExtractor";

/** Per-copy, user-authored report rules. Never interpret query-result text as a formula. */
export interface SpreadsheetCalculatedColumns {
  firstRow: string;
  rules: string;
}

interface Comparison {
  column: string;
  literal: string;
}

type Calculation = { kind: "reference"; column: string } | { kind: "comparison"; operator: "AND" | "OR"; comparisons: Comparison[] };
interface Rule {
  target: number;
  calculation: Calculation;
}

const EXCEL_MAX_ROW = 1_048_576;
const EXCEL_MAX_COLUMN = 16_384;
const MAX_RULE_LENGTH = 4096;
const MAX_CALCULATED_COPY_CELLS = 1_000_000;
const MAX_CALCULATED_COPY_CHARS = 32 * 1024 * 1024;

function excelColumn(column: string): string | undefined {
  const uppercase = column.toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(uppercase)) return undefined;
  let index = 0;
  for (const letter of uppercase) index = index * 26 + letter.charCodeAt(0) - 64;
  return index <= EXCEL_MAX_COLUMN ? uppercase : undefined;
}

// Only generate same-sheet cell references and literal equality comparisons. This
// is not a general Excel formula parser: other operators, functions, references,
// and interpolation of database results are intentionally unsupported.
function parseCalculation(template: string): Calculation | undefined {
  const reference = /^=([A-Za-z]{1,3})\{row\}$/.exec(template);
  if (reference) {
    const column = excelColumn(reference[1]!);
    return column ? { kind: "reference", column } : undefined;
  }
  const group = /^=(AND|OR)\((.*)\)$/.exec(template);
  if (!group) return undefined;
  const comparisons: Comparison[] = [];
  let rest = group[2]!;
  while (rest.length > 0) {
    const match = /^([A-Za-z]{1,3})\{row\}="([^"\p{Quotation_Mark}\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{0,120})"/u.exec(rest);
    if (!match) return undefined;
    const column = excelColumn(match[1]!);
    if (!column || comparisons.length >= 16) return undefined;
    comparisons.push({ column, literal: match[2]! });
    rest = rest.slice(match[0].length);
    if (!rest) break;
    if (!rest.startsWith(",") || rest.length === 1) return undefined;
    rest = rest.slice(1);
  }
  if (comparisons.length < 2) return undefined;
  return { kind: "comparison", operator: group[1] === "AND" ? "AND" : "OR", comparisons };
}

function parseRules(config: SpreadsheetCalculatedColumns): { firstRow: number; rules: Rule[] } | undefined {
  if (!/^[1-9][0-9]{0,6}$/.test(config.firstRow) || config.rules.length > MAX_RULE_LENGTH) return undefined;
  const firstRow = Number(config.firstRow);
  if (firstRow > EXCEL_MAX_ROW) return undefined;
  const rules: Rule[] = [];
  const targets = new Set<number>();
  for (const line of config.rules.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([1-9][0-9]{0,4}):\s*(.+)$/.exec(line.trim());
    if (!match) return undefined;
    const target = Number(match[1]);
    const calculation = parseCalculation(match[2]!);
    if (target > EXCEL_MAX_COLUMN || targets.has(target) || !calculation) return undefined;
    targets.add(target);
    rules.push({ target: target - 1, calculation });
  }
  return rules.length > 0 ? { firstRow, rules } : undefined;
}

export function validSpreadsheetCalculatedColumns(config: SpreadsheetCalculatedColumns): boolean {
  return parseRules(config) !== undefined;
}

function renderCalculation(calculation: Calculation, row: number): string {
  if (calculation.kind === "reference") return `=${calculation.column}${row}`;
  const comparisons = calculation.comparisons.map(({ column, literal }) => `${column}${row}="${literal}"`);
  return `=${calculation.operator}(${comparisons.join(",")})`;
}

/**
 * Fill only explicitly selected, empty report placeholders with locally generated
 * calculations. Preserve all ordinary text exactly as the guarded backend rendered
 * it. Reject nonstandard or ambiguous TSV rather than reinterpreting any field.
 */
export function applySpreadsheetCalculatedColumns(request: DataGridExtractRequest, result: DataGridExtractResult, config: SpreadsheetCalculatedColumns): string | undefined {
  const parsed = parseRules(config);
  if (!parsed || request.extractor !== "tsv" || result.mimeType !== "text/tab-separated-values") return undefined;
  const { dsv } = request.options;
  if (dsv.rowSeparator !== "\n" || dsv.quote !== '"' || dsv.quotePolicy !== "minimal" || dsv.includeRowHeader || dsv.nullText !== "") return undefined;
  const columnCount = request.selectedColumnIndexes.length;
  if (result.rowCount !== request.rows.length || result.columnCount !== columnCount || parsed.firstRow + result.rowCount - 1 > EXCEL_MAX_ROW || /[\r\u2028\u2029]/.test(result.text)) return undefined;
  if (columnCount === 0 || columnCount > EXCEL_MAX_COLUMN || result.rowCount < 1 || result.rowCount * columnCount > MAX_CALCULATED_COPY_CELLS || parsed.rules.some(({ target }) => target >= columnCount)) return undefined;
  const generatedCharsPerRow = parsed.rules.reduce((sum, { calculation }) => sum + renderCalculation(calculation, parsed.firstRow + result.rowCount - 1).length, 0);
  if (result.text.length + generatedCharsPerRow * result.rowCount > MAX_CALCULATED_COPY_CHARS) return undefined;
  const rows = result.text.split("\n", result.rowCount + 1).map((line) => line.split("\t", columnCount + 1));
  if (rows.length !== result.rowCount || rows.some((row) => row.length !== columnCount)) return undefined;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const sourceRow = request.rows[index]!;
    for (let column = 0; column < row.length; column++) {
      // Minimal quoting distinguishes an empty string (two quotes) from NULL
      // (a bare empty field). Only accept this exact, source-confirmed exception
      // to the ambiguous-leading-quote rejection; do not unquote other fields.
      const cell = row[column]!;
      if (/^\s*"/.test(cell) && (cell !== '""' || sourceRow[request.selectedColumnIndexes[column]!] !== "")) return undefined;
    }
    for (const { target, calculation } of parsed.rules) {
      const source = sourceRow[request.selectedColumnIndexes[target]!];
      const cell = row[target];
      if (!((source === null && cell === "") || (source === "" && cell === '""'))) return undefined;
      row[target] = renderCalculation(calculation, parsed.firstRow + index);
    }
  }
  return rows.map((row) => row.join("\t")).join("\n");
}

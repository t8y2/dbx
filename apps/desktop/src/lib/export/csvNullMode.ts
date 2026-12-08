/**
 * 导出 CSV 时 NULL 的写法。与 Rust `dbx_formats::csv_export` 保持一致：
 * `marker` 把 NULL 写成 `\N`（MySQL `SELECT ... INTO OUTFILE`、ClickHouse
 * `format_csv_null_representation` 的既定写法），空字符串才写成空字段，两者在文件里可区分，
 * 导回 NOT NULL DEFAULT '' 的列时不会被还原成 NULL；`empty` 是旧行为：NULL 与空字符串都写成空字段。
 */
export const DEFAULT_CSV_NULL_LITERAL = "\\N";

export const CSV_NULL_MODE_MARKER = "marker";
export const CSV_NULL_MODE_EMPTY = "empty";

export type CsvNullMode = typeof CSV_NULL_MODE_MARKER | typeof CSV_NULL_MODE_EMPTY;

export const DEFAULT_CSV_NULL_MODE: CsvNullMode = CSV_NULL_MODE_MARKER;

export function normalizeCsvNullMode(value: unknown): CsvNullMode {
  return value === CSV_NULL_MODE_EMPTY ? CSV_NULL_MODE_EMPTY : DEFAULT_CSV_NULL_MODE;
}

/** 导出请求里的 NULL 字面量；空串表示关闭该字面量（旧行为）。 */
export function csvNullLiteralForMode(mode: CsvNullMode): string {
  return mode === CSV_NULL_MODE_EMPTY ? "" : DEFAULT_CSV_NULL_LITERAL;
}

/**
 * 查询结果导出时 NULL 的写法：一律写空字段。
 *
 * `\N` 字面量存在的原因是「整表导出再导入」必须区分 NULL 与空字符串
 * （见 `csvNullLiteralForMode`）；查询结果导出不参与这条往返，写 `\N`
 * 只会让只想看数据的用户看到 MySQL dump 的约定，和 Navicat 等工具对不上
 * （#16284）。整表 / 表数据导出仍按 `csvNullMode` 设置走
 * `csvNullLiteralForMode`。
 */
export function queryResultCsvNullLiteral(): string {
  return "";
}

/**
 * 网格导出时的 NULL 字面量（#16284）：查询结果一律写空字段，只有表数据导出
 * 仍按 `csvNullMode` 决定是否写 `\N`。
 *
 * `context` 是 `DataGrid` 的可选 prop，查询标签页里的结果网格不传它，所以
 * `undefined` 必须按「查询结果」处理；只有显式传 `table-data` 才走往返标记。
 */
export function csvNullLiteralForExportContext(context: "results" | "table-data" | undefined, mode: CsvNullMode): string {
  return context === "table-data" ? csvNullLiteralForMode(mode) : queryResultCsvNullLiteral();
}

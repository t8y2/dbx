export interface ExcelValueRule {
  column: string;
  from: string;
  to: string;
}

export function excelValueMappings(rules: ExcelValueRule[], columns: string[]): Record<string, Record<string, string>> | null {
  const result: Record<string, Record<string, string>> = Object.create(null);
  for (const { column, from, to } of rules) {
    // Skipped columns and generated values do not participate in value replacement.
    if (!columns.includes(column)) continue;
    const values = (result[column] ??= Object.create(null));
    if (!from.trim() || !to.trim() || from in values) return null;
    values[from] = to;
  }
  return result;
}

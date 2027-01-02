// Keep these controls in sync with DamengExportOptions::parse in dbx-sql.
export const dexpFlags = ["ROWS", "INDEXES", "CONSTRAINTS", "TRIGGERS", "GRANTS", "COMPRESS", "TABLESPACE", "DROP"];
const parallelismLimits = new Map([
  ["PARALLEL", 100],
  ["TABLE_PARALLEL", 50],
]);
export const dexpParallelismHelp = [...parallelismLimits].map(([key, limit]) => `${key} (1–${limit})`).join(", ");

export function invalidDexpOptionLine(text: string): number | null {
  const seen = new Set<string>();
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z_]+)\s*=\s*([A-Za-z0-9]+)$/.exec(line.trim());
    if (!match) return index + 1;
    const key = match[1]!.toUpperCase();
    const value = match[2]!.toUpperCase();
    const valid = dexpFlags.includes(key) ? /^[YN]$/.test(value) : /^[1-9]\d{0,2}$/.test(value) && Number(value) <= (parallelismLimits.get(key) ?? 0);
    if (!valid || seen.has(key)) return index + 1;
    seen.add(key);
  }
  return null;
}

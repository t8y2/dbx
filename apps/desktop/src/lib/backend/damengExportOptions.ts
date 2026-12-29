// Keep these controls in sync with DamengExportOptions::parse in dbx-sql.
export const dexpFlags = ["ROWS", "INDEXES", "CONSTRAINTS", "TRIGGERS", "GRANTS", "COMPRESS", "TABLESPACE", "DROP"];
export const dexpParallelism = ["PARALLEL", "TABLE_PARALLEL"];

export function invalidDexpOptionLine(text: string): number | null {
  const seen = new Set<string>();
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z_]+)\s*=\s*([A-Za-z0-9]+)$/.exec(line.trim());
    if (!match) return index + 1;
    const key = match[1]!.toUpperCase();
    const value = match[2]!.toUpperCase();
    const valid = dexpFlags.includes(key) ? /^[YN]$/.test(value) : dexpParallelism.includes(key) && /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 128;
    if (!valid || seen.has(key)) return index + 1;
    seen.add(key);
  }
  return null;
}

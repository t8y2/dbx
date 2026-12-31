export type TransferColumnMappings = Record<string, Record<string, string>>;

export function normalizeTransferColumnMappings(raw: unknown): TransferColumnMappings | undefined {
  if (raw == null) return;
  const dictionary = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid transfer column mappings");
    return Object.entries(value);
  };
  const mappings = dictionary(raw).map(([table, value]) => {
    const pairs = dictionary(value);
    if (!table.trim() || !pairs.length || pairs.some(([source, target]) => !source.trim() || typeof target !== "string" || !target.trim()) || new Set(pairs.map(([, target]) => target)).size !== pairs.length) {
      throw new Error("Invalid transfer column mappings");
    }
    return [table, Object.fromEntries(pairs)] as const;
  });
  return mappings.length ? Object.fromEntries(mappings) : undefined;
}

export function transferColumnDraft(sources: string[], targets: string[], saved?: Record<string, string>) {
  const byName = new Set(targets);
  const folded = new Map<string, string>();
  for (const name of targets) {
    const key = name.toLowerCase();
    folded.set(key, folded.has(key) ? "" : name);
  }
  return sources.map((source) => {
    const mapped = saved && Object.prototype.hasOwnProperty.call(saved, source) ? saved[source] : undefined;
    const target = mapped !== undefined ? (byName.has(mapped) ? mapped : "") : byName.has(source) ? source : (folded.get(source.toLowerCase()) ?? "");
    return { source, target };
  });
}

export function normalizeExportBatchSize(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(100000, Math.max(100, Math.round(parsed)));
}

export interface ExportReadOptions {
  batchSize?: number;
  concurrency?: number;
}

export function normalizeExportBatchSize(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(100000, Math.max(100, Math.round(parsed)));
}

export function normalizeTableExportConcurrency(value: unknown, tableCount: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.min(Math.max(1, tableCount), Math.max(1, parsed)) : 1;
}

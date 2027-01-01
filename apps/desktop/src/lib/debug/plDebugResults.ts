import type { PlDebugResultReference, PlDebugRowsReference } from "@/lib/backend/pl-debug-tauri";

export type RoutineRowsReference = PlDebugRowsReference;

export type RoutineResultReference = PlDebugResultReference | RoutineRowsReference;

export type RoutinePageReader = (request: { generation: string; resultId: string; offset: number; limit: number }) => Promise<Record<string, unknown> | unknown[]>;

export function formatRoutineScalar(value: string | null | undefined): string {
  if (value === null) return "NULL";
  return value === "NULL" ? "'NULL'" : (value ?? "");
}

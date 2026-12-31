import { supportsQueryExecution, supportsSqlStatementBatch } from "@/lib/database/databaseFeatureSupport";
import type { DatabaseType } from "@/types/database";

// A query tab alone is insufficient: Redis, graph and document targets also
// expose one, but must never receive a relational batch.
export function supportsMixedBatch(type?: DatabaseType) {
  return !!type && supportsQueryExecution(type) && supportsSqlStatementBatch(type);
}
export function acceptsSqlTarget(source: DatabaseType | undefined, target: DatabaseType | undefined, mixed = false) {
  if (!source || !target) return false;
  return mixed ? supportsMixedBatch(source) && supportsMixedBatch(target) : source === target;
}

import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { assessProductionSql, productionContextForDatabase, productionDatabases } from "@/lib/database/productionSafety";
import { ensureReadOnlyWriteAccess } from "@/lib/database/readOnlyWriteAccess";
import { assessProductionSqlInBackground } from "./productionSafetyWorker";
import type { ConnectionConfig } from "@/types/database";

export interface ProductionSqlExecutionGuardOptions<T> {
  connection?: ConnectionConfig;
  database?: string | null;
  sql: string;
  /** Parsed executable SQL for classification; the original sql remains the review text. */
  assessmentSql?: string;
  source?: string;
  /** Allows the owning editor to cancel only its pending confirmation on close/switch. */
  scopeId?: string;
  isCurrent?: () => boolean;
  execute: () => Promise<T>;
  /** Offload large generated scripts while preserving the same safety assessment. */
  analyzeInBackground?: boolean;
}

export async function executeWithProductionSqlGuard<T>(options: ProductionSqlExecutionGuardOptions<T>): Promise<T | undefined> {
  if (options.isCurrent?.() === false) return undefined;
  const sql = options.assessmentSql ?? options.sql;
  const backgroundAssessment = options.analyzeInBackground && sql.length > 64 * 1024 ? await assessProductionSqlInBackground({ sql, connection: options.connection, database: options.database }) : undefined;
  if (options.isCurrent?.() === false) return undefined;
  if (!(await ensureReadOnlyWriteAccess({ connection: options.connection, sql, source: options.source, treatAsMutation: backgroundAssessment?.isMutation, scopeId: options.scopeId }))) {
    return undefined;
  }
  if (options.isCurrent?.() === false) return undefined;
  const assessment = backgroundAssessment ?? assessProductionSql(sql, options.connection, options.database);
  if (assessment.active && assessment.isMutation) {
    // Centralize production write confirmation so secondary tool surfaces cannot
    // bypass the same explicit review step used by the SQL editor.
    const confirmed = await useProductionSafetyStore().requestConfirmation({
      sql: options.sql,
      connectionName: options.connection?.name,
      database: options.database ?? undefined,
      productionDatabases: assessment.databases,
      source: options.source,
      scopeId: options.scopeId,
    });
    if (!confirmed) return undefined;
  }
  if (options.isCurrent?.() === false) return undefined;
  return options.execute();
}

export interface ProductionContextExecutionGuardOptions<T> {
  connection?: ConnectionConfig;
  database?: string | null;
  /** Review text shown in the production confirmation dialog (SQL or shell preview). */
  reviewText: string;
  source?: string;
  /** Use every production marker for connection-wide mutations; omitted keeps the existing database scope. */
  scope?: "database" | "connection";
  execute: (productionConfirmed: boolean) => Promise<T>;
}

/**
 * Gate non-SQL mutations (Mongo shell commands, structured editors, etc.) using
 * connection/database production scope rather than SQL risk classification.
 */
export async function executeWithProductionContextGuard<T>(options: ProductionContextExecutionGuardOptions<T>): Promise<T | undefined> {
  if (!(await ensureReadOnlyWriteAccess({ connection: options.connection, sql: options.reviewText, source: options.source, treatAsMutation: true }))) {
    return undefined;
  }
  const productionContext =
    options.scope === "connection"
      ? (() => {
          const databases = productionDatabases(options.connection);
          const active = Boolean(options.connection?.is_production || databases.length > 0);
          return { active, reason: active ? ("connection" as const) : undefined, databases };
        })()
      : productionContextForDatabase(options.connection, options.database);
  if (productionContext.active) {
    const confirmed = await useProductionSafetyStore().requestConfirmation({
      sql: options.reviewText,
      connectionName: options.connection?.name,
      database: options.scope === "connection" ? undefined : (options.database ?? undefined),
      productionDatabases: productionContext.databases,
      source: options.source,
    });
    if (!confirmed) return undefined;
  }
  return options.execute(productionContext.active);
}

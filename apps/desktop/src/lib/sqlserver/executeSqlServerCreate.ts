import * as api from "@/lib/backend/api";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import type { ConnectionConfig } from "@/types/database";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript, redactSqlServerSecrets, type SqlServerCreateScript } from "./sqlServerCreateScript";

export interface SqlServerCreateRequest {
  connection: ConnectionConfig;
  database: string;
  /** Called once masked for the confirmation and once with the real values for execution. */
  buildScript: (maskSecrets: boolean) => SqlServerCreateScript;
  secrets?: readonly string[];
  source: string;
  /** Server-level objects affect every database, so any production database requires confirmation. */
  scope: "connection" | "database";
}

/** Returns false when the user declined the read-only or production confirmation. */
export async function executeSqlServerCreate(request: SqlServerCreateRequest): Promise<boolean> {
  try {
    const result = await executeWithProductionContextGuard({
      connection: request.connection,
      database: request.database,
      reviewText: formatSqlServerCreateScript(request.buildScript(true)),
      source: request.source,
      scope: request.scope,
      // Deliberately not recorded in query history: the text can contain a password.
      execute: async () => {
        await api.executeQuery(request.connection.id, request.database, buildSqlServerCreateBatch(request.buildScript(false)));
        return true;
      },
    });
    return result === true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactSqlServerSecrets(message, request.secrets ?? []));
  }
}

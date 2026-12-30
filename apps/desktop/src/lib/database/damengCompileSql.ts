import type { BackendError } from "@/lib/backend/errorUtils";
import { effectiveDatabaseTypeForConnection } from "./jdbcDialect";
import { connectionIsEffectivelyReadOnly } from "./readOnlyWriteAccess";
import type { ConnectionConfig, TreeNode } from "@/types/database";

export function damengInvalidObjectsTarget(connection: ConnectionConfig | undefined, node: TreeNode) {
  if (!connection || effectiveDatabaseTypeForConnection(connection) !== "dameng" || connection.id !== node.connectionId || connectionIsEffectivelyReadOnly(connection)) return null;
  if ((node.type !== "schema" && node.type !== "database") || !node.database) return null;
  return { connectionId: connection.id, database: node.database, schema: node.type === "schema" && node.schema ? node.schema : node.database };
}

export function damengCompileRejected(error: Pick<BackendError, "diagnostics" | "origin"> | null): boolean {
  const diagnostics = error?.diagnostics;
  // 只接受执行阶段的原生拒绝码，网络中断或读回失败时不能假定编译未生效。
  if (error?.origin?.subsystem !== "database" || diagnostics?.category !== "sql" || diagnostics.stage !== "execute") return false;
  return diagnostics.vendorCode === -5504 || diagnostics.vendorCode === -5669 || diagnostics.vendorCode === -2106 || diagnostics.sqlState === "42501";
}

export interface DamengCompileViewSqlInput {
  schema?: string | null;
  name: string;
}

export function buildDamengCompileViewSql(input: DamengCompileViewSqlInput): string | null {
  const name = input.name.trim();
  if (!name) return null;
  const schema = input.schema?.trim();
  const qualifiedName = schema ? `${quoteDamengIdentifier(schema)}.${quoteDamengIdentifier(name)}` : quoteDamengIdentifier(name);
  return `ALTER VIEW ${qualifiedName} COMPILE;`;
}

function quoteDamengIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

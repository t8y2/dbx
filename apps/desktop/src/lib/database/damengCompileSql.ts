import { connectionIsEffectivelyReadOnly } from "./readOnlyWriteAccess";
import type { ConnectionConfig, TreeNode } from "@/types/database";

export function damengInvalidObjectsTarget(connection: ConnectionConfig | undefined, node: TreeNode) {
  if (connection?.db_type !== "dameng" || connection.id !== node.connectionId || connectionIsEffectivelyReadOnly(connection)) return null;
  if ((node.type !== "schema" && node.type !== "database") || !node.database) return null;
  return { connectionId: connection.id, database: node.database, schema: node.type === "schema" && node.schema ? node.schema : node.database };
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

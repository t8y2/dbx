import type { QueryResult, TreeNode } from "@/types/database";
import { quoteOracleIdentifier } from "./oracleInvalidObjects";

export interface OracleViewCommentTarget {
  connectionId: string;
  database: string;
  schema: string;
  name: string;
  catalog?: string;
}

export interface OracleViewCommentSnapshot {
  objectId: string;
  comment: string;
  revision: number;
}

export function oracleViewCommentTarget(node: TreeNode): OracleViewCommentTarget | undefined {
  const name = node.objectName || node.label;
  const { connectionId, database, schema, catalog } = node;
  if (node.type !== "view" || !connectionId || !database || !schema || !name || name.includes("\0") || schema.includes("\0")) return;
  return { connectionId, database, schema, name, catalog };
}

function literal(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

export function oracleViewCommentQuery({ schema, name }: OracleViewCommentTarget) {
  // Match the owner and object exactly, including quoted mixed-case names.
  return `SELECT TO_CHAR(o.OBJECT_ID), c.COMMENTS
FROM SYS.ALL_OBJECTS o
JOIN SYS.ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
WHERE o.OWNER = ${literal(schema)} AND o.OBJECT_NAME = ${literal(name)}
  AND o.OBJECT_TYPE = 'VIEW' AND c.TABLE_TYPE = 'VIEW'`;
}

export function oracleViewCommentSnapshot(result: Pick<QueryResult, "rows" | "execution_error" | "has_more">, revision: number): OracleViewCommentSnapshot | undefined {
  if (result.execution_error || result.has_more || result.rows.length !== 1) return;
  const [objectId, comment] = result.rows[0]!;
  if (typeof objectId !== "string" || !/^\d+$/.test(objectId) || (comment !== null && typeof comment !== "string")) return;
  return { objectId, comment: comment ?? "", revision };
}

export function sameOracleViewComment(previous: OracleViewCommentSnapshot, current: OracleViewCommentSnapshot) {
  return previous.revision === current.revision && previous.objectId === current.objectId && previous.comment === current.comment;
}

export function oracleViewCommentSql({ schema, name }: OracleViewCommentTarget, comment: string) {
  if (comment.includes("\0")) return;
  // Oracle uses COMMENT ON TABLE for views too. An empty literal clears the comment.
  return `COMMENT ON TABLE ${quoteOracleIdentifier(schema)}.${quoteOracleIdentifier(name)} IS ${literal(comment)}`;
}

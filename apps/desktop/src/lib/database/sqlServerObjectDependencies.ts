import type { DatabaseDependencyProvider, DependencyTreeNode } from "@/lib/database/databaseObjectDependencies";
import { quoteSqlString } from "@/lib/database/databaseUserAdmin";
import { isKnownBaseTableType } from "@/lib/table/tableEditing";
import { isSqlServerLinkedNode } from "@/lib/database/sqlServerLinkedServers";

const objectTypes = {
  TABLE: ["U"],
  VIEW: ["V"],
  PROCEDURE: ["P", "PC"],
  FUNCTION: ["FN", "IF", "TF", "FS", "FT"],
};

type ObjectType = keyof typeof objectTypes;

export function sqlServerTarget(schema: string | undefined, name: string, type: string) {
  const kind = isKnownBaseTableType(type.replaceAll("_", " ")) ? "TABLE" : type;
  if (!schema || !name || isSqlServerLinkedNode({ schema }) || !Object.prototype.hasOwnProperty.call(objectTypes, kind)) return null;
  return { schema, name, type: kind as ObjectType };
}

export function sqlServerTreeTarget(node: DependencyTreeNode) {
  if (isSqlServerLinkedNode(node) || node.parentType === "package") return null;
  return sqlServerTarget(node.schema, node.objectName || node.label, node.type.toUpperCase());
}

function typeName(alias: string) {
  const cases = Object.entries(objectTypes).map(([name, codes]) => `WHEN ${alias}.type IN (${codes.map(quoteSqlString).join(", ")}) THEN '${name}'`);
  return `CASE ${cases.join(" ")} ELSE ${alias}.type_desc END`;
}

export function sqlServerObjectDependenciesSql(target: { schema: string; name: string; type: ObjectType }) {
  // 只连接当前库已解析的对象编号，跨库引用和其他目录类别不能按同名对象推断。
  return `WITH selected_object AS (
  SELECT o.object_id
  FROM sys.objects AS o
  JOIN sys.schemas AS s ON s.schema_id = o.schema_id
  WHERE s.name = N${quoteSqlString(target.schema)} AND o.name = N${quoteSqlString(target.name)}
    AND o.type IN (${objectTypes[target.type].map(quoteSqlString).join(", ")})
), edges AS (
  SELECT referencing_id, referenced_id, 'SQL EXPRESSION' AS dependency_type
  FROM sys.sql_expression_dependencies
  WHERE referencing_class = 1 AND referenced_class = 1 AND referenced_id IS NOT NULL
  UNION ALL
  SELECT parent_object_id, referenced_object_id, 'FOREIGN KEY' FROM sys.foreign_keys
), matches AS (
  SELECT 'DEPENDS_ON' AS direction, e.referencing_id, e.referenced_id, e.dependency_type FROM edges e JOIN selected_object t ON t.object_id = e.referencing_id
  UNION ALL
  SELECT 'REFERENCED_BY', e.referencing_id, e.referenced_id, e.dependency_type FROM edges e JOIN selected_object t ON t.object_id = e.referenced_id
)
SELECT DISTINCT m.direction AS DIRECTION,
       src_schema.name AS OBJECT_OWNER, src.name AS OBJECT_NAME, ${typeName("src")} AS OBJECT_TYPE,
       dst_schema.name AS REFERENCED_OWNER, dst.name AS REFERENCED_NAME, ${typeName("dst")} AS REFERENCED_TYPE,
       m.dependency_type AS DEPENDENCY_TYPE, NULL AS REFERENCED_LINK_NAME
FROM matches AS m
JOIN sys.objects AS src ON src.object_id = m.referencing_id
JOIN sys.schemas AS src_schema ON src_schema.schema_id = src.schema_id
JOIN sys.objects AS dst ON dst.object_id = m.referenced_id
JOIN sys.schemas AS dst_schema ON dst_schema.schema_id = dst.schema_id
ORDER BY 1, 2, 3, 5, 6, 8`;
}

export const sqlServerDependencyProvider: DatabaseDependencyProvider = {
  databaseType: "sqlserver",
  supports: (node) => !!sqlServerTreeTarget(node),
  buildQuery(node) {
    const target = sqlServerTreeTarget(node);
    return target ? sqlServerObjectDependenciesSql(target) : null;
  },
};

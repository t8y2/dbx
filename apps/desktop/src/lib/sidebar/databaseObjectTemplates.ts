import type { ConnectionConfig, ObjectSourceKind, TreeNode } from "@/types/database";
import { quotePostgresIdentifier } from "@/lib/database/databaseUserAdmin";
import type { JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isSqlServerLinkedNode, quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import { mysqlObjectTemplateForGroup, type MysqlObjectTemplate } from "@/lib/sidebar/mysqlObjectTemplates";
import { firebirdObjectTemplateForGroup, type FirebirdObjectTemplate } from "@/lib/sidebar/firebirdObjectTemplates";

/**
 * 模板建出来的对象身份。带上它，标签页就不再是一段普通 SQL，而是一份「对象草稿」：
 * 保存直接写回数据库（与「新建视图」一致），而不是存成 SQL 库里的 .sql 文件。
 */
export interface TemplateObjectSource {
  schema?: string;
  name: string;
  objectType: ObjectSourceKind;
}

export type SidebarObjectTemplate = MysqlObjectTemplate | FirebirdObjectTemplate | { titleKey: "contextMenu.createSequence" | "contextMenu.createProcedure"; sql: string };

export function sidebarObjectTemplateForGroup(connection: (JdbcDialectConnection & Partial<Pick<ConnectionConfig, "id" | "read_only">>) | undefined, node: Pick<TreeNode, "type" | "database" | "tableName" | "schema" | "linkedServer" | "linkedCatalog" | "linkedSchema">): SidebarObjectTemplate | null {
  if (connection?.db_type === "postgres" && (node.type === "schema" || node.type === "group-sequences") && node.database && node.schema) {
    return {
      titleKey: "contextMenu.createSequence",
      sql: `CREATE SEQUENCE ${quotePostgresIdentifier(node.schema)}.new_sequence
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    START WITH 1
    CACHE 1
    NO CYCLE;`,
    };
  }
  if (connection?.db_type === "sqlserver" && node.type === "group-procedures" && node.database && !isSqlServerLinkedNode(node) && !connectionIsEffectivelyReadOnly(connection)) {
    const name = node.schema ? `${quoteSqlServerIdentifier(node.schema)}.[new_procedure]` : "[new_procedure]";
    return {
      titleKey: "contextMenu.createProcedure",
      sql: `CREATE PROCEDURE ${name}
AS
BEGIN
  SET NOCOUNT ON;
  SELECT 1;
END;`,
    };
  }
  return mysqlObjectTemplateForGroup(connection, node) || firebirdObjectTemplateForGroup(connection, node);
}

/**
 * 模板自带的名称：MySQL/Firebird 模板把名字写在 SQL 里（`new_procedure` / `new_function` /
 * `new_trigger`）。
 *
 * SQL Server 与 PostgreSQL 的模板**刻意不在这里**：它们的对象源码执行链路会把
 * `CREATE` 改写成 `ALTER`（SQL Server 全部非视图对象，`replace_sqlserver_create_with_alter`），
 * 对尚未创建的新对象会直接报「对象不存在」；PostgreSQL 序列也没有对应的幂等处理。
 * 要让它们支持 ObjectSource 保存，得先让执行链路区分「新建」与「已有对象」。
 */
const templateObjectNameByKind = { procedure: "new_procedure", function: "new_function", trigger: "new_trigger" } as const;

/** 模板对应的对象身份；模板没有携带 kind（或尚未接入的方言）时返回 null。 */
export function templateObjectSource(template: SidebarObjectTemplate, schema?: string): TemplateObjectSource | null {
  if (!("kind" in template) || !template.kind) return null;
  return { schema, name: templateObjectNameByKind[template.kind], objectType: template.kind.toUpperCase() as ObjectSourceKind };
}

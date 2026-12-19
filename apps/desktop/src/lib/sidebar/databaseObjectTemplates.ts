import type { ConnectionConfig, ObjectSourceKind, TreeNode } from "@/types/database";
import { quotePostgresIdentifier } from "@/lib/database/databaseUserAdmin";
import type { JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { qualifiedTableName } from "@/lib/table/tableSelectSql";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { isSqlServerLinkedNode, quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import { mysqlObjectTemplateForGroup, type MysqlObjectTemplate } from "@/lib/sidebar/mysqlObjectTemplates";
import { firebirdObjectTemplateForGroup, type FirebirdObjectTemplate } from "@/lib/sidebar/firebirdObjectTemplates";

/**
 * 模板建出来的对象身份：一份「对象草稿」。带上它，标签页就不再是一段普通 SQL，
 * 保存直接在数据库里创建该对象（与「新建视图」一致），而不是存成 SQL 库里的 .sql 文件。
 *
 * `draft` 把草稿和已存在的对象区分开：`name` 只是模板的占位名，数据库里未必有、
 * 用户也从没选中过同名的对象。草稿只创建、不替换，任何按对象身份做的替换或删除
 * 都不能落到这个占位名上（见 `saveObjectSourceTab`）。
 */
export interface TemplateObjectSource {
  schema?: string;
  name: string;
  objectType: ObjectSourceKind;
  draft: true;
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

const templateObjectNameByKind = { procedure: "new_procedure", function: "new_function", trigger: "new_trigger" } as const;

/**
 * 「新建」模板建出的标签页是不是对象草稿。只有 MySQL 的例程与触发器模板接入：
 * 它们的执行链路有「只创建、不替换」的新建模式（`build_new_object_source_statements`），
 * 草稿保存不会去替换或删除任何已有对象。
 *
 * 其余模板**刻意保持原来的普通查询页**，保存行为不变：
 * - SQL Server：全部非视图对象都会被改写成 ALTER，新对象首次保存必然失败；
 * - PostgreSQL 序列：没有新建语义，第二次保存会报对象已存在；
 * - Firebird：模板是 `CREATE OR ALTER`，当草稿保存会把库里同名的对象替换掉。
 */
export function sidebarObjectTemplateSource(connection: Partial<Pick<ConnectionConfig, "db_type" | "driver_profile">> | undefined, node: Pick<TreeNode, "type" | "database" | "tableName">, schema?: string): TemplateObjectSource | null {
  const template = mysqlObjectTemplateForGroup(connection, node);
  if (!template) return null;
  return { schema, name: templateObjectNameByKind[template.kind], objectType: template.kind.toUpperCase() as ObjectSourceKind, draft: true };
}

export function sidebarViewTemplateSql(connection: JdbcDialectConnection | undefined, node: Pick<TreeNode, "schema">, options: { identifierQuote?: string; includeDatabaseName: boolean; quoteIdentifiers: boolean }): string {
  const databaseType = effectiveDatabaseTypeForConnection(connection);
  const name = databaseType === "informix" || !node.schema ? "new_view" : qualifiedTableName({ databaseType, schema: node.schema, tableName: "new_view", ...options });
  return `CREATE VIEW ${name} AS\nSELECT\n  *\nFROM table_name;\n`;
}

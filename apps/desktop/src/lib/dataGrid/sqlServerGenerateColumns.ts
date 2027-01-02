import * as api from "@/lib/backend/api";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { qualifiedTableName } from "@/lib/table/tableSelectSql";
import type { ColumnInfo, SqlServerColumnMetadata } from "@/types/database";

export async function loadSqlServerGenerateColumns(connectionId: string, database: string, schema: string, table: string, jdbc: boolean): Promise<ColumnInfo[]> {
  if (!jdbc) {
    const columns = await api.getSqlServerColumnMetadata(connectionId, database, schema, table);
    // 普通列接口还会解析本库同义词
    return columns.length ? columns : tableReads.getColumns(connectionId, database, schema, table);
  }

  // 旧版 JDBC 不返回 extra，使用 SQL Server 2000 也支持的目录和 COLUMNPROPERTY
  const columns = await tableReads.getColumns(connectionId, database, schema, table);
  const target = qualifiedTableName({ databaseType: "sqlserver", schema, tableName: table });
  const sql = `SELECT c.name, COLUMNPROPERTY(c.id, c.name, 'IsIdentity') AS is_identity,
    COLUMNPROPERTY(c.id, c.name, 'IsComputed') AS is_computed,
    COLUMNPROPERTY(c.id, c.name, 'IsHidden') AS is_hidden,
    COLUMNPROPERTY(c.id, c.name, 'GeneratedAlwaysType') AS generated_always_type,
    c.collation AS collation_name, c.length AS byte_length,
    CONVERT(INT, COLLATIONPROPERTY(c.collation, 'CodePage')) AS code_page
    FROM syscolumns c WHERE c.id = OBJECT_ID(N'${target.replaceAll("'", "''")}')`;
  const result = await api.executeQuery(connectionId, database, sql, schema, undefined, { maxRows: 30000 });
  if (result.execution_error || result.error) throw new BackendErrorException(result.error || "SQL Server column metadata query failed.");
  const flags = new Map(result.rows.map(([name, identity, computed, hidden, generated, collation, byteLength, codePage]) => [String(name), { identity, computed, hidden, generated, collation, byteLength, codePage }]));
  return columns.map((column): SqlServerColumnMetadata => {
    const row = flags.get(column.name);
    // 旧版本可能没有隐藏列和时态列属性，标识列和计算列则必须能确认
    if (row?.identity == null || row.computed == null) throw new Error(`Incomplete SQL Server column metadata for ${target}.`);
    const byteLength = Number(row.byteLength);
    const useCatalogLength = /^(?:var)?char\b/i.test(column.data_type) && Number.isInteger(byteLength) && (byteLength > 0 || byteLength === -1);
    return {
      ...column,
      collation: typeof row.collation === "string" && row.collation ? row.collation : column.collation,
      code_page: Number(row.codePage) || undefined,
      character_maximum_length: useCatalogLength ? byteLength : column.character_maximum_length,
      is_identity: Number(row.identity) === 1,
      is_computed: Number(row.computed) === 1,
      is_hidden: Number(row.hidden) === 1,
      generated_always_type: Number(row.generated ?? 0),
    };
  });
}

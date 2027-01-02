/**
 * SQL Server rolls table DDL back, so a structure save runs in one transaction: a failing statement must not leave
 * the earlier ones applied, such as the default that is dropped before a column is altered. Memory-optimized tables
 * are the exception, as the server refuses to alter them inside a transaction (error 12331).
 */
export function sqlServerMemoryOptimizedProbeSql(schema: string | undefined, table: string): string {
  const name = [schema, table]
    .filter((part) => part)
    .map((part) => `[${part!.replaceAll("]", "]]")}]`)
    .join(".");
  return `SELECT OBJECTPROPERTY(OBJECT_ID(N'${name.replaceAll("'", "''")}'), 'TableIsMemoryOptimized')`;
}

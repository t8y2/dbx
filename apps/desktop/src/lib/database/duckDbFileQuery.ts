import { quoteSqlString } from "./databaseUserAdmin";

export function duckDbFileQuery(path: string): string | null {
  // 文件选择器只选了一个本地文件，避免路径中的通配符让读取范围扩大。
  if (!/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(path) || /[\0\r\n*?[\]{}]/.test(path)) return null;
  const reader = /\.parquet$/i.test(path) ? "read_parquet" : /\.csv$/i.test(path) ? "read_csv" : null;
  return reader ? `SELECT * FROM ${reader}(${quoteSqlString(path)}) LIMIT 1000;` : null;
}

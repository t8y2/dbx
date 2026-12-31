import { parameterIsSecret } from "@/lib/connection/connectionParameterDocument";
import { splitDb2JdbcUrl, isSecretConnectionProperty, redactJdbcProperties, redactSqlServerQuery } from "@/lib/connection/jdbcProperties";

/** Shared by copyable connection strings and sidebar previews. */
export function redactConnectionStringSecrets(value: string): string {
  // Password-only userinfo (for example redis://:password@host) is valid too.
  const redactedOceanBase = value.replace(/^(oceanbase:\/\/[^/\s:?#]*):([^\s/?#]+)@/i, "$1:***@");
  const withoutUserInfo = redactedOceanBase.replace(/(:\/\/[^/\s:@?#;]*):([^@\s/?#;]+)@/g, "$1:***@");
  const db2 = splitDb2JdbcUrl(withoutUserInfo);
  const db2Prefix = db2 ? `${db2.base}:` : /^(?:jdbc:)?db2:\/\/[^?]*\?/i.exec(withoutUserInfo)?.[0];
  if (db2Prefix) {
    // 详情和旧版 URL 用问号引出参数。口令可能包含 &，遇到敏感键时遮盖到下一个分号。
    const masked = withoutUserInfo
      .slice(db2Prefix.length)
      .split(";")
      .map((property) => {
        for (const match of property.matchAll(/(^|&)([^&=]+)=/g)) {
          if (parameterIsSecret(match[2])) return property.slice(0, match.index + match[0].length) + "***";
        }
        return property;
      });
    return db2Prefix + masked.join(";");
  }
  const properties = withoutUserInfo.match(/^(jdbc:sqlserver:\/\/[^;]*;)([\s\S]*)$/i) ?? withoutUserInfo.match(/^(jdbc:teradata:\/\/[^/]*\/)([\s\S]*)$/i);
  if (properties) return properties[1] + redactJdbcProperties(properties[2], /^jdbc:sqlserver:/i.test(withoutUserInfo) ? "sqlserver" : "teradata");
  const sqlServerQuery = withoutUserInfo.match(/^(mssql:\/\/[^?]*\?)([\s\S]*)$/i);
  if (sqlServerQuery) return sqlServerQuery[1] + redactSqlServerQuery(sqlServerQuery[2]);
  return withoutUserInfo.replace(/([?&;])([^=?&;]+)=([^&;]*)/g, (part, separator: string, key: string) => (isSecretConnectionProperty(key) ? `${separator}${key}=***` : part));
}

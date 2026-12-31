import { elasticsearchAuthTypeFromConfig } from "@/lib/connection/elasticsearchKibanaProxy";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { GAUSSDB_M_JDBC_DRIVER_PROFILE } from "@/lib/database/jdbcDialect";
import { effectiveRedisDatabaseIndex } from "@/lib/redis/redisDatabaseIndex";
import { isSecretConnectionProperty, normalizeJdbcProperties, quoteJdbcProperty } from "@/lib/connection/jdbcProperties";
import { redactConnectionStringSecrets } from "@/lib/connection/connectionStringRedaction";
import { externalBasePath } from "@/lib/connection/connectionUrl";

/**
 * Builds copy-ready connection strings (standard URL / JDBC URL / libpq DSN /
 * psql command) from a stored connection config. This is the inverse of
 * `parseConnectionUrl()` in `connectionUrl.ts`: only formats that are actually
 * usable in application code are produced, and unknown dialects are hidden
 * from the menu instead of guessing a wrong URL.
 *
 * Password safety: the primary formats (`url`, `jdbcUrl`, `dsn`) never embed
 * the stored password. Formats that do (`password`, `urlWithPassword`,
 * `jdbcUrlWithCredentials`, `dsnWithPassword`) are only offered when a
 * password is actually available, and the caller gates them behind an
 * explicit confirmation.
 */

export type ConnectionUrlCopyFormat = "url" | "urlWithPassword" | "jdbcUrl" | "jdbcUrlWithCredentials" | "hostPort" | "dsn" | "dsnWithPassword" | "psqlCommand" | "password";

/** Formats whose output embeds the stored password; callers should confirm before copying. */
export const CONNECTION_URL_COPY_WITH_PASSWORD_FORMATS: ReadonlySet<ConnectionUrlCopyFormat> = new Set(["urlWithPassword", "jdbcUrlWithCredentials", "dsnWithPassword", "password"]);

export type ConnectionUrlCopyConfig = Pick<ConnectionConfig, "db_type" | "host" | "port" | "username" | "password" | "database" | "url_params" | "ssl" | "connection_string"> & Partial<Pick<ConnectionConfig, "driver_profile" | "oracle_connection_type" | "external_config">>;

export interface ConnectionUrlCopyOptions {
  /** Overrides `config.database` (e.g. the database tree node that was right-clicked). */
  database?: string;
}

/**
 * Types whose config shape does not map to a `scheme://user@host:port/db` URL
 * (cloud resource paths, service registries, message queues, file paths).
 */
const URL_COPY_UNSUPPORTED_DB_TYPES = new Set<DatabaseType>(["bigquery", "spanner", "cloudflare-d1", "turso", "nacos", "mq", "mqtt", "hbase"]);

/**
 * Standard (non-JDBC) URL schemes keyed by db_type. Values intentionally match
 * what real client libraries accept, not necessarily DBX's own display scheme.
 */
const STANDARD_URL_SCHEMES: Partial<Record<DatabaseType, string>> = {
  mysql: "mysql",
  doris: "mysql",
  starrocks: "mysql",
  manticoresearch: "mysql",
  goldendb: "mysql",
  postgres: "postgresql",
  redshift: "postgresql",
  questdb: "postgresql",
  kwdb: "postgresql",
  yashandb: "postgresql",
  highgo: "postgresql",
  uxdb: "postgresql",
  vastbase: "postgresql",
  sundb: "postgresql",
  gaussdb: "postgresql",
  kingbase: "kingbase8",
  sqlserver: "mssql",
  oracle: "oracle",
  clickhouse: "clickhouse",
  mongodb: "mongodb",
  redis: "redis",
  dameng: "dm",
  cassandra: "cassandra",
  neo4j: "bolt",
  etcd: "etcd",
  zookeeper: "zookeeper",
  oscar: "oscar",
  xugu: "xugu",
  iotdb: "iotdb",
  iris: "iris",
  trino: "trino",
  databend: "databend",
  tdengine: "taosws",
};

/** Schemes that are plain HTTP(S) endpoints. */
const HTTP_URL_DB_TYPES = new Set<DatabaseType>(["elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "qdrant", "milvus", "weaviate", "chromadb", "rqlite", "consul", "victoriametrics", "influxdb", "influxdb3", "dynamodb", "salesforce"]);

/**
 * Generic `prefix://host:port/db` JDBC dialects. Dialects with a different URL
 * shape (sqlserver, oracle, ...) are handled in `buildSpecialJdbcUrl()`.
 */
const JDBC_URL_PREFIXES: Partial<Record<DatabaseType, string>> = {
  mysql: "jdbc:mysql",
  doris: "jdbc:mysql",
  starrocks: "jdbc:mysql",
  manticoresearch: "jdbc:mysql",
  goldendb: "jdbc:mysql",
  postgres: "jdbc:postgresql",
  redshift: "jdbc:redshift",
  questdb: "jdbc:postgresql",
  gaussdb: "jdbc:postgresql",
  opengauss: "jdbc:opengauss",
  kingbase: "jdbc:kingbase8",
  highgo: "jdbc:highgo",
  clickhouse: "jdbc:clickhouse",
  dameng: "jdbc:dm",
  hive: "jdbc:hive2",
  kyuubi: "jdbc:hive2",
  argo: "jdbc:hive2",
  transwarp: "jdbc:inceptor2",
  impala: "jdbc:impala",
  trino: "jdbc:trino",
  prestosql: "jdbc:presto",
  db2: "jdbc:db2",
  vertica: "jdbc:vertica",
  firebird: "jdbc:firebirdsql",
  databend: "jdbc:databend",
  cassandra: "jdbc:cassandra",
  neo4j: "jdbc:neo4j:bolt",
  ignite: "jdbc:ignite:thin",
  ignite3: "jdbc:ignite:thin",
  iotdb: "jdbc:iotdb",
  iris: "jdbc:IRIS",
  oscar: "jdbc:oscar",
  xugu: "jdbc:xugu",
};

/** PostgreSQL wire-protocol families that accept libpq DSN and psql. */
const POSTGRES_WIRE_DB_TYPES = new Set<DatabaseType>(["postgres", "redshift", "gaussdb", "questdb", "kwdb", "yashandb", "kingbase", "highgo", "uxdb", "vastbase", "sundb"]);

/** PG-wire families whose JDBC driver accepts the `ssl`/`sslmode` properties. */
const PG_JDBC_PREFIXES = new Set(["jdbc:postgresql", "jdbc:redshift", "jdbc:gaussdb", "jdbc:opengauss", "jdbc:kingbase8", "jdbc:highgo"]);

/** MySQL-family prefixes that share Connector/J's `?key=value&...` query grammar. */
const MYSQL_QUERY_JDBC_PREFIXES = new Set(["jdbc:mysql", "jdbc:mariadb", "jdbc:oceanbase"]);

function normalizedDriverProfile(config: ConnectionUrlCopyConfig): string {
  return config.driver_profile?.trim().toLowerCase() ?? "";
}

function isLocalFileUrlCopyConnection(config: ConnectionUrlCopyConfig): boolean {
  const dbType = config.db_type;
  return dbType === "sqlite" || dbType === "duckdb" || dbType === "access" || (dbType === "h2" && Number(config.port) === 0);
}

function explicitConnectionString(config: ConnectionUrlCopyConfig): string {
  return config.connection_string?.trim() ?? "";
}

function looksLikeConnectionString(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

export function connectionSupportsUrlCopy(config: ConnectionUrlCopyConfig | undefined): boolean {
  if (!config) return false;
  if (isLocalFileUrlCopyConnection(config)) return false;
  if (URL_COPY_UNSUPPORTED_DB_TYPES.has(config.db_type)) return false;
  return !!explicitConnectionString(config) || !!config.host?.trim();
}

function effectiveDatabase(config: ConnectionUrlCopyConfig, options?: ConnectionUrlCopyOptions): string {
  const database = options?.database?.trim() || config.database?.trim() || (config.db_type === "oracle" ? "ORCL" : "");
  // A Redis database is a numeric index; dirty values resolve to the index the
  // backend actually connects with (see effectiveRedisDatabaseIndex).
  if (database && config.db_type === "redis") return effectiveRedisDatabaseIndex(database);
  return database;
}

function effectiveUsername(config: ConnectionUrlCopyConfig): string {
  return config.username?.trim() ?? "";
}

/**
 * InfluxDB passes databases and buckets as query parameters, so its URL path
 * is free for the reverse-proxy sub path the deployment is served under.
 * Returns `null` for every other database type.
 */
function influxBasePath(config: ConnectionUrlCopyConfig): string | null {
  if (config.db_type !== "influxdb" && config.db_type !== "influxdb3") return null;
  // Same lookup as the driver and the connection form, so the copied URL
  // never advertises a prefix that the driver would not request.
  return externalBasePath(config.external_config);
}

function queryHasParam(params: string, keys: string[]): boolean {
  if (!params) return false;
  const wanted = new Set(keys.map((key) => key.toLowerCase()));
  return params
    .split(/[&;]/)
    .map((part) => part.split("=")[0]?.trim().toLowerCase())
    .some((key) => !!key && wanted.has(key));
}

function joinNonEmpty(separator: string, parts: (string | false | undefined | null)[]): string {
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join(separator);
}

/** Brackets bare IPv6 literals; passes multi-host lists and full URLs through. */
function formatHostForUrl(host: string): string {
  if (host.includes("://") || host.includes(",") || host.startsWith("[")) return host;
  return host.includes(":") ? `[${host}]` : host;
}

function shouldAppendPort(config: ConnectionUrlCopyConfig): boolean {
  const host = config.host?.trim() ?? "";
  return Number(config.port) > 0 && !host.includes(",") && !host.includes("://");
}

/**
 * RFC 3986 component encoding for credentials. `encodeURIComponent` leaves
 * `!'()*` unescaped, so encode those too; only unreserved characters remain
 * literal and every encoded credential can be decoded back byte-for-byte.
 *
 * `=` is also kept literal: userinfo and query values split on their first
 * separator, so an embedded `=` cannot change how the string is read, while
 * escaping it made copied passwords differ from the stored one for clients
 * that never percent-decode (#12304).
 */
function encodeCredential(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%3D/g, "=");
}

function encodeOceanBaseUrlCredential(value: string): string {
  return encodeCredential(value).replace(/%(21|24|28|29|2A|2C)/g, decodeURIComponent);
}

/** Tenant separators stay readable in OceanBase URL previews and copies. */
export function encodeOceanBaseUrlUsername(value: string): string {
  return encodeOceanBaseUrlCredential(value).replace(/%40/g, "@");
}

/**
 * Characters an Oracle `oracle://` credential keeps verbatim: the RFC 3986
 * unreserved and sub-delim sets, plus `^`.
 *
 * Oracle has no URL client, so this string is a DBX interchange format and
 * Oracle never percent-decodes credentials (the same reason the Oracle JDBC
 * item below keeps them literal, issue #11612). Emitting `%5E` for `^` made
 * users read a password that differs from the one they typed (issue #10057
 * follow-up), while `%`, the userinfo/path delimiters and whitespace must stay
 * escaped for the copy to import as the same credential.
 */
const ORACLE_URL_CREDENTIAL_LITERAL_CHARACTERS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!$&'()*+,;=^");

function encodeOracleUrlCredential(value: string): string {
  return Array.from(value, (character) => (ORACLE_URL_CREDENTIAL_LITERAL_CHARACTERS.has(character) ? character : encodeURIComponent(character))).join("");
}

function buildUserInfo(config: ConnectionUrlCopyConfig, includePassword: boolean, encode: (value: string) => string = encodeCredential, encodeUser: (value: string) => string = encode): string {
  const user = effectiveUsername(config);
  const password = config.password ?? "";
  if (includePassword) {
    if (user && password) return `${encodeUser(user)}:${encode(password)}@`;
    if (user) return `${encodeUser(user)}@`;
    if (password) return `:${encode(password)}@`;
    return "";
  }
  return user ? `${encodeUser(user)}@` : "";
}

function standardUrlScheme(config: ConnectionUrlCopyConfig): string | null {
  const profile = normalizedDriverProfile(config);
  switch (config.db_type) {
    case "mysql":
      if (profile === "oceanbase") return "oceanbase";
      if (profile === "mariadb") return "mariadb";
      return "mysql";
    case "redis":
      return config.ssl ? "rediss" : "redis";
    case "gaussdb":
      return profile === GAUSSDB_M_JDBC_DRIVER_PROFILE ? "jdbc:gaussdb" : "postgresql";
    case "iris":
      return profile === "cache" ? "cache" : "iris";
    case "tdengine":
      return config.ssl ? "taoswss" : "taosws";
    default: {
      if (HTTP_URL_DB_TYPES.has(config.db_type)) return config.db_type === "dynamodb" ? "https" : config.ssl ? "https" : "http";
      return STANDARD_URL_SCHEMES[config.db_type] ?? null;
    }
  }
}

function standardUrlQuery(config: ConnectionUrlCopyConfig, scheme: string): string {
  const raw = (config.url_params ?? "").trim().replace(/^[?&]+/, "");
  const extras: string[] = [];
  if (config.ssl) {
    if ((scheme === "postgresql" || scheme === "kingbase8" || scheme === "jdbc:gaussdb") && !queryHasParam(raw, ["sslmode", "ssl"])) {
      extras.push("sslmode=require");
    } else if (scheme === "mysql" && !queryHasParam(raw, ["ssl-mode", "sslmode", "require_ssl", "usessl"])) {
      extras.push("ssl-mode=REQUIRED");
    } else if (scheme === "mongodb" && !queryHasParam(raw, ["tls", "ssl"])) {
      extras.push("tls=true");
    } else if (scheme === "clickhouse" && !queryHasParam(raw, ["secure", "ssl"])) {
      extras.push("secure=1");
    } else if (scheme === "cassandra" && !queryHasParam(raw, ["ssl"])) {
      extras.push("ssl=true");
    } else if (scheme === "taoswss" && !queryHasParam(raw, ["ssl", "usessl"])) {
      extras.push("useSSL=true");
    }
  }
  return joinNonEmpty("&", [raw, ...extras]);
}

function buildStandardUrl(config: ConnectionUrlCopyConfig, options: ConnectionUrlCopyOptions & { includePassword: boolean }): string | null {
  const explicit = explicitConnectionString(config);
  const scheme = standardUrlScheme(config);
  if (explicit && (!scheme || looksLikeConnectionString(explicit))) {
    return options.includePassword ? explicit : redactConnectionStringSecrets(explicit);
  }
  if (config.db_type === "oracle" && (config.oracle_connection_type === "descriptor_service_name" || config.oracle_connection_type === "descriptor_sid" || config.oracle_connection_type === "legacy_service_name")) return null;
  if (!scheme) return null;
  const host = config.host?.trim() ?? "";
  if (!host) return null;

  const database = effectiveDatabase(config, options);
  const encode = scheme === "oceanbase" ? encodeOceanBaseUrlCredential : config.db_type === "oracle" ? encodeOracleUrlCredential : encodeCredential;
  const usesApiKey = config.db_type === "elasticsearch" && elasticsearchAuthTypeFromConfig(config.external_config) === "apiKey";
  const userInfo = usesApiKey ? "" : buildUserInfo(config, options.includePassword, encode, scheme === "oceanbase" ? encodeOceanBaseUrlUsername : encode);
  const hostPart = formatHostForUrl(host);
  const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
  const influxPath = influxBasePath(config);
  const path = influxPath !== null ? influxPath : database ? `/${encodeURIComponent(database)}` : "";
  const query = standardUrlQuery(config, scheme);
  return `${scheme}://${userInfo}${hostPart}${portPart}${path}${query ? `?${query}` : ""}`;
}

function jdbcPrefixFor(config: ConnectionUrlCopyConfig): string | null {
  const profile = normalizedDriverProfile(config);
  switch (config.db_type) {
    case "mysql":
      if (profile === "oceanbase") return "jdbc:oceanbase";
      if (profile === "mariadb") return "jdbc:mariadb";
      return "jdbc:mysql";
    case "gaussdb":
      return profile === GAUSSDB_M_JDBC_DRIVER_PROFILE ? "jdbc:gaussdb" : "jdbc:postgresql";
    case "iris":
      return profile === "cache" ? "jdbc:Cache" : "jdbc:IRIS";
    case "gbase8s":
      return "jdbc:gbasedbt-sqli";
    case "gbase":
      return null;
    case "tdengine":
      return Number(config.port) === 6030 ? "jdbc:TAOS" : "jdbc:TAOS-RS";
    default:
      return JDBC_URL_PREFIXES[config.db_type] ?? null;
  }
}

function jdbcCredentialParams(config: ConnectionUrlCopyConfig, withCredentials: boolean, encode: (value: string) => string = encodeURIComponent): string[] {
  if (!withCredentials) return [];
  const params: string[] = [];
  const user = effectiveUsername(config);
  if (user) params.push(`user=${encode(user)}`);
  if (config.password) params.push(`password=${encode(config.password)}`);
  return params;
}

/**
 * Oracle Easy Connect Plus properties are not URI query parameters. The
 * Oracle driver keeps percent escapes literal, so `^` must stay `^` rather
 * than becoming `%5E`. Values containing property delimiters cannot be
 * represented safely in the generated URL and are rejected by the caller.
 */
function oracleJdbcCredentialValue(value: string): string {
  return value;
}

function oracleJdbcCredentialCanBeEmbedded(value: string): boolean {
  return !/[&=@\s\\"]/.test(value);
}

/**
 * Dialects whose JDBC URL is not `prefix://host:port/db?query`.
 * Returns `undefined` when the type is not a special dialect, `null` when the
 * dialect is special but cannot be built from this config.
 */
/**
 * Oracle Easy Connect Plus property values are not URI-decoded by the driver,
 * so percent-encoding credentials produces a URL that silently changes the
 * password. Only values that can be embedded verbatim without breaking the
 * `?key=value&key=value` grammar are safe to offer as a with-credentials URL.
 */
const ORACLE_SAFE_PROPERTY_VALUE = /^[A-Za-z0-9^%#_\-+!*'()]+$/;

function isOracleSafePropertyValue(value: string): boolean {
  return ORACLE_SAFE_PROPERTY_VALUE.test(value);
}

export function hasSapHanaDatabaseName(urlParams?: string): boolean {
  // 与 Agent 保持一致，显式的 databaseName（包括空值）优先于数据库字段。
  return /(?:^|[&;])databaseName=/i.test((urlParams ?? "").trim().replace(/^\?+/, ""));
}

function buildSpecialJdbcUrl(config: ConnectionUrlCopyConfig, database: string, withCredentials: boolean): string | null | undefined {
  const host = config.host?.trim() ?? "";
  const rawParams = (config.url_params ?? "").trim();
  const propertyStyle = config.db_type === "sqlserver" || config.db_type === "teradata" ? config.db_type : null;
  if (config.db_type === "oracle" && withCredentials && [effectiveUsername(config), config.password ?? ""].some((value) => value && !oracleJdbcCredentialCanBeEmbedded(value))) return null;
  const credentials = jdbcCredentialParams(config, withCredentials, propertyStyle ? (value) => quoteJdbcProperty(value, propertyStyle) : config.db_type === "oracle" ? oracleJdbcCredentialValue : encodeURIComponent);

  switch (config.db_type) {
    case "db2": {
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      const raw = rawParams.replace(/^[?:&;]+/, "").replace(/;+$/, "");
      const literalCredentials = credentials.map((part) => decodeURIComponent(part));
      if (literalCredentials.some((part) => /[;\r\n]/.test(part))) return null;
      const props = joinNonEmpty(";", [raw, ...literalCredentials]);
      return `jdbc:db2://${formatHostForUrl(host)}${portPart}/${encodeURIComponent(database)}${props ? `:${props};` : ""}`;
    }
    case "sqlserver": {
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      const params = normalizeJdbcProperties(rawParams, "sqlserver");
      if (!params) return null;
      const props = joinNonEmpty(";", [
        database && `databaseName=${quoteJdbcProperty(database, "sqlserver")}`,
        ...credentials,
        ...params.map(({ key, value }) => `${key}=${quoteJdbcProperty(value, "sqlserver")}`),
        config.ssl && !params.some(({ key }) => key.toLowerCase() === "encrypt") && "encrypt=true",
      ]);
      return `jdbc:sqlserver://${formatHostForUrl(host)}${portPart}${props ? `;${props}` : ""}`;
    }
    case "oracle": {
      const connectionType = config.oracle_connection_type ?? "service_name";
      if (connectionType === "tns") {
        const explicit = explicitConnectionString(config);
        return explicit ? explicit : null;
      }
      const prefix = normalizedDriverProfile(config) === "oci" ? "jdbc:oracle:oci8:@" : "jdbc:oracle:thin:@";
      if (connectionType === "descriptor_service_name" || connectionType === "descriptor_sid") {
        if (withCredentials) return null;
        const key = connectionType === "descriptor_sid" ? "SID" : "SERVICE_NAME";
        return `${prefix}(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${host})(PORT=${config.port}))(CONNECT_DATA=(${key}=${database})))`;
      }
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      // Oracle Easy Connect Plus does not URI-decode credentials. Offer the
      // with-credentials item only when the stored values can be embedded
      // verbatim; otherwise the copied URL would silently change the password.
      let oracleCredentials: string[] = [];
      if (withCredentials) {
        const user = effectiveUsername(config);
        const password = config.password ?? "";
        if (user && !isOracleSafePropertyValue(user)) return null;
        if (password && !isOracleSafePropertyValue(password)) return null;
        oracleCredentials = jdbcCredentialParams(config, true, (value) => value);
      }
      const query = joinNonEmpty("&", [...oracleCredentials, rawParams.replace(/^[?&]+/, "")]);
      const endpoint = `${formatHostForUrl(host)}${portPart}`;
      if (connectionType === "sid") {
        return `${prefix}${endpoint}:${database}${query ? `?${query}` : ""}`;
      }
      const slashes = connectionType === "legacy_service_name" ? "" : "//";
      return `${prefix}${slashes}${endpoint}/${database}${query ? `?${query}` : ""}`;
    }
    case "saphana": {
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      const raw = rawParams.replace(/^\?+/, "");
      // Agent 用 NON_ALPHANUMERIC 编码字段值，用户已有的参数则保持原样。
      const tenant = database && !hasSapHanaDatabaseName(raw) ? encodeURIComponent(database).replace(/[!~*'()._-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`) : "";
      const query = joinNonEmpty("&", [tenant && `databaseName=${tenant}`, ...credentials, raw]);
      return `jdbc:sap://${formatHostForUrl(host)}${portPart}${query ? `/?${query}` : ""}`;
    }
    case "teradata": {
      const params = normalizeJdbcProperties(rawParams, "teradata");
      if (!params) return null;
      // Teradata 20.00.00.56 unescapes before stripping boundary quotes.
      // Do not offer generated URLs that silently change a property value.
      const values = [database, ...params.map(({ value }) => value), ...(withCredentials ? [effectiveUsername(config), config.password ?? ""] : [])];
      if (values.some((value) => value.startsWith("'") || value.endsWith("'"))) return null;
      const props = joinNonEmpty(",", [Number(config.port) > 0 && `DBS_PORT=${config.port}`, database && `DATABASE=${quoteJdbcProperty(database, "teradata")}`, ...credentials, ...params.map(({ key, value }) => `${key}=${quoteJdbcProperty(value, "teradata")}`)]);
      return `jdbc:teradata://${formatHostForUrl(host)}${props ? `/${props}` : ""}`;
    }
    case "exasol": {
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      const props = joinNonEmpty(";", [database && `schema=${database}`, ...credentials, rawParams.replace(/^[?&]+/, "").replace(/&/g, ";")]);
      return `jdbc:exa:${formatHostForUrl(host)}${portPart}${props ? `;${props}` : ""}`;
    }
    case "snowflake": {
      if (!host) return null;
      const query = joinNonEmpty("&", [database && `db=${database}`, ...credentials, rawParams.replace(/^[?&]+/, "")]);
      return `jdbc:snowflake://${formatHostForUrl(host)}/${query ? `?${query}` : ""}`;
    }
    case "transwarp": {
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      const props = rawParams.replace(/^[?&;]+/, "").replace(/&/g, ";");
      const ssl = config.ssl && !queryHasParam(props, ["ssl"]) ? ";ssl=true" : "";
      return `jdbc:inceptor2://${formatHostForUrl(host)}${portPart}/${database || "default"}${props ? `;${props}` : ""}${ssl}`;
    }
    case "informix":
    case "gbase8s":
    case "gbase": {
      const prefix = config.db_type === "informix" ? "jdbc:informix-sqli" : jdbcPrefixFor(config);
      if (!prefix) return config.db_type === "gbase" ? null : undefined;
      const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
      // Informix-style URLs append properties after a second colon: /db:INFORMIXSERVER=x;user=y
      const props = joinNonEmpty(";", [rawParams.replace(/^[?:&]+/, ""), ...credentials.map((param) => decodeURIComponent(param))]);
      return `${prefix}://${formatHostForUrl(host)}${portPart}/${database}${props ? `:${props}` : ""}`;
    }
    default:
      return undefined;
  }
}

function jdbcQuery(config: ConnectionUrlCopyConfig, prefix: string, withCredentials: boolean): string {
  const raw = (config.url_params ?? "").trim().replace(/^[?&]+/, "");
  // OceanBase uses literal property values; other verified query-style drivers use percent encoding.
  const encode = prefix === "jdbc:oceanbase" ? (value: string) => value : MYSQL_QUERY_JDBC_PREFIXES.has(prefix) || prefix === "jdbc:postgresql" ? encodeCredential : encodeURIComponent;
  const parts = [...jdbcCredentialParams(config, withCredentials, encode)];
  if (raw) parts.push(raw);
  if (config.ssl) {
    if (PG_JDBC_PREFIXES.has(prefix) && !queryHasParam(raw, ["ssl", "sslmode"])) {
      parts.push("ssl=true");
    } else if (MYSQL_QUERY_JDBC_PREFIXES.has(prefix) && !queryHasParam(raw, ["usessl", "sslmode", "requiressl"])) {
      parts.push("sslMode=REQUIRED");
    } else if (prefix === "jdbc:clickhouse" && !queryHasParam(raw, ["ssl", "sslmode", "secure"])) {
      parts.push("ssl=true");
    } else if ((prefix === "jdbc:TAOS-WS" || prefix === "jdbc:TAOS-RS") && !queryHasParam(raw, ["ssl", "usessl"])) {
      parts.push("useSSL=true");
    }
  }
  return joinNonEmpty("&", parts);
}

function buildJdbcUrl(config: ConnectionUrlCopyConfig, options: ConnectionUrlCopyOptions & { withCredentials: boolean }): string | null {
  const explicit = explicitConnectionString(config);
  if (explicit && /^jdbc:/i.test(explicit)) return options.withCredentials ? explicit : redactConnectionStringSecrets(explicit);
  const host = config.host?.trim() ?? "";
  if (!host) return null;

  const database = effectiveDatabase(config, options);
  const special = buildSpecialJdbcUrl(config, database, options.withCredentials);
  if (special !== undefined) return special;

  const prefix = jdbcPrefixFor(config);
  if (!prefix) return null;
  // The driver uses literal properties; these characters cannot also round-trip through the URL importer.
  if (prefix === "jdbc:oceanbase" && options.withCredentials && [effectiveUsername(config), config.password ?? ""].some((value) => /[&;'"#%\s]/.test(value))) return null;
  const portPart = shouldAppendPort(config) ? `:${config.port}` : "";
  const path = database ? `/${encodeURIComponent(database)}` : "";
  const query = jdbcQuery(config, prefix, options.withCredentials);
  return `${prefix}://${formatHostForUrl(host)}${portPart}${path}${query ? `?${query}` : ""}`;
}

function buildHostPort(config: ConnectionUrlCopyConfig): string | null {
  const host = config.host?.trim() ?? "";
  if (!host) return null;
  if (host.includes(",") || host.includes("://")) return host;
  const hostPart = formatHostForUrl(host);
  return Number(config.port) > 0 ? `${hostPart}:${config.port}` : hostPart;
}

function quoteDsnValue(value: string): string {
  if (!/[\s'\\]/.test(value)) return value;
  return `'${value.replace(/(['\\])/g, "\\$1")}'`;
}

function isPostgresWireFamily(config: ConnectionUrlCopyConfig): boolean {
  if (!POSTGRES_WIRE_DB_TYPES.has(config.db_type)) return false;
  if (config.db_type === "gaussdb" && normalizedDriverProfile(config) === GAUSSDB_M_JDBC_DRIVER_PROFILE) return false;
  const explicit = explicitConnectionString(config);
  return !(explicit && /^jdbc:/i.test(explicit));
}

/** libpq-style `host=... port=... user=... [password=...] dbname=...` DSN. */
function buildKeyvalueDsn(config: ConnectionUrlCopyConfig, options: ConnectionUrlCopyOptions & { includePassword: boolean }): string | null {
  const host = config.host?.trim() ?? "";
  if (!host) return null;
  const parts = [`host=${quoteDsnValue(host)}`];
  if (shouldAppendPort(config)) parts.push(`port=${config.port}`);
  const user = effectiveUsername(config);
  if (user) parts.push(`user=${quoteDsnValue(user)}`);
  if (options.includePassword && config.password) parts.push(`password=${quoteDsnValue(config.password)}`);
  const database = effectiveDatabase(config, options);
  if (database) parts.push(`dbname=${quoteDsnValue(database)}`);
  const raw = (config.url_params ?? "").trim().replace(/^[?&]+/, "");
  for (const param of raw.split("&")) {
    const [key, ...rest] = param.split("=");
    if (!key.trim()) continue;
    // Raw URL parameters can carry a password even when config.password is empty.
    const value = !options.includePassword && isSecretConnectionProperty(key) ? "***" : decodeURIComponent(rest.join("="));
    parts.push(`${key.trim()}=${quoteDsnValue(value)}`);
  }
  if (config.ssl && !queryHasParam(raw, ["sslmode"])) parts.push("sslmode=require");
  return parts.join(" ");
}

function buildPsqlCommand(config: ConnectionUrlCopyConfig, options: ConnectionUrlCopyOptions): string | null {
  const host = config.host?.trim() ?? "";
  if (!host) return null;
  const args = ["psql", "-h", host];
  if (shouldAppendPort(config)) args.push("-p", String(config.port));
  const user = effectiveUsername(config);
  if (user) args.push("-U", user);
  const database = effectiveDatabase(config, options);
  if (database) args.push("-d", database);
  return args.join(" ");
}

/**
 * Lists the copy formats available for a connection, deduplicating entries
 * that would produce identical text (e.g. no stored password, or an explicit
 * connection string that already is the JDBC URL). Password-inclusive formats
 * are only offered when a secret is actually available, so the plain items
 * are always safe to paste.
 */
export function connectionUrlCopyFormats(config: ConnectionUrlCopyConfig | undefined): ConnectionUrlCopyFormat[] {
  if (!connectionSupportsUrlCopy(config)) return [];
  const candidate = config as ConnectionUrlCopyConfig;
  const formats: ConnectionUrlCopyFormat[] = [];
  const url = redactCopy(buildStandardUrl(candidate, { includePassword: false }));
  const urlWithPassword = buildStandardUrl(candidate, { includePassword: true });
  const jdbcUrl = redactCopy(buildJdbcUrl(candidate, { withCredentials: false }));
  const jdbcUrlWithCredentials = buildJdbcUrl(candidate, { withCredentials: true });
  // Judge the same strings offered by the menu; a secret may live only in URL parameters.
  const hasSecret = !!candidate.password || [urlWithPassword, jdbcUrlWithCredentials].some((value) => value !== null && redactCopy(value) !== value);
  if (url) formats.push("url");
  if (urlWithPassword && hasSecret && urlWithPassword !== url) formats.push("urlWithPassword");
  if (jdbcUrl && jdbcUrl !== url) formats.push("jdbcUrl");
  // Without a secret the "with credentials" URL would only add `user=` (or
  // nothing), which is misleading next to its label — hide it in that case.
  if (jdbcUrlWithCredentials && hasSecret && jdbcUrlWithCredentials !== jdbcUrl && jdbcUrlWithCredentials !== urlWithPassword && jdbcUrlWithCredentials !== url) formats.push("jdbcUrlWithCredentials");
  if (buildHostPort(candidate)) formats.push("hostPort");
  if (isPostgresWireFamily(candidate)) {
    const dsn = buildKeyvalueDsn(candidate, { includePassword: false });
    const dsnWithPassword = buildKeyvalueDsn(candidate, { includePassword: true });
    if (dsn) formats.push("dsn");
    if (dsnWithPassword && hasSecret && dsnWithPassword !== dsn) formats.push("dsnWithPassword");
    if (buildPsqlCommand(candidate, {})) formats.push("psqlCommand");
  }
  // The URL variants must percent-encode credentials to keep the URL parseable
  // (`@` in a password becomes `%40`), so clients that never percent-decode —
  // or simply pasting into another app's password field — need this verbatim
  // escape hatch (issue #13388). Skipped for Elasticsearch API-key connections,
  // where the stored secret is not a password.
  const usesApiKey = candidate.db_type === "elasticsearch" && elasticsearchAuthTypeFromConfig(candidate.external_config) === "apiKey";
  if (candidate.password && !usesApiKey) formats.push("password");
  return formats;
}

export function buildConnectionUrlCopy(config: ConnectionUrlCopyConfig | undefined, format: ConnectionUrlCopyFormat, options?: ConnectionUrlCopyOptions): string | null {
  if (!connectionSupportsUrlCopy(config)) return null;
  const candidate = config as ConnectionUrlCopyConfig;
  switch (format) {
    case "url":
      return redactCopy(buildStandardUrl(candidate, { ...options, includePassword: false }));
    case "urlWithPassword":
      return buildStandardUrl(candidate, { ...options, includePassword: true });
    case "jdbcUrl":
      return redactCopy(buildJdbcUrl(candidate, { ...options, withCredentials: false }));
    case "jdbcUrlWithCredentials":
      return buildJdbcUrl(candidate, { ...options, withCredentials: true });
    case "hostPort":
      return buildHostPort(candidate);
    case "dsn":
      return isPostgresWireFamily(candidate) ? buildKeyvalueDsn(candidate, { ...options, includePassword: false }) : null;
    case "dsnWithPassword":
      return isPostgresWireFamily(candidate) ? buildKeyvalueDsn(candidate, { ...options, includePassword: true }) : null;
    case "psqlCommand":
      return isPostgresWireFamily(candidate) ? buildPsqlCommand(candidate, options ?? {}) : null;
    case "password":
      return candidate.password || null;
    default:
      return null;
  }
}

function redactCopy(value: string | null): string | null {
  return value === null ? null : redactConnectionStringSecrets(value);
}

import jdbcDialectRules from "../../../../../crates/dbx-sql-core/assets/jdbc-dialect-rules.json";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { isSchemaAware, spannerObjectTreeSchema, usesDatabaseObjectTreeMode, usesTreeSchemaMode } from "@/lib/database/databaseFeatureSupport";
import type { CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { isSavedCredential } from "@/lib/security/passwordViewer";

export type JdbcDialectConnection = Partial<Pick<ConnectionConfig, "db_type" | "host" | "driver_profile" | "driver_label" | "connection_string" | "jdbc_dialect" | "url_params" | "jdbc_driver_class" | "jdbc_driver_paths" | "database_info" | "external_config" | "username">>;

export type GaussdbIdentifierQuoteStyle = "auto" | "double" | "backtick";
export type GaussdbConnectionMode = "native" | "m-jdbc" | "dws";
export type GaussdbTargetServerType = "master" | "slave" | "any";
export type GaussdbCountQueryDop = 1 | 2 | 4 | 8 | 16;

const GAUSSDB_IDENTIFIER_QUOTE_STYLE_KEY = "gaussdbIdentifierQuoteStyle";
export const GAUSSDB_DWS_PRODUCT_PROFILE_KEY = "gaussdbProductProfile";
const GAUSSDB_TARGET_SERVER_TYPE_KEY = "gaussdbTargetServerType";
const GAUSSDB_COUNT_QUERY_DOP_KEY = "gaussdbCountQueryDop";
export const GAUSSDB_M_JDBC_DRIVER_PROFILE = "gaussdb-m";
export const GAUSSDB_M_JDBC_DRIVER_CLASS = "com.huawei.gaussdb.jdbc.Driver";
export const GAUSSDB_DWS_PRODUCT_PROFILE = "huawei-dws";

const DATABASE_AS_EXECUTION_SCHEMA_TYPES = new Set<DatabaseType>(["hive", "kyuubi", "impala", "argo", "transwarp", "spark"]);
const CONNECTION_ROOT_SCHEMA_TYPES = new Set<DatabaseType>(["oracle", "dameng", "oceanbase-oracle"]);

// First match wins across all driver metadata, including the URL. The
// SQL file guard compiles the same rules. Keep patterns valid in JS and Rust.
// Phoenix intentionally stays generic, and GBase 8a excludes gbasedbt and gbase8s.
const JDBC_DIALECT_MATCHERS = jdbcDialectRules.map(({ type, pattern }) => ({
  type: type as DatabaseType,
  pattern: new RegExp(pattern, "i"),
}));

// ASE uses Transact-SQL, but treating it as SQL Server globally would also
// enable SQL Server metadata, pagination, and identifier rules. Keep this
// narrower matcher exclusively for editor syntax parsing.
const JDBC_ASE_PROFILE_PATTERNS = [/(?:^|[\s_-])ase(?:$|[\s_-])/i, /\bsap[\s_-]+ase\b/i, /\badaptive server enterprise\b/i];

export function inferJdbcDialect(connection?: JdbcDialectConnection): DatabaseType | undefined {
  if (!connection || connection.db_type !== "jdbc") return undefined;
  if (isGbase8sProfile(connection.driver_profile)) return undefined;
  const connectionString = connection.connection_string?.trim() ?? "";
  const savedUrl = isSavedCredential(connectionString);
  if (savedUrl) {
    if (connection.jdbc_dialect === "oceanbase-oracle") return "oceanbase-oracle";
    if (connection.jdbc_dialect === "oracle") return "oracle";
    if (connection.jdbc_dialect === "redshift") return "redshift";
  }
  if (/^jdbc:oceanbase:oracle:\/\//i.test(connectionString)) return "oceanbase-oracle";
  if (/^jdbc:oracle:/i.test(connectionString)) return "oracle";
  if (/^jdbc:redshift:/i.test(connectionString)) return "redshift";
  if (isKyuubiTrinoConnection(connection)) return "trino";
  // Saved connections from older servers may only expose the driver or product metadata.
  if (!connectionString || savedUrl) {
    if (/^(?:Amazon\s+)?Redshift$/i.test(connection.database_info?.productName?.trim() ?? "")) return "redshift";
    if (/^com\.amazon\.redshift(?:\.jdbc(?:4[012])?)?\.Driver$/i.test(connection.jdbc_driver_class?.trim() ?? "")) return "redshift";
    if (!connection.jdbc_driver_class?.trim() && connection.jdbc_driver_paths?.some((path) => /(?:^|[\\/])redshift-?jdbc(?:4[012])?(?:-[\w.-]+)?\.jar$/i.test(path))) return "redshift";
  }
  const haystack = [connection.driver_profile, connection.driver_label, connection.connection_string, connection.jdbc_driver_class, ...(connection.jdbc_driver_paths ?? []), connection.database_info?.productName, connection.database_info?.serverComment, connection.database_info?.driverName]
    .filter(Boolean)
    .join("\n");
  if (!haystack) return undefined;
  return JDBC_DIALECT_MATCHERS.find((matcher) => matcher.pattern.test(haystack))?.type;
}

// A missing or redacted jTDS URL can point to SQL Server or Sybase. Both use T-SQL,
// but a syntax choice must not enable SQL Server metadata for Sybase.
function usesJtdsSyntax(connection: JdbcDialectConnection): boolean {
  if (connection.jdbc_driver_class?.trim().toLowerCase() !== "net.sourceforge.jtds.jdbc.driver" || isGbase8sProfile(connection.driver_profile)) return false;
  const url = connection.connection_string?.trim();
  if (url && !isSavedCredential(url)) return /^jdbc:jtds:sybase:/i.test(url);
  return !/^(?:dm\d*|dm6-custom)$/i.test(connection.driver_profile?.trim() ?? "");
}

export function jdbcDriverProfileUsesSchemaQualification(driverProfile?: string): boolean {
  return inferJdbcDialect({ db_type: "jdbc", driver_profile: driverProfile }) === "jdbc";
}

/**
 * Whether a JDBC-backed table view must let the driver skip `rowOffset` rows
 * instead of expecting SQL pagination.
 *
 * Generic JDBC (`DatabaseType::Jdbc` → `AgentMaxRows`) and Iris (`IrisTop`) are
 * the two dialects that cannot express a page offset in the generated SELECT:
 * generic JDBC emits no LIMIT/OFFSET at all and Iris only has `TOP`. Without the
 * driver-side offset the agent re-runs the same unbounded statement for every
 * page, so the grid keeps rendering page one (#9015).
 *
 * The Oracle, Dameng and Yashan driver families are excluded because the JDBC
 * agent passes `maxRows + 1` to `Statement.setMaxRows` for them, which caps the
 * result set *before* the skipped rows — those drivers paginate in SQL instead.
 */
const JDBC_STATEMENT_MAX_ROWS_URL_PREFIXES = ["jdbc:oracle:", "jdbc:dm:", "jdbc:yasdb:"];

export function jdbcConnectionUsesDriverRowOffset(connection: JdbcDialectConnection | undefined, effectiveDatabaseType: DatabaseType | undefined): boolean {
  if (connection?.db_type !== "jdbc") return false;
  if (effectiveDatabaseType !== "iris" && effectiveDatabaseType !== "jdbc") return false;
  const url = connection.connection_string?.trim().toLowerCase() ?? "";
  return !JDBC_STATEMENT_MAX_ROWS_URL_PREFIXES.some((prefix) => url.startsWith(prefix));
}

export function isMaxComputeJdbcConnection(connection?: JdbcDialectConnection): boolean {
  return connection?.db_type === "jdbc" && (connection.connection_string?.trim().toLowerCase().startsWith("jdbc:odps:") ?? false);
}

export function effectiveDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  if (!connection) return undefined;
  if (connection.db_type === "gbase8s") return "informix";
  if (connection.db_type === "gbase") return "mysql";
  // MySQL-protocol connections to Doris/StarRocks (db_type=mysql with a
  // starrocks/doris driver_profile) must use the Doris/StarRocks SQL dialect so
  // that multi-catalog 3-part names (`catalog.database.table`) are emitted.
  // mysql and starrocks share the backtick-quoting + LIMIT dialect, so this
  // only widens the catalog-aware SQL generation path without other side effects.
  if (connection.db_type === "mysql") {
    const profile = connection.driver_profile?.toLowerCase();
    if (profile === "starrocks") return "starrocks";
    if (profile === "doris" || profile === "selectdb") return "doris";
  }
  if (connection.db_type !== "jdbc") return connection.db_type;
  return inferJdbcDialect(connection) ?? "jdbc";
}

// SQL splitting can use driver evidence without changing metadata or pagination capabilities.
// A database named "dameng" is not a driver. Only the subprotocol identifies a driver in a URL.
export function jdbcStatementRangeDialect(connection?: JdbcDialectConnection): DatabaseType | undefined {
  if (connection?.db_type !== "jdbc") return;
  const type = effectiveDatabaseTypeForConnection(connection);
  const url = connection.connection_string?.trim() ?? "";
  const hidden = !url || isSavedCredential(url);
  if (type === "jdbc" && hidden && /^(?:dm\d*|dm6-custom)$/i.test(connection.driver_profile?.trim() ?? "")) return "dameng";
  if (type !== "dameng") return;
  if (hidden) return type;
  const subprotocol = /^jdbc:[^:]+:/i.exec(url)?.[0] ?? "";
  return inferJdbcDialect({ ...connection, connection_string: subprotocol }) ?? "jdbc";
}

/**
 * Database type the data-transfer pipeline treats a connection as. Doris-family
 * engines (Doris/SelectDB/StarRocks) are saved as `db_type=mysql` with a
 * doris/starrocks `driver_profile`, and the transfer backend routes them through
 * the MySQL object family (catalog routing is driver_profile-aware); the
 * standalone `doris`/`starrocks` manifest entries are not transfer-capable.
 * Resolve those connections back to their raw db_type so they stay selectable in
 * the transfer dialog and keep the MySQL object kinds — the effective type alone
 * would drop them from the connection list and disable every non-table kind.
 */
export function transferDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  // GBase connections are mapped to the MySQL dialect for SQL generation, but
  // the GBase driver manifest explicitly disables data transfer. Keep that
  // capability restriction attached to the raw connection type instead of
  // exposing the mapped MySQL type to transfer callers.
  if (connection?.db_type === "gbase" || connection?.db_type === "gbase8s") return undefined;
  const effective = effectiveDatabaseTypeForConnection(connection);
  if (effective === "doris" || effective === "starrocks") return connection?.db_type;
  return effective;
}

export function connectionUsesConnectionRootSchemaMode(connection?: JdbcDialectConnection): boolean {
  const type = effectiveDatabaseTypeForConnection(connection);
  return !!type && CONNECTION_ROOT_SCHEMA_TYPES.has(type);
}

export function connectionShouldLoadIdentifierQuote(connection: JdbcDialectConnection | undefined): boolean {
  if (!connection) return false;
  if (connection.db_type === "gbase8s") return true;
  if (connection.db_type === "kingbase") return true;
  if (connection.db_type === "kyuubi") return true;
  // Cloud Spanner is dual-dialect: the agent reports a backtick for GoogleSQL and
  // a double quote for PostgreSQL-dialect databases. The backend counts Spanner
  // unconditionally in `uses_connection_identifier_quote`, so the UI must fetch
  // the reported quote or every locally built statement would use the GoogleSQL
  // default against a PostgreSQL-dialect database.
  if (connection.db_type === "spanner") return true;
  if (gaussdbIdentifierQuoteStyle(connection) !== "auto") return false;
  if (connection.db_type === "gaussdb") return true;
  // openGauss inherits the database compatibility mode for identifier quoting:
  // MySQL-compatible (B) databases only accept backticks, while A/PG modes use
  // double quotes. The backend probes `pg_database.datcompatibility`, so fetch
  // the reported quote instead of assuming the PostgreSQL default.
  if (connection.db_type === "opengauss") return true;
  if (connection.db_type !== "jdbc") return false;
  const dialect = inferJdbcDialect(connection);
  return dialect === "jdbc" || ["gaussdb", "opengauss", "postgres"].includes(dialect ?? "");
}

export function supportsGaussdbIdentifierQuoteStyle(connection: JdbcDialectConnection | undefined): boolean {
  return effectiveDatabaseTypeForConnection(connection) === "gaussdb";
}

export function gaussdbIdentifierQuoteStyle(connection: JdbcDialectConnection | undefined): GaussdbIdentifierQuoteStyle {
  const external = externalConfigRecord(connection?.external_config);
  const style = external[GAUSSDB_IDENTIFIER_QUOTE_STYLE_KEY];
  return style === "double" || style === "backtick" ? style : "auto";
}

export function gaussdbIdentifierQuoteOverride(connection: JdbcDialectConnection | undefined): string | undefined {
  const style = gaussdbIdentifierQuoteStyle(connection);
  if (style === "double") return '"';
  if (style === "backtick") return "`";
  return undefined;
}

export function gaussdbConnectionMode(connection: JdbcDialectConnection | undefined): GaussdbConnectionMode {
  if (connection?.db_type !== "gaussdb") return "native";
  const profile = connection.driver_profile?.toLowerCase();
  if (profile === GAUSSDB_M_JDBC_DRIVER_PROFILE) return "m-jdbc";
  if ((profile === undefined || profile === "gaussdb") && externalConfigRecord(connection.external_config)[GAUSSDB_DWS_PRODUCT_PROFILE_KEY] === GAUSSDB_DWS_PRODUCT_PROFILE) {
    return "dws";
  }
  return "native";
}

export function setGaussdbConnectionMode(connection: JdbcDialectConnection, mode: GaussdbConnectionMode) {
  if (connection.db_type !== "gaussdb") return;
  const external = externalConfigRecord(connection.external_config);
  if (mode === "dws") {
    external[GAUSSDB_DWS_PRODUCT_PROFILE_KEY] = GAUSSDB_DWS_PRODUCT_PROFILE;
  } else {
    delete external[GAUSSDB_DWS_PRODUCT_PROFILE_KEY];
  }
  connection.external_config = Object.keys(external).length > 0 ? external : undefined;
  connection.driver_profile = mode === "m-jdbc" ? GAUSSDB_M_JDBC_DRIVER_PROFILE : "gaussdb";
  connection.driver_label = "GaussDB";
  connection.jdbc_driver_class = mode === "m-jdbc" ? GAUSSDB_M_JDBC_DRIVER_CLASS : undefined;
  connection.connection_string = undefined;
}

export function setGaussdbIdentifierQuoteStyle(
  connection: Pick<ConnectionConfig, "db_type"> & Partial<Pick<ConnectionConfig, "driver_profile" | "driver_label" | "connection_string" | "jdbc_driver_class" | "jdbc_driver_paths" | "database_info" | "external_config">>,
  style: GaussdbIdentifierQuoteStyle,
) {
  const external = externalConfigRecord(connection.external_config);
  if (style === "auto") {
    delete external[GAUSSDB_IDENTIFIER_QUOTE_STYLE_KEY];
  } else {
    external[GAUSSDB_IDENTIFIER_QUOTE_STYLE_KEY] = style;
  }
  connection.external_config = Object.keys(external).length > 0 ? external : undefined;
}

export function gaussdbTargetServerType(connection: JdbcDialectConnection | undefined): GaussdbTargetServerType {
  const external = externalConfigRecord(connection?.external_config);
  return normalizeGaussdbTargetServerType(external[GAUSSDB_TARGET_SERVER_TYPE_KEY]) ?? gaussdbTargetServerTypeFromUrl(connection) ?? "any";
}

export function setGaussdbTargetServerType(connection: Pick<ConnectionConfig, "db_type"> & Partial<Pick<ConnectionConfig, "driver_profile" | "driver_label" | "connection_string" | "jdbc_driver_class" | "jdbc_driver_paths" | "database_info" | "external_config">>, value: GaussdbTargetServerType) {
  const external = externalConfigRecord(connection.external_config);
  external[GAUSSDB_TARGET_SERVER_TYPE_KEY] = value;
  connection.external_config = Object.keys(external).length > 0 ? external : undefined;
}

function normalizeGaussdbTargetServerType(value: unknown): GaussdbTargetServerType | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "master" || normalized === "slave" || normalized === "any" ? normalized : undefined;
}

function gaussdbTargetServerTypeFromUrl(connection: JdbcDialectConnection | undefined): GaussdbTargetServerType | undefined {
  const values = [connection?.url_params, connection?.connection_string?.split("?", 2)[1]?.split("#", 1)[0]];
  for (const value of values) {
    const params = new URLSearchParams((value || "").trim().replace(/^\?/, "").replace(/;/g, "&"));
    for (const [key, paramValue] of params) {
      if (key.toLowerCase() === "targetservertype") {
        return normalizeGaussdbTargetServerType(paramValue);
      }
    }
  }
  return undefined;
}

export function sqlSnippetDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  // ASE uses T-SQL snippets, but mapping it globally to SQL Server would also
  // enable incompatible SQL Server metadata and pagination behavior.
  if (isJdbcAseProfile(connection)) return "sqlserver";
  const kingbaseType = kingbaseSqlDatabaseType(connection);
  if (kingbaseType) return kingbaseType;
  return effectiveDatabaseTypeForConnection(connection);
}

/**
 * Identifier-folding dialect used when deciding whether "Quote identifiers in
 * generated SQL" off can leave a name bare (#17260). Kingbase compatibility
 * modes fold identifiers like their dialect (Oracle mode folds to uppercase;
 * a bare `T_USER` resolves, so quoting it is unnecessary), while the physical
 * connection type stays `kingbase` for metadata, transport and capabilities.
 */
export function quoteFoldingDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  return kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection);
}

export function sqlParameterDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  if (connection?.db_type === "jdbc" && isGbase8sProfile(connection.driver_profile)) return "informix";
  return kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection);
}

/** SQL syntax only: never use this mapping for transport, catalogs or capabilities. */
export function kingbaseSqlDatabaseType(connection?: JdbcDialectConnection): "mysql" | "postgres" | "oracle" | "sqlserver" | undefined {
  if (connection?.db_type !== "kingbase") return undefined;
  const mode = connection.database_info?.compatibilityMode?.trim().toLowerCase();
  switch (mode) {
    case "pg":
    case "postgres":
    case "postgresql":
      return "postgres";
    case "oracle":
    case "mysql":
    case "sqlserver":
      return mode;
    default:
      return undefined;
  }
}

export function tableStructureDatabaseTypeForConnection(connection?: JdbcDialectConnection): DatabaseType | undefined {
  if (!connection) return undefined;
  if (connection.db_type === "gbase") return "gbase";
  return effectiveDatabaseTypeForConnection(connection);
}

export function connectionUsesDatabaseObjectTreeMode(connection?: JdbcDialectConnection): boolean {
  if (!connection) return false;
  if (connection.db_type !== "jdbc") return usesDatabaseObjectTreeMode(effectiveDatabaseTypeForConnection(connection));
  if (connectionUsesConnectionRootSchemaMode(connection)) return false;
  const dialect = inferJdbcDialect(connection);
  if (!dialect) return true;
  if (dialect === "hive" || dialect === "trino") return false;
  // TDengine exposes databases as the top-level namespace, without schemas.
  if (dialect === "tdengine") return false;
  if (dialect === "databend") return true;
  return !usesTreeSchemaMode(dialect);
}

// Split before decoding so an escaped delimiter never becomes another
// setting. Like hive-go, keep the last assignment for each key.
function kyuubiEngineSetting(raw: string | undefined): string | undefined {
  if (!raw) return;
  const key = "kyuubi.engine.type";
  const params = (section = "", standardQuery = false) => {
    const values = new Map<string, string>();
    // net/url rejects query fields containing an unescaped semicolon.
    const query = standardQuery
      ? section
          .split("&")
          .filter((entry) => !entry.includes(";"))
          .join("&")
      : section.replace(/;/g, "&");
    for (const [name, value] of new URLSearchParams(query)) {
      const setting = standardQuery ? name : name.trim().replace(/^[?#]+/, "");
      values.set(setting.toLowerCase(), value.trim().toLowerCase());
    }
    return values;
  };

  // hive:// uses only standard query parameters. JDBC and DBX URL params
  // have separate session, ?HiveConf and #HiveVar sections.
  const [beforeVars, vars] = raw.trim().split(/#(.*)/s, 2);
  const [session, conf] = beforeVars.split(/\?(.*)/s, 2);
  const hiveUrl = /^hive:\/\//i.test(session);
  // JDBC session parameters begin after the database path, never in user info.
  const jdbcSession = /^jdbc:hive2:\/\//i.test(session) ? session.match(/^jdbc:hive2:\/\/[^/]*\/[^;]*;(.*)/i)?.[1] : session;
  const settings = hiveUrl ? params(conf, true) : params(jdbcSession);
  const scoped = hiveUrl ? undefined : (params(vars).get(key) ?? params(conf).get(key));
  return scoped ?? settings.get("hivevar:" + key) ?? settings.get("hiveconf:" + key) ?? settings.get(key);
}

function kyuubiJdbcEngine(section: string, hiveVar = false): string | undefined {
  // Kyuubi 1.12.0先解码再按分号分项。HiveConf取第一个等号，HiveVar的贪婪匹配取最后一个。
  let engine: string | undefined;
  for (const field of decodeURIComponent(section).split(";")) {
    const separator = hiveVar ? field.lastIndexOf("=") : field.indexOf("=");
    if (separator > 0 && field.slice(0, separator) === "kyuubi.engine.type") engine = field.slice(separator + 1).toLowerCase();
  }
  return engine;
}

function kyuubiJdbcUsesTrino(url: string, urlParams?: string): boolean {
  if (!/^jdbc:(?:hive2|kyuubi):\/\//.test(url)) return false;

  // 与DbxJdbcPlugin一致，附加参数插在片段之前，已有查询串时拼入的&仍属于驱动收到的字段。
  const [base, fragment = ""] = url.split(/(#.*)/s, 2);
  const params = urlParams?.trim().replace(/^[?&;:\s]+/, "");
  const separator = !base.includes("?") ? "?" : /[?&]$/.test(base) ? "" : "&";
  const finalUrl = params ? base + separator + params + fragment : url;
  const [beforeVars, vars = "", extra] = finalUrl.split("#");
  if (extra !== undefined) return false;
  const [, query = ""] = beforeVars.split(/\?(.*)/s, 2);

  try {
    // JDBC插件先移除登录字段。路径分号参数只供客户端使用，不作为引擎配置提交。
    const fields = query.split("&");
    const kept = fields.filter((field) => {
      const name = decodeURIComponent(field.split("=", 1)[0].replace(/\+/g, " ")).trim().toLowerCase();
      return name !== "user" && name !== "password";
    });
    const conf = kept.length === fields.length ? query : kept.filter(Boolean).join("&");
    // 两个命名空间会归一到同一个服务端配置项，值冲突时不能假定覆盖顺序。
    const engines = [kyuubiJdbcEngine(conf), kyuubiJdbcEngine(vars, true)].filter((value) => value !== undefined);
    return engines.length > 0 && engines.every((value) => value === "trino");
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

// Kyuubi is still a HiveServer2 transport. Only sessions explicitly selecting
// its Trino engine have a separate catalog and schema in the database tree.
export function isKyuubiTrinoConnection(connection?: JdbcDialectConnection): boolean {
  if (connection?.db_type === "jdbc") {
    // 自定义驱动也走HiveServer2协议。只在明确选择Trino时覆盖默认方言。
    return kyuubiJdbcUsesTrino(connection.connection_string?.trim() ?? "", connection.url_params);
  }
  if (connection?.db_type !== "kyuubi") return false;
  // hive-go ignores a stale JDBC URL for a structured host.
  const jdbcEngine = connection.host?.trim() ? undefined : kyuubiEngineSetting(connection.connection_string);
  const engine = kyuubiEngineSetting(connection.url_params) ?? jdbcEngine ?? connection.database_info?.compatibilityMode?.trim().toLowerCase();
  return engine === "trino";
}

export function connectionUsesTreeSchemaMode(connection?: JdbcDialectConnection): boolean {
  return isKyuubiTrinoConnection(connection) || (usesTreeSchemaMode(effectiveDatabaseTypeForConnection(connection)) && !connectionUsesDatabaseObjectTreeMode(connection));
}

export function connectionShouldDiscoverJdbcSchemas(connection?: JdbcDialectConnection): boolean {
  // GBase 8s exposes owner schemas only when the current database can use them
  // in DML; non-ANSI databases fall back to the flat table tree.
  if (connection?.db_type === "gbase8s") return true;
  return connection?.db_type === "jdbc" && !inferJdbcDialect(connection);
}

export function connectionUsesSchemaExecutionContext(connection?: JdbcDialectConnection): boolean {
  return connection?.db_type === "jdbc" && inferJdbcDialect(connection) === "databend";
}

/**
 * SQL Server 没有会话级 Schema 切换：后端会把 SQL 文本里未限定的表名改写成
 * `[schema].[table]`（#8951）。因此页签 Schema 一旦随执行下发就会改变 SQL 语义，
 * 只有用户显式选择的 Schema 才可以参与改写；连接默认 / 恢复 / 保存的 Schema
 * 仅用于浏览与补全。IRIS/Kingbase 复用同一改写机制，但本次只收紧 SQL Server。
 */
export function sqlServerQualifiesSqlWithTabSchema(connection?: JdbcDialectConnection): boolean {
  return effectiveDatabaseTypeForConnection(connection) === "sqlserver";
}

export function connectionQueryExecutionSchema(connection: JdbcDialectConnection | undefined, database: string | undefined, schema: string | undefined, dataMode: boolean): string | undefined {
  if (isKyuubiTrinoConnection(connection)) return schema || undefined;
  if (connectionUsesSchemaExecutionContext(connection)) return schema || database || undefined;
  if (dataMode || connectionUsesDatabaseObjectTreeMode(connection)) return undefined;
  if (schema) return schema;
  const type = effectiveDatabaseTypeForConnection(connection);
  // Hive and Spark display their SQL namespace in the database selector, but
  // their agents switch it with USE through the schema execution parameter.
  return type && DATABASE_AS_EXECUTION_SCHEMA_TYPES.has(type) ? database || undefined : undefined;
}

/**
 * Whether the database name is a wrong guess for an unknown schema. Engines that keep tables under a
 * dedicated schema level in the tree (PostgreSQL and relatives, SQL Server, DB2, Trino, generic JDBC)
 * address objects as database.schema.table, so the database name matches no schema there. Oracle,
 * Dameng and the Hive family are schema-aware without that level — their database *is* the schema —
 * and must keep the `schema || database` fallback.
 */
function databaseNameIsNotASchema(type: DatabaseType | undefined): boolean {
  return isSchemaAware(type) && usesTreeSchemaMode(type);
}

export function connectionObjectTreeQuerySchema(connection: JdbcDialectConnection | undefined, database: string, schema?: string): string {
  // Unknown JDBC drivers default to a flat tree, but can discover schemas.
  // Keep that explicit scope: an empty JDBC metadata schema is unrestricted.
  if (schema && connection?.db_type === "jdbc" && !inferJdbcDialect(connection)) return schema;
  if (connection?.db_type === "jdbc" && inferJdbcDialect(connection) === "databend") return schema || database;
  if (connectionUsesDatabaseObjectTreeMode(connection)) return "";
  const type = effectiveDatabaseTypeForConnection(connection);
  if (type === "informix") return schema || "";
  if (type === "spanner") return spannerObjectTreeSchema(schema);
  // A query tab that never picked a schema (toolbar "new query", a reopened .sql
  // file) would otherwise send the database name and match no objects at all, so
  // sidebar locate silently did nothing (issue #7648). The blank schema is the
  // established "resolve it on the backend" value used by the completion paths.
  if (!schema && (databaseNameIsNotASchema(type) || isKyuubiTrinoConnection(connection))) return "";
  return schema || database;
}

/**
 * Schema sent with object-list (listObjects) requests. Dameng's object SQL
 * filters on a fixed `WHERE o.OWNER = ?`, so a blank schema matches nothing and
 * the object tab renders empty when the schema could not be resolved (#8301).
 * Mirror the completion path (connectionStore.listCompletionColumns) and fall
 * back to the connection username — uppercased, the Oracle-family storage
 * convention for unquoted Dameng users. Other Oracle-family types keep the
 * blank schema so the backend resolves the current schema itself.
 */
export function objectListSchemaForConnection(connection: JdbcDialectConnection | undefined, schema?: string): string {
  if (schema) return schema;
  if (effectiveDatabaseTypeForConnection(connection) !== "dameng") return "";
  return connection?.username?.trim().toUpperCase() || "";
}

/**
 * Metadata schema for query paths that treat the database name as the schema when a
 * connection exposes no schema level (MySQL, HBase, and the other flat engines).
 * Cloud Spanner is the exception: its database is a resource path, so the blank
 * GoogleSQL schema has to be sent instead of the path. Kyuubi Trino also
 * keeps catalogs separate from schema names.
 */
export function connectionDatabaseMetadataSchema(connection: JdbcDialectConnection | undefined, database: string, schema?: string): string {
  if (schema) return schema;
  return effectiveDatabaseTypeForConnection(connection) === "spanner" || isKyuubiTrinoConnection(connection) ? "" : database;
}

export function metadataSchemaForConnection(connection: JdbcDialectConnection | undefined, database: string, schema?: string): string {
  const type = effectiveDatabaseTypeForConnection(connection);
  if (type === "sqlserver") return schema || "dbo";
  return connectionObjectTreeQuerySchema(connection, database, schema);
}

export function connectionObjectTreeNodeSchema(connection: JdbcDialectConnection | undefined, database: string, schema?: string): string | undefined {
  // Child nodes and cache identities must retain the metadata request's scope.
  if (schema && connection?.db_type === "jdbc" && !inferJdbcDialect(connection)) return schema;
  if (connection?.db_type === "jdbc" && inferJdbcDialect(connection) === "databend") return schema || database;
  if (connectionUsesDatabaseObjectTreeMode(connection)) return undefined;
  const type = effectiveDatabaseTypeForConnection(connection);
  if (type === "informix") return schema || undefined;
  if (type === "sqlite") return schema || database;
  if (type === "spanner") return spannerObjectTreeSchema(schema);
  if (!type) return schema;
  if (!schema && (databaseNameIsNotASchema(type) || isKyuubiTrinoConnection(connection))) return undefined;
  return isSchemaAware(type) ? schema || database : undefined;
}

/** GBase 8s reports the table owner as a schema, but does not accept it in table DML/DDL names. */
export function connectionTableSqlSchema(connection: JdbcDialectConnection | undefined, schema?: string): string | undefined {
  if (connection?.db_type === "gbase8s" || isGbase8sProfile(connection?.driver_profile)) return undefined;
  return schema;
}

/** Maps a database type to the corresponding CodeMirror SQL dialect name used by QueryEditor and DdlViewDialog. */
export function codeMirrorSqlDialect(dbType: DatabaseType | undefined): "mysql" | "postgres" | "sqlserver" {
  if (dbType === "postgres" || dbType === "gaussdb" || dbType === "kwdb" || dbType === "opengauss" || dbType === "kingbase") return "postgres";
  if (dbType === "sqlserver") return "sqlserver";
  return "mysql";
}

export function codeMirrorSqlDialectForConnection(connection?: JdbcDialectConnection): CodeMirrorSqlDialectName {
  if (isJdbcAseProfile(connection)) return "sqlserver";
  const kingbaseType = kingbaseSqlDatabaseType(connection);
  if (kingbaseType) return kingbaseType;
  const databaseType = effectiveDatabaseTypeForConnection(connection);
  if (databaseType === "jdbc" && connection && usesJtdsSyntax(connection) && !inferJdbcDialect(connection)) return "sqlserver";
  if (databaseType === "kingbase") return "postgres";
  if (databaseType === "clickhouse") return "clickhouse";
  return codeMirrorSqlDialect(databaseType);
}

export function gaussdbCountQueryDop(connection: JdbcDialectConnection | undefined): GaussdbCountQueryDop {
  const external = externalConfigRecord(connection?.external_config);
  const value = external[GAUSSDB_COUNT_QUERY_DOP_KEY];
  return value === 2 || value === 4 || value === 8 || value === 16 ? value : 1;
}

export function setGaussdbCountQueryDop(connection: Pick<ConnectionConfig, "db_type"> & Partial<Pick<ConnectionConfig, "external_config">>, value: GaussdbCountQueryDop) {
  const external = externalConfigRecord(connection.external_config);
  if (value === 1) {
    delete external[GAUSSDB_COUNT_QUERY_DOP_KEY];
  } else {
    external[GAUSSDB_COUNT_QUERY_DOP_KEY] = value;
  }
  connection.external_config = Object.keys(external).length > 0 ? external : undefined;
}

export function gaussdbCountQueryDopHint(connection: JdbcDialectConnection | undefined): string | undefined {
  const dop = gaussdbCountQueryDop(connection);
  return dop > 1 ? `/*+ set(query_dop ${dop}) */` : undefined;
}

function isJdbcAseProfile(connection?: JdbcDialectConnection): boolean {
  if (connection?.db_type !== "jdbc") return false;
  const explicitIdentity = [connection.driver_profile, connection.driver_label, connection.database_info?.productName].filter(Boolean).join("\n");
  return JDBC_ASE_PROFILE_PATTERNS.some((pattern) => pattern.test(explicitIdentity));
}

function isGbase8sProfile(driverProfile?: string): boolean {
  return driverProfile?.trim().toLowerCase() === "gbase8s";
}

function externalConfigRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

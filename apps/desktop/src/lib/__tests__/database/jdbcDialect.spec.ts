import jdbcDialectCases from "../../../../../../crates/dbx-sql-core/tests/jdbc-dialect-cases.json";
import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { databaseObjectTreeNodeSchema } from "@/lib/database/databaseFeatureSupport";
import { qualifiedTableName } from "@/lib/table/tableSelectSql";
import { shouldIncludeSyntheticRowId } from "@/lib/table/tableEditing";
import {
  GAUSSDB_DWS_PRODUCT_PROFILE,
  GAUSSDB_DWS_PRODUCT_PROFILE_KEY,
  GAUSSDB_M_JDBC_DRIVER_CLASS,
  connectionDatabaseMetadataSchema,
  connectionObjectTreeNodeSchema,
  connectionObjectTreeQuerySchema,
  connectionQueryExecutionSchema,
  connectionShouldDiscoverJdbcSchemas,
  connectionShouldLoadIdentifierQuote,
  connectionTableSqlSchema,
  connectionUsesConnectionRootSchemaMode,
  connectionUsesDatabaseObjectTreeMode,
  effectiveDatabaseTypeForConnection,
  gaussdbConnectionMode,
  gaussdbCountQueryDop,
  gaussdbCountQueryDopHint,
  gaussdbIdentifierQuoteOverride,
  gaussdbIdentifierQuoteStyle,
  gaussdbTargetServerType,
  inferJdbcDialect,
  jdbcConnectionUsesDriverRowOffset,
  metadataSchemaForConnection,
  objectListSchemaForConnection,
  setGaussdbConnectionMode,
  setGaussdbCountQueryDop,
  setGaussdbIdentifierQuoteStyle,
  setGaussdbTargetServerType,
  sqlServerQualifiesSqlWithTabSchema,
  supportsGaussdbIdentifierQuoteStyle,
  transferDatabaseTypeForConnection,
  codeMirrorSqlDialectForConnection,
  sqlSnippetDatabaseTypeForConnection,
  kingbaseSqlDatabaseType,
  quoteFoldingDatabaseTypeForConnection,
} from "@/lib/database/jdbcDialect";
import { supportsTransaction, supportsTransfer } from "@/lib/database/databaseFeatureSupport";
import { transferObjectKindsForDatabase } from "@/lib/database/transferObjectKinds";
import { sidebarObjectKindsForDatabase } from "@/lib/database/databaseObjectCapabilities";

describe("Kingbase compatibility mode routing", () => {
  it("does not infer a mode from a version, URL, or unknown mode (%s)", () => {
    for (const mode of [undefined, "", "future_mode"]) {
      const config = { db_type: "kingbase" as const, connection_string: "jdbc:kingbase8://example.test/demo", database_info: { compatibilityMode: mode, productVersion: "KingbaseES V009R001" } };
      expect(kingbaseSqlDatabaseType(config)).toBeUndefined();
      expect(codeMirrorSqlDialectForConnection(config)).toBe("postgres");
      expect(effectiveDatabaseTypeForConnection(config)).toBe("kingbase");
    }
  });

  it("ignores Kingbase mode metadata on a %s connection", () => {
    for (const db_type of ["postgres", "mysql", "oracle", "sqlserver", "jdbc"] as const) {
      expect(kingbaseSqlDatabaseType({ db_type, database_info: { compatibilityMode: "oracle" } })).toBeUndefined();
    }
  });

  it("resolves the identifier-folding dialect for Kingbase compatibility modes (#17260)", () => {
    for (const [mode, folding] of [
      ["pg", "postgres"],
      ["oracle", "oracle"],
      ["mysql", "mysql"],
      ["sqlserver", "sqlserver"],
    ] as const) {
      expect(quoteFoldingDatabaseTypeForConnection({ db_type: "kingbase", database_info: { compatibilityMode: mode } })).toBe(folding);
    }
    expect(quoteFoldingDatabaseTypeForConnection({ db_type: "kingbase" })).toBe("kingbase");
    expect(quoteFoldingDatabaseTypeForConnection({ db_type: "postgres" })).toBe("postgres");
    expect(quoteFoldingDatabaseTypeForConnection({ db_type: "oracle" })).toBe("oracle");
  });

  it("keeps the %s editor profile separate from the physical database", () => {
    for (const [mode, type, syntax] of [
      ["pg", "postgres", "postgres"],
      ["postgresql", "postgres", "postgres"],
      ["oracle", "oracle", "oracle"],
      ["mysql", "mysql", "mysql"],
      ["sqlserver", "sqlserver", "sqlserver"],
    ] as const) {
      const connection = { db_type: "kingbase" as const, database_info: { compatibilityMode: mode } };
      expect(sqlSnippetDatabaseTypeForConnection(connection)).toBe(type);
      expect(codeMirrorSqlDialectForConnection(connection)).toBe(syntax);
      expect(effectiveDatabaseTypeForConnection(connection)).toBe("kingbase");
    }
  });
});

describe("jdbc dialect inference", () => {
  it.each([
    { connection_string: "jdbc:redshift://example.invalid:5439/demo" },
    { connection_string: "jdbc:redshift://example.invalid:5439/demo", jdbc_driver_paths: ["/postgresql-compatible/driver.jar"] },
    { connection_string: " JDBC:REDSHIFT:iam://example.invalid:5439/demo " },
    { jdbc_driver_class: "com.amazon.redshift.Driver" },
    { database_info: { productName: "Redshift" } },
    { database_info: { productName: "Amazon Redshift" } },
    { jdbc_driver_paths: ["C:\\drivers\\redshift-jdbc42-2.1.0.32.jar"] },
    { jdbc_driver_paths: ["/drivers/RedshiftJDBC41-1.2.55.1083.jar"] },
    { jdbc_driver_paths: ["RedshiftJDBC42-1.2.55.1083.jar"] },
  ])("uses Redshift schema and pagination for JDBC metadata %j", (metadata) => {
    const connection = { db_type: "jdbc" as const, ...metadata };
    const type = effectiveDatabaseTypeForConnection(connection);
    expect(type).toBe("redshift");
    expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
    expect(connectionObjectTreeNodeSchema(connection, "demo", "sales")).toBe("sales");
    expect(jdbcConnectionUsesDriverRowOffset(connection, type)).toBe(false);
    expect(shouldIncludeSyntheticRowId(type, [], "TABLE")).toBe(false);
  });

  it("preserves manual transactions for Redshift JDBC targets without enabling native Redshift", () => {
    const connection = { db_type: "jdbc" as const, connection_string: "jdbc:redshift://example.invalid:5439/demo" };
    const type = effectiveDatabaseTypeForConnection(connection);
    expect(supportsTransaction(type, connection.db_type)).toBe(true);
    expect(supportsTransaction(type, "redshift")).toBe(false);
    expect(supportsTransaction("databend", "jdbc")).toBe(false);
  });

  it("prefers the saved Redshift URL hint over a PostgreSQL-compatible path only while the URL is hidden", () => {
    const connection = { db_type: "jdbc" as const, connection_string: "__DBX_SAVED_CREDENTIAL__:opaque", jdbc_dialect: "redshift" as const, jdbc_driver_paths: ["/postgresql-compatible/driver.jar"] };
    expect(inferJdbcDialect(connection)).toBe("redshift");
    const postgres = { ...connection, connection_string: "jdbc:postgresql://example.invalid/redshift" };
    expect(inferJdbcDialect(postgres)).toBe("postgres");
    expect(shouldIncludeSyntheticRowId(effectiveDatabaseTypeForConnection(postgres), [], "TABLE")).toBe(true);
  });

  it("does not infer Redshift from a directory or a JAR for a different driver", () => {
    expect(inferJdbcDialect({ db_type: "jdbc", jdbc_driver_paths: ["/redshift/driver.jar"] })).toBeUndefined();
    expect(inferJdbcDialect({ db_type: "jdbc", jdbc_driver_class: "org.postgresql.Driver", jdbc_driver_paths: ["redshift-jdbc42.jar"] })).toBe("postgres");
  });

  it("uses the explicit OceanBase Oracle URL before MySQL driver metadata", () => {
    const connection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:oceanbase:oracle://example.test:2881/APP",
      driver_label: "OceanBase MySQL",
      jdbc_driver_class: "com.oceanbase.jdbc.Driver",
    };
    expect(inferJdbcDialect(connection)).toBe("oceanbase-oracle");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("oceanbase-oracle");
    expect(connectionUsesConnectionRootSchemaMode(connection)).toBe(true);
  });

  it("does not infer Oracle mode for an ordinary OceanBase JDBC URL", () => {
    const connection = { db_type: "jdbc" as const, connection_string: "jdbc:oceanbase://example.test:2881/APP", driver_label: "OceanBase MySQL" };
    expect(inferJdbcDialect(connection)).toBe("mysql");
    expect(connectionUsesConnectionRootSchemaMode(connection)).toBe(false);
  });

  it("uses an approved dialect hint only for protected saved JDBC URLs", () => {
    const protectedConnection = { db_type: "jdbc" as const, connection_string: "__DBX_SAVED_CREDENTIAL__:opaque", jdbc_dialect: "oceanbase-oracle" as const };
    expect(effectiveDatabaseTypeForConnection(protectedConnection)).toBe("oceanbase-oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, connection_string: "jdbc:mysql://host/db" })).toBe("mysql");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, connection_string: "" })).toBe("jdbc");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, db_type: "oracle" })).toBe("oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, jdbc_dialect: "oracle" })).toBe("oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, jdbc_dialect: "unsupported" as never })).toBe("jdbc");
  });

  it("detects InterSystems IRIS and Caché JDBC connections", () => {
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:IRIS://localhost:1972/USER",
      }),
    ).toBe("iris");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:Cache://localhost:1972/USER",
      }),
    ).toBe("iris");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        jdbc_driver_class: "com.intersystems.jdbc.IRISDriver",
      }),
    ).toBe("iris");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        jdbc_driver_paths: ["/drivers/intersystems-jdbc-3.10.5.jar"],
      }),
    ).toBe("iris");
    // Legacy Caché connections pick the CacheDB.jar from the driver store; the
    // jar file name and driver label are the only Intersystems markers there.
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        jdbc_driver_paths: ["/drivers/CacheDB.jar"],
      }),
    ).toBe("iris");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        driver_label: "CacheDB",
      }),
    ).toBe("iris");
    expect(inferJdbcDialect({ db_type: "jdbc", driver_profile: "cache" })).toBe("iris");
  });

  it("uses IRIS table preview dialect for generic JDBC IRIS connections", () => {
    expect(
      effectiveDatabaseTypeForConnection({
        db_type: "jdbc",
        connection_string: "jdbc:IRIS://localhost:1972/USER",
      }),
    ).toBe("iris");
  });

  it("detects Firebird JDBC connections", () => {
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:firebirdsql://localhost:3050/data/test.fdb",
      }),
    ).toBe("firebird");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        jdbc_driver_class: "org.firebirdsql.jdbc.FBDriver",
      }),
    ).toBe("firebird");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        driver_profile: "firebird",
      }),
    ).toBe("firebird");
  });

  it("uses JDBC driver profiles when inferring dialect", () => {
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        driver_profile: "sqlserver",
      }),
    ).toBe("sqlserver");
  });

  it("infers ClickHouse for wrapper and driver-class JDBC identities", () => {
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:clickhouse://localhost:8123/default",
        jdbc_driver_class: "com.example.WrappedDriver",
      }),
    ).toBe("clickhouse");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:vendor://localhost:8123/default",
        jdbc_driver_class: "com.clickhouse.jdbc.ClickHouseDriver",
      }),
    ).toBe("clickhouse");
    expect(
      inferJdbcDialect({
        db_type: "jdbc",
        connection_string: "jdbc:clickhouse://localhost:8123/default",
        driver_label: "MySQL-compatible JDBC wrapper",
      }),
    ).toBe("clickhouse");
    expect(
      codeMirrorSqlDialectForConnection({
        db_type: "jdbc",
        connection_string: "jdbc:vendor://localhost:8123/default",
        driver_label: "ClickHouse JDBC",
      }),
    ).toBe("clickhouse");
  });

  it("detects TDengine JDBC connections and keeps the selected database in the object tree", () => {
    const connection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:TAOS-RS://tdengine.example:6041/",
      jdbc_driver_class: "com.taosdata.jdbc.rs.RestfulDriver",
    };

    expect(inferJdbcDialect(connection)).toBe("tdengine");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("tdengine");
    expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
    expect(connectionObjectTreeQuerySchema(connection, "dbx_test")).toBe("dbx_test");
  });

  it("keeps Phoenix as generic JDBC while preserving its schema tree", () => {
    const connection = { db_type: "jdbc" as const, driver_profile: "phoenix" };

    expect(inferJdbcDialect(connection)).toBe("jdbc");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("jdbc");
    expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
    expect(connectionObjectTreeQuerySchema(connection, "default", "DEMO")).toBe("DEMO");
    expect(connectionObjectTreeNodeSchema(connection, "default", "DEMO")).toBe("DEMO");
    expect(connectionShouldLoadIdentifierQuote(connection)).toBe(true);
  });

  it("uses connection-root schemas for %s", () => {
    for (const [connectionString, dialect] of [
      ["jdbc:oracle:thin:@//localhost:1521/XE", "oracle"],
      ["jdbc:dm://localhost:5236/DAMENG", "dameng"],
      ["jdbc:oceanbase:oracle://localhost:2881/APP", "oceanbase-oracle"],
    ] as const) {
      const connection = {
        db_type: "jdbc" as const,
        connection_string: connectionString,
      };

      expect(inferJdbcDialect(connection)).toBe(dialect);
      expect(connectionUsesConnectionRootSchemaMode(connection)).toBe(true);
      expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
      expect(connectionObjectTreeQuerySchema(connection, "DBX_TEST", "DBX_TEST")).toBe("DBX_TEST");
      expect(connectionObjectTreeNodeSchema(connection, "DBX_TEST", "DBX_TEST")).toBe("DBX_TEST");
    }
  });

  it("prioritizes explicit OceanBase Oracle mode over conflicting JDBC labels", () => {
    const connection = {
      db_type: "jdbc" as const,
      connection_string: " JDBC:OceanBase:Oracle://localhost:2881/APP ",
      driver_label: "OceanBase MySQL JDBC",
      jdbc_driver_class: "com.oceanbase.jdbc.Driver",
    };
    expect(inferJdbcDialect(connection)).toBe("oceanbase-oracle");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("oceanbase-oracle");
    expect(connectionUsesConnectionRootSchemaMode(connection)).toBe(true);
  });

  it("keeps a protected JDBC URL unclassified when the safe connection DTO has no dialect identity", () => {
    const safeConnection = {
      db_type: "jdbc" as const,
      driver_profile: "jdbc",
      driver_label: "jdbc",
      connection_string: "<protected>",
      jdbc_driver_class: "custom.Driver",
      jdbc_driver_paths: ["/drivers/custom.jar"],
    };
    const effectiveType = effectiveDatabaseTypeForConnection(safeConnection);

    expect(inferJdbcDialect(safeConnection)).toBeUndefined();
    expect(effectiveType).toBe("jdbc");
    expect(connectionUsesConnectionRootSchemaMode(safeConnection)).toBe(false);
    expect(sidebarObjectKindsForDatabase(effectiveType)).not.toContain("TYPE");
    expect(sidebarObjectKindsForDatabase(effectiveType)).not.toContain("TYPE_BODY");
  });

  it("uses an approved dialect hint only for protected saved JDBC URLs", () => {
    const protectedConnection = {
      db_type: "jdbc" as const,
      connection_string: "__DBX_SAVED_CREDENTIAL__:opaque",
      jdbc_dialect: "oceanbase-oracle" as const,
    };
    expect(effectiveDatabaseTypeForConnection(protectedConnection)).toBe("oceanbase-oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, connection_string: "jdbc:mysql://host/db" })).toBe("mysql");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, connection_string: "" })).toBe("jdbc");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, db_type: "oracle" })).toBe("oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, jdbc_dialect: "oracle" })).toBe("oracle");
    expect(effectiveDatabaseTypeForConnection({ ...protectedConnection, jdbc_dialect: "unsupported" as never })).toBe("jdbc");
  });

  it("does not guess Oracle mode from an ordinary OceanBase URL or change MySQL connections", () => {
    expect(inferJdbcDialect({ db_type: "jdbc", connection_string: "jdbc:oceanbase://localhost:2881/APP", jdbc_driver_class: "com.oceanbase.jdbc.Driver" })).toBeUndefined();
    expect(effectiveDatabaseTypeForConnection({ db_type: "jdbc", connection_string: "jdbc:mysql://localhost:2881/APP", driver_label: "OceanBase" })).toBe("mysql");
    expect(effectiveDatabaseTypeForConnection({ db_type: "mysql", driver_profile: "oceanbase" })).toBe("mysql");
    expect(effectiveDatabaseTypeForConnection({ db_type: "oceanbase-oracle" })).toBe("oceanbase-oracle");
  });

  it("detects GaussDB-compatible JDBC connections as schema-aware", () => {
    const gaussdbConnection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:gaussdb://localhost:8000/testdb",
      jdbc_driver_class: "com.huawei.gaussdb.jdbc.Driver",
    };
    const opengaussConnection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:opengauss://localhost:5432/postgres",
      jdbc_driver_class: "org.opengauss.Driver",
    };

    expect(inferJdbcDialect(gaussdbConnection)).toBe("gaussdb");
    expect(connectionUsesDatabaseObjectTreeMode(gaussdbConnection)).toBe(false);
    expect(inferJdbcDialect(opengaussConnection)).toBe("opengauss");
    expect(connectionUsesDatabaseObjectTreeMode(opengaussConnection)).toBe(false);
  });

  it("loads driver-reported identifier quotes for compatible JDBC connections", () => {
    expect(connectionShouldLoadIdentifierQuote({ db_type: "jdbc", jdbc_driver_paths: ["/drivers/gaussdb.jar"] })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "jdbc", jdbc_driver_class: "org.opengauss.Driver" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "jdbc", jdbc_driver_class: "org.postgresql.Driver" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "kingbase" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "kyuubi" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "gaussdb" })).toBe(true);
    // openGauss databases switch between backticks (B/MySQL mode) and double
    // quotes (A/PG modes), so the quote has to come from the backend probe.
    expect(connectionShouldLoadIdentifierQuote({ db_type: "opengauss" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "gbase8s", driver_profile: "gbase8s" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "gbase", driver_profile: "gbase8a" })).toBe(false);
    // Cloud Spanner reports a backtick for GoogleSQL and a double quote for the
    // PostgreSQL dialect; both are only known from the connection.
    expect(connectionShouldLoadIdentifierQuote({ db_type: "spanner" })).toBe(true);
    expect(connectionShouldLoadIdentifierQuote({ db_type: "bigquery" })).toBe(false);
    expect(
      connectionShouldLoadIdentifierQuote({
        db_type: "jdbc",
        jdbc_driver_class: "org.postgresql.Driver",
        external_config: { gaussdbIdentifierQuoteStyle: "backtick" },
      }),
    ).toBe(false);
  });

  it("falls back to a flat table tree when GBase 8s reports no schemas", () => {
    expect(connectionShouldDiscoverJdbcSchemas({ db_type: "gbase8s", driver_profile: "gbase8s" })).toBe(true);
    expect(connectionShouldDiscoverJdbcSchemas({ db_type: "gbase", driver_profile: "gbase8a" })).toBe(false);
  });

  it("omits the metadata owner from GBase 8s table SQL", () => {
    expect(connectionTableSqlSchema({ db_type: "gbase8s", driver_profile: "gbase8s" }, "gbasedbt")).toBeUndefined();
    expect(connectionTableSqlSchema({ db_type: "gbase8s" }, "gbasedbt")).toBeUndefined();
    expect(connectionTableSqlSchema({ db_type: "informix", driver_profile: "gbase8s" }, "gbasedbt")).toBeUndefined();
    expect(connectionTableSqlSchema({ db_type: "gbase", driver_profile: "gbase8a" }, "analytics")).toBe("analytics");
    expect(connectionTableSqlSchema({ db_type: "informix", driver_profile: "informix" }, "informix")).toBe("informix");
  });

  it("recognizes GaussDB reached through PostgreSQL-compatible JDBC drivers", () => {
    const connection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:postgresql://localhost:5432/postgres",
      jdbc_driver_class: "org.postgresql.Driver",
      database_info: { productName: "GaussDB Kernel", driverName: "PostgreSQL JDBC Driver" },
    };

    expect(inferJdbcDialect(connection)).toBe("gaussdb");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("gaussdb");
    expect(supportsGaussdbIdentifierQuoteStyle(connection)).toBe(true);
  });

  it("supports persisted GaussDB identifier quote overrides", () => {
    const native = { db_type: "gaussdb" as const, external_config: undefined as unknown };
    const jdbc = { db_type: "jdbc" as const, jdbc_driver_paths: ["/drivers/gaussdb.jar"], external_config: { retained: true } as unknown };

    expect(supportsGaussdbIdentifierQuoteStyle(native)).toBe(true);
    expect(gaussdbIdentifierQuoteStyle(native)).toBe("auto");
    expect(gaussdbIdentifierQuoteOverride(native)).toBeUndefined();

    setGaussdbIdentifierQuoteStyle(native, "backtick");
    expect(gaussdbIdentifierQuoteStyle(native)).toBe("backtick");
    expect(gaussdbIdentifierQuoteOverride(native)).toBe("`");

    setGaussdbIdentifierQuoteStyle(jdbc, "double");
    expect(jdbc.external_config).toEqual({ retained: true, gaussdbIdentifierQuoteStyle: "double" });
    expect(gaussdbIdentifierQuoteOverride(jdbc)).toBe('"');
    expect(connectionShouldLoadIdentifierQuote(jdbc)).toBe(false);

    setGaussdbIdentifierQuoteStyle(jdbc, "auto");
    expect(jdbc.external_config).toEqual({ retained: true });
    expect(connectionShouldLoadIdentifierQuote(jdbc)).toBe(true);
  });

  it("detects Dameng JDBC connections", () => {
    const damengConnection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:dm://localhost:5236/DAMENG",
      jdbc_driver_class: "dm.jdbc.driver.DmDriver",
    };

    expect(inferJdbcDialect(damengConnection)).toBe("dameng");
  });

  it("detects GBase JDBC connections for transfer dialect selection", () => {
    const gbaseConnection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:gbase://localhost:5258/dbx_test",
      jdbc_driver_class: "cn.gbase.Driver",
    };

    expect(inferJdbcDialect(gbaseConnection)).toBe("gbase");
    expect(effectiveDatabaseTypeForConnection(gbaseConnection)).toBe("gbase");

    // GBase 8s is Informix-based and must stay on generic jdbc (no MySQL-family transfer dialect).
    const gbase8sByUrl = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:gbasedbt-sqli://localhost:9088/dbx_test:INFORMIXSERVER=ol_gbasedbt",
      jdbc_driver_class: "com.gbasedbt.jdbc.Driver",
    };
    const gbase8sByProfile = {
      db_type: "jdbc" as const,
      driver_profile: "gbase8s",
    };
    const gbase8sProfileWithLegacyGbaseUrl = {
      db_type: "jdbc" as const,
      driver_profile: "gbase8s",
      connection_string: "jdbc:gbase://localhost:5258/dbx_test",
      jdbc_driver_class: "cn.gbase.Driver",
    };
    expect(inferJdbcDialect(gbase8sByUrl)).toBe("informix");
    expect(effectiveDatabaseTypeForConnection(gbase8sByUrl)).toBe("informix");
    expect(inferJdbcDialect(gbase8sByProfile)).toBeUndefined();
    expect(effectiveDatabaseTypeForConnection(gbase8sByProfile)).toBe("jdbc");
    expect(inferJdbcDialect(gbase8sProfileWithLegacyGbaseUrl)).toBeUndefined();
    expect(effectiveDatabaseTypeForConnection(gbase8sProfileWithLegacyGbaseUrl)).toBe("jdbc");
  });

  it("keeps doris-family mysql connections on the mysql transfer path", () => {
    // Doris/SelectDB/StarRocks connections are saved as db_type=mysql with a
    // doris-family driver_profile. The SQL dialect stays doris/starrocks
    // (3-part catalog names), but transfer admission and object kinds must ride
    // the raw mysql db_type: the standalone doris/starrocks manifest entries are
    // not transfer-capable, so the effective type would hide these connections
    // from the transfer dialog and drop their non-table object kinds.
    for (const driver_profile of ["starrocks", "doris", "selectdb"]) {
      const connection = { db_type: "mysql" as const, driver_profile };
      const transferType = transferDatabaseTypeForConnection(connection);

      expect(transferType).toBe("mysql");
      expect(supportsTransfer(transferType)).toBe(true);
      expect(transferObjectKindsForDatabase(transferType)).toContain("VIEW");
    }
  });

  it("resolves transfer types for non-doris-family connections through the effective type", () => {
    expect(transferDatabaseTypeForConnection(undefined)).toBeUndefined();
    expect(transferDatabaseTypeForConnection({ db_type: "mysql" })).toBe("mysql");
    expect(transferDatabaseTypeForConnection({ db_type: "postgres" })).toBe("postgres");
    expect(transferDatabaseTypeForConnection({ db_type: "gbase" })).toBeUndefined();
    expect(transferDatabaseTypeForConnection({ db_type: "jdbc", connection_string: "jdbc:gbase://localhost:5258/dbx_test" })).toBe("gbase");
    // A generic-JDBC Doris URL keeps its raw db_type (never admitted), matching
    // the pre-effective-type behavior for unknown jdbc connections.
    expect(transferDatabaseTypeForConnection({ db_type: "jdbc", connection_string: "jdbc:doris://localhost:9030/dbx_test" })).toBe("jdbc");
  });

  it("uses Hive tree and execution semantics for Inceptor JDBC metadata", () => {
    const connection = {
      db_type: "jdbc" as const,
      connection_string: "jdbc:hive2://inceptor.example.com:10000/default",
      database_info: { productName: "Apache Hive", driverName: "Inceptor JDBC 8.37.3" },
    };

    expect(inferJdbcDialect(connection)).toBe("hive");
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("hive");
    expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
    expect(connectionObjectTreeNodeSchema(connection, "CS")).toBe("CS");
    expect(connectionQueryExecutionSchema(connection, "CS", undefined, false)).toBe("CS");
  });

  it("detects Inceptor from explicit JDBC identity %#", () => {
    for (const identity of [
      { driver_profile: "inceptor" },
      { driver_label: "Inceptor JDBC 8.37.3" },
      { jdbc_driver_class: "io.transwarp.inceptor.jdbc.InceptorDriver" },
      { jdbc_driver_paths: ["C:\\drivers\\InceptorJDBC.jar"] },
      { database_info: { driverName: "Inceptor JDBC 8.37.3" } },
      { database_info: { serverComment: "Transwarp Inceptor Server" } },
    ]) {
      expect(inferJdbcDialect({ db_type: "jdbc", ...identity })).toBe("hive");
    }
  });

  it("recognizes Apache Hive metadata without changing generic hive2 or MySQL inference", () => {
    expect(inferJdbcDialect({ db_type: "jdbc", database_info: { productName: "Apache Hive" } })).toBe("hive");
    expect(inferJdbcDialect({ db_type: "jdbc", driver_label: "Kyuubi JDBC", connection_string: "jdbc:hive2://kyuubi.example.com/default" })).toBe("mysql");
    expect(inferJdbcDialect({ db_type: "jdbc", connection_string: "jdbc:hive2://hiveserver.example.com/default" })).toBe("mysql");
    expect(inferJdbcDialect({ db_type: "jdbc", connection_string: "jdbc:mysql://mysql.example.com/app" })).toBe("mysql");
    expect(inferJdbcDialect({ db_type: "jdbc", jdbc_driver_paths: ["/drivers/mysql-connector-j-8.0.33.jar"] })).toBe("mysql");
  });

  it("prefers explicit Kyuubi identity over Apache Hive product metadata", () => {
    expect(inferJdbcDialect({ db_type: "jdbc", driver_label: "Kyuubi JDBC", database_info: { productName: "Apache Hive" } })).toBe("mysql");
  });
});

describe("JDBC driver row offset", () => {
  it("lets the driver skip rows for dialects without SQL offset pagination", () => {
    // Unknown vendor dialects stay on the generic JDBC dialect, which emits a
    // bare SELECT, so the page offset can only be applied by the driver (#9015).
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:sybase:Tds:db.example.com:5000/app" }, "jdbc")).toBe(true);
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:hsqldb:hsql://127.0.0.1:9001/probe" }, "jdbc")).toBe(true);
  });

  it("keeps the Caché/IRIS ResultSet offset behavior", () => {
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:Cache://localhost:1972/USER" }, "iris")).toBe(true);
  });

  it("leaves SQL-paginated dialects and driver-capped JDBC drivers alone", () => {
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:mysql://localhost:3306/app" }, "mysql")).toBe(false);
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:oracle:thin:@localhost:1521:XE" }, "oracle")).toBe(false);
    // YashanDB keeps the generic dialect, but its agent applies
    // Statement.setMaxRows, which would cap the result set before the skipped rows.
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "jdbc", connection_string: "jdbc:yasdb://localhost:1688/app" }, "jdbc")).toBe(false);
    expect(jdbcConnectionUsesDriverRowOffset({ db_type: "postgres" }, "postgres")).toBe(false);
    expect(jdbcConnectionUsesDriverRowOffset(undefined, "jdbc")).toBe(false);
  });
});

describe("GaussDB connection mode", () => {
  it("keeps native connections compatible and configures M mode for the vendor JDBC driver", () => {
    const connection = { db_type: "gaussdb", driver_profile: "gaussdb", driver_label: "GaussDB" } as ConnectionConfig;

    expect(gaussdbConnectionMode(connection)).toBe("native");
    setGaussdbConnectionMode(connection, "m-jdbc");
    expect(connection.driver_profile).toBe("gaussdb-m");
    expect(connection.jdbc_driver_class).toBe(GAUSSDB_M_JDBC_DRIVER_CLASS);
    expect(gaussdbIdentifierQuoteOverride(connection)).toBeUndefined();

    setGaussdbConnectionMode(connection, "native");
    expect(connection.driver_profile).toBe("gaussdb");
    expect(connection.jdbc_driver_class).toBeUndefined();
  });

  it("marks DWS explicitly while retaining the native GaussDB driver profile", () => {
    const connection = { db_type: "gaussdb", driver_profile: "gaussdb", external_config: { retained: true } } as ConnectionConfig;

    setGaussdbConnectionMode(connection, "dws");
    expect(gaussdbConnectionMode(connection)).toBe("dws");
    expect(connection.driver_profile).toBe("gaussdb");
    expect(connection.jdbc_driver_class).toBeUndefined();
    expect(connection.external_config).toEqual({ retained: true, [GAUSSDB_DWS_PRODUCT_PROFILE_KEY]: GAUSSDB_DWS_PRODUCT_PROFILE });
    expect(effectiveDatabaseTypeForConnection(connection)).toBe("gaussdb");

    setGaussdbConnectionMode(connection, "m-jdbc");
    expect(gaussdbConnectionMode(connection)).toBe("m-jdbc");
    expect(connection.external_config).toEqual({ retained: true });

    setGaussdbConnectionMode(connection, "native");
    expect(gaussdbConnectionMode(connection)).toBe("native");
    expect(connection.external_config).toEqual({ retained: true });
  });

  it("uses the driver default and preserves targetServerType from legacy URL fields", () => {
    const connection = { db_type: "gaussdb", driver_profile: "gaussdb-m" } as ConnectionConfig;

    expect(gaussdbTargetServerType(connection)).toBe("any");

    connection.url_params = "currentSchema=app&targetServerType=slave";
    expect(gaussdbTargetServerType(connection)).toBe("slave");

    connection.url_params = undefined;
    connection.connection_string = "jdbc:gaussdb://db.internal:8000/app?targetServerType=MASTER&ssl=true";
    expect(gaussdbTargetServerType(connection)).toBe("master");

    setGaussdbTargetServerType(connection, "any");
    expect(gaussdbTargetServerType(connection)).toBe("any");
    expect(connection.external_config).toEqual({ gaussdbTargetServerType: "any" });
  });

  it("keeps count query parallelism disabled until explicitly configured", () => {
    const connection = { db_type: "gaussdb", external_config: { retained: true } } as ConnectionConfig;

    expect(gaussdbCountQueryDop(connection)).toBe(1);
    expect(gaussdbCountQueryDopHint(connection)).toBeUndefined();

    setGaussdbCountQueryDop(connection, 8);
    expect(connection.external_config).toEqual({ retained: true, gaussdbCountQueryDop: 8 });
    expect(gaussdbCountQueryDopHint(connection)).toBe("/*+ set(query_dop 8) */");

    connection.external_config = { retained: true, gaussdbCountQueryDop: 32 };
    expect(gaussdbCountQueryDop(connection)).toBe(1);
    expect(gaussdbCountQueryDopHint(connection)).toBeUndefined();

    setGaussdbCountQueryDop(connection, 1);
    expect(connection.external_config).toEqual({ retained: true });
  });
});

describe("query execution schema", () => {
  it("uses the selected database as the %s execution schema", () => {
    for (const dbType of ["spark", "hive"] as const) {
      expect(connectionQueryExecutionSchema({ db_type: dbType }, "ai_test", undefined, false)).toBe("ai_test");
    }
  });

  it("prefers an explicit schema for %s", () => {
    for (const dbType of ["postgres", "gaussdb", "opengauss"] as const) {
      expect(connectionQueryExecutionSchema({ db_type: dbType }, "app", "reporting", false)).toBe("reporting");
    }
  });

  it("prefers an explicit schema for Kingbase query execution", () => {
    expect(connectionQueryExecutionSchema({ db_type: "kingbase" }, "qinzhou", "sdy_smartsite", false)).toBe("sdy_smartsite");
  });

  it("does not send a schema for MySQL database context", () => {
    expect(connectionQueryExecutionSchema({ db_type: "mysql" }, "app", undefined, false)).toBeUndefined();
  });

  it("does not change data-tab execution context", () => {
    expect(connectionQueryExecutionSchema({ db_type: "spark" }, "ai_test", undefined, true)).toBeUndefined();
  });

  it("keeps generic JDBC Databend schema fallback", () => {
    expect(connectionQueryExecutionSchema({ db_type: "jdbc", connection_string: "jdbc:databend://localhost:8000/default" }, "analytics", undefined, false)).toBe("analytics");
  });
});

describe("object tree node schema", () => {
  it("preserves discovered unknown JDBC schema %s without changing SQL dialect or execution context", () => {
    for (const schema of ["APP", "OTHER", "app", "A_B", "AXB", "_SYS_EPM", "A%B"]) {
      const connection = {
        db_type: "jdbc" as const,
        connection_string: "jdbc:sap://localhost:443/?currentschema=APP",
        jdbc_driver_class: "com.sap.db.jdbc.Driver",
      };
      expect(inferJdbcDialect(connection)).toBeUndefined();
      expect(effectiveDatabaseTypeForConnection(connection)).toBe("jdbc");
      expect(connectionShouldDiscoverJdbcSchemas(connection)).toBe(true);
      expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(true);
      expect(connectionObjectTreeQuerySchema(connection, "catalog", schema)).toBe(schema);
      expect(connectionObjectTreeNodeSchema(connection, "catalog", schema)).toBe(schema);
      expect(connectionQueryExecutionSchema(connection, "catalog", schema, false)).toBeUndefined();
    }
  });

  it("keeps unknown JDBC catalog fallback when schema is %s", () => {
    for (const schema of [undefined, ""]) {
      const connection = { db_type: "jdbc" as const, connection_string: "jdbc:example://localhost/catalog" };
      expect(connectionObjectTreeQuerySchema(connection, "catalog", schema)).toBe("");
      expect(connectionObjectTreeNodeSchema(connection, "catalog", schema)).toBeUndefined();
    }
  });

  it("keeps $db_type/$driver_profile schema rules", () => {
    for (const { db_type, query, node, fallbackQuery, fallbackNode, ...identity } of [
      { db_type: "saphana", query: "APP", node: "APP", fallbackQuery: "", fallbackNode: undefined },
      { db_type: "mysql", query: "APP", node: undefined, fallbackQuery: "catalog", fallbackNode: undefined },
      { db_type: "oracle", query: "APP", node: "APP", fallbackQuery: "catalog", fallbackNode: "catalog" },
      { db_type: "jdbc", driver_profile: "mysql", query: "", node: undefined, fallbackQuery: "", fallbackNode: undefined },
      { db_type: "jdbc", driver_profile: "oracle", query: "APP", node: "APP", fallbackQuery: "catalog", fallbackNode: "catalog" },
      { db_type: "jdbc", driver_profile: "databend", connection_string: "jdbc:databend://localhost:8000/catalog", query: "APP", node: "APP", fallbackQuery: "catalog", fallbackNode: "catalog" },
      { db_type: "jdbc", driver_profile: "postgres", query: "APP", node: "APP", fallbackQuery: "", fallbackNode: undefined },
      { db_type: "jdbc", driver_profile: "phoenix", query: "APP", node: "APP", fallbackQuery: "", fallbackNode: undefined },
    ] as const) {
      const connection = { db_type, ...identity };
      expect(connectionShouldDiscoverJdbcSchemas(connection)).toBe(false);
      expect(connectionObjectTreeQuerySchema(connection, "catalog", "APP")).toBe(query);
      expect(connectionObjectTreeNodeSchema(connection, "catalog", "APP")).toBe(node);
      expect(connectionObjectTreeQuerySchema(connection, "catalog")).toBe(fallbackQuery);
      expect(connectionObjectTreeNodeSchema(connection, "catalog")).toBe(fallbackNode);
    }
  });

  it("ignores database-shaped schema metadata for MySQL tables", () => {
    expect(connectionObjectTreeNodeSchema({ db_type: "mysql" }, "app", "app")).toBeUndefined();
  });

  it("uses the SQLite database alias to qualify attached tables", () => {
    expect(connectionObjectTreeNodeSchema({ db_type: "sqlite" }, "analytics")).toBe("analytics");
  });

  it("keeps unqualified Informix metadata on the login owner", () => {
    expect(connectionObjectTreeQuerySchema({ db_type: "informix" }, "prulife")).toBe("");
    expect(connectionObjectTreeNodeSchema({ db_type: "informix" }, "prulife")).toBeUndefined();
  });

  it("keeps compatible Informix metadata on the login owner", () => {
    for (const connection of [
      { db_type: "jdbc" as const, connection_string: "jdbc:informix-sqli://localhost:9088/prulife" },
      { db_type: "gbase8s" as const, driver_profile: "gbase8s" },
    ]) {
      expect(connectionObjectTreeQuerySchema(connection, "prulife")).toBe("");
      expect(connectionObjectTreeNodeSchema(connection, "prulife")).toBeUndefined();
    }
  });

  it("preserves explicit Informix owners", () => {
    expect(connectionObjectTreeQuerySchema({ db_type: "informix" }, "prulife", "xtdpcky")).toBe("xtdpcky");
    expect(connectionObjectTreeNodeSchema({ db_type: "informix" }, "prulife", "xtdpcky")).toBe("xtdpcky");
  });

  it("never sends the Cloud Spanner resource path as a metadata schema", () => {
    const connection = { db_type: "spanner" as const };
    const resourcePath = "projects/p/instances/i/databases/db";

    // GoogleSQL's default schema is the empty string, which must survive the
    // `schema || database` default: sending the resource path matches no objects.
    expect(connectionObjectTreeQuerySchema(connection, resourcePath, "")).toBe("");
    expect(connectionObjectTreeQuerySchema(connection, resourcePath)).toBe("");
    expect(metadataSchemaForConnection(connection, resourcePath, "")).toBe("");
    // PostgreSQL-dialect databases and named schemas pass through unchanged.
    expect(connectionObjectTreeQuerySchema(connection, resourcePath, "public")).toBe("public");
    expect(connectionObjectTreeQuerySchema(connection, resourcePath, "analytics")).toBe("analytics");
    expect(metadataSchemaForConnection(connection, resourcePath, "analytics")).toBe("analytics");
    // The tree node resolves to GoogleSQL's blank default schema rather than to the resource
    // path, so the path can never reach qualifiedTableName as a qualifier. It is the empty
    // string and not undefined because Spanner does have a schema level: "" is the literal
    // name of the GoogleSQL user schema.
    expect(connectionObjectTreeNodeSchema(connection, resourcePath)).toBe("");
    expect(connectionObjectTreeNodeSchema(connection, resourcePath, "")).toBe("");
    expect(connectionObjectTreeNodeSchema(connection, resourcePath, "sales")).toBe("sales");
    expect(connectionObjectTreeNodeSchema(connection, resourcePath, resourcePath)).toBe("");
    // Named schemas (Spanner 2024+) reach the tree unchanged now that Spanner is schema-aware.
    expect(connectionObjectTreeQuerySchema(connection, resourcePath, "sales")).toBe("sales");
    expect(databaseObjectTreeNodeSchema("spanner", resourcePath, "sales")).toBe("sales");
    expect(databaseObjectTreeNodeSchema("spanner", resourcePath, "")).toBe("");
    expect(databaseObjectTreeNodeSchema("spanner", resourcePath)).toBe("");
    // Callers that collapsed `node.schema || node.database` before calling in (the sidebar
    // SQL template and DDL paths) hand over the resource path as the schema.
    expect(connectionObjectTreeQuerySchema(connection, resourcePath, resourcePath)).toBe("");
    expect(metadataSchemaForConnection(connection, resourcePath, resourcePath)).toBe("");
  });

  it("never uses the database name as the schema when a schema-tree engine has no schema yet", () => {
    // Query tabs can reach locate/metadata paths before a schema is picked (a
    // toolbar "new query" tab, or an external .sql file reopened from disk).
    // PostgreSQL and its relatives keep tables under a separate schema level, so
    // `schema || database` sends "dbx_test" as the schema and matches nothing —
    // locate in the sidebar silently does nothing (issue #7648). The blank schema
    // lets the backend resolve the session default instead.
    for (const dbType of ["postgres", "gaussdb", "opengauss", "kingbase", "redshift", "duckdb"] as const) {
      expect(connectionObjectTreeQuerySchema({ db_type: dbType }, "dbx_test")).toBe("");
      expect(connectionObjectTreeNodeSchema({ db_type: dbType }, "dbx_test")).toBeUndefined();
      expect(metadataSchemaForConnection({ db_type: dbType }, "dbx_test")).toBe("");
      // An explicit schema still wins, and the database name is a legitimate
      // schema name when the user really did select it.
      expect(connectionObjectTreeQuerySchema({ db_type: dbType }, "dbx_test", "public")).toBe("public");
      expect(connectionObjectTreeNodeSchema({ db_type: dbType }, "dbx_test", "public")).toBe("public");
    }
    // SQL Server keeps its own dbo default for metadata lookups.
    expect(connectionObjectTreeQuerySchema({ db_type: "sqlserver" }, "dbx_test")).toBe("");
    expect(connectionObjectTreeNodeSchema({ db_type: "sqlserver" }, "dbx_test")).toBeUndefined();
    expect(metadataSchemaForConnection({ db_type: "sqlserver" }, "dbx_test")).toBe("dbo");
  });

  it("keeps the SunDB catalog name out of the metadata schema", () => {
    // SUNDB's database (the JDBC URL path segment) is a catalog, and the driver
    // matches getTables' schemaPattern with a literal `TABLE_SCHEMA LIKE '<name>'`.
    // Sending the catalog name as the schema matched no objects, so the sidebar
    // showed an empty "表 0" node (issue #11360). The schema tree now resolves the
    // real schema first; before one is picked the blank schema lets the backend
    // use the session default.
    const connection = { db_type: "sundb" as const };
    expect(connectionObjectTreeQuerySchema(connection, "vpnccw")).toBe("");
    expect(connectionObjectTreeNodeSchema(connection, "vpnccw")).toBeUndefined();
    expect(metadataSchemaForConnection(connection, "vpnccw")).toBe("");
    // A real schema still passes through unchanged.
    expect(connectionObjectTreeQuerySchema(connection, "vpnccw", "APP")).toBe("APP");
    expect(connectionObjectTreeNodeSchema(connection, "vpnccw", "APP")).toBe("APP");
  });

  it("keeps the database-as-schema fallback for engines whose database is the schema", () => {
    // Oracle, Dameng and the Hive family address objects as schema.table with no
    // separate schema level in the tree, so the database name is the schema there
    // and must survive the fix above.
    expect(connectionObjectTreeNodeSchema({ db_type: "oracle" }, "DBX_TEST")).toBe("DBX_TEST");
    expect(connectionObjectTreeQuerySchema({ db_type: "oracle" }, "DBX_TEST")).toBe("DBX_TEST");
    expect(connectionObjectTreeNodeSchema({ db_type: "dameng" }, "DBX_TEST")).toBe("DBX_TEST");
    expect(connectionObjectTreeNodeSchema({ db_type: "hive" }, "CS")).toBe("CS");
    expect(connectionObjectTreeNodeSchema({ db_type: "spark" }, "CS")).toBe("CS");
    // Flat engines keep returning no tree schema at all.
    expect(connectionObjectTreeNodeSchema({ db_type: "mysql" }, "shop")).toBeUndefined();
  });

  it("keeps the database-as-schema fallback for flat engines and blanks it for Cloud Spanner", () => {
    // Editor completion paths send the database name as the metadata schema when a
    // connection has no schema level; only Spanner must send a blank schema instead.
    expect(connectionDatabaseMetadataSchema({ db_type: "mysql" }, "shop")).toBe("shop");
    expect(connectionDatabaseMetadataSchema({ db_type: "hbase" }, "shop")).toBe("shop");
    expect(connectionDatabaseMetadataSchema({ db_type: "mysql" }, "shop", "other")).toBe("other");
    expect(connectionDatabaseMetadataSchema({ db_type: "spanner" }, "projects/p/instances/i/databases/db")).toBe("");
    expect(connectionDatabaseMetadataSchema({ db_type: "spanner" }, "projects/p/instances/i/databases/db", "")).toBe("");
    expect(connectionDatabaseMetadataSchema({ db_type: "spanner" }, "projects/p/instances/i/databases/db", "public")).toBe("public");
  });
});

describe("object list schema", () => {
  it("falls back to the uppercased Dameng connection username when no schema is selected", () => {
    // Dameng's object SQL filters on a fixed WHERE o.OWNER = ?, so a blank schema
    // matches nothing and the object tab renders empty (#8301).
    expect(objectListSchemaForConnection({ db_type: "dameng", username: "sales_app" })).toBe("SALES_APP");
  });

  it("applies the Dameng fallback to generic jdbc:dm connections", () => {
    expect(objectListSchemaForConnection({ db_type: "jdbc", connection_string: "jdbc:dm://localhost:5236", username: "sysdba" })).toBe("SYSDBA");
  });

  it("keeps an explicitly selected schema for Dameng", () => {
    expect(objectListSchemaForConnection({ db_type: "dameng", username: "sales_app" }, "OTHER_SCHEMA")).toBe("OTHER_SCHEMA");
  });

  it("returns a blank schema for Dameng when the connection has no usable username", () => {
    expect(objectListSchemaForConnection({ db_type: "dameng" })).toBe("");
    expect(objectListSchemaForConnection({ db_type: "dameng", username: "   " })).toBe("");
  });

  it("does not fall back to the username for %s", () => {
    for (const dbType of ["oracle", "oceanbase-oracle", "postgres", "mysql"] as const) {
      expect(objectListSchemaForConnection({ db_type: dbType, username: "app_user" })).toBe("");
    }
  });
});

describe("schema qualification scope", () => {
  it("only scopes the SQL rewrite for SQL Server", () => {
    expect(sqlServerQualifiesSqlWithTabSchema({ db_type: "sqlserver" })).toBe(true);
    expect(sqlServerQualifiesSqlWithTabSchema({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" })).toBe(true);
    expect(sqlServerQualifiesSqlWithTabSchema({ db_type: "postgres" })).toBe(false);
    expect(sqlServerQualifiesSqlWithTabSchema({ db_type: "iris" })).toBe(false);
    expect(sqlServerQualifiesSqlWithTabSchema({ db_type: "kingbase" })).toBe(false);
    expect(sqlServerQualifiesSqlWithTabSchema(undefined)).toBe(false);
  });
});

it.each(jdbcDialectCases)("resolves %s with profile %s the same way as the SQL file guard", (connection_string, driver_profile, expected, jdbc_driver_class) => {
  const config = { db_type: "jdbc" as const, connection_string, driver_profile, jdbc_driver_class };
  const type = effectiveDatabaseTypeForConnection(config);
  const syntax = type === "jdbc" && codeMirrorSqlDialectForConnection(config) === "sqlserver" ? "sqlserver" : type;
  expect(syntax).toBe(expected);
});

it.each([undefined, "", "  ", "jdbc:jtds:sybase://db", "__DBX_SAVED_CREDENTIAL__:connection"])("keeps jTDS syntax separate from metadata for %s", (connection_string) => {
  const config = { db_type: "jdbc" as const, connection_string, jdbc_driver_class: "net.sourceforge.jtds.jdbc.Driver" };
  expect(inferJdbcDialect(config)).toBeUndefined();
  expect(effectiveDatabaseTypeForConnection(config)).toBe("jdbc");
  expect(codeMirrorSqlDialectForConnection(config)).toBe("sqlserver");
  expect(codeMirrorSqlDialectForConnection({ ...config, driver_profile: "phoenix" })).toBe("mysql");
  expect(codeMirrorSqlDialectForConnection({ ...config, driver_profile: "gbase8s" })).toBe("mysql");
});

it("keeps a Kyuubi Trino catalog separate from its execution and metadata schema", () => {
  const config = { db_type: "kyuubi", connection_string: "jdbc:hive2://example.org/default?kyuubi.engine.type=TRINO" } as const;
  expect(effectiveDatabaseTypeForConnection(config)).toBe("kyuubi");
  expect(connectionQueryExecutionSchema(config, "iceberg", undefined, false)).toBeUndefined();
  expect(connectionQueryExecutionSchema(config, "iceberg", "sales", true)).toBe("sales");
  expect(connectionObjectTreeQuerySchema(config, "iceberg")).toBe("");
  expect(connectionObjectTreeNodeSchema(config, "iceberg")).toBeUndefined();
  expect(connectionDatabaseMetadataSchema(config, "iceberg")).toBe("");
  expect(connectionDatabaseMetadataSchema(config, "iceberg", "sales")).toBe("sales");
  for (const prefix of ["hiveconf:", "hivevar:"]) {
    const session = { db_type: "kyuubi", url_params: prefix + "kyuubi.engine.type=TRINO" } as const;
    expect(connectionObjectTreeQuerySchema(session, "app")).toBe("");
    expect(connectionObjectTreeQuerySchema({ ...session, url_params: "set:" + session.url_params }, "app")).toBe("app");
  }
  expect(connectionObjectTreeQuerySchema({ ...config, host: "spark.example.org" }, "app")).toBe("app");
  expect(connectionObjectTreeQuerySchema({ ...config, url_params: "#kyuubi.engine.type=SPARK" }, "app")).toBe("app");
  expect(connectionObjectTreeQuerySchema({ db_type: "kyuubi", database_info: { compatibilityMode: "trino" } }, "app")).toBe("");
  for (const db_type of ["hive", "kyuubi"] as const) {
    const other = { db_type, url_params: db_type === "hive" ? "kyuubi.engine.type=TRINO" : "kyuubi.engine.type=SPARK" };
    expect(connectionQueryExecutionSchema(other, "db", undefined, false)).toBe("db");
    expect(connectionObjectTreeQuerySchema(other, "db")).toBe("db");
  }
});

it.each([
  ["kyuubi.engine.type=SPARK;KYUUBI.ENGINE.TYPE=TRINO", ""],
  ["kyuubi.engine.type=TRINO&kyuubi.engine.type=SPARK", "app"],
  ["auth=NONE;hivevar%3Akyuubi.engine.type=%54RINO", ""],
  ["?kyuubi.engine.type=TRINO%20", ""],
  ["#kyuubi.engine.type=TRINO;kyuubi.engine.type=", "app"],
  ["?hiveconf:kyuubi.engine.type=TRINO", "app"],
  ["auth=NONE;other=foo%3Bkyuubi.engine.type%3DTRINO", "app"],
] as const)("matches the Kyuubi agent's decoded engine selection for %s", (url_params, expected) => {
  expect(connectionObjectTreeQuerySchema({ db_type: "kyuubi", url_params }, "app")).toBe(expected);
});

it.each([
  ["jdbc:hive2://example.org/default?kyuubi.engine.type=TRINO", "#kyuubi.engine.type=SPARK", "app"],
  ["jdbc:hive2://example.org/default#kyuubi.engine.type=SPARK", "hiveconf:kyuubi.engine.type=TRINO", ""],
  ["hive://example.org/default?hivevar%3Akyuubi.engine.type=%54RINO", "", ""],
  ["hive://example.org/default#kyuubi.engine.type=TRINO", "", "app"],
  ["hive://example.org/default?x=1;kyuubi.engine.type=TRINO", "", "app"],
  ["jdbc:hive2://example.org/default;kyuubi.engine.type=TRINO", "", ""],
  ["jdbc:hive2://user;kyuubi.engine.type=TRINO;tag@example.org/default", "", "app"],
  ["jdbc:hive2://example.org/default?x=a?b&kyuubi.engine.type=TRINO", "", ""],
] as const)("uses the effective Kyuubi engine in %s with %s", (connection_string, url_params, expected) => {
  expect(connectionObjectTreeQuerySchema({ db_type: "kyuubi", connection_string, url_params }, "app")).toBe(expected);
});

describe("自定义Kyuubi JDBC的Trino引擎", () => {
  const config = { db_type: "jdbc", jdbc_driver_paths: ["/drivers/kyuubi-hive-jdbc-shaded-1.12.0.jar"], connection_string: "jdbc:hive2://example.test/default" } satisfies Partial<ConnectionConfig>;

  it.each([
    ["?kyuubi.engine.type=TRINO", ""],
    ["#kyuubi.engine.type=trino", ""],
    ["?x=1;kyuubi.engine.type=%54RINO", ""],
    ["?kyuubi.engine.type=SPARK_SQL;kyuubi.engine.type=TRINO", ""],
    ["", "other=foo%3Bkyuubi.engine.type%3DTRINO"],
    ["?", "?kyuubi.engine.type=TRINO"],
    ["?user=", "kyuubi.engine.type=TRINO"],
    ["?kyuubi.engine.type=TRINO#kyuubi.engine.type=ignored=value", ""],
    ["#kyuubi.engine.type=trino", "kyuubi.engine.type=TRINO"],
  ])("按显式参数%s和附加参数%s生成双引号并保留所选模式", (suffix, url_params) => {
    const connection = { ...config, connection_string: config.connection_string + suffix, url_params };
    const databaseType = effectiveDatabaseTypeForConnection(connection);
    expect(qualifiedTableName({ databaseType, schema: "order", tableName: 'a"b' })).toBe('"order"."a""b"');
    expect(databaseType).toBe("trino");
    expect(connectionUsesDatabaseObjectTreeMode(connection)).toBe(false);
    expect(connectionDatabaseMetadataSchema(connection, "iceberg")).toBe("");
    expect(connectionObjectTreeQuerySchema(connection, "iceberg", "sales")).toBe("sales");
    expect(connectionQueryExecutionSchema(connection, "iceberg", "sales", true)).toBe("sales");
  });

  it.each([
    ["", ""],
    ["?x=1", "kyuubi.engine.type=TRINO"],
    ["?x=1&kyuubi.engine.type=TRINO", ""],
    ["?user=;kyuubi.engine.type=TRINO", ""],
    ["?kyuubi.engine.type=TRINO", "kyuubi.engine.type=SPARK_SQL"],
    [";hivevar:kyuubi.engine.type=%54RINO", ""],
    [";kyuubi.engine.type=TRINO", ""],
    ["?kyuubi.engine.type=TRINO;kyuubi.engine.type=SPARK_SQL", ""],
    ["?kyuubi.engine.type=SPARK_SQL#kyuubi.engine.type=TRINO", ""],
    ["#kyuubi.engine.type=SPARK_SQL", "kyuubi.engine.type=TRINO"],
    ["?KYUUBI.ENGINE.TYPE=TRINO", ""],
    ["?x=%ZZ;kyuubi.engine.type=TRINO", ""],
    ["#kyuubi.engine.type=TRINO", "#kyuubi.engine.type=TRINO"],
  ])("驱动未明确提交Trino时保留反引号路径（%s，%s）", (suffix, url_params) => {
    const connection = { ...config, connection_string: config.connection_string + suffix, url_params };
    const databaseType = effectiveDatabaseTypeForConnection(connection);
    expect(databaseType).toBe("mysql");
    expect(qualifiedTableName({ databaseType, tableName: "order" })).toBe("`order`");
    expect(connectionDatabaseMetadataSchema(connection, "default")).toBe("default");
  });

  it("仅根据可见的HiveServer2地址判断最终参数", () => {
    const url_params = "kyuubi.engine.type=TRINO";
    expect(inferJdbcDialect({ ...config, connection_string: "jdbc:kyuubi://example.test/default", url_params })).toBe("trino");
    expect(inferJdbcDialect({ db_type: "jdbc", connection_string: "jdbc:mysql://example.test/db", url_params })).toBe("mysql");
    expect(inferJdbcDialect({ db_type: "jdbc", jdbc_driver_class: "org.apache.kyuubi.jdbc.KyuubiHiveDriver", url_params })).toBe("mysql");
    expect(inferJdbcDialect({ ...config, connection_string: "__DBX_SAVED_CREDENTIAL__:sample", url_params })).toBe("mysql");
  });
});

it("uses the reported Kingbase mode for custom JDBC without changing transport", () => {
  const connection = { db_type: "jdbc" as const, connection_string: "jdbc:kingbase8://example.test/demo" };
  const saved = { ...connection, connection_string: "__DBX_SAVED_CREDENTIAL__:test", jdbc_dialect: "kingbase" as const };
  expect(effectiveDatabaseTypeForConnection(saved)).toBe("kingbase");
  expect(effectiveDatabaseTypeForConnection({ ...saved, connection_string: "jdbc:oracle:thin:@db" })).toBe("oracle");
  expect(effectiveDatabaseTypeForConnection(connection)).toBe("kingbase");
  expect(codeMirrorSqlDialectForConnection(connection)).toBe("postgres");
  for (const mode of ["mysql", "oracle", "sqlserver", "postgres"] as const) {
    const config = { ...connection, database_info: { compatibilityMode: mode } };
    expect(kingbaseSqlDatabaseType(config)).toBe(mode);
    expect(effectiveDatabaseTypeForConnection(config)).toBe("kingbase");
    expect(config.db_type).toBe("jdbc");
  }
});

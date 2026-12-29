import assert from "node:assert/strict";
import { test } from "vitest";
import { appendVisibleDatabaseSelection, buildDraftVisibleDatabasesConnectionId, connectionCanChooseVisibleDatabases, visibleDatabaseSelectionIsStale, visibleObjectFiltersNeedReset, initialVisibleDatabaseSelection } from "../../apps/desktop/src/lib/connection/connectionVisibleDatabases.ts";
import { connectionUsesVisibleSchemaFilter, filterDatabaseNamesForConnection, filterDatabaseNamesForVisiblePicker, filterSchemaNamesForConnection, filterSchemaNamesForVisiblePicker, normalizeVisibleSchemaSelection } from "../../apps/desktop/src/lib/database/visibleDatabases.ts";
import type { ConnectionConfig } from "../../apps/desktop/src/types/database.ts";

function config(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "conn",
    name: "Local",
    db_type: "mysql",
    driver_profile: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    database: undefined,
    visible_databases: undefined,
    transport_layers: [],
    connect_timeout_secs: 5,
    query_timeout_secs: 30,
    idle_timeout_secs: 60,
    ssl: false,
    ca_cert_path: "",
    client_cert_path: "",
    client_key_path: "",
    sysdba: false,
    jdbc_driver_paths: [],
    redis_sentinel_master: "",
    redis_sentinel_nodes: "",
    redis_sentinel_username: "",
    redis_sentinel_password: "",
    redis_sentinel_tls: false,
    redis_cluster_nodes: "",
    etcd_endpoints: "",
    ...overrides,
  };
}

test("draft visible database connection ids are namespaced", () => {
  assert.equal(buildDraftVisibleDatabasesConnectionId("abc"), "__visible_draft_abc");
});

test("initial selection uses configured visible databases when available", () => {
  assert.deepEqual(initialVisibleDatabaseSelection(["app", "analytics", "billing"], ["billing", "missing"]), ["billing"]);
});

test("initial selection uses default visible database names when no filter is configured", () => {
  assert.deepEqual(initialVisibleDatabaseSelection(["app", "mysql", "sys"], undefined, config()), ["app"]);
});

test("visible database picker ignores saved filters while keeping default system database hiding", () => {
  const databaseNames = ["app", "analytics", "mysql", "sys"];
  const connection = config({ visible_databases: ["app"] });
  assert.deepEqual(filterDatabaseNamesForVisiblePicker(databaseNames, connection), ["app", "analytics"]);
  assert.deepEqual(initialVisibleDatabaseSelection(databaseNames, connection.visible_databases, connection), ["app"]);
});

test("Redis visible database picker keeps every database and initial selection uses saved filters", () => {
  const databaseNames = ["0", "1", "2"];
  const connection = config({ db_type: "redis", driver_profile: "redis", visible_databases: ["0"] });
  assert.deepEqual(filterDatabaseNamesForVisiblePicker(databaseNames, connection), ["0", "1", "2"]);
  assert.deepEqual(initialVisibleDatabaseSelection(databaseNames, connection.visible_databases, connection), ["0"]);
});

test("connection database filtering still applies saved visible database filters for sidebar display", () => {
  assert.deepEqual(filterDatabaseNamesForConnection(["app", "analytics", "mysql", "sys"], config({ visible_databases: ["app"] })), ["app"]);
});

test("append visible database selection only when filter is enabled", () => {
  assert.deepEqual(appendVisibleDatabaseSelection(["app"], "analytics"), ["app", "analytics"]);
  assert.deepEqual(appendVisibleDatabaseSelection(["app", "analytics"], "analytics"), ["app", "analytics"]);
  assert.equal(appendVisibleDatabaseSelection(undefined, "analytics"), undefined);
});

test("append visible database selection trims new database names and ignores empty names", () => {
  assert.deepEqual(appendVisibleDatabaseSelection(["app"], " analytics "), ["app", "analytics"]);
  assert.deepEqual(appendVisibleDatabaseSelection(["app"], "   "), ["app"]);
});

test("ZooKeeper connections do not offer visible database selection", () => {
  assert.equal(connectionCanChooseVisibleDatabases(config({ db_type: "zookeeper" })), false);
});

test("Cloudflare D1 does not offer a visible database filter for its fixed main namespace", () => {
  assert.equal(connectionCanChooseVisibleDatabases(config({ db_type: "cloudflare-d1" })), false);
});

test("Turso does not offer a visible database filter for its fixed main namespace", () => {
  assert.equal(connectionCanChooseVisibleDatabases(config({ db_type: "turso" })), false);
});

test("non-database connection types do not offer visible database selection", () => {
  assert.equal(connectionCanChooseVisibleDatabases(config({ db_type: "mq" })), false);
  assert.equal(connectionCanChooseVisibleDatabases(config({ db_type: "nacos" })), false);
});

test("OceanBase Oracle uses schema filtering for visible object selection", () => {
  assert.equal(connectionUsesVisibleSchemaFilter(config({ db_type: "oceanbase-oracle" })), true);
  assert.equal(connectionUsesVisibleSchemaFilter(config({ db_type: "mysql", driver_profile: "oceanbase" })), false);
});

test("OceanBase Oracle applies Oracle system schema visibility rules", () => {
  const schemas = ["APP", "SYS", "SYSTEM", "APEX_240100", "FLOWS_240100", "APP$USER"];

  assert.deepEqual(filterSchemaNamesForVisiblePicker(schemas, config({ db_type: "oceanbase-oracle", username: "APP" })), ["APP"]);
  assert.deepEqual(filterSchemaNamesForVisiblePicker(schemas, config({ db_type: "oceanbase-oracle", username: "SYS" })), ["APP", "SYS"]);
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "oceanbase-oracle", show_system_schemas: true }), ""), schemas);
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "oceanbase-oracle", visible_schemas: { "": ["SYS", "APEX_240100", "FLOWS_240100", "APP$USER"] } }), ""), ["SYS", "APEX_240100", "FLOWS_240100", "APP$USER"]);
});

test("Oracle JDBC uses schema filtering for visible object selection", () => {
  const connection = config({
    db_type: "jdbc",
    driver_profile: "jdbc",
    connection_string: "jdbc:oracle:thin:@//127.0.0.1:1521/XE",
    username: "DBX_TEST",
  });

  assert.equal(connectionUsesVisibleSchemaFilter(connection), true);
  assert.deepEqual(filterSchemaNamesForConnection(["ANONYMOUS", "DBX_TEST", "SYS", "SYSTEM"], connection, ""), ["DBX_TEST"]);
});

test("Vastbase schema filters preserve ordinary schemas and explicit empty selections", () => {
  const schemas = ["public", "app"];
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "vastbase", database: "vastbase" }), "vastbase"), schemas);
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "vastbase", database: "vastbase", visible_schemas: { vastbase: [] } }), "vastbase"), []);
  assert.deepEqual(normalizeVisibleSchemaSelection([], schemas), []);
  assert.deepEqual(normalizeVisibleSchemaSelection(["app", "missing", "app", "public"], schemas), ["app", "public"]);
});

test("Dameng hides system schemas by default but keeps the login schema visible", () => {
  const schemas = ["APP", "SYS", "SYSDBA", "SYSDBO", "SYSAUDITOR"];
  assert.deepEqual(filterSchemaNamesForVisiblePicker(schemas, config({ db_type: "dameng", username: "APP" })), ["APP"]);
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "dameng", username: "SYSDBA" }), ""), ["APP", "SYSDBA"]);
  assert.deepEqual(filterSchemaNamesForConnection(schemas, config({ db_type: "dameng", username: "SYSDBO" }), ""), ["APP", "SYSDBO"]);
});

test("Dameng explicit schema filters can keep SYSDBA visible", () => {
  const connection = config({ db_type: "dameng", username: "APP", visible_schemas: { "": ["APP", "SYSDBA"] } });
  assert.deepEqual(filterSchemaNamesForConnection(["APP", "SYS", "SYSDBA"], connection, ""), ["APP", "SYSDBA"]);
});

test("Oracle keeps an existing DIP user visible", () => {
  assert.deepEqual(filterSchemaNamesForConnection(["DBX_TEST", "DIP", "SYSTEM"], config({ db_type: "oracle", database: "XE" }), "XE"), ["DBX_TEST", "DIP"]);
});

test("visible database selection is stale when connection target changes", () => {
  const previous = config({ host: "db.internal", visible_databases: ["app"] });
  assert.equal(visibleDatabaseSelectionIsStale(previous, config({ host: "db.internal" })), false);
  assert.equal(visibleDatabaseSelectionIsStale(previous, config({ host: "db2.internal" })), true);
  assert.equal(visibleDatabaseSelectionIsStale(previous, config({ username: "readonly" })), true);
  assert.equal(visibleDatabaseSelectionIsStale(previous, config({ database: "admin" })), true);
});

test("visible schema filters reset when the connection target changes", () => {
  const previous = config({ host: "db.internal", visible_schemas: { "": ["APP"] } });
  assert.equal(visibleObjectFiltersNeedReset(previous, config({ host: "db.internal", visible_schemas: { "": ["APP"] } })), false);
  assert.equal(visibleObjectFiltersNeedReset(previous, config({ host: "db2.internal", visible_schemas: { "": ["APP"] } })), true);
  assert.equal(visibleObjectFiltersNeedReset(previous, config({ host: "db2.internal" })), false);
});

test("visible database selection treats JDBC driver property changes as stale regardless of key order", () => {
  const previous = config({
    db_type: "jdbc",
    connection_string: "jdbc:dm://127.0.0.1:5236/MAIN",
    jdbc_driver_properties: { cipherPath: "/opt/sm", sm4Mode: "CBC" },
  });
  assert.equal(
    visibleDatabaseSelectionIsStale(
      previous,
      config({
        db_type: "jdbc",
        connection_string: "jdbc:dm://127.0.0.1:5236/MAIN",
        jdbc_driver_properties: { " sm4Mode ": "CBC", cipherPath: "/opt/sm", "   ": "ignored" },
      }),
    ),
    false,
  );
  assert.equal(
    visibleDatabaseSelectionIsStale(
      previous,
      config({
        db_type: "jdbc",
        connection_string: "jdbc:dm://127.0.0.1:5236/MAIN",
        jdbc_driver_properties: { cipherPath: "/opt/sm", sm4Mode: "ECB" },
      }),
    ),
    true,
  );
});

test("visible database filters survive compatible driver profile switches on the same server (#17400)", () => {
  const previous = config({ db_type: "mysql", driver_profile: "mysql", host: "db.internal", visible_databases: ["app", "billing"] });
  for (const driver_profile of ["polardb", "oceanbase", "tidb", "doris", "starrocks", "mariadb", "custom_mysql"]) {
    const current = config({ db_type: "mysql", driver_profile, host: "db.internal", visible_databases: ["app", "billing"] });
    assert.equal(visibleDatabaseSelectionIsStale(previous, current), false, driver_profile);
    assert.equal(visibleObjectFiltersNeedReset(previous, current), false, driver_profile);
  }

  // Non-JDBC profile variants that keep the same namespace family also keep schema filters.
  const oracle = config({ db_type: "oracle", driver_profile: "oracle", host: "ora.internal", visible_schemas: { "": ["APP"] } });
  assert.equal(visibleObjectFiltersNeedReset(oracle, config({ db_type: "oracle", driver_profile: "oci", host: "ora.internal", visible_schemas: { "": ["APP"] } })), false);
  const gauss = config({ db_type: "gaussdb", driver_profile: "gaussdb", host: "gauss.internal", visible_databases: ["app"] });
  assert.equal(visibleObjectFiltersNeedReset(gauss, config({ db_type: "gaussdb", driver_profile: "gaussdb-m", host: "gauss.internal", visible_databases: ["app"] })), false);

  // A changed database family still resets the filter, as does a changed target.
  assert.equal(visibleDatabaseSelectionIsStale(previous, config({ db_type: "postgres", driver_profile: "postgres", host: "db.internal", visible_databases: ["app", "billing"] })), true);
  assert.equal(visibleObjectFiltersNeedReset(previous, config({ db_type: "mysql", driver_profile: "polardb", host: "db2.internal", visible_databases: ["app", "billing"] })), true);
  assert.equal(visibleObjectFiltersNeedReset(previous, config({ db_type: "mysql", driver_profile: "polardb", username: "readonly", visible_databases: ["app", "billing"] })), true);
});

test("visible filters still reset when a generic JDBC driver profile changes", () => {
  const previous = config({ db_type: "jdbc", driver_profile: "jdbc", host: "db.internal", visible_databases: ["app"] });
  const current = config({ db_type: "jdbc", driver_profile: "oceanbase", host: "db.internal", visible_databases: ["app"] });
  assert.equal(visibleDatabaseSelectionIsStale(previous, current), true);
  assert.equal(visibleObjectFiltersNeedReset(previous, current), true);
});

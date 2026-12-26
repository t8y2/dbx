import { describe, expect, it } from "vitest";
import { buildAllDatabaseExportPlan, filterExportableSchemas, selectDatabaseExportSchema } from "@/lib/export/databaseExport";
import { XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE } from "@/lib/sidebar/xuguPublicSynonyms";

describe("database export schema selection", () => {
  it("hides Xugu synthetic tree scopes while preserving real schemas", () => {
    const schemas = ["APP_TEST", "GUEST", XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE];

    expect(filterExportableSchemas(schemas, "xugu")).toEqual(["APP_TEST", "GUEST"]);
  });

  it("does not apply Xugu filtering to other database types", () => {
    const schemas = ["APP_TEST", XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE];

    expect(filterExportableSchemas(schemas, "postgres")).toEqual(schemas);
  });

  it.each([
    { dialect: "MySQL", uri: "jdbc:mysql://db.example.com:3306/app", selected: "app" },
    { dialect: "MySQL DNS SRV", uri: " JDBC:MYSQL+SRV:replication://db.example.com/app ", selected: "app" },
    { dialect: "MariaDB", uri: "jdbc:mariadb://db.example.com/app", selected: "app" },
    { dialect: "StarRocks", uri: "jdbc:starrocks://db.example.com/app", selected: "app" },
    { dialect: "TDengine", uri: "jdbc:TAOS-RS://db.example.com/app", selected: "app" },
    { dialect: "SQLite", uri: "jdbc:sqlite:app.db", selected: "app" },
    { dialect: "Presto with a MySQL proxy hostname", uri: "jdbc:presto://mysql-proxy:8080/hive", selected: "" },
    { dialect: "unknown with a MySQL name in its URL", uri: "jdbc:example://db.example.com:9000/mysql?label=mysql", selected: "" },
    { dialect: "unknown with a MySQL label", uri: "jdbc:example://db.example.com:9000/app", driverLabel: "mysql", selected: "" },
    { dialect: "MySQL configured for schemas", uri: "jdbc:mysql://db.example.com/app?databaseTerm=SCHEMA", selected: "" },
    { dialect: "MariaDB configured for schemas", uri: "jdbc:mariadb://db.example.com/app?useCatalogTerm=schema", selected: "" },
    { dialect: "MySQL with separate schema properties", uri: "jdbc:mysql://db.example.com/app", params: " ;?databaseTerm=SCHEMA ", selected: "" },
    { dialect: "MariaDB with a separate namespace override", uri: "jdbc:mariadb://db.example.com/app?useCatalogTerm=schema", params: "useCatalogTerm=catalog", selected: "app" },
    { dialect: "MySQL with a Web credential placeholder", uri: "__DBX_SAVED_CREDENTIAL__:connection_string:test", driverLabel: "MySQL", selected: "" },
  ])("selects the expected schema for an empty $dialect JDBC response", ({ uri, params, driverLabel, selected }) => {
    expect(selectDatabaseExportSchema([], "", "app", { db_type: "jdbc", connection_string: uri, url_params: params, driver_label: driverLabel })).toBe(selected);
  });

  it.each([
    { schemas: ["other", "public", "review"], preferred: "review", selected: "review" },
    { schemas: ["other", "public"], preferred: "missing", selected: "public" },
    { schemas: ["other"], preferred: "", selected: "other" },
  ])("honors actual schemas before falling back to the database", ({ schemas, preferred, selected }) => {
    expect(selectDatabaseExportSchema(schemas, preferred, "app", { db_type: "jdbc", connection_string: "jdbc:mysql://db.example.com:3306/app" })).toBe(selected);
  });

  it("keeps the existing all-database export plan fallback for an empty schema list", () => {
    expect(buildAllDatabaseExportPlan({ databases: ["app"], schemaAware: true, dbType: "jdbc", schemasByDatabase: { app: [] } })).toEqual([{ database: "app", schema: "app", fileStem: "app", displayName: "app" }]);
  });

  it("excludes synthetic scopes from an all-database Xugu export plan", () => {
    expect(
      buildAllDatabaseExportPlan({
        databases: ["SHOP_DEMO"],
        schemaAware: true,
        dbType: "xugu",
        schemasByDatabase: {
          SHOP_DEMO: ["APP_TEST", XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE],
        },
      }),
    ).toEqual([
      {
        database: "SHOP_DEMO",
        schema: "APP_TEST",
        fileStem: "SHOP_DEMO",
        displayName: "SHOP_DEMO",
      },
    ]);
  });
});

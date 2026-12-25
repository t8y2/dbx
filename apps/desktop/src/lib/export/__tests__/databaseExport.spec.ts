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
    { dialect: "Presto", uri: "jdbc:presto://coordinator.example.com:8080/hive", selected: "" },
    { dialect: "unknown", uri: "jdbc:example://db.example.com:9000/app", selected: "" },
  ])("selects the expected schema for an empty $dialect JDBC response", ({ uri, selected }) => {
    expect(selectDatabaseExportSchema([], "", "app", { db_type: "jdbc", connection_string: uri })).toBe(selected);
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

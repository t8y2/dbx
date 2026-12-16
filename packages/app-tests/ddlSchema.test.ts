import { strict as assert } from "node:assert";
import { test } from "vitest";
import { applyDdlDatabaseQualifier } from "../../apps/desktop/src/lib/sql/ddlDisplay.ts";
import { applyDdlTextPreferences } from "../../apps/desktop/src/lib/sql/ddlPreferences.ts";
import { applyDdlSchemaQualifier, supportsDdlSchemaPreference } from "../../apps/desktop/src/lib/sql/ddlSchema.ts";

test("Oracle 11g DDL keeps and adds schema qualifiers across table, index, constraint, USING INDEX, and comments (#15020)", () => {
  assert.equal(supportsDdlSchemaPreference("oracle"), true);
  assert.equal(supportsDdlSchemaPreference("oceanbase-oracle"), true);
  assert.equal(supportsDdlSchemaPreference("postgres"), true);
  assert.equal(supportsDdlSchemaPreference("mysql"), false);

  const rawOracle = [
    'CREATE TABLE "EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID")) PCTFREE 10 TABLESPACE "USERS";',
    'CREATE UNIQUE INDEX "PK_EMP" ON "EMP" ("ID") TABLESPACE "USERS";',
    'ALTER TABLE "EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "PK_EMP" ENABLE;',
    "COMMENT ON TABLE \"EMP\" IS 'Employees';",
    'COMMENT ON COLUMN "EMP"."ID" IS \'Identifier\';',
  ].join("\n");

  const withSchema = applyDdlTextPreferences(rawOracle, "oracle", { includeDdlStorage: false, compactDdlSql: true, includeDdlSchema: true }, { dialect: "oracle", schema: "SCOTT", quoteIdentifiers: true });
  assert.equal(
    withSchema,
    [
      'CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID"));',
      'CREATE UNIQUE INDEX "SCOTT"."PK_EMP" ON "SCOTT"."EMP" ("ID");',
      'ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "SCOTT"."PK_EMP" ENABLE;',
      'COMMENT ON TABLE "SCOTT"."EMP" IS \'Employees\';',
      'COMMENT ON COLUMN "SCOTT"."EMP"."ID" IS \'Identifier\';',
    ].join("\n"),
  );

  const withoutSchema = applyDdlTextPreferences(withSchema, "oracle", { includeDdlStorage: false, compactDdlSql: true, includeDdlSchema: false }, { dialect: "oracle", schema: "SCOTT", quoteIdentifiers: true });
  assert.equal(
    withoutSchema,
    [
      'CREATE TABLE "EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID"));',
      'CREATE UNIQUE INDEX "PK_EMP" ON "EMP" ("ID");',
      'ALTER TABLE "EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "PK_EMP" ENABLE;',
      "COMMENT ON TABLE \"EMP\" IS 'Employees';",
      'COMMENT ON COLUMN "EMP"."ID" IS \'Identifier\';',
    ].join("\n"),
  );
});

test("PostgreSQL DDL qualifies ON table and ALTER TABLE ONLY without prefixing CREATE INDEX names", () => {
  const rawPg = ['CREATE TABLE "users" ("id" bigint);', 'CREATE INDEX "idx_users_id" ON "users" ("id");', 'ALTER TABLE ONLY "users" ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");'].join("\n");

  const qualified = applyDdlSchemaQualifier(rawPg, {
    dialect: "postgresql",
    databaseType: "postgres",
    includeSchema: true,
    schema: "app",
    quoteIdentifiers: true,
  });
  assert.equal(qualified, ['CREATE TABLE "app"."users" ("id" bigint);', 'CREATE INDEX "idx_users_id" ON "app"."users" ("id");', 'ALTER TABLE ONLY "app"."users" ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");'].join("\n"));
});

test("applyDdlDatabaseQualifier leaves MySQL unchanged when database-name option is disabled", () => {
  const mysql = "CREATE TABLE `app`.`users` (`id` int);";
  assert.equal(applyDdlDatabaseQualifier(mysql, "mysql", "mysql", false), "CREATE TABLE `users` (`id` int);");
  assert.equal(applyDdlDatabaseQualifier("CREATE TABLE `users` (`id` int);", "mysql", "mysql", true, "app"), mysql);
});

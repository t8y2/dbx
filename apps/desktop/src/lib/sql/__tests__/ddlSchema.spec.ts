import { describe, expect, it } from "vitest";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { applyDdlSchemaQualifier, supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import type { DatabaseType } from "@/types/database";

describe("supportsDdlSchemaPreference (#15020)", () => {
  it("enables schema qualification toggle for schema-aware engines whose schema qualifiers are toggleable", () => {
    const supported: DatabaseType[] = ["oracle", "oceanbase-oracle", "postgres", "dameng", "kingbase", "gaussdb", "opengauss", "yashandb", "oscar", "db2", "saphana", "redshift", "highgo", "vastbase"];
    for (const type of supported) {
      expect(supportsDdlSchemaPreference(type), type).toBe(true);
    }
  });

  it("disables schema qualification toggle for database-prefixed, three-part, and non-SQL engines", () => {
    const mariadb = effectiveDatabaseTypeForConnection({ db_type: "mysql", driver_profile: "mariadb" });
    expect(mariadb).toBe("mysql");
    const unsupported: Array<DatabaseType | undefined> = ["mysql", mariadb, "sqlite", "sqlserver", "snowflake", "trino", "prestosql", "doris", "starrocks", "mongodb", "redis", "iotdb", "spanner", "gbase8s", undefined];
    for (const type of unsupported) {
      expect(supportsDdlSchemaPreference(type), String(type)).toBe(false);
    }
  });
});

describe("applyDdlSchemaQualifier (#15020)", () => {
  it("qualifies unqualified Oracle 11g tables, indexes, constraints, USING INDEX, triggers, and comments", () => {
    const unqualified = [
      'CREATE TABLE "EMP" ("ID" NUMBER NOT NULL, "DEPT_ID" NUMBER, "EMAIL" VARCHAR2(100), CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID"), CONSTRAINT "UK_EMAIL" UNIQUE ("EMAIL") USING INDEX (CREATE UNIQUE INDEX "IDX_EMP_EMAIL" ON "EMP" ("EMAIL"))) TABLESPACE "USERS";',
      'CREATE UNIQUE INDEX "PK_EMP" ON "EMP" ("ID") TABLESPACE "USERS";',
      'CREATE BITMAP INDEX "BM_DEPT" ON "EMP" ("DEPT_ID");',
      'ALTER TABLE "EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "PK_EMP" ENABLE;',
      'ALTER TABLE "EMP" ADD CONSTRAINT "CK_ID" CHECK ("ID" > 0) USING INDEX PCTFREE 10 TABLESPACE "USERS" ENABLE;',
      'CREATE OR REPLACE EDITIONABLE TRIGGER "TRG_EMP_BI" BEFORE INSERT ON "EMP" FOR EACH ROW BEGIN NULL; END;',
      '/\nALTER TRIGGER "TRG_EMP_BI" ENABLE;',
      "COMMENT ON TABLE \"EMP\" IS 'Employees';",
      'COMMENT ON COLUMN "EMP"."ID" IS \'Primary key\';',
      "COMMENT ON MATERIALIZED VIEW \"MV_EMP\" IS 'Snapshot';",
      "COMMENT ON INDEX \"PK_EMP\" IS 'Primary index';",
    ].join("\n");

    const qualified = applyDdlSchemaQualifier(unqualified, {
      dialect: "oracle",
      databaseType: "oracle",
      includeSchema: true,
      schema: "SCOTT",
      quoteIdentifiers: true,
    });

    expect(qualified).toContain('CREATE TABLE "SCOTT"."EMP"');
    expect(qualified).toContain('REFERENCES "HR"."DEPT" ("ID")');
    expect(qualified).toContain('USING INDEX (CREATE UNIQUE INDEX "SCOTT"."IDX_EMP_EMAIL" ON "SCOTT"."EMP" ("EMAIL"))');
    expect(qualified).toContain('TABLESPACE "USERS"');
    expect(qualified).toContain('CREATE UNIQUE INDEX "SCOTT"."PK_EMP" ON "SCOTT"."EMP" ("ID")');
    expect(qualified).toContain('CREATE BITMAP INDEX "SCOTT"."BM_DEPT" ON "SCOTT"."EMP" ("DEPT_ID")');
    expect(qualified).toContain('ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "SCOTT"."PK_EMP" ENABLE;');
    // Option keywords after USING INDEX (PCTFREE, TABLESPACE) must never be mistaken for an index name.
    expect(qualified).toContain('ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "CK_ID" CHECK ("ID" > 0) USING INDEX PCTFREE 10 TABLESPACE "USERS" ENABLE;');
    expect(qualified).toContain('CREATE OR REPLACE EDITIONABLE TRIGGER "SCOTT"."TRG_EMP_BI" BEFORE INSERT ON "SCOTT"."EMP"');
    expect(qualified).toContain('ALTER TRIGGER "SCOTT"."TRG_EMP_BI" ENABLE;');
    expect(qualified).toContain('COMMENT ON TABLE "SCOTT"."EMP" IS \'Employees\';');
    expect(qualified).toContain('COMMENT ON COLUMN "SCOTT"."EMP"."ID" IS \'Primary key\';');
    expect(qualified).toContain('COMMENT ON MATERIALIZED VIEW "SCOTT"."MV_EMP" IS \'Snapshot\';');
    expect(qualified).toContain('COMMENT ON INDEX "SCOTT"."PK_EMP" IS \'Primary index\';');
  });

  it("omits schema qualifiers cleanly when includeSchema is false while preserving cross-schema FK references and tablespaces", () => {
    const qualified = [
      'CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID")) TABLESPACE "USERS";',
      'CREATE BITMAP INDEX "SCOTT"."BM_DEPT" ON "SCOTT"."EMP" ("DEPT_ID");',
      'ALTER TABLE "SCOTT"."EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "SCOTT"."PK_EMP" ENABLE;',
      'CREATE OR REPLACE TRIGGER "SCOTT"."TRG_EMP" BEFORE INSERT ON "SCOTT"."EMP" FOR EACH ROW BEGIN NULL; END;',
      '/\nALTER TRIGGER "SCOTT"."TRG_EMP" ENABLE;',
      'COMMENT ON TABLE "SCOTT"."EMP" IS \'Employees\';',
      'COMMENT ON COLUMN "SCOTT"."EMP"."ID" IS \'Primary key\';',
      'COMMENT ON MATERIALIZED VIEW "SCOTT"."MV_EMP" IS \'Snapshot\';',
    ].join("\n");

    const stripped = applyDdlSchemaQualifier(qualified, {
      dialect: "oracle",
      databaseType: "oracle",
      includeSchema: false,
      schema: "SCOTT",
    });

    expect(stripped).toBe(
      [
        'CREATE TABLE "EMP" ("ID" NUMBER, "DEPT_ID" NUMBER, CONSTRAINT "FK_DEPT" FOREIGN KEY ("DEPT_ID") REFERENCES "HR"."DEPT" ("ID")) TABLESPACE "USERS";',
        'CREATE BITMAP INDEX "BM_DEPT" ON "EMP" ("DEPT_ID");',
        'ALTER TABLE "EMP" ADD CONSTRAINT "PK_EMP" PRIMARY KEY ("ID") USING INDEX "PK_EMP" ENABLE;',
        'CREATE OR REPLACE TRIGGER "TRG_EMP" BEFORE INSERT ON "EMP" FOR EACH ROW BEGIN NULL; END;',
        '/\nALTER TRIGGER "TRG_EMP" ENABLE;',
        "COMMENT ON TABLE \"EMP\" IS 'Employees';",
        'COMMENT ON COLUMN "EMP"."ID" IS \'Primary key\';',
        "COMMENT ON MATERIALIZED VIEW \"MV_EMP\" IS 'Snapshot';",
      ].join("\n"),
    );
  });

  it("preserves cross-schema index owners and never blindly prefixes unqualified REFERENCES targets", () => {
    const ddl = ['CREATE TABLE "EMP" ("ID" NUMBER, "DEPT_ID" NUMBER REFERENCES "DEPT" ("ID"));', 'CREATE INDEX "ADMIN"."IDX_CROSS" ON "SCOTT"."EMP" ("ID");'].join("\n");

    const qualified = applyDdlSchemaQualifier(ddl, {
      dialect: "oracle",
      databaseType: "oracle",
      includeSchema: true,
      schema: "SCOTT",
      quoteIdentifiers: true,
    });

    expect(qualified).toBe(['CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER, "DEPT_ID" NUMBER REFERENCES "DEPT" ("ID"));', 'CREATE INDEX "ADMIN"."IDX_CROSS" ON "SCOTT"."EMP" ("ID");'].join("\n"));
  });

  it("respects quoteIdentifiers=false when formatting Oracle schema prefixes", () => {
    const ddl = "CREATE TABLE EMP (ID NUMBER);";
    expect(
      applyDdlSchemaQualifier(ddl, {
        dialect: "oracle",
        databaseType: "oracle",
        includeSchema: true,
        schema: "SCOTT",
        quoteIdentifiers: false,
      }),
    ).toBe("CREATE TABLE SCOTT.EMP (ID NUMBER);");

    expect(
      applyDdlSchemaQualifier(ddl, {
        dialect: "oracle",
        databaseType: "oracle",
        includeSchema: true,
        schema: "Mixed Schema",
        quoteIdentifiers: false,
      }),
    ).toBe('CREATE TABLE "Mixed Schema".EMP (ID NUMBER);');
  });

  it("qualifies OceanBase Oracle tables, indexes, and USING INDEX references", () => {
    const ddl = ['CREATE TABLE "ORDERS" ("ID" NUMBER);', 'CREATE INDEX "IDX_ORDERS_ID" ON "ORDERS" ("ID");', 'ALTER TABLE "ORDERS" ADD CONSTRAINT "PK_ORDERS" PRIMARY KEY ("ID") USING INDEX "IDX_ORDERS_ID";'].join("\n");

    const qualified = applyDdlSchemaQualifier(ddl, {
      dialect: "oracle",
      databaseType: "oceanbase-oracle",
      includeSchema: true,
      schema: "APP",
      quoteIdentifiers: true,
    });

    expect(qualified).toBe(['CREATE TABLE "APP"."ORDERS" ("ID" NUMBER);', 'CREATE INDEX "APP"."IDX_ORDERS_ID" ON "APP"."ORDERS" ("ID");', 'ALTER TABLE "APP"."ORDERS" ADD CONSTRAINT "PK_ORDERS" PRIMARY KEY ("ID") USING INDEX "APP"."IDX_ORDERS_ID";'].join("\n"));
  });

  it("qualifies the table after PostgreSQL ON ONLY and preserves the modifier in both directions", () => {
    const options = { dialect: "postgres", databaseType: "postgres", schema: "sales", includeSchema: true } as const;
    const bare = "CREATE INDEX ix ON ONLY orders (id);";
    const qualified = 'CREATE INDEX ix ON ONLY "sales".orders (id);';
    const explicit = "CREATE INDEX ix ON ONLY archive.orders (id);";
    expect(applyDdlSchemaQualifier(bare, options)).toBe(qualified);
    expect(applyDdlSchemaQualifier(explicit, options)).toBe(explicit);
    expect(applyDdlSchemaQualifier(qualified, { ...options, includeSchema: false })).toBe(bare);
    expect(applyDdlSchemaQualifier(bare, { ...options, includeSchema: false })).toBe(bare);
    expect(applyDdlSchemaQualifier('CREATE INDEX ix ON "ONLY" (id);', options)).toBe('CREATE INDEX ix ON "sales"."ONLY" (id);');
  });

  it("follows PostgreSQL rules: never prefixes CREATE INDEX or CREATE TRIGGER names, but qualifies ON table and ALTER TABLE ONLY", () => {
    const ddl = [
      'CREATE TABLE "orders" ("id" bigint);',
      'CREATE UNIQUE INDEX "idx_orders_id" ON "orders" ("id");',
      'ALTER TABLE ONLY "orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id");',
      'CREATE TRIGGER "trg_orders" BEFORE INSERT ON "orders" FOR EACH ROW EXECUTE FUNCTION touch_orders();',
      'COMMENT ON COLUMN "orders"."id" IS \'Order id\';',
    ].join("\n");

    const qualified = applyDdlSchemaQualifier(ddl, {
      dialect: "postgres",
      databaseType: "postgres",
      includeSchema: true,
      schema: "sales",
      quoteIdentifiers: true,
    });

    expect(qualified).toBe(
      [
        'CREATE TABLE "sales"."orders" ("id" bigint);',
        'CREATE UNIQUE INDEX "idx_orders_id" ON "sales"."orders" ("id");',
        'ALTER TABLE ONLY "sales"."orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id");',
        'CREATE TRIGGER "trg_orders" BEFORE INSERT ON "sales"."orders" FOR EACH ROW EXECUTE FUNCTION touch_orders();',
        'COMMENT ON COLUMN "sales"."orders"."id" IS \'Order id\';',
      ].join("\n"),
    );

    const stripped = applyDdlSchemaQualifier(qualified, {
      dialect: "postgres",
      databaseType: "postgres",
      includeSchema: false,
      schema: "sales",
    });
    expect(stripped).toBe(ddl);
  });

  it("composes schema qualification with Oracle storage stripping and compaction in applyDdlTextPreferences", () => {
    const raw = ['CREATE   TABLE "EMP" ("ID" NUMBER) PCTFREE 10 TABLESPACE "USERS";', "", 'CREATE   INDEX "IDX_EMP" ON "EMP" ("ID") TABLESPACE "USERS";', "", "COMMENT ON TABLE \"EMP\" IS 'Employees';"].join("\n");

    const withSchema = applyDdlTextPreferences(raw, "oracle", { includeDdlStorage: false, compactDdlSql: true, includeDdlSchema: true }, { dialect: "oracle", schema: "SCOTT", quoteIdentifiers: true });
    expect(withSchema).toBe(['CREATE TABLE "SCOTT"."EMP" ("ID" NUMBER);', 'CREATE INDEX "SCOTT"."IDX_EMP" ON "SCOTT"."EMP" ("ID");', 'COMMENT ON TABLE "SCOTT"."EMP" IS \'Employees\';'].join("\n"));

    const withoutSchema = applyDdlTextPreferences(withSchema, "oracle", { includeDdlStorage: false, compactDdlSql: true, includeDdlSchema: false }, { dialect: "oracle", schema: "SCOTT", quoteIdentifiers: true });
    expect(withoutSchema).toBe(['CREATE TABLE "EMP" ("ID" NUMBER);', 'CREATE INDEX "IDX_EMP" ON "EMP" ("ID");', "COMMENT ON TABLE \"EMP\" IS 'Employees';"].join("\n"));
  });
});

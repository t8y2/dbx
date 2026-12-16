import { describe, expect, it } from "vitest";
import { supportsTableStructureEditing } from "@/lib/database/databaseFeatureSupport";
import { canEditTableStructure, getTableStructureCapabilities, hasLocalTableColumnOrderChange, hasTableStructureDatabaseContext, isPhysicalTableColumnOrderChange, sanitizeStructureIndexesForCapabilities, supportsLocalTableColumnReorder } from "@/lib/table/tableStructureCapabilities";

describe("tableStructureCapabilities", () => {
  it("uses table rebuilds only for native SQLite connections", () => {
    expect(getTableStructureCapabilities("sqlite", "sqlite")).toMatchObject({
      alterStrategy: "sqlite-rebuild",
      alterExistingColumn: true,
      alterType: true,
    });

    for (const [databaseType, connectionType] of [
      ["rqlite", "rqlite"],
      ["turso", "turso"],
      ["sqlite", "jdbc"],
      ["sqlite", undefined],
    ] as const) {
      expect(getTableStructureCapabilities(databaseType, connectionType)).toMatchObject({
        alterStrategy: "none",
        alterExistingColumn: false,
        alterType: false,
      });
    }
  });

  it("marks databases with native ALTER COLUMN support as direct", () => {
    expect(getTableStructureCapabilities("mysql", "mysql").alterStrategy).toBe("direct");
    expect(getTableStructureCapabilities("postgres", "postgres").alterStrategy).toBe("direct");
  });

  it("narrows the Doris index features to what the backend can build", () => {
    expect(getTableStructureCapabilities("doris", "mysql")).toMatchObject({
      createIndex: true,
      dropIndex: true,
      rebuildIndex: false,
      indexType: false,
      indexComment: false,
    });
  });

  it("enables PostgreSQL index INCLUDE only for known supported versions", () => {
    expect(getTableStructureCapabilities("postgres", "postgres", "PostgreSQL 10.15 (Transwarp) on x86_64-pc-linux-gnu").indexInclude).toBe(false);
    expect(getTableStructureCapabilities("postgres", "postgres", "9.6.24").indexInclude).toBe(false);
    expect(getTableStructureCapabilities("postgres", "postgres", "11.0").indexInclude).toBe(true);
    expect(getTableStructureCapabilities("postgres", "postgres", "PostgreSQL 16.14").indexInclude).toBe(true);
    expect(getTableStructureCapabilities("postgres", "postgres", undefined).indexInclude).toBe(true);
    expect(getTableStructureCapabilities("postgres", "postgres", "unknown").indexInclude).toBe(true);
    expect(getTableStructureCapabilities("sqlserver", "sqlserver", "10.0").indexInclude).toBe(true);
  });

  it("enables concurrent index creation only for PostgreSQL", () => {
    // PostgreSQL (including pre-11 versions that disable INCLUDE) advertises it.
    expect(getTableStructureCapabilities("postgres", "postgres").indexConcurrent).toBe(true);
    expect(getTableStructureCapabilities("postgres", "postgres", "10.15").indexConcurrent).toBe(true);

    // PostgreSQL-family engines sharing the Postgres dialect stay off until verified.
    for (const databaseType of ["kingbase", "gaussdb", "opengauss", "highgo", "uxdb", "vastbase", "kwdb", "firebird"] as const) {
      expect(getTableStructureCapabilities(databaseType, databaseType).indexConcurrent).toBe(false);
    }

    // Unrelated engines never advertise it.
    for (const databaseType of ["mysql", "sqlite", "sqlserver", "oracle", "dameng", "duckdb", "questdb"] as const) {
      expect(getTableStructureCapabilities(databaseType, databaseType).indexConcurrent).toBe(false);
    }
  });

  it("removes unsupported included columns before SQL generation", () => {
    const index = {
      id: "new:index",
      name: "example_idx",
      columns: ["key_column"],
      isUnique: false,
      isPrimary: false,
      filter: "",
      indexType: "BTREE",
      includedColumns: ["included_column"],
      comment: "",
      markedForDrop: false,
    };

    const indexes = [index];
    const postgres10Indexes = sanitizeStructureIndexesForCapabilities(indexes, getTableStructureCapabilities("postgres", "postgres", "10.15"));
    expect(postgres10Indexes).not.toBe(indexes);
    expect(postgres10Indexes[0].includedColumns).toEqual([]);
    expect(index.includedColumns).toEqual(["included_column"]);

    const postgres11Indexes = sanitizeStructureIndexesForCapabilities(indexes, getTableStructureCapabilities("postgres", "postgres", "11.0"));
    expect(postgres11Indexes).toBe(indexes);
  });

  it("disables persisted comment editing for IRIS without disabling other structure changes", () => {
    expect(getTableStructureCapabilities("iris", "iris")).toMatchObject({
      comment: false,
      addColumn: true,
      dropColumn: true,
      renameColumn: true,
      alterType: true,
      alterNullability: true,
      alterDefault: true,
    });
    expect(getTableStructureCapabilities("oracle", "oracle").comment).toBe(true);
    expect(getTableStructureCapabilities("oceanbase-oracle", "oceanbase-oracle").comment).toBe(true);
    expect(getTableStructureCapabilities("dameng", "dameng").comment).toBe(true);
  });

  it("separates adding a primary key from replacing an existing one", () => {
    expect(getTableStructureCapabilities("dameng", "dameng")).toMatchObject({
      addPrimaryKey: true,
      alterPrimaryKey: true,
    });
    expect(getTableStructureCapabilities("oracle", "oracle")).toMatchObject({
      addPrimaryKey: true,
      alterPrimaryKey: false,
    });
    expect(getTableStructureCapabilities("sqlserver", "sqlserver")).toMatchObject({
      addPrimaryKey: true,
      alterPrimaryKey: true,
      foreignKey: true,
    });
    expect(getTableStructureCapabilities("oceanbase-oracle", "oceanbase-oracle")).toMatchObject({
      addPrimaryKey: true,
      alterPrimaryKey: false,
      foreignKey: false,
    });
    for (const databaseType of ["yashandb", "xugu", "iris"] as const) {
      expect(getTableStructureCapabilities(databaseType, databaseType)).toMatchObject({
        addPrimaryKey: false,
        alterPrimaryKey: false,
      });
    }
  });

  it("enables only the verified Inceptor column structure operations", () => {
    expect(getTableStructureCapabilities("transwarp", "transwarp")).toMatchObject({
      dialect: "mysql",
      alterStrategy: "direct",
      createTable: true,
      addColumn: true,
      dropColumn: false,
      renameColumn: true,
      alterExistingColumn: true,
      comment: true,
      createIndex: false,
      foreignKey: false,
    });
  });

  it("uses local-only column reordering for editable databases without physical reorder support", () => {
    for (const databaseType of ["sqlserver", "postgres", "sqlite", "oracle", "dameng", "duckdb", "informix"] as const) {
      expect(supportsLocalTableColumnReorder(databaseType, databaseType)).toBe(true);
    }

    for (const databaseType of ["mysql", "gbase", "clickhouse"] as const) {
      expect(supportsLocalTableColumnReorder(databaseType, databaseType)).toBe(false);
    }
    expect(supportsLocalTableColumnReorder("influxdb", "influxdb")).toBe(false);
  });

  it("does not treat local-only reordering as a database structure change", () => {
    expect(isPhysicalTableColumnOrderChange("sqlserver", "sqlserver", 0, 2)).toBe(false);
    expect(isPhysicalTableColumnOrderChange("postgres", "postgres", 0, 2)).toBe(false);
    expect(isPhysicalTableColumnOrderChange("mysql", "mysql", 0, 2)).toBe(true);
  });

  it("detects local order changes including newly added columns", () => {
    const first = { original: {}, originalPosition: 0 };
    const second = { original: {}, originalPosition: 1 };
    const added = {};

    expect(hasLocalTableColumnOrderChange([first, second, added])).toBe(false);
    expect(hasLocalTableColumnOrderChange([first, added, second])).toBe(true);
    expect(hasLocalTableColumnOrderChange([second, first, added])).toBe(true);
  });

  it("ignores dropped columns when comparing local order", () => {
    const first = { original: {}, originalPosition: 0 };
    const dropped = { original: {}, originalPosition: 1, markedForDrop: true };
    const third = { original: {}, originalPosition: 2 };

    expect(hasLocalTableColumnOrderChange([first, dropped, third])).toBe(false);
  });

  it("enables create-table for CnosDB without alter/index editing", () => {
    expect(getTableStructureCapabilities("cnosdb")).toMatchObject({
      createTable: true,
      addColumn: false,
      createIndex: false,
      foreignKey: false,
    });
    expect(canEditTableStructure("cnosdb")).toBe(true);
    expect(supportsTableStructureEditing("cnosdb")).toBe(true);
  });

  it("allows empty database context for single-database engines while keeping multi-database guards", () => {
    for (const databaseType of ["dameng", "oracle", "oceanbase-oracle"] as const) {
      expect(hasTableStructureDatabaseContext(databaseType, "", "SYSDBA")).toBe(true);
      expect(hasTableStructureDatabaseContext(databaseType, "")).toBe(true);
      expect(hasTableStructureDatabaseContext(databaseType, undefined)).toBe(false);
    }

    expect(hasTableStructureDatabaseContext("sundb", "", "PUBLIC")).toBe(true);
    expect(hasTableStructureDatabaseContext("sundb", "")).toBe(false);

    for (const databaseType of ["mysql", "postgres", "sqlserver"] as const) {
      expect(hasTableStructureDatabaseContext(databaseType, "")).toBe(false);
      expect(hasTableStructureDatabaseContext(databaseType, "", "public")).toBe(false);
      expect(hasTableStructureDatabaseContext(databaseType, "demo")).toBe(true);
    }
  });
});

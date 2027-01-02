import { describe, expect, it } from "vitest";
import {
  canEditStructuredTriggerDraft,
  canEditKingbaseAutoIncrement,
  cloneColumnDraftAsNew,
  combineDataTypeForDatabase,
  combineDataTypeForDatabaseWithLengthUnit,
  copySourceColumnDetails,
  createCopiedColumnDrafts,
  createColumnDrafts,
  createTriggerDrafts,
  dataTypeBaseInputValue,
  dataTypeLengthInputValue,
  dataTypeLengthUnitValue,
  DATA_TYPE_OPTIONS,
  defaultNewColumnDataType,
  displayColumnNameWithInvisibleCharacters,
  draftColumnNameForSql,
  getDataTypeLengthUnitOptions,
  getDefaultLengthForType,
  generateIndexName,
  generateUniqueIndexName,
  generateShortIndexName,
  generateUniqueShortIndexName,
  specialIndexColumnIssue,
  hasExistingColumnTypeChange,
  isDataTypeLengthDisabled,
  isDamengIdentityCompatibleDataType,
  isMysqlCharacterDataType,
  isMysqlEnumDataType,
  isSqlServerIdentityCompatibleDataType,
  matchesCopySourceColumnSearch,
  mysqlEnumDataType,
  parseExtraToColumnExtra,
  parseMysqlGeneratedColumnExtra,
  rehydrateColumnDraftsFromMetadata,
  resolveInsertColumnIndex,
  restoreCharacterLengthUnitsAfterSave,
  splitDataType,
  structureColumnCommentsForCopy,
  structureColumnNamesForCopy,
  tableStructureIdentifierComparisonKey,
  foldCreatedTableName,
} from "@/lib/table/tableStructureEditorState";

describe("tableStructureEditorState", () => {
  describe("index naming", () => {
    it("uses a lowercase type prefix and the initial field name", () => {
      expect(generateShortIndexName("Prop_Code")).toBe("idx_prop_code");
      expect(generateShortIndexName("email", { isUnique: true })).toBe("uk_email");
      expect(generateShortIndexName("title", { indexType: "FULLTEXT" })).toBe("ft_title");
      expect(generateShortIndexName("location", { indexType: "SPATIAL" })).toBe("sp_location");
      expect(generateShortIndexName("id", { isPrimary: true })).toBe("PRIMARY");
      expect(generateShortIndexName("")).toBe("");
    });

    it("keeps long names deterministic and distinguishes truncated column names", () => {
      const name = generateShortIndexName("a".repeat(90));
      expect(name).toHaveLength(63);
      expect(name).toMatch(/^idx_.*_[0-9a-f]{8}$/);
      expect(generateShortIndexName("a".repeat(90))).toBe(name);
      expect(generateShortIndexName("a".repeat(89) + "b")).not.toBe(name);
      expect(generateShortIndexName("a".repeat(90), { maxLength: 64 })).toHaveLength(64);
    });

    it("resolves case-insensitive collisions while retaining type prefixes and limits", () => {
      expect(generateUniqueShortIndexName("email", ["IDX_EMAIL", "idx_email_2"])).toBe("idx_email_3");
      expect(generateUniqueShortIndexName("email", ["UK_EMAIL"], { isUnique: true })).toBe("uk_email_2");
      const base = generateShortIndexName("a".repeat(90));
      const next = generateUniqueShortIndexName("a".repeat(90), [base]);
      expect(next).toHaveLength(63);
      expect(next).toMatch(/^idx_.*_[0-9a-f]{8}_2$/);
    });

    it("preserves legacy callers and table-qualified names for shared namespaces", () => {
      expect(generateIndexName("users", ["email"])).toBe("USERS_EMAIL_IDX");
      expect(generateIndexName("orders", ["email"])).toBe("ORDERS_EMAIL_IDX");
      expect(generateIndexName("users", ["email", "region"])).toBe("USERS_EMAIL_REGION_IDX");
      expect(generateUniqueIndexName("users", ["email"], ["USERS_EMAIL_IDX"])).toBe("USERS_EMAIL_IDX_2");
    });

    it("preserves Chinese field names and provides deterministic names for symbols", () => {
      const field = "\u5c5e\u6027";
      expect(generateShortIndexName(field)).toBe(`idx_${field}`);
      expect(generateUniqueShortIndexName(field, [`uk_${field}`], { isUnique: true })).toBe(`uk_${field}_2`);
      const longName = generateShortIndexName(field.repeat(40), { maxLength: 64 });
      expect(longName).toHaveLength(64);
      expect(longName).toMatch(/_[0-9a-f]{8}$/);
      expect(generateShortIndexName("---")).toMatch(/^idx_column_[0-9a-f]{8}$/);
      expect(generateShortIndexName("---")).not.toBe(generateShortIndexName("+++"));
      expect(generateShortIndexName("\u{10400}")).toMatch(/^idx_column_[0-9a-f]{8}$/);
    });
  });

  describe("special index columns", () => {
    const field = (dataType: string, isNullable = false) => ({ dataType, isNullable });

    it("allows composite text searches but rejects JSON, numbers, and unique fulltext", () => {
      expect(specialIndexColumnIssue("mysql", "FULLTEXT", [field("varchar(255)"), field("longtext")])).toBeNull();
      for (const type of ["json", "int", "blob"]) expect(specialIndexColumnIssue("mysql", "FULLTEXT", [field(type)])).toBe("fulltextIndexColumns");
      expect(specialIndexColumnIssue("mysql", "FULLTEXT", [field("text")], true)).toBe("specialIndexUnique");
    });

    it("requires one non-null geometry for MySQL spatial indexes", () => {
      expect(specialIndexColumnIssue("mysql", "SPATIAL", [field("point")])).toBeNull();
      expect(specialIndexColumnIssue("mysql", "SPATIAL", [field("polygon", true)])).toBe("spatialIndexNullable");
      expect(specialIndexColumnIssue("mysql", "SPATIAL", [field("point"), field("geometry")])).toBe("spatialIndexColumn");
      expect(specialIndexColumnIssue("mysql", "SPATIAL", [field("varchar(64)")])).toBe("spatialIndexColumn");
      expect(specialIndexColumnIssue("mysql", "SPATIAL", [field("geography")])).toBe("spatialIndexColumn");
      expect(specialIndexColumnIssue("sqlserver", "SPATIAL", [field("geography", true)])).toBeNull();
      expect(specialIndexColumnIssue("postgres", "GIST", [field("geometry", true)])).toBeNull();
    });
  });

  it("shows the length, precision and scale of Informix columns", () => {
    const columns = [
      { data_type: "CHAR", character_maximum_length: 8 },
      { data_type: "LVARCHAR", character_maximum_length: 2048 },
      { data_type: "DECIMAL", numeric_precision: 12, numeric_scale: 2 },
      { data_type: "DECIMAL", numeric_precision: 16 },
      { data_type: "MONEY", numeric_precision: 16, numeric_scale: 2 },
      { data_type: "INTEGER" },
    ].map((column, index) => ({ name: `value_${index}`, is_nullable: true, column_default: null, is_primary_key: false, ...column }));
    expect(createColumnDrafts(columns, "informix").map((column) => column.dataType)).toEqual(["CHAR(8)", "LVARCHAR(2048)", "DECIMAL(12,2)", "DECIMAL(16)", "MONEY(16,2)", "INTEGER"]);
    const money = { name: "price", data_type: "MONEY", is_nullable: true, column_default: null, is_primary_key: false, numeric_precision: 19, numeric_scale: 4 };
    expect(createColumnDrafts([money], "gbase8s")[0]?.dataType).toBe("MONEY(19,4)");
    expect(createColumnDrafts([money], "sqlserver")[0]?.dataType).toBe("MONEY");
  });

  describe("DuckDB type parameters", () => {
    it("does not populate, expose, or save modifiers for %s", () => {
      for (const baseType of [
        "TINYINT",
        "INT1",
        "SMALLINT",
        "INT2",
        "SHORT",
        "INT16",
        "INTEGER",
        "INT",
        "INT4",
        "SIGNED",
        "INTEGRAL",
        "INT32",
        "BIGINT",
        "INT8",
        "LONG",
        "OID",
        "INT64",
        "HUGEINT",
        "INT128",
        "UTINYINT",
        "UINT8",
        "USMALLINT",
        "UINT16",
        "UINTEGER",
        "UINT32",
        "UBIGINT",
        "UINT64",
        "UHUGEINT",
        "UINT128",
        "REAL",
        "FLOAT4",
        "DOUBLE",
        "DOUBLE PRECISION",
        "FLOAT8",
        "BOOLEAN",
        "BOOL",
        "LOGICAL",
        "BLOB",
        "BYTEA",
        "BINARY",
        "VARBINARY",
        "BIT",
        "BITSTRING",
        "VARINT",
        "BIGNUM",
        "DATE",
        "TIME",
        "TIME WITHOUT TIME ZONE",
        "TIME WITH TIME ZONE",
        "TIMETZ",
        "TIMESTAMPTZ",
        "TIMESTAMP WITH TIME ZONE",
        "TIMESTAMP_S",
        "TIMESTAMP_MS",
        "TIMESTAMP_NS",
        "UUID",
        "GUID",
        "JSON",
        "INTERVAL",
      ]) {
        expect(getDefaultLengthForType("duckdb", baseType)).toBe("");
        expect(isDataTypeLengthDisabled("duckdb", baseType)).toBe(true);
        expect(dataTypeLengthInputValue("duckdb", `${baseType}(11)`)).toBe("");
        expect(combineDataTypeForDatabase("duckdb", baseType, "11")).toBe(baseType);
        expect(combineDataTypeForDatabase("duckdb", baseType.toLowerCase(), "10,2")).toBe(baseType.toLowerCase());
      }
    });

    it("uses FLOAT mantissa precision instead of MySQL precision and scale", () => {
      expect(getDefaultLengthForType("duckdb", "FLOAT")).toBe("");
      expect(isDataTypeLengthDisabled("duckdb", "FLOAT")).toBe(false);
      for (const precision of ["1", "24", "25", "53"]) {
        expect(combineDataTypeForDatabase("duckdb", "FLOAT", precision)).toBe(`FLOAT(${precision})`);
        expect(dataTypeLengthInputValue("duckdb", `FLOAT(${precision})`)).toBe(precision);
      }
      for (const invalid of ["0", "54", "-1", "1.5", "10,2", "abc", "999999999999999999999999"]) {
        expect(combineDataTypeForDatabase("duckdb", "FLOAT", invalid)).toBe("FLOAT");
        expect(dataTypeLengthInputValue("duckdb", `FLOAT(${invalid})`)).toBe("");
      }
    });

    it("preserves supported %s parameters", () => {
      for (const [baseType, params] of [
        ["DECIMAL", "10,2"],
        ["NUMERIC", "38,0"],
        ["DEC", "12,3"],
        ["VARCHAR", "255"],
        ["CHAR", "1"],
        ["CHARACTER", "20"],
        ["CHARACTER VARYING", "20"],
        ["BPCHAR", "20"],
        ["STRING", "20"],
        ["TEXT", "20"],
        ["NVARCHAR", "20"],
        ["TIMESTAMP", "9"],
        ["DATETIME", "3"],
        ["TIMESTAMP_US", "3"],
      ]) {
        expect(isDataTypeLengthDisabled("duckdb", baseType)).toBe(false);
        expect(combineDataTypeForDatabase("duckdb", baseType, params)).toBe(`${baseType}(${params})`);
        expect(dataTypeLengthInputValue("duckdb", `${baseType}(${params})`)).toBe(params);
      }
    });

    it("normalizes stale scalar metadata without rewriting compound or user-defined types", () => {
      const cases = [
        ["INTEGER(11)", "INTEGER"],
        ["FLOAT(10,2)", "FLOAT"],
        ["FLOAT(53)", "FLOAT(53)"],
        ["DECIMAL(12,3)", "DECIMAL(12,3)"],
        ["VARCHAR(42)", "VARCHAR(42)"],
        ["DECIMAL(10,2)[]", "DECIMAL(10,2)[]"],
        ["INTEGER[3]", "INTEGER[3]"],
        ["STRUCT(id INTEGER, price DECIMAL(10,2))", "STRUCT(id INTEGER, price DECIMAL(10,2))"],
        ["MAP(VARCHAR, DECIMAL(10,2))", "MAP(VARCHAR, DECIMAL(10,2))"],
        ["UNION(id INTEGER, name VARCHAR)", "UNION(id INTEGER, name VARCHAR)"],
        ["ENUM('a', 'b')", "ENUM('a', 'b')"],
        ["custom_type(10)", "custom_type(10)"],
        ["main.INTEGER(11)", "main.INTEGER(11)"],
        ['"INTEGER"(11)', '"INTEGER"(11)'],
      ];
      for (const [dataType, expected] of cases) {
        const [draft] = createColumnDrafts([{ name: "value", data_type: dataType!, is_nullable: true, column_default: null, is_primary_key: false }], "duckdb");
        expect(draft?.dataType).toBe(expected);
        expect(draft?.original?.data_type).toBe(expected);
        expect(combineDataTypeForDatabase("duckdb", dataType!, "")).toBe(expected);
      }
    });

    it("retains temporal qualifiers instead of confusing them with length", () => {
      expect(dataTypeBaseInputValue("duckdb", "TIMESTAMP(6) WITH TIME ZONE")).toBe("TIMESTAMP WITH TIME ZONE");
      expect(dataTypeLengthInputValue("duckdb", "TIMESTAMP(6) WITH TIME ZONE")).toBe("");
      expect(combineDataTypeForDatabase("duckdb", "TIMESTAMP(6) WITH TIME ZONE", "")).toBe("TIMESTAMP WITH TIME ZONE");
      expect(combineDataTypeForDatabase("duckdb", "TIME(6) WITHOUT TIME ZONE", "")).toBe("TIME WITHOUT TIME ZONE");
      expect(dataTypeBaseInputValue("duckdb", "TIMESTAMP(3) WITHOUT TIME ZONE")).toBe("TIMESTAMP WITHOUT TIME ZONE");
      expect(dataTypeLengthInputValue("duckdb", "TIMESTAMP(3) WITHOUT TIME ZONE")).toBe("3");
      expect(combineDataTypeForDatabase("duckdb", "TIMESTAMP WITHOUT TIME ZONE", "3")).toBe("TIMESTAMP(3) WITHOUT TIME ZONE");
    });

    it("hydrates supported metadata precision without restoring fixed-type lengths", () => {
      const columns = [
        { data_type: "INTEGER", numeric_precision: 32 },
        { data_type: "BINARY", character_maximum_length: 255 },
        { data_type: "DECIMAL", numeric_precision: 12, numeric_scale: 3 },
        { data_type: "VARCHAR", character_maximum_length: 64 },
      ].map((column, index) => ({ name: `value_${index}`, is_nullable: true, column_default: null, is_primary_key: false, ...column }));
      expect(createColumnDrafts(columns, "duckdb").map((column) => column.dataType)).toEqual(["INTEGER", "BINARY", "DECIMAL(12,3)", "VARCHAR(64)"]);
    });

    it("keeps defaults and other dialects unchanged", () => {
      expect(defaultNewColumnDataType("duckdb")).toBe("TEXT");
      expect(getDefaultLengthForType("duckdb", "DECIMAL")).toBe("10,0");
      expect(getDefaultLengthForType("duckdb", "VARCHAR")).toBe("255");
      expect(getDefaultLengthForType("mysql", "INTEGER")).toBe("11");
      expect(getDefaultLengthForType("mysql", "FLOAT")).toBe("10,2");
      expect(combineDataTypeForDatabase("mysql", "INTEGER", "11")).toBe("INTEGER(11)");
      expect(combineDataTypeForDatabase("mysql", "FLOAT", "10,2")).toBe("FLOAT(10,2)");
      expect(combineDataTypeForDatabase("postgres", "INTEGER", "11")).toBe("INTEGER");
      expect(getDefaultLengthForType("postgres", "INTEGER")).toBe("11");
      expect(getDefaultLengthForType("sqlite", "INTEGER")).toBe("");
      expect(combineDataTypeForDatabase("sqlite", "INTEGER", "11")).toBe("INTEGER(11)");
      expect(isDataTypeLengthDisabled("duckdb", "custom_type")).toBe(false);
      expect(combineDataTypeForDatabase("duckdb", "custom_type", "10")).toBe("custom_type(10)");
      expect(combineDataTypeForDatabase("duckdb", "DECIMAL", "39,0")).toBe("DECIMAL(39,0)");
      expect(combineDataTypeForDatabase("duckdb", "VARCHAR", "-1")).toBe("VARCHAR(-1)");
    });
  });

  describe("Dameng temporal precision", () => {
    it("restores timestamp and time precision reported in DATA_SCALE", () => {
      const drafts = createColumnDrafts(
        [
          { name: "updated_at", data_type: "TIMESTAMP", numeric_scale: 6, is_nullable: true, column_default: null, is_primary_key: false },
          { name: "created_at", data_type: "TIMESTAMP", numeric_scale: 0, is_nullable: true, column_default: null, is_primary_key: false },
          { name: "clock_time", data_type: "TIME", numeric_scale: 3, is_nullable: true, column_default: null, is_primary_key: false },
        ],
        "dameng",
      );

      expect(drafts.map((column) => column.dataType)).toEqual(["TIMESTAMP(6)", "TIMESTAMP(0)", "TIME(3)"]);
      expect(drafts.map((column) => column.original?.data_type)).toEqual(drafts.map((column) => column.dataType));
      expect(hasExistingColumnTypeChange(drafts)).toBe(false);
    });
  });

  it("preserves Kingbase temporal qualifiers while editing precision and keeps JSON types distinct", () => {
    const types = ["timestamp(6) with time zone", "time(0) without time zone", "timestamp(0) with local time zone", "json", "jsonb", "json[]"];
    const drafts = createColumnDrafts(
      types.map((data_type, index) => ({ name: `c${index}`, data_type, is_nullable: true, column_default: null, is_primary_key: false })),
      "kingbase",
    );
    expect(drafts.map((column) => column.dataType)).toEqual(types);
    const base = drafts.map((column) => dataTypeBaseInputValue("kingbase", column.dataType));
    expect(base).toEqual(["timestamp with time zone", "time without time zone", "timestamp with local time zone", "json", "jsonb", "json[]"]);
    expect(dataTypeLengthInputValue("kingbase", drafts[1]!.dataType)).toBe("0");
    expect(combineDataTypeForDatabase("kingbase", base[0]!, "3")).toBe("timestamp(3) with time zone");
    expect(combineDataTypeForDatabase("kingbase", base[1]!, "3")).toBe("time(3) without time zone");
    expect(dataTypeLengthInputValue("kingbase", drafts[2]!.dataType)).toBe("0");
    expect(combineDataTypeForDatabase("kingbase", base[2]!, "3")).toBe("timestamp(3) with local time zone");
    expect(combineDataTypeForDatabase("kingbase", base[2]!, "0")).toBe("timestamp(0) with local time zone");
    expect(combineDataTypeForDatabase("kingbase", base[2]!, "7")).toBe("timestamp with local time zone");
  });

  describe("PostgreSQL temporal precision", () => {
    it("keeps the time-zone qualifier returned by PostgreSQL metadata", () => {
      const drafts = createColumnDrafts(
        [
          { name: "with_tz", data_type: "timestamp(6) with time zone", is_nullable: true, column_default: null, is_primary_key: false },
          { name: "without_tz", data_type: "timestamp(6) without time zone", is_nullable: true, column_default: null, is_primary_key: false },
        ],
        "postgres",
      );

      expect(drafts.map((column) => column.dataType)).toEqual(["timestamp(6) with time zone", "timestamp(6) without time zone"]);
      expect(drafts.map((column) => column.original?.data_type)).toEqual(drafts.map((column) => column.dataType));
      expect(hasExistingColumnTypeChange(drafts)).toBe(false);
      expect(dataTypeBaseInputValue("postgres", drafts[0]!.dataType)).toBe("timestamp with time zone");
      expect(dataTypeBaseInputValue("postgres", drafts[1]!.dataType)).toBe("timestamp without time zone");
      expect(dataTypeLengthInputValue("postgres", drafts[0]!.dataType)).toBe("6");
      expect(dataTypeLengthInputValue("postgres", drafts[1]!.dataType)).toBe("6");
      expect(combineDataTypeForDatabase("postgres", dataTypeBaseInputValue("postgres", drafts[0]!.dataType), "3")).toBe("timestamp(3) with time zone");
      expect(combineDataTypeForDatabase("postgres", dataTypeBaseInputValue("postgres", drafts[1]!.dataType), "3")).toBe("timestamp(3) without time zone");
    });

    it("rebuilds qualified timestamp precision without changing time-zone semantics", () => {
      expect(combineDataTypeForDatabase("postgres", "timestamp with time zone", "3")).toBe("timestamp(3) with time zone");
      expect(combineDataTypeForDatabase("postgres", "timestamp without time zone", "3")).toBe("timestamp(3) without time zone");
      expect(combineDataTypeForDatabase("postgres", "timestamptz", "3")).toBe("timestamptz(3)");
      expect(combineDataTypeForDatabase("postgres", "timestamp", "3")).toBe("timestamp(3)");
    });

    it("does not reinterpret temporal arrays, domains, or user-defined types as scalar timestamps", () => {
      expect(dataTypeBaseInputValue("postgres", "timestamp(6) with time zone[]")).toBe("timestamp with time zone[]");
      expect(dataTypeLengthInputValue("postgres", "timestamp(6) with time zone[]")).toBe("");
      expect(dataTypeBaseInputValue("postgres", "timestamptz(6)[][]")).toBe("timestamptz[][]");
      expect(dataTypeLengthInputValue("postgres", "timestamptz(6)[][]")).toBe("");

      const metadataTypes = ["audit.timestamp_domain", 'audit."timestamp"', "custom_timestamp(6)"];
      const drafts = createColumnDrafts(
        metadataTypes.map((dataType, index) => ({ name: `custom_${index}`, data_type: dataType, is_nullable: true, column_default: null, is_primary_key: false })),
        "postgres",
      );
      expect(drafts.map((column) => column.dataType)).toEqual(metadataTypes);
    });
  });

  it("keeps quoted mixed-case identifiers distinct when detecting copied-column duplicates", () => {
    const postgresNames = new Set([tableStructureIdentifierComparisonKey("Foo", "postgres")]);
    expect(postgresNames.has(tableStructureIdentifierComparisonKey("foo", "postgres"))).toBe(false);

    const oracleNames = new Set([tableStructureIdentifierComparisonKey("Foo", "oracle")]);
    expect(oracleNames.has(tableStructureIdentifierComparisonKey("FOO", "oracle"))).toBe(false);

    const mysqlNames = new Set([tableStructureIdentifierComparisonKey("Foo", "mysql")]);
    expect(mysqlNames.has(tableStructureIdentifierComparisonKey("foo", "mysql"))).toBe(true);

    const jdbcNames = new Set([tableStructureIdentifierComparisonKey("Foo", "jdbc", { unquotedIdentifierCase: "lower", quotedIdentifierCase: "mixed" })]);
    expect(jdbcNames.has(tableStructureIdentifierComparisonKey("foo", "jdbc", { unquotedIdentifierCase: "lower", quotedIdentifierCase: "mixed" }))).toBe(false);
  });

  describe("foldCreatedTableName", () => {
    it("folds plain Oracle names to upper case and trims surrounding whitespace", () => {
      expect(foldCreatedTableName("MyTable", "oracle")).toBe("MYTABLE");
      expect(foldCreatedTableName("  MyTable  ", "oracle")).toBe("MYTABLE");
      expect(foldCreatedTableName("order_items$", "oracle")).toBe("ORDER_ITEMS$");
      expect(foldCreatedTableName("t#1", "oracle")).toBe("T#1");
    });

    it("keeps Oracle names that the DDL generator must quote unchanged", () => {
      // A leading digit, spaces or special characters force quoting, and a
      // quoted identifier keeps its exact spelling on the server.
      expect(foldCreatedTableName("1MyTable", "oracle")).toBe("1MyTable");
      expect(foldCreatedTableName("my table", "oracle")).toBe("my table");
      expect(foldCreatedTableName("МойТable", "oracle")).toBe("МойТable");
      expect(foldCreatedTableName("", "oracle")).toBe("");
    });

    it("folds plain Informix-family names to lower case and keeps quoted ones unchanged", () => {
      expect(foldCreatedTableName("MyTable", "informix")).toBe("mytable");
      expect(foldCreatedTableName("  MyTable  ", "informix")).toBe("mytable");
      expect(foldCreatedTableName("_t1$", "informix")).toBe("_t1$");
      expect(foldCreatedTableName("1MyTable", "informix")).toBe("1MyTable");
      expect(foldCreatedTableName("my table", "informix")).toBe("my table");
    });

    it("preserves names exactly on dialects that quote new identifiers", () => {
      for (const databaseType of ["postgres", "mysql", "sqlserver", "dameng", "oceanbase-oracle", undefined] as const) {
        expect(foldCreatedTableName("MyTable", databaseType)).toBe("MyTable");
        expect(foldCreatedTableName("  MyTable  ", databaseType)).toBe("MyTable");
        expect(foldCreatedTableName("1MyTable", databaseType)).toBe("1MyTable");
      }
    });
  });

  it("allows existing Oracle trigger drafts to be edited only when the source is a plain body", () => {
    const [existing, unstructured, missingSource] = createTriggerDrafts([
      { name: "ORDERS_AUDIT", timing: "AFTER EACH ROW", event: "INSERT OR UPDATE", statement: "BEGIN NULL; END;", enabled: false },
      { name: "ORDERS_WHEN", timing: "BEFORE EACH ROW", event: "INSERT", statement: "TRIGGER ORDERS_WHEN\nBEFORE INSERT ON ORDERS\nFOR EACH ROW\nWHEN (NEW.ID > 0)\nBEGIN NULL; END;" },
      { name: "ORDERS_EMPTY", timing: "BEFORE EACH ROW", event: "INSERT" },
    ]);
    if (!existing || !unstructured || !missingSource) throw new Error("expected existing trigger drafts");

    expect(existing.enabled).toBe(false);
    expect(canEditStructuredTriggerDraft("oracle", existing)).toBe(true);
    expect(canEditStructuredTriggerDraft("oracle", unstructured)).toBe(false);
    expect(canEditStructuredTriggerDraft("oracle", missingSource)).toBe(false);
    expect(canEditStructuredTriggerDraft(undefined, existing)).toBe(false);
    expect(canEditStructuredTriggerDraft("mysql", existing)).toBe(true);
    expect(canEditStructuredTriggerDraft("sqlserver", existing)).toBe(true);
    expect(
      canEditStructuredTriggerDraft("oracle", {
        id: "new:trigger",
        name: "ORDERS_AUDIT",
        timing: "AFTER EACH ROW",
        event: "INSERT",
        statement: "BEGIN NULL; END;",
        markedForDrop: false,
      }),
    ).toBe(true);
  });

  it("allows existing Dameng trigger drafts to be edited only without a WHEN clause or complete source", () => {
    const [existing, withCondition, completeSource] = createTriggerDrafts([
      { name: "ORDERS_AUDIT", timing: "AFTER EACH ROW", event: "INSERT", statement: "BEGIN NULL; END;", enabled: true },
      {
        name: "ORDERS_WHEN",
        timing: "BEFORE EACH ROW",
        event: "INSERT",
        statement: "BEGIN NULL; END;",
        condition: "NEW.ID > 0",
      },
      {
        name: "ORDERS_FULL",
        timing: "BEFORE EACH ROW",
        event: "INSERT",
        statement: 'CREATE OR REPLACE TRIGGER "APP"."ORDERS_FULL" BEFORE INSERT ON "APP"."ORDERS" FOR EACH ROW BEGIN NULL; END;',
      },
    ]);
    if (!existing || !withCondition || !completeSource) throw new Error("expected existing trigger drafts");

    expect(canEditStructuredTriggerDraft("dameng", existing)).toBe(true);
    expect(canEditStructuredTriggerDraft("dameng", withCondition)).toBe(false);
    expect(canEditStructuredTriggerDraft("dameng", completeSource)).toBe(false);
    expect(
      canEditStructuredTriggerDraft("dameng", {
        id: "new:trigger",
        name: "ORDERS_AUDIT",
        timing: "AFTER EACH ROW",
        event: "INSERT",
        statement: "BEGIN NULL; END;",
        markedForDrop: false,
      }),
    ).toBe(true);
  });

  it("hydrates Kingbase type parameters returned separately from the data type", () => {
    const columns = createColumnDrafts(
      [
        {
          name: "display_name",
          data_type: "varchar",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
          character_maximum_length: 255,
        },
        {
          name: "fixed_code",
          data_type: "bpchar",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
          character_maximum_length: 32,
        },
        {
          name: "amount",
          data_type: "numeric",
          is_nullable: false,
          column_default: null,
          is_primary_key: false,
          extra: null,
          numeric_precision: 12,
          numeric_scale: 2,
        },
        {
          name: "attempts",
          data_type: "integer",
          is_nullable: false,
          column_default: null,
          is_primary_key: false,
          extra: null,
          numeric_precision: 32,
          numeric_scale: 0,
        },
        {
          name: "code",
          data_type: "character varying(64)",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
          character_maximum_length: 64,
        },
      ],
      "kingbase",
    );

    expect(columns.map((column) => column.dataType)).toEqual(["varchar(255)", "bpchar(32)", "numeric(12,2)", "integer", "character varying(64)"]);
    expect(columns.map((column) => column.original?.data_type)).toEqual(["varchar(255)", "bpchar(32)", "numeric(12,2)", "integer", "character varying(64)"]);
    expect(dataTypeLengthInputValue("kingbase", columns[0]?.dataType ?? "")).toBe("255");
    expect(dataTypeLengthInputValue("kingbase", columns[1]?.dataType ?? "")).toBe("32");
  });

  it("turns copied metadata into new column drafts instead of existing columns", () => {
    const copied = createCopiedColumnDrafts(
      [
        {
          name: "display_name",
          data_type: "varchar",
          is_nullable: false,
          column_default: "'anonymous'",
          is_primary_key: true,
          extra: "auto_increment",
          comment: "Visible name",
          character_maximum_length: 255,
        },
      ],
      "mysql",
      () => "copied-column",
    );

    expect(copied).toEqual([
      expect.objectContaining({
        id: "new:copied-column",
        name: "display_name",
        dataType: "varchar(255)",
        defaultValue: "'anonymous'",
        comment: "Visible name",
        isPrimaryKey: false,
        extra: {},
      }),
    ]);
    expect(copied[0]?.original).toBeUndefined();
    expect(copied[0]?.originalPosition).toBeUndefined();
  });

  it("clones an editable field into an independent new column", () => {
    const [source] = createColumnDrafts(
      [
        {
          name: "status",
          data_type: "enum",
          enum_values: ["draft", "published"],
          is_nullable: false,
          column_default: "'draft'",
          is_primary_key: false,
          extra: "on update current_timestamp",
          comment: "Publication status",
        },
      ],
      "mysql",
    );
    const copied = cloneColumnDraftAsNew(source!, () => "copied-column");

    expect(copied).toMatchObject({
      id: "new:copied-column",
      name: "status",
      enumValues: ["draft", "published"],
      extra: { onUpdateCurrentTimestamp: true },
      markedForDrop: false,
    });
    expect(copied.original).toBeUndefined();
    expect(copied.originalPosition).toBeUndefined();

    source!.isPrimaryKey = true;
    source!.extra.autoIncrement = true;
    source!.extra.identity = { generation: "ALWAYS" };
    const copiedKeyColumn = cloneColumnDraftAsNew(source!, () => "copied-key-column");
    expect(copiedKeyColumn.isPrimaryKey).toBe(false);
    expect(copiedKeyColumn.extra.autoIncrement).toBeUndefined();
    expect(copiedKeyColumn.extra.identity).toBeUndefined();

    copied.enumValues?.push("archived");
    copied.extra.onUpdateCurrentTimestamp = false;
    expect(source?.enumValues).toEqual(["draft", "published"]);
    expect(source?.extra.onUpdateCurrentTimestamp).toBe(true);
  });

  it("round trips a Kingbase MySQL primary key without inferring AUTO_INCREMENT from defaults", () => {
    const [key, other] = createColumnDrafts(
      [
        { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: "AUTO_INCREMENT" },
        { name: "code", data_type: "bigint", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      ],
      "kingbase",
    );
    expect(key!.extra).toEqual({ autoIncrement: true });
    expect(canEditKingbaseAutoIncrement(key!, [key!, other!])).toBe(true);
    expect(canEditKingbaseAutoIncrement(other!, [key!, other!])).toBe(false);
    key!.extra.autoIncrement = false;
    expect(canEditKingbaseAutoIncrement(other!, [key!, other!])).toBe(false);
    expect(canEditKingbaseAutoIncrement(other!, [other!, key!])).toBe(true);
    other!.name = "renamed_code";
    expect(canEditKingbaseAutoIncrement(other!, [key!, other!], other!)).toBe(true);
    expect(canEditKingbaseAutoIncrement(key!, [key!, other!], other!)).toBe(false);
    other!.defaultValue = "nextval('code_seq')";
    expect(canEditKingbaseAutoIncrement(other!, [other!, key!])).toBe(false);
    expect(parseExtraToColumnExtra("auto_increment", "postgres")).toEqual({});
  });

  it("parses Kingbase SQLServer compatibility identity metadata", () => {
    expect(parseExtraToColumnExtra("identity(10, 2)", "kingbase")).toEqual({
      autoIncrement: true,
      identity: { seed: 10, increment: 2 },
    });
    expect(parseExtraToColumnExtra("generated always as identity", "kingbase")).toEqual({
      identity: { generation: "ALWAYS" },
    });
    expect(parseExtraToColumnExtra("identity(1,1)", "postgres")).toEqual({});
  });

  it("parses mysql generated-column metadata into the editable extra", () => {
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS (`price` * `quantity`) STORED", "mysql")).toEqual({
      generated: { expression: "`price` * `quantity`", storage: "STORED" },
    });
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS (lower(`name`)) VIRTUAL", "mysql")).toEqual({
      generated: { expression: "lower(`name`)", storage: "VIRTUAL" },
    });
    // MariaDB PERSISTENT normalizes to STORED, matching the backend introspection.
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS (`a` + 1) PERSISTENT", "mysql")).toEqual({
      generated: { expression: "`a` + 1", storage: "STORED" },
    });
    // Storage omitted: MySQL defaults to VIRTUAL.
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS (json_extract(`doc`, '$.x'))", "mysql")).toEqual({
      generated: { expression: "json_extract(`doc`, '$.x')", storage: "VIRTUAL" },
    });
    // Plain columns and identity columns stay untouched.
    expect(parseMysqlGeneratedColumnExtra("auto_increment")).toBeUndefined();
    expect(parseMysqlGeneratedColumnExtra("GENERATED ALWAYS AS IDENTITY")).toBeUndefined();
    expect(parseMysqlGeneratedColumnExtra("")).toBeUndefined();
    // Identity extras for postgres must not leak into the mysql branch.
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS IDENTITY", "postgres")).toEqual({
      identity: { generation: "ALWAYS" },
    });
    // Other dialects never parse mysql generated columns.
    expect(parseExtraToColumnExtra("GENERATED ALWAYS AS (1) STORED", "sqlite")).toEqual({});
  });

  it("keeps mysql unsigned attributes in the editable base type", () => {
    expect(splitDataType("int(11) unsigned")).toEqual({ baseType: "int unsigned", params: "11" });
    expect(splitDataType("bigint(20) unsigned zerofill")).toEqual({
      baseType: "bigint unsigned zerofill",
      params: "20",
    });
  });

  it("combines mysql unsigned type choices with the length field", () => {
    expect(combineDataTypeForDatabase("mysql", "int unsigned", "11")).toBe("int(11) unsigned");
    expect(combineDataTypeForDatabase("mysql", "bigint unsigned zerofill", "20")).toBe("bigint(20) unsigned zerofill");
  });

  it("does not expose mysql enum or set values as editable length", () => {
    const dataType = "enum('purchase_in','sale_out','return_in','adjustment_out','transfer_in','transfer_out')";

    expect(splitDataType(dataType)).toEqual({
      baseType: "enum",
      params: "'purchase_in','sale_out','return_in','adjustment_out','transfer_in','transfer_out'",
    });
    expect(isDataTypeLengthDisabled("mysql", "enum")).toBe(true);
    expect(isDataTypeLengthDisabled("mysql", "set")).toBe(true);
    expect(dataTypeLengthInputValue("mysql", dataType)).toBe("");
    expect(dataTypeLengthInputValue("mysql", "set('manual','auto')")).toBe("");
  });

  it("hydrates mysql enum values into an editable canonical type", () => {
    const [draft] = createColumnDrafts(
      [
        {
          name: "status",
          data_type: "enum",
          enum_values: ["", "pending", "it's", "path\\name"],
          is_nullable: false,
          column_default: "'pending'",
          is_primary_key: false,
          extra: null,
        },
      ],
      "mysql",
    );

    expect(draft?.enumValues).toEqual(["", "pending", "it's", "path\\name"]);
    expect(draft?.dataType).toBe("enum('','pending','it''s','path\\\\name')");
    expect(draft?.original?.data_type).toBe(draft?.dataType);
  });

  it("builds mysql enum types without confusing values with length", () => {
    expect(isMysqlEnumDataType("mysql", "ENUM('a','b')")).toBe(true);
    expect(isMysqlEnumDataType("postgres", "enum")).toBe(false);
    expect(mysqlEnumDataType(["", "a'b", "a\\b"])).toBe("enum('','a''b','a\\\\b')");
  });

  it("rehydrates enum values into drafts saved before enum editing existed", () => {
    const metadata = {
      name: "status",
      data_type: "enum",
      enum_values: ["pending", "active"],
      is_nullable: false,
      column_default: "'pending'",
      is_primary_key: false,
      extra: null,
    };
    const [legacyDraft] = createColumnDrafts([metadata], "mysql");
    legacyDraft!.dataType = "enum";
    legacyDraft!.enumValues = undefined;
    legacyDraft!.original = { ...metadata };

    const [rehydrated] = rehydrateColumnDraftsFromMetadata([legacyDraft!], [metadata], "mysql");

    expect(rehydrated?.enumValues).toEqual(["pending", "active"]);
    expect(rehydrated?.dataType).toBe("enum('pending','active')");
    expect(rehydrated?.original?.data_type).toBe("enum('pending','active')");
  });

  it("does not expose Oracle-like integer display widths as editable length", () => {
    expect(isDataTypeLengthDisabled("dameng", "integer")).toBe(true);
    expect(dataTypeLengthInputValue("dameng", "integer(11)")).toBe("");
    expect(combineDataTypeForDatabase("dameng", "integer", "11")).toBe("integer");
    expect(combineDataTypeForDatabase("oracle", "number", "10,0")).toBe("number(10,0)");
    expect(combineDataTypeForDatabase("mysql", "integer", "11")).toBe("integer(11)");
  });

  it("offers BYTE and CHAR units for supported Oracle-family character types", () => {
    expect(getDataTypeLengthUnitOptions("dameng", "varchar2(255 CHAR)")).toEqual(["BYTE", "CHAR"]);
    expect(getDataTypeLengthUnitOptions("dameng", "varchar(255)")).toEqual(["BYTE", "CHAR"]);
    expect(getDataTypeLengthUnitOptions("dameng", "char(10 BYTE)")).toEqual(["BYTE", "CHAR"]);

    expect(getDataTypeLengthUnitOptions("dameng", "nchar(10)")).toEqual([]);
    expect(getDataTypeLengthUnitOptions("dameng", "nvarchar2(10)")).toEqual([]);
    expect(getDataTypeLengthUnitOptions("dameng", "number(10,0)")).toEqual([]);
    expect(getDataTypeLengthUnitOptions("oracle", "varchar2(255 CHAR)")).toEqual(["BYTE", "CHAR"]);
    expect(getDataTypeLengthUnitOptions("oracle", "char(10 BYTE)")).toEqual(["BYTE", "CHAR"]);
    expect(getDataTypeLengthUnitOptions("oracle", "nvarchar2(10)")).toEqual([]);
    expect(getDataTypeLengthUnitOptions("mysql", "varchar(255)")).toEqual([]);
  });

  it("separates and reconstructs Dameng character length units", () => {
    expect(dataTypeLengthInputValue("dameng", "varchar2(255 char)")).toBe("255");
    expect(dataTypeLengthUnitValue("dameng", "varchar2(255 char)")).toBe("CHAR");
    expect(dataTypeLengthInputValue("dameng", "char(10 BYTE)")).toBe("10");
    expect(dataTypeLengthUnitValue("dameng", "char(10 BYTE)")).toBe("BYTE");

    expect(combineDataTypeForDatabaseWithLengthUnit("dameng", "varchar2", "255", "CHAR")).toBe("varchar2(255 CHAR)");
    expect(combineDataTypeForDatabaseWithLengthUnit("dameng", "varchar", "64", "byte")).toBe("varchar(64 BYTE)");
    expect(combineDataTypeForDatabaseWithLengthUnit("dameng", "char", "", "CHAR")).toBe("char");
    expect(combineDataTypeForDatabaseWithLengthUnit("dameng", "varchar2", "255", "")).toBe("varchar2(255)");
  });

  it("separates and reconstructs %s character length units", () => {
    for (const databaseType of ["oracle", "oceanbase-oracle"] as const) {
      expect(dataTypeLengthInputValue(databaseType, "VARCHAR2(255 CHAR)")).toBe("255");
      expect(dataTypeLengthUnitValue(databaseType, "VARCHAR2(255 CHAR)")).toBe("CHAR");
      expect(combineDataTypeForDatabaseWithLengthUnit(databaseType, "VARCHAR2", "64", "BYTE")).toBe("VARCHAR2(64 BYTE)");
      expect(getDataTypeLengthUnitOptions(databaseType, "NVARCHAR2(10)")).toEqual([]);
    }
  });

  it("does not reinterpret unsupported length parameters or dialects", () => {
    expect(dataTypeLengthInputValue("dameng", "varchar2(255 WORD)")).toBe("255 WORD");
    expect(dataTypeLengthUnitValue("dameng", "varchar2(255 WORD)")).toBe("");
    expect(combineDataTypeForDatabaseWithLengthUnit("mysql", "varchar", "255", "CHAR")).toBe("varchar(255)");
    expect(combineDataTypeForDatabaseWithLengthUnit("dameng", "nvarchar2", "20", "BYTE")).toBe("nvarchar2(20)");
  });

  it("keeps a saved Dameng length unit when an older agent omits it during post-save refresh", () => {
    const [legacyAgentDraft] = createColumnDrafts(
      [
        {
          name: "DISPLAY_NAME",
          data_type: "VARCHAR2(255)",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
        },
      ],
      "dameng",
    );

    const [restored] = restoreCharacterLengthUnitsAfterSave("dameng", [legacyAgentDraft!], new Map([["display_name", "VARCHAR2(255 CHAR)"]]));

    expect(restored?.dataType).toBe("VARCHAR2(255 CHAR)");
    expect(restored?.original?.data_type).toBe("VARCHAR2(255 CHAR)");
  });

  it("prefers live Dameng metadata when the agent returns an explicit length unit", () => {
    const [liveDraft] = createColumnDrafts(
      [
        {
          name: "DISPLAY_NAME",
          data_type: "VARCHAR2(255 BYTE)",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
        },
      ],
      "dameng",
    );

    const [restored] = restoreCharacterLengthUnitsAfterSave("dameng", [liveDraft!], new Map([["display_name", "VARCHAR2(255 CHAR)"]]));

    expect(restored?.dataType).toBe("VARCHAR2(255 BYTE)");
    expect(restored?.original?.data_type).toBe("VARCHAR2(255 BYTE)");
  });

  it("keeps a saved %s length unit when refreshed metadata omits it", () => {
    for (const databaseType of ["oracle", "oceanbase-oracle"] as const) {
      const [legacyAgentDraft] = createColumnDrafts([{ name: "DISPLAY_NAME", data_type: "VARCHAR2(255)", is_nullable: true, column_default: null, is_primary_key: false, extra: null }], databaseType);

      const [restored] = restoreCharacterLengthUnitsAfterSave(databaseType, [legacyAgentDraft!], new Map([["display_name", "VARCHAR2(255 CHAR)"]]));

      expect(restored?.dataType).toBe("VARCHAR2(255 CHAR)");
      expect(restored?.original?.data_type).toBe("VARCHAR2(255 CHAR)");
    }
  });

  it("does not add MySQL display lengths when choosing SQLite-family types", () => {
    for (const databaseType of ["sqlite", "rqlite", "turso"] as const) {
      expect(getDefaultLengthForType(databaseType, "integer")).toBe("");
      expect(getDefaultLengthForType(databaseType, "real")).toBe("");
      expect(combineDataTypeForDatabase(databaseType, "integer", getDefaultLengthForType(databaseType, "integer"))).toBe("integer");
    }

    expect(getDefaultLengthForType("mysql", "integer")).toBe("11");
  });

  it("uses MySQL 8-safe defaults only when the native MySQL profile is known", () => {
    const mysql8Defaults = { omitMysqlDeprecatedDefaults: true };

    expect(getDefaultLengthForType("mysql", "int", mysql8Defaults)).toBe("");
    expect(getDefaultLengthForType("mysql", "bigint unsigned", mysql8Defaults)).toBe("");
    expect(getDefaultLengthForType("mysql", "float", mysql8Defaults)).toBe("");
    expect(getDefaultLengthForType("mysql", "double", mysql8Defaults)).toBe("");
    expect(combineDataTypeForDatabase("mysql", "int", getDefaultLengthForType("mysql", "int", mysql8Defaults))).toBe("int");
    expect(combineDataTypeForDatabase("mysql", "float", getDefaultLengthForType("mysql", "float", mysql8Defaults))).toBe("float");
    expect(getDefaultLengthForType("mysql", "decimal", mysql8Defaults)).toBe("10,0");

    // A compatibility profile cannot be version-identified, so its existing behavior is retained.
    expect(getDefaultLengthForType("mysql", "int")).toBe("11");
    expect(getDefaultLengthForType("mysql", "float")).toBe("10,2");
  });

  it("uses TEXT for SQLite-family columns and dialect defaults elsewhere", () => {
    expect(DATA_TYPE_OPTIONS.sqlite).toContain("text");
    expect(DATA_TYPE_OPTIONS.duckdb).toContain("TEXT");
    expect(DATA_TYPE_OPTIONS.h2).toContain("VARCHAR");
    expect(defaultNewColumnDataType("sqlite")).toBe("text");
    expect(defaultNewColumnDataType("rqlite")).toBe("text");
    expect(defaultNewColumnDataType("turso")).toBe("text");
    expect(defaultNewColumnDataType("duckdb")).toBe("TEXT");
    expect(defaultNewColumnDataType("mysql")).toBe("varchar(255)");
    expect(defaultNewColumnDataType("h2").toLowerCase()).toContain("varchar");
    expect(defaultNewColumnDataType("clickhouse")).toBe("String");
  });

  it("offers the Xugu types that can be used by the table editor", () => {
    for (const dataType of ["TINYINT", "DOUBLE", "DATETIME", "DATETIME WITH TIME ZONE", "TIME WITH TIME ZONE", "TIMESTAMP WITH TIME ZONE", "INTERVAL YEAR", "INTERVAL DAY TO SECOND", "GUID", "ROWID", "JSON", "BIT", "VARBIT", "INTEGER[]", "DOUBLE[]", "CHAR[]", "CLOB[]"]) {
      expect(DATA_TYPE_OPTIONS.xugu).toContain(dataType);
    }
    for (const pseudoType of ["NULL", '"NULL"', "ARRAY", "ROWVERSION", "POINT", "LSEG", "LINE", "BOX", "PATH", "POLYGON", "CIRCLE"]) {
      expect(DATA_TYPE_OPTIONS.xugu).not.toContain(pseudoType);
    }
  });

  it("keeps Xugu type parameters within syntax the generic editor can emit", () => {
    for (const fixedType of ["GUID", "ROWID", "JSON", "XML", "BLOB", "CLOB", "INTEGER[]", "INTERVAL DAY TO SECOND", "DATETIME WITH TIME ZONE"]) {
      expect(isDataTypeLengthDisabled("xugu", fixedType)).toBe(true);
      expect(combineDataTypeForDatabase("xugu", fixedType, "12")).toBe(fixedType);
    }
    for (const parameterizedType of ["VARCHAR", "BINARY", "BIT", "VARBIT", "NUMERIC", "TIME", "TIME WITH TIME ZONE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"]) {
      expect(isDataTypeLengthDisabled("xugu", parameterizedType)).toBe(false);
    }
    expect(combineDataTypeForDatabase("xugu", "TIME", "3")).toBe("TIME(3)");
    expect(combineDataTypeForDatabase("xugu", "TIME", "4")).toBe("TIME");
    expect(combineDataTypeForDatabase("xugu", "TIMESTAMP", "6")).toBe("TIMESTAMP(6)");
    expect(combineDataTypeForDatabase("xugu", "TIMESTAMP", "7")).toBe("TIMESTAMP");
    expect(combineDataTypeForDatabase("xugu", "TIME WITH TIME ZONE", "3")).toBe("TIME(3) WITH TIME ZONE");
    expect(combineDataTypeForDatabase("xugu", "TIMESTAMP WITH TIME ZONE", "6")).toBe("TIMESTAMP(6) WITH TIME ZONE");
    expect(combineDataTypeForDatabase("xugu", "TIMESTAMP WITH TIME ZONE", "7")).toBe("TIMESTAMP WITH TIME ZONE");
    expect(dataTypeBaseInputValue("xugu", "TIMESTAMP(6) WITH TIME ZONE")).toBe("TIMESTAMP WITH TIME ZONE");
    expect(dataTypeLengthInputValue("xugu", "TIMESTAMP(6) WITH TIME ZONE")).toBe("6");

    // Xugu-only constraints must not change other database profiles.
    expect(isDataTypeLengthDisabled("mysql", "json")).toBe(false);
    expect(isDataTypeLengthDisabled("oracle", "clob")).toBe(false);
  });

  it("round-trips Xugu single-parameter metadata through the editor", () => {
    const columns = createColumnDrafts(
      [
        { name: "flags", data_type: "BIT", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 8 },
        { name: "bits", data_type: "VARBIT", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 64 },
        { name: "local_time", data_type: "TIME", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 3 },
        { name: "created_at", data_type: "TIMESTAMP", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 6 },
        { name: "created_at_tz", data_type: "TIMESTAMP WITH TIME ZONE", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 6 },
        { name: "local_time_tz", data_type: "TIME WITH TIME ZONE", is_nullable: true, column_default: null, is_primary_key: false, extra: null, numeric_precision: 3 },
      ],
      "xugu",
    );

    expect(columns.map((column) => column.dataType)).toEqual(["BIT(8)", "VARBIT(64)", "TIME(3)", "TIMESTAMP(6)", "TIMESTAMP(6) WITH TIME ZONE", "TIME(3) WITH TIME ZONE"]);
    expect(columns.map((column) => column.original?.data_type)).toEqual(columns.map((column) => column.dataType));
  });

  it("requires a SQLite rebuild only for a retained existing column type change", () => {
    const [column] = createColumnDrafts(
      [
        {
          name: "status",
          data_type: "integer",
          is_nullable: false,
          column_default: null,
          is_primary_key: false,
          extra: null,
        },
      ],
      "sqlite",
    );

    expect(hasExistingColumnTypeChange([column])).toBe(false);
    column.name = "state";
    expect(hasExistingColumnTypeChange([column])).toBe(false);
    column.dataType = "text";
    expect(hasExistingColumnTypeChange([column])).toBe(true);
    column.markedForDrop = true;
    expect(hasExistingColumnTypeChange([column])).toBe(false);
  });

  it("inserts new columns after the selected row or appends when none is selected", () => {
    const columns = [{ id: "a" }, { id: "b" }, { id: "c" }];

    expect(resolveInsertColumnIndex(columns, null)).toBe(3);
    expect(resolveInsertColumnIndex(columns, undefined)).toBe(3);
    expect(resolveInsertColumnIndex(columns, "a")).toBe(1);
    expect(resolveInsertColumnIndex(columns, "b")).toBe(2);
    expect(resolveInsertColumnIndex(columns, "c")).toBe(3);
    expect(resolveInsertColumnIndex(columns, "missing")).toBe(3);
    expect(resolveInsertColumnIndex([], "a")).toBe(0);
    expect(resolveInsertColumnIndex([{ id: "a", markedForDrop: true }, { id: "b" }], "a")).toBe(2);
  });

  it("strips SQL Server metadata parentheses from editable defaults", () => {
    const drafts = createColumnDrafts(
      [
        {
          name: "name",
          data_type: "nvarchar(100)",
          is_nullable: true,
          column_default: "('')",
          is_primary_key: false,
          extra: null,
        },
        {
          name: "active",
          data_type: "bit",
          is_nullable: false,
          column_default: "((1))",
          is_primary_key: false,
          extra: null,
        },
        {
          name: "created_at",
          data_type: "datetime2(7)",
          is_nullable: false,
          column_default: "((sysdatetime()))",
          is_primary_key: false,
          extra: null,
        },
        {
          name: "label",
          data_type: "nvarchar(100)",
          is_nullable: true,
          column_default: "('prefix (internal)')",
          is_primary_key: false,
          extra: null,
        },
      ],
      "sqlserver",
    );

    expect(drafts.map((draft) => draft.defaultValue)).toEqual(["''", "1", "sysdatetime()", "'prefix (internal)'"]);
    expect(drafts.map((draft) => draft.original?.column_default)).toEqual(["''", "1", "sysdatetime()", "'prefix (internal)'"]);
  });

  it("distinguishes MySQL empty string defaults from no default", () => {
    const drafts = createColumnDrafts(
      [
        {
          name: "empty_label",
          data_type: "varchar(100)",
          is_nullable: false,
          column_default: "",
          is_primary_key: false,
          extra: null,
        },
        {
          name: "optional_label",
          data_type: "varchar(100)",
          is_nullable: true,
          column_default: null,
          is_primary_key: false,
          extra: null,
        },
      ],
      "mysql",
    );

    expect(drafts.map((draft) => draft.defaultValue)).toEqual(["''", ""]);
    expect(drafts.map((draft) => draft.original?.column_default)).toEqual(["''", null]);
  });

  it("preserves MySQL ordinary string and expression defaults", () => {
    const drafts = createColumnDrafts(
      [
        {
          name: "status",
          data_type: "varchar(20)",
          is_nullable: false,
          column_default: "active",
          is_primary_key: false,
          extra: null,
        },
        {
          name: "created_at",
          data_type: "timestamp",
          is_nullable: false,
          column_default: "CURRENT_TIMESTAMP",
          is_primary_key: false,
          extra: null,
        },
      ],
      "mysql",
    );

    expect(drafts.map((draft) => draft.defaultValue)).toEqual(["active", "CURRENT_TIMESTAMP"]);
    expect(drafts.map((draft) => draft.original?.column_default)).toEqual(["active", "CURRENT_TIMESTAMP"]);
  });

  it("keeps a MySQL empty string default when renaming a column", () => {
    const [column] = createColumnDrafts(
      [
        {
          name: "old_name",
          data_type: "varchar(100)",
          is_nullable: false,
          column_default: "",
          is_primary_key: false,
          extra: null,
        },
      ],
      "mysql",
    );

    column!.name = "new_name";

    expect(column!.defaultValue).toBe("''");
    expect(column!.original?.column_default).toBe("''");
  });

  it("retains Postgres and SQL Server default normalization", () => {
    const [postgres] = createColumnDrafts(
      [
        {
          name: "label",
          data_type: "character varying(100)",
          is_nullable: false,
          column_default: "''::character varying",
          is_primary_key: false,
          extra: null,
        },
      ],
      "postgres",
    );
    const [sqlserver] = createColumnDrafts(
      [
        {
          name: "label",
          data_type: "nvarchar(100)",
          is_nullable: false,
          column_default: "('')",
          is_primary_key: false,
          extra: null,
        },
      ],
      "sqlserver",
    );

    expect(postgres!.defaultValue).toBe("''");
    expect(postgres!.original?.column_default).toBe("''");
    expect(sqlserver!.defaultValue).toBe("''");
    expect(sqlserver!.original?.column_default).toBe("''");
  });

  it("limits SQL Server identity columns to supported data types", () => {
    expect(isSqlServerIdentityCompatibleDataType("int")).toBe(true);
    expect(isSqlServerIdentityCompatibleDataType("bigint")).toBe(true);
    expect(isSqlServerIdentityCompatibleDataType("numeric(18, 0)")).toBe(true);
    expect(isSqlServerIdentityCompatibleDataType("decimal(10)")).toBe(true);
    expect(isSqlServerIdentityCompatibleDataType("varchar(255)")).toBe(false);
    expect(isSqlServerIdentityCompatibleDataType("numeric(18, 2)")).toBe(false);
  });

  it("hydrates SQL Server identity seed, increment, and current value cleanly without dirty drift", () => {
    const [populated, fresh] = createColumnDrafts(
      [
        {
          name: "id",
          data_type: "bigint",
          is_nullable: false,
          column_default: null,
          is_primary_key: true,
          extra: "identity(10,2)",
          identity_seed: "10",
          identity_increment: "2",
          identity_current: "42",
        },
        {
          name: "seq_id",
          data_type: "int",
          is_nullable: false,
          column_default: null,
          is_primary_key: false,
          extra: "identity(1,1)",
          identity_seed: "1",
          identity_increment: "1",
          identity_current: null,
        },
      ],
      "sqlserver",
    );

    expect(populated!.extra).toEqual({
      autoIncrement: true,
      identity: { seed: 10, increment: 2, currentValue: "42" },
    });
    expect(JSON.stringify(populated!.extra)).toBe(JSON.stringify(parseExtraToColumnExtra(populated!.original!.extra, "sqlserver", populated!.original)));

    expect(fresh!.extra).toEqual({
      autoIncrement: true,
      identity: { seed: 1, increment: 1 },
    });
    expect(JSON.stringify(fresh!.extra)).toBe(JSON.stringify(parseExtraToColumnExtra(fresh!.original!.extra, "sqlserver", fresh!.original)));
  });

  it("limits Dameng identity columns to supported data types", () => {
    expect(isDamengIdentityCompatibleDataType("int")).toBe(true);
    expect(isDamengIdentityCompatibleDataType("integer")).toBe(true);
    expect(isDamengIdentityCompatibleDataType("bigint")).toBe(true);
    expect(isDamengIdentityCompatibleDataType("number(18, 0)")).toBe(true);
    expect(isDamengIdentityCompatibleDataType("decimal(10)")).toBe(true);
    expect(isDamengIdentityCompatibleDataType("varchar(255)")).toBe(false);
    expect(isDamengIdentityCompatibleDataType("number(18, 2)")).toBe(false);
  });

  it("identifies MySQL character data types that accept charset/collation", () => {
    expect(isMysqlCharacterDataType("char(1)")).toBe(true);
    expect(isMysqlCharacterDataType("varchar(255)")).toBe(true);
    expect(isMysqlCharacterDataType("tinytext")).toBe(true);
    expect(isMysqlCharacterDataType("text")).toBe(true);
    expect(isMysqlCharacterDataType("mediumtext")).toBe(true);
    expect(isMysqlCharacterDataType("longtext")).toBe(true);
    expect(isMysqlCharacterDataType("enum('a','b')")).toBe(true);
    expect(isMysqlCharacterDataType("set('x','y')")).toBe(true);
    expect(isMysqlCharacterDataType("int")).toBe(false);
    expect(isMysqlCharacterDataType("bigint(20) unsigned")).toBe(false);
    expect(isMysqlCharacterDataType("decimal(10,2)")).toBe(false);
    expect(isMysqlCharacterDataType("float")).toBe(false);
    expect(isMysqlCharacterDataType("double")).toBe(false);
    expect(isMysqlCharacterDataType("date")).toBe(false);
    expect(isMysqlCharacterDataType("datetime")).toBe(false);
    expect(isMysqlCharacterDataType("timestamp")).toBe(false);
    expect(isMysqlCharacterDataType("json")).toBe(false);
    expect(isMysqlCharacterDataType("binary(16)")).toBe(false);
    expect(isMysqlCharacterDataType("varbinary(255)")).toBe(false);
    expect(isMysqlCharacterDataType("blob")).toBe(false);
    expect(isMysqlCharacterDataType("geometry")).toBe(false);
  });
});

describe("copySourceColumnDetails", () => {
  it("keeps the comment and default shown in the copy-fields dialog", () => {
    expect(copySourceColumnDetails({ data_type: "varchar(20)", column_default: "'unknown'", comment: "名称" })).toEqual({ defaultValue: "'unknown'", comment: "名称" });
  });

  it("keeps falsy-looking defaults such as 0 and empty strings", () => {
    expect(copySourceColumnDetails({ data_type: "int", column_default: "0", comment: null })).toEqual({ defaultValue: "0", comment: null });
    expect(copySourceColumnDetails({ data_type: "varchar(20)", column_default: "''", comment: null })).toEqual({ defaultValue: "''", comment: null });
  });

  it("drops blank metadata instead of rendering an empty label", () => {
    expect(copySourceColumnDetails({ data_type: "int", column_default: null, comment: null })).toEqual({ defaultValue: null, comment: null });
    expect(copySourceColumnDetails({ data_type: "int", column_default: undefined, comment: undefined })).toEqual({ defaultValue: null, comment: null });
    expect(copySourceColumnDetails({ data_type: "int", column_default: "  ", comment: "   " })).toEqual({ defaultValue: null, comment: null });
  });

  it("trims padded metadata for display", () => {
    expect(copySourceColumnDetails({ data_type: "int", column_default: " 1 ", comment: " 备注 " })).toEqual({ defaultValue: "1", comment: "备注" });
  });

  it("normalizes defaults per database like the editor grid", () => {
    expect(copySourceColumnDetails({ data_type: "character varying", column_default: "'unknown'::character varying", comment: null }, "postgres")).toEqual({ defaultValue: "'unknown'", comment: null });
    expect(copySourceColumnDetails({ data_type: "int", column_default: "((0))", comment: null }, "sqlserver")).toEqual({ defaultValue: "0", comment: null });
    expect(copySourceColumnDetails({ data_type: "varchar(50)", column_default: "", comment: null }, "mysql")).toEqual({ defaultValue: "''", comment: null });
  });
});

describe("matchesCopySourceColumnSearch", () => {
  const column = { name: "status", data_type: "tinyint", column_default: "1", comment: "状态：1启用 0停用" };

  it("matches everything for a blank query", () => {
    expect(matchesCopySourceColumnSearch(column, "")).toBe(true);
    expect(matchesCopySourceColumnSearch(column, "   ")).toBe(true);
  });

  it("matches name and type case-insensitively", () => {
    expect(matchesCopySourceColumnSearch(column, "STAT")).toBe(true);
    expect(matchesCopySourceColumnSearch(column, "TINY")).toBe(true);
    expect(matchesCopySourceColumnSearch(column, "missing")).toBe(false);
  });

  it("matches comments and default values too", () => {
    expect(matchesCopySourceColumnSearch(column, "启用")).toBe(true);
    expect(matchesCopySourceColumnSearch(column, "1")).toBe(true);
    expect(matchesCopySourceColumnSearch({ ...column, column_default: null, comment: null }, "1")).toBe(false);
  });
});

describe("structureColumnNamesForCopy", () => {
  const column = (name: string, markedForDrop = false) => ({ name, markedForDrop });

  it("keeps the visible field order", () => {
    expect(structureColumnNamesForCopy([column("id"), column("name"), column("note")])).toEqual(["id", "name", "note"]);
  });

  it("drops fields marked for drop and blank names", () => {
    expect(structureColumnNamesForCopy([column("id"), column("drop_me", true), column("  "), column(" name ")])).toEqual(["id", "name"]);
  });

  it("returns nothing for an empty table", () => {
    expect(structureColumnNamesForCopy([])).toEqual([]);
  });
});

describe("structureColumnCommentsForCopy", () => {
  it("maps trimmed names to trimmed comments", () => {
    const comments = structureColumnCommentsForCopy([
      { name: "id", comment: " 主键 ", markedForDrop: false },
      { name: "name", comment: "名称", markedForDrop: false },
    ]);
    expect([...comments]).toEqual([
      ["id", "主键"],
      ["name", "名称"],
    ]);
  });

  it("skips dropped fields, blank comments and blank names", () => {
    const comments = structureColumnCommentsForCopy([
      { name: "gone", comment: "已删除", markedForDrop: true },
      { name: "empty", comment: "   ", markedForDrop: false },
      { name: "blank-name", comment: null, markedForDrop: false },
      { name: "  ", comment: "没有字段名", markedForDrop: false },
    ]);
    expect(comments.size).toBe(0);
  });
});

describe("draftColumnNameForSql", () => {
  // MySQL rejects identifiers that end with a space (ERROR 1166), so a name the
  // user pasted with a trailing space must not reach the DDL builder as typed.
  it("drops the trailing whitespace of a name the user typed", () => {
    expect(draftColumnNameForSql("device_app_face_status ", "app_auth_status")).toBe("device_app_face_status");
    expect(draftColumnNameForSql("display_name\t", "name")).toBe("display_name");
    expect(draftColumnNameForSql("new_column\n  ")).toBe("new_column");
  });

  // #9654: leading spaces are legal inside a backtick-quoted identifier, so the
  // user's spelling is kept for a new column and for a metadata name alike.
  it("keeps leading spaces of a name the user typed", () => {
    expect(draftColumnNameForSql("  content1")).toBe("  content1");
  });

  it("keeps an untouched metadata name byte-exact so whitespace is never read as a rename", () => {
    expect(draftColumnNameForSql("  content1", "  content1")).toBe("  content1");
    expect(draftColumnNameForSql("content1 ", "content1 ")).toBe("content1 ");
    expect(draftColumnNameForSql("plain", "plain")).toBe("plain");
  });
});

describe("displayColumnNameWithInvisibleCharacters", () => {
  it("leaves ordinary names untouched", () => {
    expect(displayColumnNameWithInvisibleCharacters("order_id")).toBe("order_id");
    expect(displayColumnNameWithInvisibleCharacters("金额 amount")).toBe("金额 amount");
  });

  it("spells out control, format and non-ASCII space characters", () => {
    expect(displayColumnNameWithInvisibleCharacters("id\u200B")).toBe("id\\u200B");
    expect(displayColumnNameWithInvisibleCharacters("a\u00A0b")).toBe("a\\u00A0b");
    expect(displayColumnNameWithInvisibleCharacters("a\u3000b")).toBe("a\\u3000b");
    expect(displayColumnNameWithInvisibleCharacters("a\tb")).toBe("a\\u0009b");
    expect(displayColumnNameWithInvisibleCharacters("a\uFEFFb")).toBe("a\\uFEFFb");
  });

  it("reveals leading and trailing ASCII spaces but keeps inner spaces", () => {
    expect(displayColumnNameWithInvisibleCharacters("currency ")).toBe("currency\\u0020");
    expect(displayColumnNameWithInvisibleCharacters(" currency")).toBe("\\u0020currency");
    expect(displayColumnNameWithInvisibleCharacters("first name")).toBe("first name");
  });
});

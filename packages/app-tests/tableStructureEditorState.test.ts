import assert from "node:assert/strict";
import { test } from "vitest";
import {
  applyManticoreDdlColumnExtras,
  buildStructureTargetLabel,
  canEditManticoreColumnProperties,
  combineDataTypeForDatabase,
  createColumnDrafts,
  createIndexDrafts,
  dataTypeLengthInputValue,
  filterStructureIndexColumnOptions,
  generateIndexName,
  generateUniqueIndexName,
  getColumnEditorControls,
  getDataTypeOptions,
  defaultNewColumnDataType,
  isDataTypeLengthDisabled,
  isProtectedManticoreIdColumn,
  isDamengIdentityCompatibleDataType,
  isMysqlEnumDataType,
  isSqlServerComputedColumnExtra,
  isSqlServerIdentityCompatibleDataType,
  mysqlEnumDataType,
  normalizeDataTypeParams,
  normalizeStructureIndexType,
  parseExtraToColumnExtra,
  parseSqlServerComputedColumnExtra,
  rehydrateColumnDraftsFromMetadata,
  resolveInsertColumnIndex,
  sameStructureIndexType,
  sqlServerComputedColumnNeedsRebuild,
  supportsTableStructureExtendedProperties,
  toColumnNames,
} from "../../apps/desktop/src/lib/table/tableStructureEditorState.ts";
import { firstStructureMetadataTab, getTableMetadataCapabilities, isStructureMetadataTabSupported } from "../../apps/desktop/src/lib/table/tableMetadataCapabilities.ts";
import type { ColumnInfo, IndexInfo } from "../../apps/desktop/src/types/database.ts";

const columns: ColumnInfo[] = [
  {
    name: "id",
    data_type: "bigint",
    is_nullable: false,
    column_default: null,
    is_primary_key: true,
    extra: "auto_increment",
    comment: "identifier",
  },
  {
    name: "name",
    data_type: "varchar(120)",
    is_nullable: true,
    column_default: "'guest'",
    is_primary_key: false,
    extra: null,
    comment: null,
  },
];

const indexes: IndexInfo[] = [
  { name: "PRIMARY", columns: ["id"], is_unique: true, is_primary: true },
  { name: "idx_name", columns: ["name"], is_unique: false, is_primary: false },
];

test("resolves insert index after the selected column for all databases", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];

  assert.equal(resolveInsertColumnIndex(items, null), 3);
  assert.equal(resolveInsertColumnIndex(items, undefined), 3);
  assert.equal(resolveInsertColumnIndex(items, "a"), 1);
  assert.equal(resolveInsertColumnIndex(items, "b"), 2);
  assert.equal(resolveInsertColumnIndex(items, "c"), 3);
  assert.equal(resolveInsertColumnIndex(items, "missing"), 3);
  assert.equal(resolveInsertColumnIndex([], "a"), 0);
  assert.equal(resolveInsertColumnIndex([{ id: "a", markedForDrop: true }, { id: "b" }], "a"), 2);
});

test("creates editable column drafts from column metadata", () => {
  const drafts = createColumnDrafts(columns, "mysql");

  assert.deepEqual(
    drafts.map((draft) => ({
      id: draft.id,
      name: draft.name,
      dataType: draft.dataType,
      isNullable: draft.isNullable,
      defaultValue: draft.defaultValue,
      comment: draft.comment,
      isPrimaryKey: draft.isPrimaryKey,
      extra: draft.extra,
      originalPosition: draft.originalPosition,
      markedForDrop: draft.markedForDrop,
      originalName: draft.original?.name,
    })),
    [
      {
        id: "existing:id",
        name: "id",
        dataType: "bigint",
        isNullable: false,
        defaultValue: "",
        comment: "identifier",
        isPrimaryKey: true,
        extra: { autoIncrement: true },
        originalPosition: 0,
        markedForDrop: false,
        originalName: "id",
      },
      {
        id: "existing:name",
        name: "name",
        dataType: "varchar(120)",
        isNullable: true,
        defaultValue: "'guest'",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        originalPosition: 1,
        markedForDrop: false,
        originalName: "name",
      },
    ],
  );
});

test("preserves MySQL generated expressions in editable and original column metadata", () => {
  const expression = "GENERATED ALWAYS AS (`price` * `quantity`) STORED";
  const [draft] = createColumnDrafts(
    [
      {
        name: "total",
        data_type: "decimal(12,2)",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: expression,
        comment: null,
      },
    ],
    "mysql",
  );

  assert.deepEqual(draft.extra, {
    generated: { expression: "`price` * `quantity`", storage: "STORED" },
  });
  assert.equal(draft.original?.extra, expression);
});

test("parses SQL Server computed column metadata and detects rebuild conditions", () => {
  assert.equal(isSqlServerComputedColumnExtra("computed"), true);
  assert.equal(isSqlServerComputedColumnExtra("computed AS ([QTY]*[PRICE]) PERSISTED"), true);
  assert.equal(isSqlServerComputedColumnExtra("AS (QTY * PRICE)"), true);
  assert.equal(isSqlServerComputedColumnExtra("identity(1,1)"), false);

  assert.deepEqual(parseSqlServerComputedColumnExtra("computed AS ([QTY]*[PRICE]) PERSISTED"), {
    expression: "[QTY]*[PRICE]",
    storage: "PERSISTED",
  });
  assert.deepEqual(parseSqlServerComputedColumnExtra("computed AS (([A]+[B])*([C]+[D]))"), {
    expression: "([A]+[B])*([C]+[D])",
    storage: "VIRTUAL",
  });
  assert.equal(parseSqlServerComputedColumnExtra("computed"), undefined);

  const [draft] = createColumnDrafts(
    [
      {
        name: "TOTAL_AMOUNT",
        data_type: "decimal(28,2)",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: "computed AS ([QTY]*[PRICE]) PERSISTED",
        comment: null,
      },
    ],
    "sqlserver",
  );
  assert.deepEqual(draft.extra, {
    generated: { expression: "[QTY]*[PRICE]", storage: "PERSISTED" },
  });
  assert.equal(sqlServerComputedColumnNeedsRebuild(draft), false);

  assert.equal(
    sqlServerComputedColumnNeedsRebuild({
      ...draft,
      extra: { generated: { expression: "([QTY]*[PRICE])", storage: "PERSISTED" } },
    }),
    false,
  );
  assert.equal(
    sqlServerComputedColumnNeedsRebuild({
      ...draft,
      extra: { generated: { expression: "[QTY]*[PRICE]*2", storage: "PERSISTED" } },
    }),
    true,
  );
  assert.equal(
    sqlServerComputedColumnNeedsRebuild({
      ...draft,
      extra: { generated: { expression: "[QTY]*[PRICE]", storage: "VIRTUAL" } },
    }),
    true,
  );
  assert.equal(
    sqlServerComputedColumnNeedsRebuild({
      ...draft,
      isNullable: false,
    }),
    true,
  );
  assert.equal(
    sqlServerComputedColumnNeedsRebuild({
      ...draft,
      extra: { generated: { expression: "" } },
    }),
    true,
  );
});

test("SQL Server computed column comparison preserves identifier spelling and escaped brackets", () => {
  for (const [original, expression, rebuild] of [
    ["[unit price]", "[unit  price]", true],
    ["[Qty]", "[qty]", true],
    ["Qty", "qty", true],
    ["[a]]b c]", "[a]]b  c]", true],
    ["[a]]b c] + 1", "([a]]b c]  +  1)", false],
    ["'Yes'", "'yes'", true],
  ] as const) {
    const [draft] = createColumnDrafts([{ ...columns[1]!, extra: `computed AS (${original})` }], "sqlserver");
    assert.equal(sqlServerComputedColumnNeedsRebuild({ ...draft, extra: { generated: { expression, storage: "VIRTUAL" } } }), rebuild, expression);
  }
});

test("rehydrates restored existing column drafts from live metadata", () => {
  const drafts = rehydrateColumnDraftsFromMetadata(
    [
      {
        id: "existing:id",
        name: "id",
        dataType: "varchar(10)",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        markedForDrop: false,
      },
      {
        id: "existing:data",
        name: "data",
        dataType: "timestamp",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        markedForDrop: false,
      },
      {
        id: "new:note",
        name: "note",
        dataType: "varchar2(100)",
        isNullable: true,
        defaultValue: "",
        comment: "",
        isPrimaryKey: false,
        extra: {},
        markedForDrop: false,
      },
    ],
    [
      {
        name: "id",
        data_type: "varchar(10)",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: null,
        comment: null,
      },
      {
        name: "data",
        data_type: "timestamp",
        is_nullable: true,
        column_default: null,
        is_primary_key: false,
        extra: null,
        comment: null,
      },
    ],
    "oracle",
  );

  assert.equal(drafts[0].original?.name, "id");
  assert.equal(drafts[0].originalPosition, 0);
  assert.equal(drafts[1].original?.name, "data");
  assert.equal(drafts[1].originalPosition, 1);
  assert.equal(drafts[2].original, undefined);
});

test("normalizes PostgreSQL string default casts in editable column drafts", () => {
  const drafts = createColumnDrafts(
    [
      {
        name: "category",
        data_type: "character varying",
        is_nullable: true,
        column_default: "''::character varying",
        is_primary_key: false,
        extra: null,
        comment: null,
      },
      {
        name: "status",
        data_type: "user_status",
        is_nullable: true,
        column_default: "'active'::public.user_status",
        is_primary_key: false,
        extra: null,
        comment: null,
      },
      {
        name: "stock",
        data_type: "integer",
        is_nullable: true,
        column_default: "0",
        is_primary_key: false,
        extra: null,
        comment: null,
      },
    ],
    "postgres",
  );

  assert.equal(drafts[0].defaultValue, "''");
  assert.equal(drafts[0].original?.column_default, "''");
  assert.equal(drafts[1].defaultValue, "'active'::public.user_status");
  assert.equal(drafts[1].original?.column_default, "'active'::public.user_status");
  assert.equal(drafts[2].defaultValue, "0");
  assert.equal(drafts[2].original?.column_default, "0");
});

test("applies manticore column properties from ddl", () => {
  const manticoreColumns: ColumnInfo[] = [
    { name: "name", data_type: "string", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
    { name: "code", data_type: "string", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
    { name: "resource", data_type: "json", is_nullable: true, column_default: null, is_primary_key: false, extra: null, comment: null },
  ];
  const ddl = `CREATE TABLE materials (
name string indexed attribute,
code string attribute,
resource json secondary_index='1'
)`;

  const drafts = createColumnDrafts(applyManticoreDdlColumnExtras(manticoreColumns, ddl), "manticoresearch");

  assert.deepEqual(
    drafts.map((draft) => ({ name: draft.name, dataType: draft.dataType, extra: draft.extra })),
    [
      { name: "name", dataType: "string", extra: { manticoreIndexed: true, manticoreAttribute: true } },
      { name: "code", dataType: "string", extra: { manticoreAttribute: true } },
      { name: "resource", dataType: "json", extra: { manticoreSecondaryIndex: true } },
    ],
  );
});

test("parses MySQL extra string to ColumnExtra", () => {
  assert.deepEqual(parseExtraToColumnExtra("auto_increment", "mysql"), { autoIncrement: true });
  assert.deepEqual(parseExtraToColumnExtra("on update CURRENT_TIMESTAMP", "mysql"), {
    onUpdateCurrentTimestamp: true,
  });
  assert.deepEqual(parseExtraToColumnExtra("auto_increment on update current_timestamp", "mysql"), {
    autoIncrement: true,
    onUpdateCurrentTimestamp: true,
  });
  assert.deepEqual(parseExtraToColumnExtra(null, "mysql"), {});
  assert.deepEqual(parseExtraToColumnExtra("", "mysql"), {});
});

test("parses PostgreSQL extra string to ColumnExtra", () => {
  assert.deepEqual(parseExtraToColumnExtra("generated by default as identity", "postgres"), {
    identity: { generation: "BY DEFAULT" },
  });
  assert.deepEqual(parseExtraToColumnExtra("generated by default as identity", "opengauss"), {});
  assert.deepEqual(parseExtraToColumnExtra("generated by default as identity", "gaussdb"), {
    identity: { generation: "BY DEFAULT" },
  });
  assert.deepEqual(parseExtraToColumnExtra("GENERATED ALWAYS AS IDENTITY", "postgres"), {
    identity: { generation: "ALWAYS" },
  });
  assert.deepEqual(parseExtraToColumnExtra("generated always as identity (start with 10 increment by 2)", "postgres"), {
    identity: { generation: "ALWAYS", seed: 10, increment: 2 },
  });
});

test("does not expose unsupported identity properties for openGauss", () => {
  assert.equal(supportsTableStructureExtendedProperties("opengauss"), false);
  assert.equal(supportsTableStructureExtendedProperties("postgres"), true);
  assert.equal(supportsTableStructureExtendedProperties("mysql"), true);
});

test("parses SQL Server identity extra string to ColumnExtra", () => {
  assert.deepEqual(parseExtraToColumnExtra("identity(1,1)", "sqlserver"), {
    autoIncrement: true,
    identity: { seed: 1, increment: 1 },
  });
  assert.deepEqual(parseExtraToColumnExtra("IDENTITY(100, 5)", "sqlserver"), {
    autoIncrement: true,
    identity: { seed: 100, increment: 5 },
  });
});

test("parses Dameng identity extra string to ColumnExtra", () => {
  assert.deepEqual(parseExtraToColumnExtra("identity", "dameng"), {
    autoIncrement: true,
  });
  assert.deepEqual(parseExtraToColumnExtra("IDENTITY(100, 5)", "dameng"), {
    autoIncrement: true,
    identity: { seed: 100, increment: 5 },
  });
});

test("recognizes SQL Server identity-compatible data types", () => {
  assert.equal(isSqlServerIdentityCompatibleDataType("tinyint"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("smallint"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("int"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("integer"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("bigint"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("decimal(18,0)"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("numeric(10)"), true);
  assert.equal(isSqlServerIdentityCompatibleDataType("varchar(255)"), false);
  assert.equal(isSqlServerIdentityCompatibleDataType("numeric(18,2)"), false);
});

test("recognizes Dameng identity-compatible data types", () => {
  assert.equal(isDamengIdentityCompatibleDataType("int"), true);
  assert.equal(isDamengIdentityCompatibleDataType("integer"), true);
  assert.equal(isDamengIdentityCompatibleDataType("bigint"), true);
  assert.equal(isDamengIdentityCompatibleDataType("number(18, 0)"), true);
  assert.equal(isDamengIdentityCompatibleDataType("decimal(10)"), true);
  assert.equal(isDamengIdentityCompatibleDataType("varchar(255)"), false);
  assert.equal(isDamengIdentityCompatibleDataType("number(18, 2)"), false);
});

test("does not add MySQL-style display widths to SQL Server integer types", () => {
  assert.equal(combineDataTypeForDatabase("sqlserver", "int", "11"), "int");
  assert.equal(combineDataTypeForDatabase("sqlserver", "integer", "11"), "integer");
  assert.equal(combineDataTypeForDatabase("sqlserver", "bigint", "20"), "bigint");
  assert.equal(dataTypeLengthInputValue("sqlserver", "int(11)"), "");
  assert.equal(combineDataTypeForDatabase("sqlserver", "decimal", "10,0"), "decimal(10,0)");
  assert.equal(combineDataTypeForDatabase("sqlserver", "varchar", "255"), "varchar(255)");
  assert.equal(combineDataTypeForDatabase("sqlserver", "float", "53"), "float(53)");
});

test("hydrates and serializes MySQL enum values for structure editing", () => {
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

  assert.deepEqual(draft?.enumValues, ["", "pending", "it's", "path\\name"]);
  assert.equal(draft?.dataType, "enum('','pending','it''s','path\\\\name')");
  assert.equal(draft?.original?.data_type, draft?.dataType);
  assert.equal(isMysqlEnumDataType("mysql", draft?.dataType ?? ""), true);
  assert.equal(mysqlEnumDataType(["a'b", "a\\b"]), "enum('a''b','a\\\\b')");
});

test("parses Manticore Search text properties to ColumnExtra", () => {
  assert.deepEqual(parseExtraToColumnExtra("stored indexed", "manticoresearch"), {
    manticoreStored: true,
    manticoreIndexed: true,
  });
  assert.deepEqual(parseExtraToColumnExtra("attribute indexed", "manticoresearch"), {
    manticoreAttribute: true,
    manticoreIndexed: true,
  });
  assert.deepEqual(parseExtraToColumnExtra("secondary_index='1'", "manticoresearch"), {
    manticoreSecondaryIndex: true,
  });
});

test("creates editable index drafts and splits pasted column lists", () => {
  const drafts = createIndexDrafts(indexes);

  assert.deepEqual(
    drafts.map((draft) => ({
      id: draft.id,
      name: draft.name,
      columns: draft.columns,
      isUnique: draft.isUnique,
      isPrimary: draft.isPrimary,
      originalName: draft.original?.name,
    })),
    [
      {
        id: "existing:PRIMARY",
        name: "PRIMARY",
        columns: ["id"],
        isUnique: true,
        isPrimary: true,
        originalName: "PRIMARY",
      },
      {
        id: "existing:idx_name",
        name: "idx_name",
        columns: ["name"],
        isUnique: false,
        isPrimary: false,
        originalName: "idx_name",
      },
    ],
  );
  assert.equal(toColumnNames(["id", "name"]), "id, name");
});

test("keeps unavailable selected index fields removable", () => {
  assert.deepEqual(filterStructureIndexColumnOptions(["id", "customer_id", "name"], ["platform_code"]), ["platform_code", "id", "customer_id", "name"]);
  assert.deepEqual(filterStructureIndexColumnOptions(["id", "customer_id", "name"], ["customer_id", "platform_code"]), ["platform_code", "id", "customer_id", "name"]);
  assert.deepEqual(filterStructureIndexColumnOptions(["id", "customer_id", "name"], ["platform_code"], "PLAT"), ["platform_code"]);
});

test("normalizes Postgres lowercase index types when creating structure drafts", () => {
  const postgresIndexes: IndexInfo[] = [
    {
      name: "system_big_screen_asset_pkey",
      columns: ["id"],
      is_unique: true,
      is_primary: true,
      index_type: "btree",
    },
    {
      name: "SYSTEM_BIG_SCREEN_ASSET_TAGS_JSON_IDX",
      columns: ["tags_json"],
      is_unique: false,
      is_primary: false,
      index_type: "gin",
    },
    {
      name: "idx_hash",
      columns: ["name"],
      is_unique: false,
      is_primary: false,
      index_type: "hash",
    },
  ];

  const drafts = createIndexDrafts(postgresIndexes);
  assert.deepEqual(
    drafts.map((draft) => ({ name: draft.name, indexType: draft.indexType })),
    [
      { name: "system_big_screen_asset_pkey", indexType: "BTREE" },
      { name: "SYSTEM_BIG_SCREEN_ASSET_TAGS_JSON_IDX", indexType: "GIN" },
      { name: "idx_hash", indexType: "HASH" },
    ],
  );

  // Uppercased drafts must not look like a type change vs Postgres amname.
  assert.equal(sameStructureIndexType(drafts[0]!.indexType, postgresIndexes[0]!.index_type), true);
  assert.equal(sameStructureIndexType("BTREE", "btree"), true);
  assert.equal(sameStructureIndexType("GIN", "hash"), false);
  assert.equal(normalizeStructureIndexType("  gist "), "GIST");
});

test("generates conventional index names from table and columns", () => {
  assert.equal(generateIndexName("A", ["B"]), "A_B_IDX");
  assert.equal(generateIndexName("order item", ["customer-id", "created_at"]), "ORDER_ITEM_CUSTOMER_ID_CREATED_AT_IDX");
  assert.equal(generateIndexName("users", ["email"], 12), "USERS_EM_IDX");
});

test("generates unique index names when automatic name already exists", () => {
  assert.equal(generateUniqueIndexName("users", ["email"], ["USERS_EMAIL_IDX"]), "USERS_EMAIL_IDX_2");
  assert.equal(generateUniqueIndexName("users", ["email"], ["users_email_idx", "USERS_EMAIL_IDX_2"]), "USERS_EMAIL_IDX_3");
});

test("structure editor target label omits duplicate database and schema", () => {
  assert.equal(buildStructureTargetLabel("online-clickhouse", "testdb", "testdb", "users"), "online-clickhouse / testdb / users");
  assert.equal(buildStructureTargetLabel("online-postgres", "app", "public", "users"), "online-postgres / app / public / users");
});

test("normalizes temporal precision when combining data types", () => {
  assert.equal(combineDataTypeForDatabase("mysql", "timestamp", "255"), "timestamp");
  assert.equal(combineDataTypeForDatabase("mysql", "timestamp", "3"), "timestamp(3)");
  assert.equal(combineDataTypeForDatabase("mysql", "varchar", "255"), "varchar(255)");
  assert.equal(normalizeDataTypeParams("oracle", "timestamp", "9"), "9");
  assert.equal(normalizeDataTypeParams("oracle", "timestamp", "10"), "");
});

test("returns data type options for compatible table structure editors", () => {
  assert.deepEqual(getDataTypeOptions("gaussdb"), getDataTypeOptions("postgres"));
  assert.deepEqual(getDataTypeOptions("doris"), getDataTypeOptions("mysql"));
  assert.equal(getDataTypeOptions("sqlserver").includes("nvarchar"), true);
});

test("returns the complete Dameng fallback data type options", () => {
  const options = getDataTypeOptions("dameng");
  const expected = [
    "number",
    "numeric",
    "decimal",
    "dec",
    "integer",
    "int",
    "bigint",
    "smallint",
    "tinyint",
    "byte",
    "float",
    "double",
    "real",
    "double precision",
    "bit",
    "binary",
    "varbinary",
    "raw",
    "char",
    "character",
    "varchar",
    "varchar2",
    "rowid",
    "bool",
    "boolean",
    "date",
    "time",
    "timestamp",
    "datetime",
    "time with time zone",
    "timestamp with time zone",
    "timestamp with local time zone",
    "interval year",
    "interval month",
    "interval year to month",
    "interval day",
    "interval hour",
    "interval minute",
    "interval second",
    "interval day to hour",
    "interval day to minute",
    "interval day to second",
    "interval hour to minute",
    "interval hour to second",
    "interval minute to second",
    "text",
    "long",
    "longvarchar",
    "image",
    "longvarbinary",
    "blob",
    "clob",
    "bfile",
    "json",
    "jsonb",
  ];

  for (const type of expected) assert.equal(options.includes(type), true, `missing Dameng type: ${type}`);
  for (const oracleOnly of ["binary_float", "binary_double", "nvarchar2", "nclob", "urowid", "xmltype", "sdo_geometry", "vector"]) {
    assert.equal(options.includes(oracleOnly), false, `unexpected Oracle-only type: ${oracleOnly}`);
  }
});

test("keeps Oracle data type options independent from Dameng", () => {
  const oracle = getDataTypeOptions("oracle");

  assert.equal(oracle.includes("binary_float"), true);
  assert.equal(oracle.includes("varchar"), false);
  assert.equal(oracle.includes("longvarchar"), false);
  assert.equal(oracle.includes("jsonb"), false);
});

test("keeps the existing Dameng new-column default", () => {
  assert.equal(defaultNewColumnDataType("dameng"), "varchar2(255)");
});

test("returns PostgreSQL array type options without serial pseudo-types", () => {
  const options = getDataTypeOptions("postgres");
  assert.equal(options.includes("integer[]"), true);
  assert.equal(options.includes("character varying[]"), true);
  assert.equal(options.includes("jsonb[]"), true);
  assert.equal(options.includes("serial[]"), false);
  assert.equal(options.includes("smallserial[]"), false);
  assert.equal(options.includes("bigserial[]"), false);
});

test("does not append length parameters after PostgreSQL array brackets", () => {
  assert.equal(isDataTypeLengthDisabled("postgres", "varchar[]"), true);
  assert.equal(combineDataTypeForDatabase("postgres", "varchar[]", "20"), "varchar[]");
});

test("returns Xugu data type options", () => {
  const options = getDataTypeOptions("xugu");
  assert.equal(options.includes("INTEGER"), true);
  assert.equal(options.includes("VARCHAR"), true);
  assert.equal(options.includes("NUMERIC"), true);
  assert.equal(options.includes("INT"), true);
});

test("returns Manticore Search data type options", () => {
  assert.deepEqual(getDataTypeOptions("manticoresearch"), ["text", "string", "int", "bit", "bigint", "bool", "timestamp", "float", "json", "float_vector", "multi", "mva"]);
});

test("returns Manticore Search column editor controls", () => {
  assert.deepEqual(getColumnEditorControls("manticoresearch"), {
    length: true,
    nullable: false,
    primaryKey: false,
    defaultValue: false,
    comment: false,
  });
  assert.equal(getColumnEditorControls("mysql").nullable, true);
});

test("protects Manticore Search id column from destructive structure edits", () => {
  assert.equal(isProtectedManticoreIdColumn("manticoresearch", "id"), true);
  assert.equal(isProtectedManticoreIdColumn("manticoresearch", "ID"), true);
  assert.equal(isProtectedManticoreIdColumn("manticoresearch", "name"), false);
  assert.equal(isProtectedManticoreIdColumn("mysql", "id"), false);
});

test("allows Manticore Search column properties only before the column exists", () => {
  assert.equal(canEditManticoreColumnProperties("manticoresearch", false), true);
  assert.equal(canEditManticoreColumnProperties("manticoresearch", true), false);
  assert.equal(canEditManticoreColumnProperties("mysql", false), false);
});

const fullCapabilities = { columns: true, indexes: true, foreignKeys: true, triggers: true, ddl: true };
const noDdlCapabilities = { columns: true, indexes: true, foreignKeys: true, triggers: true, ddl: false };
const ddlOnlyCapabilities = { columns: false, indexes: false, foreignKeys: false, triggers: false, ddl: true };

test("defaults to columns tab for edit mode with full capabilities", () => {
  assert.equal(firstStructureMetadataTab(fullCapabilities, false), "columns");
});

test("defaults to columns tab for create mode", () => {
  assert.equal(firstStructureMetadataTab(fullCapabilities, true), "columns");
});

test("falls back to columns tab when DDL is not available in edit mode", () => {
  assert.equal(firstStructureMetadataTab(noDdlCapabilities, false), "columns");
});

test("falls back to DDL when no editable metadata tab is available", () => {
  assert.equal(firstStructureMetadataTab(ddlOnlyCapabilities, false), "ddl");
});

test("supports DDL tab in edit mode", () => {
  assert.equal(isStructureMetadataTabSupported("ddl", fullCapabilities, false), true);
});

test("does not support DDL tab in create mode", () => {
  assert.equal(isStructureMetadataTabSupported("ddl", fullCapabilities, true), false);
});

test("does not support DDL tab when capability is disabled", () => {
  assert.equal(isStructureMetadataTabSupported("ddl", noDdlCapabilities, false), false);
});

test("supports columns tab in both modes", () => {
  assert.equal(isStructureMetadataTabSupported("columns", fullCapabilities, false), true);
  assert.equal(isStructureMetadataTabSupported("columns", fullCapabilities, true), true);
});

test("exposes read-only partitions capability for OceanBase Oracle and Oracle except exact JDBC", () => {
  for (const dialect of ["oceanbase-oracle", "oracle"] as const) {
    const caps = getTableMetadataCapabilities(dialect);
    assert.equal(caps.partitions, true);
    assert.equal(isStructureMetadataTabSupported("partitions", caps, false), true);
    assert.equal(getTableMetadataCapabilities(dialect, { connectionType: "jdbc", exactIdentity: true }).partitions, false);
  }
});

test("hydrates SQL Server structured identity metadata including current value", () => {
  const [draft] = createColumnDrafts(
    [
      {
        name: "id",
        data_type: "bigint",
        is_nullable: false,
        column_default: null,
        is_primary_key: true,
        extra: "identity(100,5)",
        identity_seed: "100",
        identity_increment: "5",
        identity_current: "250",
      },
    ],
    "sqlserver",
  );
  assert.deepEqual(draft.extra, {
    autoIncrement: true,
    identity: { seed: 100, increment: 5, currentValue: "250" },
  });
  assert.deepEqual(parseExtraToColumnExtra(draft.original?.extra, "sqlserver", draft.original), draft.extra);
});

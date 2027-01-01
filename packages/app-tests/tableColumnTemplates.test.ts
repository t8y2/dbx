import { strict as assert } from "node:assert";
import { test } from "vitest";
import {
  createTableColumnTemplateDrafts,
  DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS,
  normalizeTableColumnTemplateFields,
  parseTableColumnTemplateFields,
  PRESET_FIELDS_TEMPLATE_ID,
  tableColumnTemplateRowsToSettings,
  tableColumnTemplates,
  tableColumnTemplateGroups,
  tableColumnTemplateFieldNamesForDatabase,
  TABLE_COLUMN_TEMPLATE_DATABASE_TYPES,
} from "../../apps/desktop/src/lib/table/tableColumnTemplates.ts";

const sixCustomFields = [
  "tenant_id | mysql:bigint | postgres:uuid | default:0 | comment:Tenant",
  "request_id | mysql:varchar(64) | postgres:varchar(64)",
  "created_time | mysql:datetime | postgres:timestamp | default:CURRENT_TIMESTAMP",
  "modified_time | mysql:datetime | postgres:timestamp",
  "creator_id | mysql:bigint | postgres:bigint",
  "modifier_id | mysql:bigint | postgres:bigint | required:false",
];

test("has no built-in preset field names by default", () => {
  assert.deepEqual(DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS, []);
  assert.deepEqual(normalizeTableColumnTemplateFields(undefined), []);
  assert.deepEqual(normalizeTableColumnTemplateFields([]), []);
  assert.deepEqual(tableColumnTemplates(), [
    {
      id: PRESET_FIELDS_TEMPLATE_ID,
      labelKey: "structureEditor.presetFieldsTemplate",
      columnNames: [],
    },
  ]);
});

test("builds no preset field drafts until users configure fields", () => {
  const columns = createTableColumnTemplateDrafts({
    templateId: PRESET_FIELDS_TEMPLATE_ID,
    databaseType: "postgres",
    createId: () => "id",
  });

  assert.deepEqual(columns, []);
});

test("builds configured preset field drafts", () => {
  let id = 0;
  const columns = createTableColumnTemplateDrafts({
    templateId: PRESET_FIELDS_TEMPLATE_ID,
    databaseType: "mysql",
    columnNames: sixCustomFields,
    createId: () => String(++id),
  });

  assert.deepEqual(
    columns.map((column) => ({
      id: column.id,
      name: column.name,
      dataType: column.dataType,
      isNullable: column.isNullable,
      defaultValue: column.defaultValue,
      comment: column.comment,
    })),
    [
      { id: "new:1", name: "tenant_id", dataType: "bigint", isNullable: false, defaultValue: "0", comment: "Tenant" },
      { id: "new:2", name: "request_id", dataType: "varchar(64)", isNullable: false, defaultValue: "", comment: "" },
      { id: "new:3", name: "created_time", dataType: "datetime", isNullable: false, defaultValue: "CURRENT_TIMESTAMP", comment: "" },
      { id: "new:4", name: "modified_time", dataType: "datetime", isNullable: false, defaultValue: "", comment: "" },
      { id: "new:5", name: "creator_id", dataType: "bigint", isNullable: false, defaultValue: "", comment: "" },
      { id: "new:6", name: "modifier_id", dataType: "bigint", isNullable: true, defaultValue: "", comment: "" },
    ],
  );
});

test("filters configured fields by current database type", () => {
  const columns = createTableColumnTemplateDrafts({
    templateId: PRESET_FIELDS_TEMPLATE_ID,
    databaseType: "postgres",
    columnNames: ["mysql_only | mysql:bigint", "postgres_only | postgres:uuid", "common_name | mysql:<empty> | postgres:<empty>", "common_code | mysql:varchar(64) | postgres:varchar(32)"],
    createId: () => "id",
  });

  assert.deepEqual(
    columns.map((column) => ({ name: column.name, dataType: column.dataType })),
    [
      { name: "postgres_only", dataType: "uuid" },
      { name: "common_name", dataType: "" },
      { name: "common_code", dataType: "varchar(32)" },
    ],
  );
});

test("lists configured preset field names applicable to the current database", () => {
  assert.deepEqual(tableColumnTemplateFieldNamesForDatabase(sixCustomFields, "postgres"), ["tenant_id", "request_id", "created_time", "modified_time", "creator_id", "modifier_id"]);
  assert.deepEqual(tableColumnTemplateFieldNamesForDatabase(["mysql_only | mysql:bigint", "postgres_only | postgres:uuid"], "mysql"), ["mysql_only"]);
  assert.deepEqual(tableColumnTemplateFieldNamesForDatabase(sixCustomFields, undefined), []);
});

test("normalizes configured preset fields without adding built-in fields", () => {
  const [tenantId, requestId] = normalizeTableColumnTemplateFields([" tenant_id | mysql:bigint | postgres:uuid | default:0 ", "tenant_id | mysql:int", "", "request_id | mysql:varchar(64)"]);
  assert.equal(tenantId, "tenant_id | mysql:bigint | postgres:uuid | default:0");
  assert.equal(requestId, "request_id | mysql:varchar(64)");

  const parsed = parseTableColumnTemplateFields(["tenant_id | mysql:bigint | postgres:uuid | nullable:true | default:0 | comment:Tenant"]);
  assert.deepEqual(parsed[0], { name: "tenant_id", dataTypesByDatabase: { mysql: "bigint", postgres: "uuid" }, defaultValue: "0", isNullable: true, comment: "Tenant" });
});

test("limits preset field database types to create-table capable SQL structures", () => {
  assert.ok(TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("mysql"));
  assert.ok(TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("postgres"));
  assert.ok(TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("clickhouse"));
  assert.ok(!TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("mongodb"));
  assert.ok(!TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("redis"));
  assert.ok(!TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("elasticsearch"));
  assert.ok(!TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("easysearch"));
  assert.ok(!TABLE_COLUMN_TEMPLATE_DATABASE_TYPES.includes("manticoresearch"));
});

test("skips configured preset fields that already exist", () => {
  const columns = createTableColumnTemplateDrafts({
    templateId: PRESET_FIELDS_TEMPLATE_ID,
    databaseType: "mysql",
    columnNames: sixCustomFields,
    existingColumnNames: ["tenant_id", "MODIFIER_ID"],
    createId: () => "x",
  });

  assert.deepEqual(
    columns.map((column) => column.name),
    ["request_id", "created_time", "modified_time", "creator_id"],
  );
});

test("merges same-name fields across database types (#5579)", () => {
  const normalized = normalizeTableColumnTemplateFields(["id | sqlite:INTEGER", "id | mysql:BIGINT", "create_time | sqlite:TEXT | default:CURRENT_TIMESTAMP", "create_time | mysql:DATETIME"]);
  assert.deepEqual(normalized, ["id | sqlite:INTEGER | mysql:BIGINT", "create_time | sqlite:TEXT | mysql:DATETIME | default:CURRENT_TIMESTAMP"]);

  assert.deepEqual(
    createTableColumnTemplateDrafts({
      templateId: PRESET_FIELDS_TEMPLATE_ID,
      databaseType: "mysql",
      columnNames: normalized,
      createId: () => "x",
    }).map((column) => ({ name: column.name, dataType: column.dataType })),
    [
      { name: "id", dataType: "BIGINT" },
      { name: "create_time", dataType: "DATETIME" },
    ],
  );
});

test("tableColumnTemplateRowsToSettings serializes multi-db rows and merges duplicate names", () => {
  assert.deepEqual(
    tableColumnTemplateRowsToSettings([
      {
        name: "id",
        required: true,
        defaultValue: "",
        comment: "",
        overrides: [
          { databaseType: "sqlite", dataType: "INTEGER" },
          { databaseType: "mysql", dataType: "BIGINT" },
        ],
      },
      {
        name: "id",
        required: false,
        defaultValue: "0",
        comment: "pk",
        overrides: [{ databaseType: "postgres", dataType: "bigint" }],
      },
    ]),
    ["id | sqlite:INTEGER | mysql:BIGINT | postgres:bigint | default:0 | comment:pk"],
  );
});

test("selects preset groups per database after a settings round trip without duplicating existing fields", () => {
  const field = { required: true, defaultValue: "", comment: "" };
  const lines = tableColumnTemplateRowsToSettings([
    { ...field, name: "operator_id", overrides: [{ databaseType: "sqlserver", dataType: "bigint", group: " 审核|100% " }] },
    { ...field, name: "operator_id", overrides: [{ databaseType: "mysql", dataType: "int", group: "员工" }] },
    { ...field, name: "reviewed_at", overrides: [{ databaseType: "sqlserver", dataType: "datetime", group: "审核|100%" }] },
    { ...field, name: "customer_id", overrides: [{ databaseType: "sqlserver", dataType: "int", group: "客户" }] },
    { ...field, name: "memo", overrides: [{ databaseType: "sqlserver", dataType: "varchar(40)" }] },
  ]);
  const columnNames = normalizeTableColumnTemplateFields(lines);
  assert.deepEqual(columnNames, lines);
  assert.deepEqual(tableColumnTemplateGroups(columnNames, "sqlserver"), ["审核|100%", "客户", ""]);
  assert.deepEqual(tableColumnTemplateGroups(columnNames, "mysql"), ["员工"]);
  assert.deepEqual(tableColumnTemplateGroups(sixCustomFields, "mysql"), []);
  const options = { templateId: PRESET_FIELDS_TEMPLATE_ID, columnNames, databaseType: "sqlserver" as const, createId: () => "draft" };
  const names = (group?: string, existingColumnNames: string[] = []) => createTableColumnTemplateDrafts({ ...options, group, existingColumnNames }).map((column) => column.name);
  assert.deepEqual(names("审核|100%"), ["operator_id", "reviewed_at"]);
  assert.deepEqual(names("审核|100%", ["OPERATOR_ID"]), ["reviewed_at"]);
  assert.deepEqual(names("审核|100%", ["operator_id", "reviewed_at"]), []);
  assert.deepEqual(names("员工"), []);
  assert.deepEqual(names(""), ["memo"]);
  assert.deepEqual(names(), ["operator_id", "reviewed_at", "customer_id", "memo"]);
  const mysql = createTableColumnTemplateDrafts({ ...options, databaseType: "mysql", group: "员工" });
  assert.deepEqual(
    mysql.map((column) => [column.name, column.dataType]),
    [["operator_id", "int"]],
  );
});

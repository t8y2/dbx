import { describe, expect, it } from "vitest";
import { buildAdvancedColumnInfoCopyText, buildAdvancedColumnInfoCopyTextForColumns, type AdvancedColumnInfoCopyLabels, type AdvancedColumnInfoCopyRow } from "@/lib/table/columnAdvancedInfoCopy";
import { columnDataTypeWithMetadata, columnLengthPrecisionForColumn, columnLengthPrecisionForCopy, createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ColumnInfo, DatabaseType } from "@/types/database";

const zhLabels: AdvancedColumnInfoCopyLabels = {
  index: "#",
  name: "列名",
  type: "类型",
  nullable: "可空",
  defaultValue: "默认值",
  comment: "注释",
  lengthPrecision: "长度/精度",
  primaryKey: "主键",
  primaryKeyYes: "是",
  primaryKeyNo: "否",
};

function column(overrides: Partial<ColumnInfo> & Pick<ColumnInfo, "name" | "data_type">): ColumnInfo {
  return {
    is_nullable: true,
    column_default: null,
    is_primary_key: false,
    extra: null,
    comment: null,
    ...overrides,
  };
}

function viewRow(columnInfo: ColumnInfo, databaseType: DatabaseType, index: number): AdvancedColumnInfoCopyRow {
  return {
    index,
    name: columnInfo.name,
    type: columnInfo.data_type,
    nullable: columnInfo.is_nullable,
    defaultValue: columnInfo.column_default ?? "—",
    comment: columnInfo.comment ?? "",
    lengthPrecision: columnLengthPrecisionForColumn(columnInfo, databaseType),
    primaryKey: columnInfo.is_primary_key,
  };
}

describe("advanced column info copy TSV", () => {
  it("appends oracle length/precision and localized primary key after the six historical columns", () => {
    const columns = [
      column({ name: "PROGRESS_ID", data_type: "NUMBER(10,2)", is_nullable: false, is_primary_key: true, comment: "progress id" }),
      column({ name: "ORDER_PROGRESS", data_type: "VARCHAR2(30 BYTE)" }),
      column({ name: "CREATION_DATE", data_type: "DATE", column_default: "sysdate", comment: "created at" }),
    ];
    const rows = columns.map((item, index) => viewRow(item, "oracle", index + 1));

    expect(buildAdvancedColumnInfoCopyText(rows, zhLabels)).toBe(
      ["#\t列名\t类型\t可空\t默认值\t注释\t长度/精度\t主键", "1\tPROGRESS_ID\tNUMBER(10,2)\tNO\t—\tprogress id\t10,2\t是", "2\tORDER_PROGRESS\tVARCHAR2(30 BYTE)\tYES\t—\t\t30 BYTE\t否", "3\tCREATION_DATE\tDATE\tYES\tsysdate\tcreated at\t\t否"].join("\n"),
    );
  });

  it("formats length and precision from metadata when the driver reports a bare base type", () => {
    const varchar = column({ name: "code", data_type: "varchar", character_maximum_length: 30 });
    const amount = column({ name: "amount", data_type: "decimal", numeric_precision: 10, numeric_scale: 2 });
    expect(columnDataTypeWithMetadata(varchar, "mysql")).toBe("varchar(30)");
    expect(columnLengthPrecisionForCopy("mysql", columnDataTypeWithMetadata(varchar, "mysql"))).toBe("30");
    expect(columnDataTypeWithMetadata(amount, "mysql")).toBe("decimal(10,2)");
    expect(columnLengthPrecisionForCopy("mysql", columnDataTypeWithMetadata(amount, "mysql"))).toBe("10,2");
    expect(columnLengthPrecisionForCopy("mysql", "int")).toBe("");
  });

  it("extracts interval and array precision without treating enum members as lengths", () => {
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY(2) TO SECOND(6)")).toBe("2,6");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL YEAR(4) TO MONTH")).toBe("4");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY TO SECOND(6)")).toBe("6");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY TO SECOND")).toBe("");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY(2) TO HOUR")).toBe("2");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL(2) DAY")).toBe("2");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL YEAR TO MONTH(2)")).toBe("2");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY(2) TO SECOND(6) WITH TIME ZONE")).toBe("2,6");
    expect(columnLengthPrecisionForCopy("oracle", "INTERVAL DAY(2) TO SECOND(6)[]")).toBe("2,6");
    expect(columnLengthPrecisionForCopy("postgres", "timestamp(3) with time zone[]")).toBe("3");
    expect(columnLengthPrecisionForCopy("postgres", "timestamptz(6)[][]")).toBe("6");
    expect(columnLengthPrecisionForCopy("postgres", "numeric(10,2)[]")).toBe("10,2");
    expect(columnLengthPrecisionForCopy("postgres", "varchar(30) []")).toBe("30");
    expect(columnLengthPrecisionForCopy("postgres", "timestamp(3) with time zone []")).toBe("3");
    expect(columnLengthPrecisionForCopy("postgres", "character varying(40)[]")).toBe("40");
    expect(columnLengthPrecisionForCopy("postgres", "date[]")).toBe("");
    expect(columnLengthPrecisionForCopy("mysql", "enum('a','b')")).toBe("");
    expect(columnLengthPrecisionForCopy("mysql", "enum('a','b')[]")).toBe("");
    expect(columnLengthPrecisionForCopy("mysql", "set('x','y')")).toBe("");
    expect(columnLengthPrecisionForCopy("mysql", "set('x','y')[]")).toBe("");
    expect(columnLengthPrecisionForCopy("gbase", "enum('a','b')")).toBe("");
    expect(columnLengthPrecisionForCopy("duckdb", "DECIMAL(10,2)[]")).toBe("10,2");
    expect(columnLengthPrecisionForCopy("duckdb", "FLOAT(24)[]")).toBe("24");
    expect(columnLengthPrecisionForCopy("duckdb", "FLOAT(999)[]")).toBe("");
    expect(columnLengthPrecisionForCopy("starrocks", "struct<name VARCHAR(64), amount DECIMAL(18,2)>")).toBe("");
    expect(columnLengthPrecisionForCopy("postgres", "geometry(Point,4326)")).toBe("");
    expect(columnLengthPrecisionForCopy("questdb", "geohash(5c)")).toBe("5c");
    expect(columnLengthPrecisionForCopy("questdb", "geohash(20b)")).toBe("20b");
    expect(columnLengthPrecisionForCopy("questdb", "geohash(5x)")).toBe("");
    expect(columnLengthPrecisionForCopy("clickhouse", "DateTime64(3, 'UTC')")).toBe("3");
    expect(columnLengthPrecisionForCopy("clickhouse", "DateTime64(6)")).toBe("6");
    expect(columnLengthPrecisionForCopy("spark", "INT(11)")).toBe("");
    expect(columnLengthPrecisionForColumn(column({ name: "code", data_type: "bpchar(10)" }), "gaussdb")).toBe("10");
    expect(columnLengthPrecisionForColumn(column({ name: "tags", data_type: "character varying(64)[]" }), "gaussdb")).toBe("64");
  });

  it("keeps scalar precision through ClickHouse type wrappers without treating containers as scalars", () => {
    const columnTypes = [
      ["Nullable(Decimal(10,2))", "10,2"],
      ["Nullable(FixedString(32))", "32"],
      ["LowCardinality(Nullable(FixedString(12)))", "12"],
      ["Nullable(DateTime64(3, 'UTC'))", "3"],
      ["Nullable(Int32)", ""],
      ["Array(Decimal(10,2))", ""],
      ["Tuple(Decimal(10,2), FixedString(32))", ""],
    ] as const;
    const columns = columnTypes.map(([data_type], index) => column({ name: `c${index}`, data_type }));
    const expected = columnTypes.map(([, lengthPrecision]) => lengthPrecision);

    expect(columns.map((item) => columnLengthPrecisionForColumn(item, "clickhouse"))).toEqual(expected);
    expect(createColumnDrafts(columns, "clickhouse").map((draft) => columnLengthPrecisionForCopy("clickhouse", draft.dataType))).toEqual(expected);
  });

  it("prepares the same effective type for drafts and the object-browser copy path", () => {
    const columns = [column({ name: "code", data_type: "varchar", character_maximum_length: 30 }), column({ name: "amount", data_type: "decimal", numeric_precision: 10, numeric_scale: 2 }), column({ name: "status", data_type: "enum", enum_values: ["a", "b"] })];
    const drafts = createColumnDrafts(columns, "mysql");
    expect(drafts.map((draft) => draft.dataType)).toEqual(["varchar(30)", "decimal(10,2)", "enum('a','b')"]);
    expect(drafts.map((draft) => columnLengthPrecisionForCopy("mysql", draft.dataType))).toEqual(columns.map((item) => columnLengthPrecisionForCopy("mysql", columnDataTypeWithMetadata(item, "mysql"))));
    expect(columns.map((item) => columnLengthPrecisionForColumn(item, "mysql"))).toEqual(["30", "10,2", ""]);
    expect(drafts.map((draft) => columnLengthPrecisionForCopy("mysql", draft.dataType))).toEqual(["30", "10,2", ""]);
  });

  it("keeps the existing spreadsheet quoting and formula guard for all cells", () => {
    const rows: AdvancedColumnInfoCopyRow[] = [
      {
        index: 1,
        name: "=1+1",
        type: "VARCHAR(20)",
        nullable: false,
        defaultValue: " +SUM(1,1)",
        comment: "line 1\nline 2\tCMD",
        lengthPrecision: "20",
        primaryKey: true,
      },
    ];
    expect(buildAdvancedColumnInfoCopyText(rows, { ...zhLabels, primaryKeyYes: "Yes", primaryKeyNo: "No" })).toBe(["#\t列名\t类型\t可空\t默认值\t注释\t长度/精度\t主键", "1\t'=1+1\tVARCHAR(20)\tNO\t' +SUM(1,1)\t\"line 1\nline 2\tCMD\"\t20\tYes"].join("\n"));
  });

  it("builds the shared labels through the exported translator factory", () => {
    const translate = (key: string) =>
      (
        {
          "grid.columnName": "列名",
          "grid.columnType": "类型",
          "grid.tableInfoNullable": "可空",
          "structureEditor.defaultValue": "默认值",
          "grid.columnComment": "注释",
          "structureEditor.lengthPrecision": "长度/精度",
          "structureEditor.primaryKey": "主键",
          "structureEditor.yes": "是",
          "structureEditor.no": "否",
        } as Record<string, string>
      )[key] ?? key;
    const rows: AdvancedColumnInfoCopyRow[] = [{ index: 1, name: "ID", type: "NUMBER(10)", nullable: false, defaultValue: "—", comment: "", lengthPrecision: "10", primaryKey: true }];
    expect(buildAdvancedColumnInfoCopyTextForColumns(rows, translate)).toBe(["#\t列名\t类型\t可空\t默认值\t注释\t长度/精度\t主键", "1\tID\tNUMBER(10)\tNO\t—\t\t10\t是"].join("\n"));
  });

  it("returns an empty document when no column is selected", () => {
    expect(buildAdvancedColumnInfoCopyText([], zhLabels)).toBe("");
  });
});

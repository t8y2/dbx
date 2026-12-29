import { describe, expect, it, vi } from "vitest";
import type { ColumnInfo } from "@/types/database";
import { buildDataGridCopyAlterSqlOptions, buildDataGridMultiColumnAlterSql, resolveDataGridAlterTargetColumns } from "@/lib/dataGrid/dataGridCopyAlterSql";

function makeColumn(name: string, overrides: Partial<ColumnInfo> = {}): ColumnInfo {
  return {
    name,
    data_type: "varchar(64)",
    is_nullable: true,
    is_primary_key: false,
    column_default: null,
    comment: null,
    extra: null,
    ...overrides,
  };
}

describe("dataGridCopyAlterSql", () => {
  describe("resolveDataGridAlterTargetColumns", () => {
    const idCol = makeColumn("id", { data_type: "bigint", is_nullable: false, is_primary_key: true, extra: "auto_increment" });
    const nameCol = makeColumn("name", { data_type: "varchar(128)", comment: "User name" });
    const emailCol = makeColumn("email", { data_type: "varchar(255)", is_nullable: false });
    const tableColumns = [idCol, nameCol, emailCol];

    it("resolves a single right-clicked column when no multi-column selection is active", () => {
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "name",
        contextHeaderColumnIndex: 1,
        contextHeaderVisibleColIdx: 1,
        selectedVisibleColumnIndexes: new Set([1]),
        visibleColumnIndexes: [0, 1, 2],
        resultColumns: ["id", "name", "email"],
        tableColumns,
      });

      expect(targets).toEqual([nameCol]);
    });

    it("resolves all selected columns in visual left-to-right order when right-clicking inside a multi-column selection", () => {
      // Visual columns are reordered to [email(2), id(0), name(1)]; user Ctrl-clicked name(vis=2) then email(vis=0).
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "name",
        contextHeaderColumnIndex: 1,
        contextHeaderVisibleColIdx: 2,
        selectedVisibleColumnIndexes: new Set([2, 0]),
        visibleColumnIndexes: [2, 0, 1],
        resultColumns: ["id", "name", "email"],
        tableColumns,
      });

      expect(targets).toEqual([emailCol, nameCol]);
    });

    it("targets only the clicked column when right-clicking a header outside an existing multi-column selection", () => {
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "name",
        contextHeaderColumnIndex: 1,
        contextHeaderVisibleColIdx: 1,
        selectedVisibleColumnIndexes: new Set([0, 2]),
        visibleColumnIndexes: [0, 1, 2],
        resultColumns: ["id", "name", "email"],
        tableColumns,
      });

      expect(targets).toEqual([nameCol]);
    });

    it("skips computed or unmatched columns in a multi-column selection and returns empty when none match", () => {
      const mixed = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "total_count",
        contextHeaderColumnIndex: 1,
        contextHeaderVisibleColIdx: 1,
        selectedVisibleColumnIndexes: new Set([0, 1, 2]),
        visibleColumnIndexes: [0, 1, 2],
        resultColumns: ["id", "total_count", "email"],
        sourceColumns: ["id", undefined, "email"],
        tableColumns,
      });
      expect(mixed).toEqual([idCol, emailCol]);

      const computedOnly = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "total_count",
        contextHeaderColumnIndex: 1,
        contextHeaderVisibleColIdx: 1,
        selectedVisibleColumnIndexes: new Set([1]),
        visibleColumnIndexes: [0, 1, 2],
        resultColumns: ["id", "total_count", "email"],
        sourceColumns: ["id", undefined, "email"],
        tableColumns,
      });
      expect(computedOnly).toEqual([]);
    });

    it("resolves aliased result columns via sourceColumns and deduplicates repeated mappings", () => {
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "display_name",
        contextHeaderColumnIndex: 0,
        contextHeaderVisibleColIdx: 0,
        selectedVisibleColumnIndexes: new Set([0, 1, 2]),
        visibleColumnIndexes: [0, 1, 2],
        resultColumns: ["display_name", "name_copy", "email"],
        sourceColumns: ["name", "name", "email"],
        tableColumns,
      });

      expect(targets).toEqual([nameCol, emailCol]);
    });

    it("prefers exact case matches over case-insensitive fallbacks", () => {
      const upperCol = makeColumn("Name", { data_type: "text" });
      const lowerCol = makeColumn("name", { data_type: "varchar(64)" });
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "Name",
        contextHeaderColumnIndex: 0,
        contextHeaderVisibleColIdx: 0,
        selectedVisibleColumnIndexes: new Set([0, 1]),
        visibleColumnIndexes: [0, 1],
        resultColumns: ["Name", "name"],
        tableColumns: [lowerCol, upperCol],
      });

      expect(targets).toEqual([upperCol, lowerCol]);
    });

    it("does not choose a physical column when only ambiguous case variants match", () => {
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "NAME",
        contextHeaderColumnIndex: 0,
        contextHeaderVisibleColIdx: 0,
        selectedVisibleColumnIndexes: new Set([0, 1]),
        visibleColumnIndexes: [0, 1],
        resultColumns: ["NAME", "email"],
        tableColumns: [makeColumn("Name"), makeColumn("name"), emailCol],
      });

      expect(targets).toEqual([emailCol]);
    });

    it("falls back to case-insensitive lookup when casing differs", () => {
      const targets = resolveDataGridAlterTargetColumns({
        contextHeaderColumn: "EMAIL",
        contextHeaderColumnIndex: 0,
        contextHeaderVisibleColIdx: 0,
        selectedVisibleColumnIndexes: new Set([0]),
        visibleColumnIndexes: [0],
        resultColumns: ["EMAIL"],
        tableColumns,
      });

      expect(targets).toEqual([emailCol]);
    });

    it("returns empty when header column or table metadata is absent", () => {
      expect(
        resolveDataGridAlterTargetColumns({
          contextHeaderColumn: null,
          contextHeaderColumnIndex: null,
          contextHeaderVisibleColIdx: null,
          selectedVisibleColumnIndexes: new Set([0, 1]),
          visibleColumnIndexes: [0, 1],
          resultColumns: ["id", "name"],
          tableColumns,
        }),
      ).toEqual([]);

      expect(
        resolveDataGridAlterTargetColumns({
          contextHeaderColumn: "id",
          contextHeaderColumnIndex: 0,
          contextHeaderVisibleColIdx: 0,
          selectedVisibleColumnIndexes: new Set([0]),
          visibleColumnIndexes: [0],
          resultColumns: ["id"],
          tableColumns: [],
        }),
      ).toEqual([]);
    });
  });

  describe("buildDataGridCopyAlterSqlOptions", () => {
    it("forces a full-attribute diff snapshot per column without mutating the source metadata", () => {
      const idCol = makeColumn("id", { data_type: "bigint", is_nullable: false, column_default: "0", comment: "pk", extra: "auto_increment" });
      const nameCol = makeColumn("name", { data_type: "varchar(128)", is_nullable: true, comment: "User name" });
      const snapshotBefore = structuredClone([idCol, nameCol]);

      const requests = buildDataGridCopyAlterSqlOptions({
        columns: [idCol, nameCol],
        databaseType: "mysql",
        driverProfile: "mysql-8",
        schema: "app",
        tableName: "users",
      });

      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({
        databaseType: "mysql",
        driverProfile: "mysql-8",
        schema: "app",
        tableName: "users",
        column: {
          name: "id",
          dataType: "bigint",
          isNullable: false,
          original: {
            name: "id",
            data_type: "",
            is_nullable: true,
            column_default: null,
            comment: null,
            extra: null,
          },
        },
      });
      expect(requests[1]?.column.original).toMatchObject({
        name: "name",
        data_type: "",
        is_nullable: false,
        column_default: null,
        comment: null,
        extra: null,
      });
      expect([idCol, nameCol]).toEqual(snapshotBefore);
    });

    it.each([false, true])("retains existing Kingbase AUTO_INCREMENT metadata for ALTER previews (primary=%s)", (primary) => {
      const column = makeColumn("order_id", { data_type: "bigint", is_nullable: false, is_primary_key: primary, extra: "AUTO_INCREMENT" });
      const [request] = buildDataGridCopyAlterSqlOptions({ columns: [column], databaseType: "kingbase", identifierQuote: "`", tableName: "orders" });
      expect(request?.column.extra.autoIncrement).toBe(true);
      expect(request?.column.original?.extra).toBe(column.extra);
      expect(request?.column.original?.is_primary_key).toBe(primary);
      expect(request?.column.id).toBe("ddl-alter-preview:existing:order_id");
    });

    it("forwards identifierQuote when provided and omits it when undefined", () => {
      const col = makeColumn("name");
      const withQuote = buildDataGridCopyAlterSqlOptions({
        columns: [col],
        databaseType: "kingbase",
        identifierQuote: "`",
        schema: "app",
        tableName: "users",
      });
      expect(withQuote[0]?.identifierQuote).toBe("`");

      const withoutQuote = buildDataGridCopyAlterSqlOptions({
        columns: [col],
        databaseType: "kingbase",
        schema: "app",
        tableName: "users",
      });
      expect("identifierQuote" in withoutQuote[0]!).toBe(false);
    });
  });

  describe("buildDataGridMultiColumnAlterSql", () => {
    it("does not copy a partial Kingbase ALTER if an existing AUTO_INCREMENT column cannot be verified", async () => {
      const columns = [makeColumn("status"), makeColumn("order_id", { data_type: "bigint", is_nullable: false, extra: "auto_increment" })];
      await expect(
        buildDataGridMultiColumnAlterSql({
          columns,
          databaseType: "kingbase",
          tableName: "orders",
          buildSingleColumnAlterSql: async ({ column }) => (column.name === "order_id" ? { statements: [], warnings: ["Requires verified MySQL mode"] } : { statements: ["ALTER TABLE orders ALTER COLUMN status TYPE varchar(64);"], warnings: [] }),
          emptySqlErrorMessage: "No ALTER SQL available",
        }),
      ).rejects.toThrow("Requires verified MySQL mode");
    });

    it("generates and joins ALTER statements for multiple columns in column order and aggregates warnings", async () => {
      const idCol = makeColumn("id", { data_type: "bigint", is_nullable: false });
      const nameCol = makeColumn("name", { data_type: "varchar(64)", comment: "Display name" });

      const buildSingleColumnAlterSql = vi.fn(async (options) => {
        if (options.column.name === "id") {
          // Resolve slower than `name` to verify output keeps column order rather than completion order.
          await Promise.resolve();
          return {
            statements: ['ALTER TABLE "public"."users" ALTER COLUMN "id" TYPE bigint USING "id"::bigint;', 'ALTER TABLE "public"."users" ALTER COLUMN "id" SET NOT NULL;'],
            warnings: ["id warning"],
          };
        }
        return {
          statements: ['ALTER TABLE "public"."users" ALTER COLUMN "name" TYPE varchar(64) USING "name"::varchar(64);', `COMMENT ON COLUMN "public"."users"."name" IS 'Display name';`],
          warnings: ["name warning 1", "name warning 2"],
        };
      });

      const result = await buildDataGridMultiColumnAlterSql({
        columns: [idCol, nameCol],
        databaseType: "postgres",
        schema: "public",
        tableName: "users",
        buildSingleColumnAlterSql,
        emptySqlErrorMessage: "No ALTER SQL available",
      });

      expect(buildSingleColumnAlterSql).toHaveBeenCalledTimes(2);
      expect(result.sql).toBe(
        [
          'ALTER TABLE "public"."users" ALTER COLUMN "id" TYPE bigint USING "id"::bigint;',
          'ALTER TABLE "public"."users" ALTER COLUMN "id" SET NOT NULL;',
          'ALTER TABLE "public"."users" ALTER COLUMN "name" TYPE varchar(64) USING "name"::varchar(64);',
          `COMMENT ON COLUMN "public"."users"."name" IS 'Display name';`,
        ].join("\n"),
      );
      expect(result.warnings).toEqual(["id warning", "name warning 1", "name warning 2"]);
    });

    it("joins SQL Server multi-column statements with GO separators", async () => {
      const buildSingleColumnAlterSql = vi.fn(async (options) => ({
        statements: [`ALTER TABLE [dbo].[users] ALTER COLUMN [${options.column.name}] NVARCHAR(64) NULL;`],
        warnings: [],
      }));

      const result = await buildDataGridMultiColumnAlterSql({
        columns: [makeColumn("first_name"), makeColumn("last_name")],
        databaseType: "sqlserver",
        schema: "dbo",
        tableName: "users",
        buildSingleColumnAlterSql,
        emptySqlErrorMessage: "No ALTER SQL available",
      });

      expect(result.sql).toBe(["ALTER TABLE [dbo].[users] ALTER COLUMN [first_name] NVARCHAR(64) NULL;", "GO", "ALTER TABLE [dbo].[users] ALTER COLUMN [last_name] NVARCHAR(64) NULL;"].join("\n"));
    });

    it("keeps valid statements when some selected columns yield no SQL and fails when none yield SQL", async () => {
      const partial = await buildDataGridMultiColumnAlterSql({
        columns: [makeColumn("generated_col"), makeColumn("status")],
        databaseType: "mysql",
        tableName: "users",
        buildSingleColumnAlterSql: async (options) => (options.column.name === "generated_col" ? { statements: [], warnings: ["Generated expression unavailable"] } : { statements: ["ALTER TABLE `users` MODIFY COLUMN `status` varchar(64) NULL;"], warnings: [] }),
        emptySqlErrorMessage: "No ALTER SQL available",
      });

      expect(partial.sql).toBe("ALTER TABLE `users` MODIFY COLUMN `status` varchar(64) NULL;");
      expect(partial.warnings).toEqual(["Generated expression unavailable"]);

      await expect(
        buildDataGridMultiColumnAlterSql({
          columns: [makeColumn("generated_col")],
          databaseType: "mysql",
          tableName: "users",
          buildSingleColumnAlterSql: async () => ({ statements: [], warnings: ["Unsupported"] }),
          emptySqlErrorMessage: "No ALTER SQL available",
        }),
      ).rejects.toThrow("No ALTER SQL available");

      await expect(
        buildDataGridMultiColumnAlterSql({
          columns: [],
          databaseType: "mysql",
          tableName: "users",
          buildSingleColumnAlterSql: vi.fn(),
          emptySqlErrorMessage: "No ALTER SQL available",
        }),
      ).rejects.toThrow("No ALTER SQL available");
    });
  });
});

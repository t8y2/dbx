import { defaultNewColumnDataType, getDataTypeOptions } from "@/lib/table/tableStructureEditorState";
import { describe, expect, it } from "vitest";
import { supportsDatabaseRename, supportsObjectRename } from "@/lib/table/objectRenameSql";
import { getTableStructureCapabilities, canEditTableStructure } from "@/lib/table/tableStructureCapabilities";
import { supportsTableStructureEditing } from "@/lib/database/databaseFeatureSupport";

describe("Db2 structure editing", () => {
  it("offers rename only for tables", () => {
    expect(supportsObjectRename("db2", "TABLE")).toBe(true);
    for (const kind of ["VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "MATERIALIZED_VIEW"] as const) {
      expect(supportsObjectRename("db2", kind)).toBe(false);
    }
    expect(supportsDatabaseRename("db2")).toBe(false);
  });
  it("enables safe existing table edits without destructive column changes", () => {
    expect(supportsTableStructureEditing("db2")).toBe(true);
    expect(getDataTypeOptions("db2")).toContain("DECFLOAT");
    expect(defaultNewColumnDataType("db2")).toBe("VARCHAR(255)");
    expect(canEditTableStructure("db2")).toBe(true);
    expect(getTableStructureCapabilities("db2")).toMatchObject({
      dialect: "db2",
      alterStrategy: "none",
      createTable: false,
      addColumn: true,
      renameColumn: true,
      comment: true,
      alterExistingColumn: true,
      dropColumn: false,
      alterType: false,
      alterNullability: false,
      alterDefault: false,
      alterPrimaryKey: false,
      foreignKey: false,
      reorderColumn: false,
      createIndex: false,
    });
  });
});

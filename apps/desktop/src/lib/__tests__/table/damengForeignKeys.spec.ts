import { describe, expect, it } from "vitest";
import { getTableStructureCapabilities, foreignKeyActions } from "@/lib/table/tableStructureCapabilities";
import { canReplaceDamengForeignKey, createForeignKeyDrafts } from "@/lib/table/tableStructureEditorState";

describe("DM8 foreign key editor", () => {
  it("enables only DM8 on the shared dialect and offers DM8 actions", () => {
    expect(getTableStructureCapabilities("dameng").foreignKey).toBe(true);
    expect(getTableStructureCapabilities("oscar").foreignKey).toBe(false);
    expect(foreignKeyActions("dameng", "oracle")).toEqual(["", "CASCADE", "SET NULL", "SET DEFAULT", "NO ACTION"]);
    expect(foreignKeyActions("sqlserver", "sqlserver")).not.toContain("RESTRICT");
    expect(foreignKeyActions("postgres", "postgres")).toContain("RESTRICT");
  });
  it("keeps paired columns ordered, preserves actions and blocks incomplete existing keys", () => {
    const key = { name: "Pair", column: "TENANT", ref_schema: "Crm", ref_table: "Parent", ref_column: "TENANT", on_delete: "SET NULL", on_update: "CASCADE" };
    const draft = createForeignKeyDrafts([key, { ...key, column: "CUSTOMER", ref_column: "ID" }], "dameng")[0]!;
    expect(draft).toMatchObject({ column: "TENANT, CUSTOMER", refColumn: "TENANT, ID", refSchema: "Crm", onUpdate: "CASCADE", onDelete: "SET NULL" });
    expect(canReplaceDamengForeignKey(draft)).toBe(true);
    for (const old of [
      { ...key, ref_schema: undefined },
      { ...key, ref_schema: " Crm" },
      { ...key, ref_table: "Parent " },
      { ...key, ref_column: "" },
      { ...key, on_update: undefined },
      { ...key, column: "TENANT, NAME" },
    ]) {
      expect(canReplaceDamengForeignKey(createForeignKeyDrafts([old], "dameng")[0]!)).toBe(false);
    }
    expect(() => createForeignKeyDrafts([key, { ...key, ref_schema: "Other" }], "dameng")).toThrow();
  });
});

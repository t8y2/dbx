import { describe, it, expect } from "vitest";
import { selectedColumnMappings, mappingColumns, mappingTargetName, supportsColumnMapping, normalizeTransferColumnMappings, transferColumnDraft } from "../transferColumnMapping";
describe("existing table field mappings", () => {
  it("uses exact spelling first and rejects ambiguous case folding", () => {
    expect(transferColumnDraft(["k", "a", "ID", "ab"], ["K", "A", "a", "Ab", "AB", "id"]).map((row) => row.target)).toEqual(["K", "a", "id", ""]);
  });
  it("retains explicit remaps, source order and case even on a target containing both names", () => {
    const saved = normalizeTransferColumnMappings(JSON.parse('{"source":{"a":"B","b":"A"},"__proto__":{"constructor":"name"}}'))!;
    expect(transferColumnDraft(["b", "a"], ["a", "b", "A", "B"], saved.source).map((row) => row.target)).toEqual(["A", "B"]);
    expect(saved["__proto__"]["constructor"]).toBe("name");
    expect(transferColumnDraft(["a"], ["a"], saved.source)[0].target).toBe("");
  });
  it("rejects broken tasks instead of silently falling back to same-name writes", () => {
    for (const raw of [{ t: { a: "x", b: "x" } }, { t: { a: "" } }, { t: [] }, { t: { a: 1 } }]) expect(() => normalizeTransferColumnMappings(raw)).toThrow();
    expect(normalizeTransferColumnMappings(undefined)).toBeUndefined();
    expect(normalizeTransferColumnMappings({})).toBeUndefined();
  });
  it("rejects the document path on either side", () => {
    expect(supportsColumnMapping("mongodb", "mysql")).toBe(false);
    expect(supportsColumnMapping("postgres", "mongodb")).toBe(false);
    expect(supportsColumnMapping("mysql", "mysql")).toBe(true);
  });
  it("keeps the same effective name when a rename is saved unchanged", () => {
    expect(mappingTargetName("orders", {}, "preserve")).toBe(mappingTargetName("orders", { orders: "orders" }, "preserve"));
    expect(mappingTargetName("orders", {}, "upper")).toBe(mappingTargetName("orders", { orders: "ORDERS" }, "upper"));
    expect(mappingTargetName("orders", { orders: "invoices" }, "upper")).not.toBe("ORDERS");
    expect(mappingTargetName("constructor", {}, "preserve")).toBe("constructor");
  });
  it("filters computed destinations and nonwritable source metadata but keeps identities", () => {
    const column = (name: string, extra: string | null = null, data_type = "int") => ({ name, extra, data_type });
    const values = [column("id", "GENERATED ALWAYS AS IDENTITY"), column("total", "generated always AS(price * quantity) STORED")];
    const source = [column("id"), column("total")];
    expect(mappingColumns(source, values, "postgres", "kingbase")).toEqual({
      choices: ["id"],
      rows: [
        { source: "id", target: "id" },
        { source: "total", target: "", implicitGenerated: "total" },
      ],
    });
    expect(mappingColumns(values, source, "postgres", "postgres").rows).toHaveLength(2);
    expect(mappingColumns(source, values, "postgres", "postgres", { total: "total" }).rows[1].target).toBe("");
    const mysql = [column("id", "DEFAULT_GENERATED"), column("total", "VIRTUAL GENERATED")];
    expect(mappingColumns(mysql, mysql, "mysql", "mysql")).toEqual({ choices: ["id"], rows: [{ source: "id", target: "id" }] });
    const mssql = [column("id"), column("rv", null, "RowVersion (8)")];
    expect(mappingColumns(mssql, mssql, "sqlserver", "sqlserver").rows).toEqual([{ source: "id", target: "id" }]);
    expect(mappingColumns(source, [column("id"), column("total", "generated always as stored")], "sqlite", "sqlite").choices).toEqual(["id"]);
  });
  it("keeps an ordinary source editable even when its default destination is computed", () => {
    const col = (name: string, extra: string | null = null) => ({ name, data_type: "int", extra });
    const source = [col("id"), col("total")];
    const target = [col("id"), col("TOTAL", "STORED GENERATED"), col("amount")];
    const { rows, choices } = mappingColumns(source, target, "mysql", "mysql");
    expect(choices).toEqual(["id", "amount"]);
    expect(rows[1]).toEqual({ source: "total", target: "", implicitGenerated: "TOTAL" });
    expect(selectedColumnMappings(rows, choices)).toEqual({ id: "id" });
    rows[1].target = "amount";
    const saved = selectedColumnMappings(rows, choices);
    expect(saved).toEqual({ id: "id", total: "amount" });
    expect(mappingColumns(source, target, "mysql", "mysql", saved).rows).toEqual(rows);
    rows[1].target = "id";
    expect(selectedColumnMappings(rows, choices)).toBeUndefined();
    rows[1].target = "TOTAL";
    expect(selectedColumnMappings(rows, choices)).toBeUndefined();
    const stale = mappingColumns(source, target, "mysql", "mysql", { total: "gone" });
    expect(selectedColumnMappings(stale.rows, choices)).toBeUndefined();
    const only = mappingColumns(source.slice(1), target, "mysql", "mysql");
    expect(selectedColumnMappings(only.rows, choices)).toBeUndefined();
    only.rows[0].target = "amount";
    expect(selectedColumnMappings(only.rows, choices)).toEqual({ total: "amount" });
  });
  it("does not silently drop unresolved or ambiguous sources", () => {
    expect(selectedColumnMappings([{ source: "x", target: "" }], ["y"])).toBeUndefined();
    expect(transferColumnDraft(["Ä"], ["ä"])[0].target).toBe("");
    expect(
      selectedColumnMappings(
        [
          { source: "x", target: "", implicitGenerated: "X" },
          { source: "X", target: "", implicitGenerated: "X" },
          { source: "a", target: "a" },
        ],
        ["a"],
      ),
    ).toBeUndefined();
  });
});

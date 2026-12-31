import { describe, it, expect } from "vitest";
import { normalizeTransferColumnMappings, transferColumnDraft } from "../transferColumnMapping";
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
});

import { describe, expect, it } from "vitest";
import { applyMongoTreeEdit, canEditMongoTreeKey, canEditMongoTreeValue } from "@/lib/mongo/mongoTreeEdit";

function doc() {
  return {
    _id: { $oid: "6743e4bfa3f6f84bc3fff6c8" },
    name: "alpha",
    count: 2,
    nested: { city: "Shanghai", tags: ["a", "b"] },
    createdAt: { $date: "2026-01-01T00:00:00Z" },
    flag: true,
    missing: null,
  };
}

describe("mongoTreeEdit", () => {
  it("locks _id, BSON wrapper keys and plain containers", () => {
    const value = doc();
    expect(canEditMongoTreeKey(value, "/_id")).toBe(false);
    expect(canEditMongoTreeKey(value, "/createdAt/$date")).toBe(false);
    expect(canEditMongoTreeKey(value, "/nested/city")).toBe(true);
    expect(canEditMongoTreeValue(value, "/nested")).toBe(false);
    expect(canEditMongoTreeValue(value, "/nested/tags")).toBe(false);
    expect(canEditMongoTreeValue(value, "/name")).toBe(true);
    expect(canEditMongoTreeValue(value, "/createdAt")).toBe(true);
    expect(canEditMongoTreeValue(value, "/_id")).toBe(false);
  });

  it("renames keys and preserves order", () => {
    const next = doc();
    const result = applyMongoTreeEdit(next, "/name", "key", "title");
    expect(result.ok).toBe(true);
    expect(Object.keys(next)).toEqual(["_id", "title", "count", "nested", "createdAt", "flag", "missing"]);
    expect(applyMongoTreeEdit(next, "/count", "key", "title")).toEqual({ ok: false, code: "duplicate-key", field: "title" });
    expect(applyMongoTreeEdit(next, "/count", "key", "a.b")).toEqual({ ok: false, code: "invalid-key" });
  });

  it("edits scalar values with typed parsing", () => {
    const next = doc();
    applyMongoTreeEdit(next, "/count", "value", "42");
    expect(next.count).toBe(42);
    applyMongoTreeEdit(next, "/flag", "value", "false");
    expect(next.flag).toBe(false);
    applyMongoTreeEdit(next, "/missing", "value", "null");
    expect(next.missing).toBeNull();
    applyMongoTreeEdit(next, "/name", "value", '"beta"');
    expect(next.name).toBe("beta");
    applyMongoTreeEdit(next, "/name", "value", 'beta "quoted"');
    expect(next.name).toBe('beta "quoted"');
    applyMongoTreeEdit(next, "/createdAt", "value", 'ISODate("2026-02-01T00:00:00Z")');
    expect(next.createdAt).toEqual({ $date: "2026-02-01T00:00:00Z" });
  });

  it("renames a field to __proto__ without dropping it", () => {
    const next = doc();
    applyMongoTreeEdit(next, "/name", "key", "__proto__");
    expect(Object.prototype.hasOwnProperty.call(next, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(next, "__proto__")?.value).toBe("alpha");
    expect(Object.getPrototypeOf(next)).toBe(Object.prototype);
  });

  it("rejects invalid typed wrapper edits", () => {
    const next = doc();
    expect(applyMongoTreeEdit(next, "/createdAt", "value", "not-a-date")).toEqual({ ok: false, code: "invalid-value" });
  });
});

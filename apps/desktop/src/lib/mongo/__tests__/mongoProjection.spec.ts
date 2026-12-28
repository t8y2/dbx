import { describe, expect, it } from "vitest";
import { buildMongoProjectionSelection, parseMongoProjectionSelection, setMongoProjectionMode, toggleMongoProjectionField } from "@/lib/mongo/mongoProjection";

describe("mongoProjection", () => {
  it("parses include and exclude projections", () => {
    expect(parseMongoProjectionSelection({ name: 1, nested: 1 })).toEqual({ mode: "include", fields: ["name", "nested"], includeId: true });
    expect(parseMongoProjectionSelection({ name: 1, _id: 0 })).toEqual({ mode: "include", fields: ["name"], includeId: false });
    expect(parseMongoProjectionSelection({ secret: 0 })).toEqual({ mode: "exclude", fields: ["secret"], includeId: true });
    expect(parseMongoProjectionSelection({ _id: 0 })).toEqual({ mode: "include", fields: [], includeId: false });
  });

  it("rejects mixed and operator projections", () => {
    expect(parseMongoProjectionSelection({ name: 1, secret: 0 })).toBeNull();
    expect(parseMongoProjectionSelection({ items: { $slice: 1 } })).toBeNull();
    expect(parseMongoProjectionSelection({ _id: 1 })).toBeNull();
    expect(parseMongoProjectionSelection({})).toBeNull();
  });

  it("keeps __proto__ as an own field and ignores inherited object members", () => {
    const built = buildMongoProjectionSelection({ mode: "include", fields: ["__proto__", "name"], includeId: true });
    expect(Object.prototype.hasOwnProperty.call(built, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(built))).toEqual(JSON.parse('{"__proto__":1,"name":1}'));
  });

  it("builds projections and toggles fields", () => {
    expect(buildMongoProjectionSelection({ mode: "include", fields: ["name", "name", "nested.city"], includeId: false })).toEqual({ name: 1, "nested.city": 1, _id: 0 });
    expect(buildMongoProjectionSelection({ mode: "exclude", fields: ["secret"], includeId: true })).toEqual({ secret: 0 });
    expect(toggleMongoProjectionField(null, "name", true)).toEqual({ mode: "include", fields: ["name"], includeId: true });
    expect(toggleMongoProjectionField({ mode: "include", fields: ["name"], includeId: true }, "_id", false)).toEqual({ mode: "include", fields: ["name"], includeId: false });
    expect(setMongoProjectionMode({ mode: "include", fields: ["name"], includeId: true }, "exclude")).toEqual({ mode: "exclude", fields: ["name"], includeId: true });
  });
});

import { documentFieldPathTreeFromDocumentsAndFieldNames, flattenDocumentFieldPathTree } from "@/lib/app/documentStoreProvider";

describe("documentFieldPathTreeFromDocumentsAndFieldNames", () => {
  it("keeps sampled fields when the loaded page was projected or filtered", () => {
    const tree = documentFieldPathTreeFromDocumentsAndFieldNames([{ _id: "1", name: "alpha" }], ["name", "status", "nested.city"]);
    const paths = flattenDocumentFieldPathTree(tree).map((node) => node.path);
    expect(paths).toEqual(expect.arrayContaining(["_id", "name", "status", "nested", "nested.city"]));
  });
});

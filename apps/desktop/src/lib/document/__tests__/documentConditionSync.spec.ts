import { describe, expect, it } from "vitest";
import { buildDocumentFilterCondition, combineDocumentFilterConditions } from "@/lib/app/documentStoreProvider";
import { buildMongoSortInput, parseMongoFilterRules, parseMongoSortInput } from "@/lib/document/documentConditionSync";

describe("documentConditionSync", () => {
  it("round-trips MongoDB sort JSON and structured sort rules", () => {
    const parsed = parseMongoSortInput('{ "name": -1, "_id": 1 }');
    expect(parsed).toEqual([
      { columnName: "name", direction: "desc" },
      { columnName: "_id", direction: "asc" },
    ]);
    expect(buildMongoSortInput(parsed!.map((rule, index) => ({ ...rule, id: String(index) })))).toBe('{"name":-1,"_id":1}');
    expect(parseMongoSortInput('{ "$meta": "textScore" }')).toBeUndefined();
    expect(parseMongoSortInput("{")).toBeUndefined();
  });

  it("imports simple MongoDB filters and preserves complex operators in JSON", () => {
    const rules = parseMongoFilterRules({ $and: [{ name: "alice" }, { age: { $gte: 18 } }, { deletedAt: null }] });
    expect(rules).toEqual([
      { fieldName: "name", mode: "equals", rawValue: "alice", rawEndValue: "", conjunction: "AND", valueType: "string" },
      { fieldName: "age", mode: "greater-than-or-equal", rawValue: "18", rawEndValue: "", conjunction: "AND", valueType: "number" },
      { fieldName: "deletedAt", mode: "is-null", rawValue: "", rawEndValue: "", conjunction: "AND", valueType: "auto" },
    ]);
    expect(parseMongoFilterRules({ $expr: { $gt: ["$a", "$b"] } })).toBeUndefined();
    expect(parseMongoFilterRules({ name: { $regex: "foo" } })).toBeUndefined();
  });

  it.each([
    ["leading and trailing spaces", " A "],
    ["leading space", " A"],
    ["trailing space", "A "],
    ["whitespace-only spaces", "   "],
    ["single space", " "],
    ["empty string", ""],
    ["JSON-quoted string", '"quoted"'],
    ["numeric-looking string", "123"],
    ["boolean-looking string", "true"],
    ["null-looking string", "null"],
    ["multiline string", "a\nb"],
    ["plain string", "alice"],
  ])("losslessly round-trips MongoDB string filter (%s) through buildDocumentFilterCondition", (_label, value) => {
    const input = { code: value };
    const parsed = parseMongoFilterRules(input);
    expect(parsed).toHaveLength(1);
    const rule = { ...parsed![0]!, id: "rule-1" };

    // Must preserve exact value with explicit MongoDB options AND default options.
    expect(buildDocumentFilterCondition(rule, { kind: "mongodb" })).toEqual(input);
    expect(buildDocumentFilterCondition(rule)).toEqual(input);
  });

  it("losslessly round-trips MongoDB $ne, $in, and $and string filters with edge and pure whitespace", () => {
    const neFilter = { code: { $ne: " A " } };
    const neRules = parseMongoFilterRules(neFilter)!;
    expect(buildDocumentFilterCondition({ ...neRules[0]!, id: "1" }, { kind: "mongodb" })).toEqual(neFilter);

    const inFilter = { code: { $in: [" A ", "   ", ""] } };
    const inRules = parseMongoFilterRules(inFilter)!;
    expect(buildDocumentFilterCondition({ ...inRules[0]!, id: "1" }, { kind: "mongodb" })).toEqual(inFilter);

    const compound = { $and: [{ code: " A " }, { label: "   " }] };
    const compoundRules = parseMongoFilterRules(compound)!.map((rule, index) => ({ ...rule, id: String(index) }));
    const conditions = compoundRules.map((rule) => buildDocumentFilterCondition(rule, { kind: "mongodb" })!);
    expect(combineDocumentFilterConditions(conditions, compoundRules)).toEqual(compound);
  });
});

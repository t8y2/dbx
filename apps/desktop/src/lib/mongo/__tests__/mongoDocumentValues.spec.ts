import { describe, expect, it } from "vitest";
import type { ColumnFormatterConfig } from "@/lib/dataGrid/columnFormatter";
import {
  buildMongoCopyDocumentFromOriginal,
  buildMongoInsertDocument,
  buildMongoUpdateDocument,
  mongoDocumentGridClipboardText,
  mongoDocumentGridColumnTypes,
  mongoDocumentGridDisplayText,
  mongoDocumentGridEditorText,
  mongoDocumentGridExternalValue,
  mongoDocumentGridValue,
  mongoShellObjectIdToExtendedJson,
  parseMongoInsertIdValue,
} from "@/lib/mongo/mongoDocumentValues";

function dateFormatter(timezone: string | undefined): ColumnFormatterConfig {
  return { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss", timezone };
}

describe("MongoDB document date display", () => {
  it("infers top-level Extended JSON dates as temporal columns", () => {
    expect(mongoDocumentGridColumnTypes([{ createdAt: { $date: "2026-09-24T02:00:00.000Z" } }], ["createdAt"])).toEqual(["datetime"]);
    expect(mongoDocumentGridColumnTypes([{ createdAt: { $date: { $numberLong: "1790215200000" } } }], ["createdAt"])).toEqual(["datetime"]);
  });

  it("preserves mixed numeric column inference", () => {
    expect(mongoDocumentGridColumnTypes([{ value: { $numberInt: "1" } }, { value: { $numberLong: "2" } }], ["value"])).toEqual(["number"]);
  });

  it("formats top-level dates in UTC and IANA time zones", () => {
    const value = mongoDocumentGridValue({ $date: "2026-09-24T02:00:00.000Z" });
    expect(mongoDocumentGridDisplayText(value, dateFormatter("UTC"))).toBe("2026-09-24 02:00:00");
    expect(mongoDocumentGridDisplayText(value, dateFormatter("Asia/Shanghai"))).toBe("2026-09-24 10:00:00");
  });

  it("formats nested dates without changing non-date BSON values", () => {
    const value = mongoDocumentGridValue({ event: { at: { $date: "2026-09-24T02:00:00.000Z" }, sequence: { $numberLong: "9007199254740993" } }, tags: ["a"] });
    expect(mongoDocumentGridDisplayText(value, dateFormatter("Asia/Shanghai"))).toBe('{"event": {"at": "2026-09-24 10:00:00", "sequence": NumberLong("9007199254740993")}, "tags": ["a"]}');
  });

  it("uses local time when no timezone override is configured", () => {
    const value = mongoDocumentGridValue({ $date: "2026-09-24T02:00:00.000Z" });
    expect(mongoDocumentGridDisplayText(value, dateFormatter(undefined))).toMatch(/^2026-09-2[34] \d{2}:00:00$/);
  });

  it("falls back to the shell-style display for an invalid timezone", () => {
    const value = mongoDocumentGridValue({ nested: { $date: "2026-09-24T02:00:00.000Z" } });
    expect(mongoDocumentGridDisplayText(value, dateFormatter("Invalid/Timezone"))).toBe('{"nested": ISODate("2026-09-24T02:00:00.000Z")}');
  });

  it("keeps edit, copy, and external values independent from display formatting", () => {
    const original = { createdAt: { $date: "2026-09-24T02:00:00.000Z" }, nested: [{ $date: "2026-09-24T03:00:00.000Z" }] };
    const value = mongoDocumentGridValue(original) as string;
    const rawJson = JSON.stringify(original);
    expect(mongoDocumentGridDisplayText(value, dateFormatter("Asia/Shanghai"))).not.toBe(rawJson);
    expect(mongoDocumentGridEditorText(value)).toBe(rawJson);
    expect(mongoDocumentGridClipboardText(value)).toBe(rawJson);
    expect(mongoDocumentGridExternalValue(value)).toBe(rawJson);
  });

  it("does not reinterpret a BSON string that merely looks like Extended JSON", () => {
    const value = mongoDocumentGridValue('{"$date":"2026-09-24T02:00:00.000Z"}') as string;
    expect(mongoDocumentGridDisplayText(value, dateFormatter("Asia/Shanghai"))).toBeUndefined();
  });
});

describe("MongoDB array structure display", () => {
  it("renders arrays with shell-style BSON literals instead of the internal JSON encoding", () => {
    const value = mongoDocumentGridValue({
      ids: [{ $oid: "6743e4bfa3f6f84bc3fff6c8" }],
      history: [{ at: 'ISODate("2026-06-10T13:59:31.287Z")', by: { $oid: "507f1f77bcf86cd799439011" } }],
      counts: [{ $numberLong: "2326645729978441729" }, 2],
    });
    expect(mongoDocumentGridDisplayText(value)).toBe('{"ids": [ObjectId("6743e4bfa3f6f84bc3fff6c8")], "history": [{"at": ISODate("2026-06-10T13:59:31.287Z"), "by": ObjectId("507f1f77bcf86cd799439011")}], "counts": [NumberLong("2326645729978441729"), 2]}');
  });

  it("keeps the structure separators readable for scalar arrays and nested containers", () => {
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue(["a", "b"]))).toBe('["a", "b"]');
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ tags: [], matrix: [[1, 2], [3]] }))).toBe('{"tags": [], "matrix": [[1, 2], [3]]}');
  });

  it("still treats JSON-shaped BSON strings as data, not as structure", () => {
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ note: "[1,2]" }))).toBe('{"note": "[1,2]"}');
  });

  it("keeps edit, copy, and external JSON untouched by the shell-style display", () => {
    const original = { items: [{ at: { $date: "2026-06-10T13:59:31.287Z" } }] };
    const value = mongoDocumentGridValue(original) as string;
    const rawJson = JSON.stringify(original);
    expect(mongoDocumentGridDisplayText(value)).toBe('{"items": [{"at": ISODate("2026-06-10T13:59:31.287Z")}]}');
    expect(mongoDocumentGridEditorText(value)).toBe(rawJson);
    expect(mongoDocumentGridClipboardText(value)).toBe(rawJson);
    expect(mongoDocumentGridExternalValue(value)).toBe(rawJson);
  });

  it("renders out-of-range canonical dates as the raw wrapper instead of throwing", () => {
    const value = mongoDocumentGridValue({ d: { $date: { $numberLong: "9223372036854775807" } } });
    expect(mongoDocumentGridDisplayText(value)).toBe('{"d": {"$date": NumberLong("9223372036854775807")}}');
  });
});

describe("MongoDB custom _id column support (#11523)", () => {
  it("parses shell ObjectId wrappers into extended JSON objects", () => {
    expect(mongoShellObjectIdToExtendedJson('ObjectId("507f1f77bcf86cd799439011")')).toEqual({ $oid: "507f1f77bcf86cd799439011" });
    expect(mongoShellObjectIdToExtendedJson("ObjectId('507f1f77bcf86cd799439011')")).toEqual({ $oid: "507f1f77bcf86cd799439011" });
    expect(mongoShellObjectIdToExtendedJson("ObjectId(507f1f77bcf86cd799439011)")).toEqual({ $oid: "507f1f77bcf86cd799439011" });
    expect(mongoShellObjectIdToExtendedJson('new ObjectId("507f1f77bcf86cd799439011")')).toEqual({ $oid: "507f1f77bcf86cd799439011" });
    expect(mongoShellObjectIdToExtendedJson("plain-string")).toBe("plain-string");
  });

  it("parses insert id values correctly", () => {
    expect(parseMongoInsertIdValue(null)).toBeUndefined();
    expect(parseMongoInsertIdValue(undefined)).toBeUndefined();
    expect(parseMongoInsertIdValue("")).toBeUndefined();
    expect(parseMongoInsertIdValue("   ")).toBeUndefined();
    expect(parseMongoInsertIdValue("user_custom_101")).toBe("user_custom_101");
    expect(parseMongoInsertIdValue(42)).toBe(42);
    expect(parseMongoInsertIdValue("42")).toBe(42);
    expect(parseMongoInsertIdValue("507f1f77bcf86cd799439011")).toEqual({ $oid: "507f1f77bcf86cd799439011" });
    expect(parseMongoInsertIdValue('ObjectId("507f1f77bcf86cd799439011")')).toEqual({ $oid: "507f1f77bcf86cd799439011" });
  });

  it("preserves custom _id when building insert document", () => {
    expect(buildMongoInsertDocument(["custom-id", "test"], ["_id", "title"])).toEqual({
      _id: "custom-id",
      title: "test",
    });
    expect(buildMongoInsertDocument([1001, "test"], ["_id", "title"])).toEqual({
      _id: 1001,
      title: "test",
    });
    expect(buildMongoInsertDocument([null, "test"], ["_id", "title"])).toEqual({
      title: "test",
    });
    expect(buildMongoInsertDocument(["", "test"], ["_id", "title"])).toEqual({
      title: "test",
    });
  });

  it("preserves edited _id when copying original document", () => {
    const original = { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "original" };
    // _id was not edited: should be excluded when excludePrimaryKeys is true
    expect(buildMongoCopyDocumentFromOriginal(original, ["507f1f77bcf86cd799439011", "modified"], ["_id", "name"], [false, true], { excludePrimaryKeys: true })).toEqual({
      name: "modified",
    });
    // _id was edited: should be preserved even with excludePrimaryKeys
    expect(buildMongoCopyDocumentFromOriginal(original, ["custom-clone-id", "modified"], ["_id", "name"], [true, true], { excludePrimaryKeys: true })).toEqual({
      _id: "custom-clone-id",
      name: "modified",
    });
  });

  it("preserves ObjectId and Date BSON types on whole-cell edits and rejects malformed JSON (#13355)", () => {
    const original = {
      _id: { $oid: "507f1f77bcf86cd799439011" },
      refId: { $oid: "507f1f77bcf86cd799439011" },
      createdAt: { $date: "2026-10-24T00:00:00.000Z" },
      meta: { kind: "a" },
    };
    const columns = ["_id", "refId", "createdAt", "meta"];
    expect(
      buildMongoUpdateDocument(
        new Map([
          [1, "507f1f77bcf86cd799439022"],
          [2, "2026-10-24T12:30:00.000Z"],
          [3, '{"kind":"b"}'],
        ]),
        columns,
        original,
      ),
    ).toEqual({
      $set: {
        refId: { $oid: "507f1f77bcf86cd799439022" },
        createdAt: { $date: "2026-10-24T12:30:00.000Z" },
        meta: { kind: "b" },
      },
    });

    // Explicitly quoted JSON string still permits intentional type change.
    expect(buildMongoUpdateDocument(new Map([[1, '"plain-text"']]), columns, original)).toEqual({
      $set: {
        refId: "plain-text",
      },
    });

    // Unquoted malformed BSON fragment must not silently downgrade to a string.
    expect(() => buildMongoUpdateDocument(new Map([[1, '"$oid":"507f1f77bcf86cd799439022"']]), columns, original)).toThrow(/Invalid MongoDB value/);
  });
});

describe("MongoDB grid scalar display", () => {
  it("shortens typed ObjectIds without rewriting the cell or ordinary documents", () => {
    const oid = "507f1f77bcf86cd799439011";
    const original = { $oid: oid };
    const cell = mongoDocumentGridValue(original) as string;
    expect(mongoDocumentGridDisplayText(cell)).toBe(oid);
    expect(mongoDocumentGridEditorText(cell)).toBe(JSON.stringify(original));
    expect(mongoDocumentGridClipboardText(cell)).toBe(JSON.stringify(original));
    expect(mongoDocumentGridExternalValue(cell)).toBe(JSON.stringify(original));
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $oid: "invalid" }))).toBe('ObjectId("invalid")');
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $oid: oid, data: 1 }))).toContain('"data": 1');
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue(`ObjectId("${oid}")`))).toBeUndefined();
    expect(buildMongoUpdateDocument(new Map([[0, "507f1f77bcf86cd799439012"]]), ["owner"], { owner: original })).toEqual({ $set: { owner: { $oid: "507f1f77bcf86cd799439012" } } });
  });

  it("shows top-level ISO dates and leaves invalid or out-of-range wrappers intact", () => {
    const iso = "2026-09-24T02:00:00.000Z";
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $date: iso }))).toBe(iso);
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $date: { $numberLong: "1" } }))).toBe("1970-01-01T00:00:00.001Z");
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $date: "invalid" }))).toBe('ISODate("invalid")');
    expect(mongoDocumentGridDisplayText(mongoDocumentGridValue({ $date: { $numberLong: "9223372036854775807" } }))).toContain("9223372036854775807");
  });
});

it("keeps typed dates through insert and update while round-tripping literal text in the grid namespace", () => {
  const iso = "2026-09-24T02:00:00.000Z";
  const date = { $date: iso };
  const text = `ISODate("${iso}")`;
  const cell = mongoDocumentGridValue(text, date) as string;
  expect(buildMongoInsertDocument([cell], ["at"])).toEqual({ at: date });
  expect(buildMongoUpdateDocument(new Map([[0, cell]]), ["at"], { at: date })).toEqual({ $set: { at: date } });
  expect(mongoDocumentGridValue(text)).toBe(text);
  const literal = mongoDocumentGridValue(cell, cell) as string;
  expect(mongoDocumentGridExternalValue(literal)).toBe(cell);
  expect(buildMongoInsertDocument([literal], ["note"])).toEqual({ note: cell });
});

it("masks the displayed Mongo value for dates, escaped text, nested JSON and literal NULL", () => {
  const date = 'ISODate("2026-09-24T02:00:00.000Z")';
  const values = [mongoDocumentGridValue(date, { $date: "2026-09-24T02:00:00.000Z" }), mongoDocumentGridValue("\u0000dbx:mongo-document-grid:json:private"), mongoDocumentGridValue({ n: 1 }), "NULL"];
  for (const value of values) {
    const original = mongoDocumentGridDisplayText(value)!;
    expect(mongoDocumentGridDisplayText(value, { kind: "mask", prefix: 1, suffix: 1 })).toBe(original.slice(0, 1) + "*".repeat(original.length - 2) + original.slice(-1));
  }
});

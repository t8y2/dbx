import assert from "node:assert/strict";
import { test } from "vitest";
import { summarizeSelection } from "../../apps/desktop/src/lib/dataGrid/gridSelection.ts";
import {
  applyMongoGridChangesToDocument,
  applyMongoGridChangesToDocumentBaseline,
  buildMongoCopyDocumentFromOriginal,
  buildMongoCopyInsertDocument,
  buildMongoInsertDocument,
  buildMongoUpdateDocument,
  formatMongoShellLiteral,
  MONGO_DOCUMENT_GRID_NULL,
  mongoDocumentDisplayValue,
  mongoDocumentDisplayText,
  mongoDocumentGridDisplayText,
  mongoDocumentGridClipboardText,
  mongoDocumentGridEditorText,
  mongoDocumentGridExternalValue,
  mongoDocumentGridInputValue,
  mongoDocumentGridValue,
  mongoDocumentGridNumericValue,
  mongoDocumentGridColumnTypes,
  mongoDocumentIdForGrid,
  mongoDocumentRelaxedExtendedJson,
  parseMongoDocumentInputValue,
  serializeMongoDeleteId,
  serializeMongoDocumentId,
} from "../../apps/desktop/src/lib/mongo/mongoDocumentValues.ts";

test("infers only consistently numeric Mongo grid columns", () => {
  const documents = [
    {
      native: 1,
      int32: { $numberInt: "1" },
      int64: { $numberLong: "9007199254740993" },
      double: { $numberDouble: "1.5" },
      decimal: { $numberDecimal: "12.50" },
      mixedNumeric: 1,
      numericString: "123",
      mixed: 1,
      empty: null,
    },
    {
      native: 2.5,
      int32: { $numberInt: "2" },
      int64: { $numberLong: "9007199254740994" },
      double: { $numberDouble: "2.5" },
      decimal: { $numberDecimal: "13.50" },
      mixedNumeric: { $numberLong: "2" },
      numericString: "456",
      mixed: "2",
    },
  ];

  assert.deepEqual(mongoDocumentGridColumnTypes(documents, ["native", "int32", "int64", "double", "decimal", "mixedNumeric", "numericString", "mixed", "empty", "missing"]), ["number", "int32", "int64", "double", "decimal128", "number", "", "", "", ""]);
});

test("parses Mongo shell ISODate literals as extended JSON dates", () => {
  assert.deepEqual(parseMongoDocumentInputValue('ISODate("2026-06-10T13:59:31.287Z")'), {
    $date: "2026-06-10T13:59:31.287Z",
  });
  assert.deepEqual(parseMongoDocumentInputValue('"ISODate(\\"2026-06-10T13:59:31.287Z\\")"'), {
    $date: "2026-06-10T13:59:31.287Z",
  });
});

test("preserves date-shaped Mongo strings instead of guessing Date", () => {
  // A shell date literal written the way a grid cell shows it is read as local time and sent as UTC.
  assert.deepEqual(parseMongoDocumentInputValue('ISODate("2025-04-01 19:46:03")'), { $date: new Date(2025, 3, 1, 19, 46, 3).toISOString() });
  assert.deepEqual(parseMongoDocumentInputValue('new Date("2025-04-01")'), { $date: new Date(2025, 3, 1).toISOString() });
  // Bare text stays text: only the literal marks a date.
  assert.equal(parseMongoDocumentInputValue("2025-08-14 02:25:43.718"), "2025-08-14 02:25:43.718");
  assert.equal(parseMongoDocumentInputValue("2025-04-01 19:46:03"), "2025-04-01 19:46:03");
  assert.equal(parseMongoDocumentInputValue('"2025-08-14 02:25:43.718"'), "2025-08-14 02:25:43.718");
});

test("preserves plain text that only resembles Mongo JSON input", () => {
  for (const value of ["{plain text", "[plain text", '"plain text']) {
    assert.doesNotThrow(() => parseMongoDocumentInputValue(value));
    assert.equal(parseMongoDocumentInputValue(value), value);
  }
});

test("preserves existing date-shaped Mongo string fields on grid update", () => {
  const original = {
    _id: "1",
    create_time: "2025-04-01 19:46:03",
    last_updated_time: "2025-04-01 19:54:12",
  };
  const changes = new Map<number, string | number | boolean | null>([[1, "2025-04-01 19:41:03"]]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "create_time", "last_updated_time"], original), {
    $set: {
      create_time: "2025-04-01 19:41:03",
    },
  });
});

test("preserves unsafe Mongo int64 input values without JavaScript rounding", () => {
  assert.deepEqual(parseMongoDocumentInputValue("2048938405781032962"), { $numberLong: "2048938405781032962" });
  assert.equal(parseMongoDocumentInputValue("9007199254740991"), 9007199254740991);
  assert.equal(parseMongoDocumentInputValue("9223372036854775808"), "9223372036854775808");
});

test("builds Mongo grid updates with set and unset operators", () => {
  const changes = new Map<number, string | number | boolean | null>([
    [1, "Ada"],
    [2, 'ISODate("2026-06-10T13:59:31.287Z")'],
    [3, null],
  ]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "name", "createdAt", "archivedAt"]), {
    $set: {
      name: "Ada",
      createdAt: { $date: "2026-06-10T13:59:31.287Z" },
    },
    $unset: {
      archivedAt: "",
    },
  });
});

test("preserves JSON-shaped strings when updating existing Mongo fields", () => {
  const original = {
    _id: "1",
    answer: '{"action":"New","values":[1]}',
    tagsText: '["draft"]',
    profile: { role: "admin" },
  };
  const changes = new Map<number, string | number | boolean | null>([
    [1, '{\n  "action": "Updated",\n  "values": [\n    1,\n    2\n  ]\n}'],
    [2, '[\n  "published"\n]'],
    [3, '{"role":"maintainer"}'],
  ]);

  const update = buildMongoUpdateDocument(changes, ["_id", "answer", "tagsText", "profile"], original);

  assert.deepEqual(update, {
    $set: {
      answer: '{\n  "action": "Updated",\n  "values": [\n    1,\n    2\n  ]\n}',
      tagsText: '[\n  "published"\n]',
      profile: { role: "maintainer" },
    },
  });
  assert.equal(formatMongoShellLiteral(update), '{"$set":{"answer":"{\\n  \\"action\\": \\"Updated\\",\\n  \\"values\\": [\\n    1,\\n    2\\n  ]\\n}","tagsText":"[\\n  \\"published\\"\\n]","profile":{"role":"maintainer"}}}');
});

test("preserves existing Mongo strings that resemble typed literals", () => {
  const original = {
    _id: "1",
    numericText: "42",
    booleanText: "true",
    dateText: 'ISODate("2026-01-01T00:00:00.000Z")',
    quotedText: '"literal"',
  };
  const changes = new Map<number, string | number | boolean | null>([
    [1, "43"],
    [2, "false"],
    [3, 'ISODate("2026-02-01T00:00:00.000Z")'],
    [4, '"changed"'],
  ]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "numericText", "booleanText", "dateText", "quotedText"], original), {
    $set: {
      numericText: "43",
      booleanText: "false",
      dateText: 'ISODate("2026-02-01T00:00:00.000Z")',
      quotedText: '"changed"',
    },
  });
});

test("keeps the BSON number type of edited Mongo fields", () => {
  const original = {
    _id: { $oid: "65f000000000000000000001" },
    count: { $numberInt: "1" },
    total: { $numberLong: "2" },
    ratio: { $numberDouble: "1.5" },
    price: { $numberDecimal: "9.99" },
  };
  const changes = new Map<number, string | number | boolean | null>([
    [1, "200"],
    [2, 7],
    [3, "3"],
    [4, "10.50"],
  ]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "count", "total", "ratio", "price"], original), {
    $set: {
      count: { $numberInt: "200" },
      total: { $numberLong: "7" },
      ratio: { $numberDouble: "3" },
      price: { $numberDecimal: "10.50" },
    },
  });
});

test("falls back to inferred types when an edit no longer fits the Mongo number type", () => {
  const original = { _id: "1", count: { $numberInt: "1" }, other: { $numberInt: "1" }, label: { $numberInt: "1" } };
  const changes = new Map<number, string | number | boolean | null>([
    [1, "2147483648"],
    [2, "1.5"],
    [3, "abc"],
  ]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "count", "other", "label"], original), {
    $set: {
      count: 2147483648,
      other: 1.5,
      label: "abc",
    },
  });
});

test("keeps JSON inference for fields without an existing Mongo type", () => {
  const changes = new Map<number, string | number | boolean | null>([
    [1, '{"enabled":true}'],
    [2, "42"],
  ]);

  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "newObject", "newNumber"], { _id: "1" }), {
    $set: {
      newObject: { enabled: true },
      newNumber: 42,
    },
  });
});

test("applies saved Mongo grid changes to the raw preview document", () => {
  const original = {
    _id: "1",
    name: "Ada",
    profile: { role: "admin" },
    archivedAt: "2026-01-01",
  };
  const changes = new Map<number, string | number | boolean | null>([
    [1, "Lin"],
    [2, '{"role":"maintainer"}'],
    [3, null],
  ]);

  assert.deepEqual(applyMongoGridChangesToDocument(original, changes, ["_id", "name", "profile", "archivedAt"]), {
    _id: "1",
    name: "Lin",
    profile: { role: "maintainer" },
  });
  assert.deepEqual(original, {
    _id: "1",
    name: "Ada",
    profile: { role: "admin" },
    archivedAt: "2026-01-01",
  });
});

test("applies Mongo grid edits without converting existing JSON strings", () => {
  const original = {
    _id: "1",
    answer: '{"action":"New"}',
    profile: { role: "admin" },
  };
  const changes = new Map<number, string | number | boolean | null>([
    [1, '{\n  "action": "Updated"\n}'],
    [2, '{"role":"maintainer"}'],
  ]);

  assert.deepEqual(applyMongoGridChangesToDocument(original, changes, ["_id", "answer", "profile"]), {
    _id: "1",
    answer: '{\n  "action": "Updated"\n}',
    profile: { role: "maintainer" },
  });
});

test("applies sorted Mongo grid edits to a cloned BSON baseline by document id", () => {
  const currentDocuments = [
    { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "Linus", counter: { $numberLong: "2" } },
    { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Ada", counter: { $numberLong: "1" } },
  ];
  const baselineDocuments = [structuredClone(currentDocuments[1]), structuredClone(currentDocuments[0])];
  const dirtyRows = new Map([[0, new Map<number, string | number | boolean | null>([[1, "Grace"]])]]);

  assert.deepEqual(applyMongoGridChangesToDocumentBaseline(baselineDocuments, currentDocuments, dirtyRows, ["_id", "name", "counter"]), [
    { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Ada", counter: { $numberLong: "1" } },
    { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "Grace", counter: { $numberLong: "2" } },
  ]);
});

test("builds Mongo inserts with parsed date values and omits empty _id", () => {
  assert.deepEqual(buildMongoInsertDocument([null, 'new Date("2026-06-10T13:59:31.287Z")'], ["_id", "createdAt"]), {
    createdAt: { $date: "2026-06-10T13:59:31.287Z" },
  });
  assert.deepEqual(buildMongoInsertDocument(["", 'new Date("2026-06-10T13:59:31.287Z")'], ["_id", "createdAt"]), {
    createdAt: { $date: "2026-06-10T13:59:31.287Z" },
  });
});

test("builds Mongo inserts preserving custom _id values (#11523)", () => {
  assert.deepEqual(buildMongoInsertDocument(["custom_id_1", "Lin"], ["_id", "name"]), {
    _id: "custom_id_1",
    name: "Lin",
  });
  assert.deepEqual(buildMongoInsertDocument(["42", "Lin"], ["_id", "name"]), {
    _id: 42,
    name: "Lin",
  });
  assert.deepEqual(buildMongoInsertDocument(['ObjectId("507f1f77bcf86cd799439011")', "Lin"], ["_id", "name"]), {
    _id: { $oid: "507f1f77bcf86cd799439011" },
    name: "Lin",
  });
  assert.deepEqual(buildMongoInsertDocument(["507f1f77bcf86cd799439011", "Lin"], ["_id", "name"]), {
    _id: { $oid: "507f1f77bcf86cd799439011" },
    name: "Lin",
  });
});

test("builds Mongo copy inserts with ObjectId and parsed document values", () => {
  assert.deepEqual(buildMongoCopyInsertDocument(["6743e4bfa3f6f84bc3fff6c8", "577", '{"endingBalance":{"beginningBalance":"0"},"Line":[]}', 'ISODate("2024-11-25T02:45:36.184Z")'], ["_id", "accountId", "data", "lastUpdatedDate"]), {
    _id: { $oid: "6743e4bfa3f6f84bc3fff6c8" },
    accountId: 577,
    data: {
      endingBalance: {
        beginningBalance: "0",
      },
      Line: [],
    },
    lastUpdatedDate: { $date: "2024-11-25T02:45:36.184Z" },
  });
});

test("builds Mongo copy inserts without primary keys when requested", () => {
  assert.deepEqual(buildMongoCopyInsertDocument(["6743e4bfa3f6f84bc3fff6c8", "done"], ["_id", "status"], { excludePrimaryKeys: true }), {
    status: "done",
  });
});

test("projects original Mongo values without guessing types", () => {
  const original = {
    _id: { $oid: "6743e4bfa3f6f84bc3fff6c8" },
    numericText: "123",
    booleanText: "true",
    jsonText: '{"kind":"literal"}',
    dateText: "2024-01-01 00:00:00",
    profile: { role: "admin" },
    hidden: "not selected",
  };

  assert.deepEqual(buildMongoCopyDocumentFromOriginal(original, ["ignored", "ignored", "ignored", "ignored", "ignored"], ["numericText", "booleanText", "jsonText", "dateText", "profile"], [false, false, false, false, false]), {
    numericText: "123",
    booleanText: "true",
    jsonText: '{"kind":"literal"}',
    dateText: "2024-01-01 00:00:00",
    profile: { role: "admin" },
  });
});

test("applies only explicit Mongo grid edits to copied original documents", () => {
  assert.deepEqual(buildMongoCopyDocumentFromOriginal({ _id: "1", count: "123", profile: { role: "admin" } }, ["1", "456", '{"role":"maintainer"}'], ["_id", "count", "profile"], [false, true, false], { excludePrimaryKeys: true }), {
    count: 456,
    profile: { role: "admin" },
  });
});

test("applies custom _id when explicitly edited on copied original documents (#11523)", () => {
  assert.deepEqual(buildMongoCopyDocumentFromOriginal({ _id: { $oid: "507f1f77bcf86cd799439011" }, count: "123", profile: { role: "admin" } }, ["custom_id_2", "456", '{"role":"maintainer"}'], ["_id", "count", "profile"], [true, true, false], { excludePrimaryKeys: true }), {
    _id: "custom_id_2",
    count: 456,
    profile: { role: "admin" },
  });
  assert.deepEqual(buildMongoCopyDocumentFromOriginal({ _id: { $oid: "507f1f77bcf86cd799439011" }, count: "123", profile: { role: "admin" } }, ["", "456", '{"role":"maintainer"}'], ["_id", "count", "profile"], [true, true, false], { excludePrimaryKeys: true }), {
    count: 456,
    profile: { role: "admin" },
  });
});

test("formats extended JSON dates as Mongo shell ISODate literals", () => {
  assert.equal(
    formatMongoShellLiteral({
      $set: {
        createdAt: { $date: "2026-06-10T13:59:31.287Z" },
      },
    }),
    '{"$set":{"createdAt":ISODate("2026-06-10T13:59:31.287Z")}}',
  );
});

test("formats extended JSON object ids as Mongo shell ObjectId literals", () => {
  assert.equal(formatMongoShellLiteral({ $oid: "6743e4bfa3f6f84bc3fff6c8" }), 'ObjectId("6743e4bfa3f6f84bc3fff6c8")');
  assert.equal(formatMongoShellLiteral("6743e4bfa3f6f84bc3fff6c8"), '"6743e4bfa3f6f84bc3fff6c8"');
});

test("serializes typed Mongo document ids while keeping their grid display compact", () => {
  const longId = { $numberLong: "2048938405781032962" };
  const objectId = { $oid: "6743e4bfa3f6f84bc3fff6c8" };
  assert.equal(serializeMongoDocumentId(longId), '{"$numberLong":"2048938405781032962"}');
  assert.equal(mongoDocumentIdForGrid(longId), "2048938405781032962");
  assert.equal(serializeMongoDocumentId(objectId), '{"$oid":"6743e4bfa3f6f84bc3fff6c8"}');
  assert.equal(mongoDocumentIdForGrid(objectId), "6743e4bfa3f6f84bc3fff6c8");
  assert.equal(serializeMongoDocumentId(42), '{"$numberLong":"42"}');
  assert.equal(serializeMongoDocumentId("42"), '__dbx_mongo_string_id__"42"');
  assert.equal(serializeMongoDocumentId(42.5), '{"$numberDouble":"42.5"}');
  assert.equal(serializeMongoDocumentId("2048938405781032962"), '__dbx_mongo_string_id__"2048938405781032962"');
  assert.equal(serializeMongoDocumentId('{"$numberLong":"2048938405781032962"}'), '__dbx_mongo_string_id__"{\\"$numberLong\\":\\"2048938405781032962\\"}"');
  assert.throws(() => serializeMongoDocumentId(true), /_id type/);
});

test("uses the BSON ID behind the displayed value when deleting a MongoDB document", () => {
  const hex = "507f1f77bcf86cd799439011";
  assert.equal(serializeMongoDeleteId(hex, { $oid: hex }), `{"$oid":"${hex}"}`);
  assert.equal(serializeMongoDeleteId(hex, hex), `__dbx_mongo_string_id__"${hex}"`);
});

test("formats extended JSON int64 values as Mongo shell NumberLong literals", () => {
  assert.equal(formatMongoShellLiteral({ snowflake: { $numberLong: "9007199254740993" } }), '{"snowflake":NumberLong("9007199254740993")}');
});

test("formats other extended JSON values through EJSON.deserialize", () => {
  assert.equal(
    formatMongoShellLiteral({
      decimal: { $numberDecimal: "12.34" },
      payload: { $binary: { base64: "AQI=", subType: "00" } },
      timestamp: { $timestamp: { t: 42, i: 7 } },
      pattern: { $regularExpression: { pattern: "^dbx", options: "i" } },
      canonicalDate: { $date: { $numberLong: "1721779200000" } },
    }),
    '{"decimal":EJSON.deserialize({"$numberDecimal":"12.34"}),"payload":EJSON.deserialize({"$binary":{"base64":"AQI=","subType":"00"}}),"timestamp":EJSON.deserialize({"$timestamp":{"t":42,"i":7}}),"pattern":EJSON.deserialize({"$regularExpression":{"pattern":"^dbx","options":"i"}}),"canonicalDate":EJSON.deserialize({"$date":{"$numberLong":"1721779200000"}})}',
  );
});

test("keeps normal Mongo values readable and unsafe Int64 editable", () => {
  assert.equal(mongoDocumentDisplayValue(null), null);
  assert.equal(mongoDocumentGridValue(null), MONGO_DOCUMENT_GRID_NULL);
  assert.equal(mongoDocumentGridValue("NULL"), "NULL");
  assert.equal(mongoDocumentDisplayValue(undefined), undefined);
  assert.equal(mongoDocumentDisplayValue(42), 42);
  assert.equal(mongoDocumentDisplayValue(3.5), 3.5);
  assert.equal(mongoDocumentDisplayValue('ISODate("2026-07-14T00:00:00Z")'), 'ISODate("2026-07-14T00:00:00Z")');
  assert.equal(mongoDocumentDisplayValue({ $numberLong: "9007199254740993" }), 'NumberLong("9007199254740993")');
  assert.deepEqual(parseMongoDocumentInputValue('NumberLong("9007199254740993")'), { $numberLong: "9007199254740993" });
});

test("renders Mongo structures as shell-style literals like mongosh", () => {
  assert.equal(mongoDocumentDisplayText({ $oid: "6743e4bfa3f6f84bc3fff6c8" }), 'ObjectId("6743e4bfa3f6f84bc3fff6c8")');
  assert.equal(mongoDocumentDisplayText({ $numberLong: "2326645729978441729" }), 'NumberLong("2326645729978441729")');
  assert.equal(mongoDocumentDisplayText({ $numberInt: "42" }), 'NumberInt("42")');
  assert.equal(mongoDocumentDisplayText({ $date: "2026-06-10T13:59:31.287Z" }), 'ISODate("2026-06-10T13:59:31.287Z")');
  assert.equal(mongoDocumentDisplayText({ $date: { $numberLong: "1781099971287" } }), 'ISODate("2026-06-10T13:59:31.287Z")');
  assert.equal(mongoDocumentDisplayText({ $minKey: 1 }), "MinKey()");
  assert.equal(mongoDocumentDisplayText(['ISODate("2026-06-10T13:59:31.287Z")', { $oid: "507f1f77bcf86cd799439011" }, 2]), '[ISODate("2026-06-10T13:59:31.287Z"), ObjectId("507f1f77bcf86cd799439011"), 2]');
  assert.equal(mongoDocumentDisplayText({ note: "[1,2]", nested: [[1], []] }), '{"note": "[1,2]", "nested": [[1], []]}');
  assert.equal(mongoDocumentDisplayText({ $binary: { base64: "AQI=", subType: "00" } }), '{"$binary": {"base64": "AQI=", "subType": "00"}}');
});

test("converts browser-form dates to relaxed Extended JSON for document previews", () => {
  assert.deepEqual(mongoDocumentRelaxedExtendedJson({ at: 'ISODate("2026-06-10T13:59:31.287Z")', keep: "ISODate-ish text" }), {
    at: { $date: "2026-06-10T13:59:31.287Z" },
    keep: "ISODate-ish text",
  });
  assert.deepEqual(mongoDocumentRelaxedExtendedJson({ items: [{ by: { $oid: "507f1f77bcf86cd799439011" }, at: 'new Date("2026-06-10T13:59:31.287Z")' }] }), {
    items: [{ by: { $oid: "507f1f77bcf86cd799439011" }, at: { $date: "2026-06-10T13:59:31.287Z" } }],
  });
});

test("builds edits for Int32, Double, Date, and unsafe Int64", () => {
  const changes = new Map<number, string | number | boolean | null>([
    [1, 42],
    [2, 3.5],
    [3, 'ISODate("2026-07-14T00:00:00Z")'],
    [4, 'NumberLong("9007199254740993")'],
  ]);
  assert.deepEqual(buildMongoUpdateDocument(changes, ["_id", "int32", "double", "createdAt", "unsafe"]), {
    $set: { int32: 42, double: 3.5, createdAt: { $date: "2026-07-14T00:00:00Z" }, unsafe: { $numberLong: "9007199254740993" } },
  });
});

test("keeps explicit Mongo null fields distinct from missing fields during grid edits", () => {
  const columns = ["_id", "nullable", "missing"];

  assert.deepEqual(buildMongoUpdateDocument(new Map([[1, MONGO_DOCUMENT_GRID_NULL]]), columns, { _id: "1", nullable: null }), {
    $set: { nullable: null },
  });
  assert.deepEqual(buildMongoUpdateDocument(new Map([[1, "NULL"]]), columns, { _id: "1", nullable: "NULL" }), {
    $set: { nullable: "NULL" },
  });
  assert.deepEqual(buildMongoUpdateDocument(new Map([[1, "NULL"]]), columns, { _id: "1", nullable: null }), {
    $set: { nullable: null },
  });
  assert.deepEqual(buildMongoUpdateDocument(new Map([[2, null]]), columns, { _id: "1", nullable: null }), {
    $unset: { missing: "" },
  });
  assert.deepEqual(applyMongoGridChangesToDocument({ _id: "1", nullable: null }, new Map([[1, MONGO_DOCUMENT_GRID_NULL]]), columns), {
    _id: "1",
    nullable: null,
  });
  assert.deepEqual(buildMongoInsertDocument([null, MONGO_DOCUMENT_GRID_NULL, null], columns), {
    nullable: null,
  });
  assert.deepEqual(buildMongoInsertDocument(["1", MONGO_DOCUMENT_GRID_NULL, null], columns), {
    _id: 1,
    nullable: null,
  });
  assert.deepEqual(buildMongoCopyInsertDocument(["1", MONGO_DOCUMENT_GRID_NULL, null], columns), {
    _id: 1,
    nullable: null,
  });
  assert.deepEqual(buildMongoCopyDocumentFromOriginal({ _id: "1", nullable: "before" }, ["1", MONGO_DOCUMENT_GRID_NULL], columns, [false, true, false]), {
    _id: "1",
    nullable: null,
  });
});

test("escapes Mongo collection-grid values reserved for BSON null state", () => {
  const columns = ["_id", "value"];
  const reservedString = MONGO_DOCUMENT_GRID_NULL;
  const gridValue = mongoDocumentGridValue(reservedString);

  assert.notEqual(gridValue, reservedString);
  assert.equal(mongoDocumentGridEditorText(gridValue), reservedString);
  assert.equal(mongoDocumentGridDisplayText(gridValue), JSON.stringify(reservedString));
  assert.equal(mongoDocumentGridExternalValue(gridValue), reservedString);
  assert.equal(mongoDocumentGridInputValue(reservedString), reservedString);
  assert.equal(mongoDocumentGridInputValue(gridValue as string), gridValue);
  assert.deepEqual(buildMongoUpdateDocument(new Map([[1, gridValue as string]]), columns, { _id: "1", value: reservedString }), {
    $set: { value: reservedString },
  });
});

test("keeps BSON null empty in editors while preserving a copy marker", () => {
  assert.equal(mongoDocumentGridEditorText(MONGO_DOCUMENT_GRID_NULL), "");
  assert.equal(mongoDocumentGridClipboardText(MONGO_DOCUMENT_GRID_NULL), "NULL");
  assert.equal(mongoDocumentGridEditorText("NULL"), undefined);
  assert.equal(mongoDocumentGridClipboardText("NULL"), undefined);
});

test("restores internal Mongo collection-grid values for external output", () => {
  assert.equal(mongoDocumentGridExternalValue(MONGO_DOCUMENT_GRID_NULL), null);
  assert.equal(mongoDocumentGridExternalValue("NULL"), "NULL");
});

test("counts typed BSON scalars as numbers so a column total keeps its negative values", () => {
  const documents = [{ charactersUsed: 2528.125 }, { charactersUsed: { $numberDecimal: "-12.5" } }, { charactersUsed: -100.5 }, { charactersUsed: { $numberInt: "-5" } }, { charactersUsed: { $numberLong: "9" } }];
  const rows = documents.map((document) => [mongoDocumentGridValue(document.charactersUsed)]);
  const summary = summarizeSelection({ columns: ["charactersUsed"], rows }, { numericValue: mongoDocumentGridNumericValue });

  assert.equal(summary.numericCount, 5);
  assert.equal(summary.sum, "2419.125");
  assert.equal(summary.average, "483.825");
});

test("keeps non-numeric Mongo cells out of a column total", () => {
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue(null)), undefined);
  assert.equal(mongoDocumentGridNumericValue(true), undefined);
  assert.equal(mongoDocumentGridNumericValue(""), undefined);
  assert.equal(mongoDocumentGridNumericValue("not a number"), undefined);
  assert.equal(mongoDocumentGridNumericValue(Number.NaN), undefined);
  assert.equal(mongoDocumentGridNumericValue(Number.POSITIVE_INFINITY), undefined);
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue({ $date: "2026-06-10T13:59:31.287Z" })), undefined);
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue({ $oid: "6743e4bfa3f6f84bc3fff6c8" })), undefined);
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue({ nested: { amount: -12.5 } })), undefined);
  // A BSON string that spells a shell literal is read exactly as the grid renders it.
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue('NumberLong("-7")')), -7);
  // Reserved-namespace text is never unwrapped as a literal.
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue(MONGO_DOCUMENT_GRID_NULL)), undefined);
  // Numeric text stored as a BSON string still counts, as it does in every other grid.
  assert.equal(mongoDocumentGridNumericValue(mongoDocumentGridValue("-12.5")), -12.5);
});

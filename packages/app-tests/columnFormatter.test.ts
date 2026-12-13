import { strict as assert } from "node:assert";
import { test } from "vitest";
import { applyColumnFormatter, buildColumnFormatterKey, DataGridDateTimePatterns, DateTimePatterns, formatTemporalRowsForExport, getSupportedTimeZoneOptions, resolveColumnFormatter, normalizeColumnFormatter, type ColumnFormatterConfig } from "../../apps/desktop/src/lib/dataGrid/columnFormatter.ts";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import dayjs from "dayjs";

test("builds timezone options when Intl.supportedValuesOf is available", () => {
  assert.deepEqual(
    getSupportedTimeZoneOptions(
      {
        supportedValuesOf: (key) => {
          assert.equal(key, "timeZone");
          return ["Asia/Shanghai", "Europe/London"];
        },
      },
      "UTC",
    ),
    ["Asia/Shanghai", "Europe/London"],
  );
});

test("falls back when Intl.supportedValuesOf is missing", () => {
  assert.deepEqual(getSupportedTimeZoneOptions({}, "Asia/Shanghai"), ["Asia/Shanghai"]);
});

test("falls back when Intl.supportedValuesOf throws", () => {
  assert.deepEqual(
    getSupportedTimeZoneOptions(
      {
        supportedValuesOf: () => {
          throw new Error("unsupported");
        },
      },
      "Asia/Shanghai",
    ),
    ["Asia/Shanghai"],
  );
});

test("falls back when Intl.supportedValuesOf returns no timezones", () => {
  assert.deepEqual(getSupportedTimeZoneOptions({ supportedValuesOf: () => [] }, "Asia/Shanghai"), ["Asia/Shanghai"]);
});

test("uses UTC when no fallback timezone can be detected", () => {
  assert.deepEqual(getSupportedTimeZoneOptions({}, ""), ["UTC"]);
});

test("formats unix timestamps in seconds, milliseconds, and auto mode", () => {
  dayjs.extend(utc);
  dayjs.extend(timezone);
  assert.equal(dayjs.tz.guess(), "Asia/Shanghai");
  assert.equal(applyColumnFormatter(1715758200, { kind: "datetime", unit: "seconds", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: "Asia/Shanghai" }), "2024-05-15 15:30:00+08:00");
  assert.equal(applyColumnFormatter(1763103348, { kind: "datetime", unit: "seconds", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: "Asia/Shanghai" }), "2025-11-14 14:55:48+08:00");
  // British Summer Time
  assert.equal(applyColumnFormatter(1715758200, { kind: "datetime", unit: "seconds", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: "Europe/London" }), "2024-05-15 08:30:00+01:00");
  // British Standard Time
  assert.equal(applyColumnFormatter(1763103348, { kind: "datetime", unit: "seconds", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: "Europe/London" }), "2025-11-14 06:55:48+00:00");

  assert.equal(applyColumnFormatter(1715758200001, { kind: "datetime", unit: "milliseconds", pattern: "YYYY-MM-DD HH:mm:ss.SSSZ", timezone: undefined }), "2024-05-15 15:30:00.001+08:00");
  assert.equal(applyColumnFormatter(1715758200001, { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss.SSSZ", timezone: undefined }), "2024-05-15 15:30:00.001+08:00");
  assert.equal(applyColumnFormatter("1715758200001", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss.SSSZ", timezone: undefined }), "2024-05-15 15:30:00.001+08:00");
  assert.equal(applyColumnFormatter(1715758200, { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: undefined }), "2024-05-15 15:30:00+08:00");
  assert.equal(applyColumnFormatter("1715758200", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: undefined }), "2024-05-15 15:30:00+08:00");
});

test("uses the global datetime formatter only for temporal columns without a column override", () => {
  const global = { pattern: "YYYY/MM/DD HH:mm:ss", columnType: "TIMESTAMP(6)" };

  assert.deepEqual(resolveColumnFormatter(undefined, {}, global), { kind: "datetime", unit: "auto", pattern: "YYYY/MM/DD HH:mm:ss", timezone: undefined });
  assert.equal(resolveColumnFormatter(undefined, {}, { ...global, columnType: "VARCHAR2(100)" }), undefined);
  assert.deepEqual(resolveColumnFormatter({ kind: "mask", prefix: 2, suffix: 2 }, {}, global), { kind: "mask", prefix: 2, suffix: 2 });
  assert.deepEqual(resolveColumnFormatter(undefined, {}, { ...global, columnType: "DateTime64(3)" }), { kind: "datetime", unit: "auto", pattern: global.pattern, timezone: undefined });
  assert.deepEqual(resolveColumnFormatter(undefined, {}, { ...global, columnType: "datetimeoffsetn" }), { kind: "datetime", unit: "auto", pattern: global.pattern, timezone: undefined });
});

test("formats only typed temporal cells for export", async () => {
  const { formatTemporalRowsForExport } = await import("../../apps/desktop/src/lib/dataGrid/columnFormatter.ts");
  const rows = formatTemporalRowsForExport([[1, "2024-02-25T05:02:15Z", "2024-02-25T05:02:15Z", "2024-02-25T05:02:15.123456+08:00", "2024-02-25 13:02:15.987654"]], ["NUMBER", "TIMESTAMP", "VARCHAR2", "TIMESTAMP WITH TIME ZONE", "TIMESTAMP(6)"], "YYYY/MM/DD HH:mm:ss.SSSZ");

  assert.deepEqual(rows, [[1, "2024/02/25 05:02:15.000+00:00", "2024-02-25T05:02:15Z", "2024/02/25 05:02:15.123+08:00", "2024/02/25 13:02:15.987+08:00"]]);
});

test("preserves temporal nulls and literal NULL text when formatting exports", async () => {
  const { formatTemporalRowsForExport } = await import("../../apps/desktop/src/lib/dataGrid/columnFormatter.ts");
  const types = ["DATE", "TIMESTAMP(6)", "TIMESTAMP WITH TIME ZONE", "TIMESTAMP WITH LOCAL TIME ZONE", "VARCHAR2"];
  const rows = [
    [null, null, null, null, "NULL"],
    ["NULL", "NULL", "NULL", "NULL", null],
  ];
  assert.deepEqual(formatTemporalRowsForExport(rows, types, "YYYY/MM/DD HH:mm:ss.SSSZ"), rows);
  assert.deepEqual(formatTemporalRowsForExport(rows, types, ""), rows);
  assert.deepEqual(rows, [
    [null, null, null, null, "NULL"],
    ["NULL", "NULL", "NULL", "NULL", null],
  ]);
});

test("formats Oracle timestamp fractional precision in the data grid", () => {
  assert.equal(applyColumnFormatter("2024-02-25 13:02:15.123456", { kind: "datetime", unit: "auto", pattern: "YYYY/MM/DD HH:mm:ss.SSS", timezone: undefined }), "2024/02/25 13:02:15.123");
});

test("offers and applies DD/MM/YYYY display formats", () => {
  assert.ok(DateTimePatterns.includes("DD/MM/YYYY"));
  assert.ok(DateTimePatterns.includes("DD/MM/YYYY HH:mm:ss"));
  assert.ok(DataGridDateTimePatterns.includes("DD/MM/YYYY"));
  assert.ok(DataGridDateTimePatterns.includes("DD/MM/YYYY HH:mm:ss"));

  assert.equal(applyColumnFormatter("2024-02-25", { kind: "datetime", unit: "auto", pattern: "DD/MM/YYYY", timezone: undefined }), "25/02/2024");
  assert.equal(applyColumnFormatter("2024-02-25 13:02:15", { kind: "datetime", unit: "auto", pattern: "DD/MM/YYYY HH:mm:ss", timezone: undefined }), "25/02/2024 13:02:15");
  assert.equal(applyColumnFormatter("2024-02-25", { kind: "datetime", unit: "auto", pattern: "", timezone: undefined }), "2024-02-25 00:00:00");
});

test("formats temporal export values with DD/MM/YYYY patterns", () => {
  assert.deepEqual(formatTemporalRowsForExport([["2024-02-25 13:02:15"]], ["TIMESTAMP"], "DD/MM/YYYY HH:mm:ss"), [["25/02/2024 13:02:15"]]);
});

test("formats only strict Mongo shell date wrappers", () => {
  for (const unit of ["auto", "seconds", "milliseconds"] as const) {
    const formatter: ColumnFormatterConfig = { kind: "datetime", unit, pattern: "YYYY-MM-DD HH:mm:ss.SSSZ", timezone: "Asia/Shanghai" };

    assert.equal(applyColumnFormatter('ISODate("2024-06-28T09:15:36.439Z")', formatter), "2024-06-28 17:15:36.439+08:00");
    assert.equal(applyColumnFormatter("  new Date(  '2024-06-28T09:15:36.439Z'  )  ", formatter), "2024-06-28 17:15:36.439+08:00");

    for (const value of ['ISODate("not-a-date")', "new Date('2024-02-30T09:15:36.439Z')", 'ISODate("1715758200")', "new Date('1715758200001')"]) {
      assert.equal(applyColumnFormatter(value, formatter), value);
    }
  }

  assert.equal(applyColumnFormatter("1715758200", { kind: "datetime", unit: "seconds", pattern: "YYYY-MM-DD HH:mm:ssZ", timezone: "Asia/Shanghai" }), "2024-05-15 15:30:00+08:00");
  assert.equal(applyColumnFormatter("1715758200001", { kind: "datetime", unit: "milliseconds", pattern: "YYYY-MM-DD HH:mm:ss.SSSZ", timezone: "Asia/Shanghai" }), "2024-05-15 15:30:00.001+08:00");
});

test("does not treat compact date strings as unix timestamps", () => {
  dayjs.extend(utc);
  dayjs.extend(timezone);
  assert.equal(dayjs.tz.guess(), "Asia/Shanghai");
  assert.equal(applyColumnFormatter("20260514", { kind: "datetime", unit: "auto", pattern: "YYYYMMDD", timezone: undefined }), "20260514");
  assert.equal(applyColumnFormatter("20260514", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss", timezone: undefined }), "20260514");
  assert.equal(applyColumnFormatter(20260514, { kind: "datetime", unit: "auto", pattern: "YYYYMMDD", timezone: undefined }), "20260514");
  assert.equal(applyColumnFormatter("2026-05-14T16:00:00Z", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DDTHH:mm:ssZ", timezone: undefined }), "2026-05-15T00:00:00+08:00");
  assert.equal(applyColumnFormatter("2026-05-14", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD", timezone: undefined }), "2026-05-14");
});

test("extracts simple JSON paths from object and array strings", () => {
  const payload = JSON.stringify({ user: { name: "Ada" }, items: [{ id: 7 }] });

  assert.equal(applyColumnFormatter(payload, { kind: "json-path", path: "$.user.name" }), "Ada");
  assert.equal(applyColumnFormatter(payload, { kind: "json-path", path: "$.items[0].id" }), "7");
  assert.equal(applyColumnFormatter(payload, { kind: "json-path", path: "$.missing" }), "");
});

test("masks strings while preserving prefix and suffix", () => {
  assert.equal(applyColumnFormatter("abcdef123456", { kind: "mask", prefix: 3, suffix: 2 }), "abc*******56");
  assert.equal(applyColumnFormatter("short", { kind: "mask", prefix: 3, suffix: 3 }), "*****");
});

test("falls back to normal display for nulls and invalid formatter input", () => {
  assert.equal(applyColumnFormatter(null, { kind: "datetime", unit: "auto", pattern: "YYYYMMDD", timezone: undefined }), "NULL");
  assert.equal(applyColumnFormatter("abc", { kind: "datetime", unit: "auto", pattern: "YYYYMMDD", timezone: undefined }), "abc");
  assert.equal(applyColumnFormatter("2022-01-33", { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD", timezone: undefined }), "2022-01-33");
  assert.equal(applyColumnFormatter("not json", { kind: "json-path", path: "$.a" }), "not json");
  assert.deepEqual(normalizeColumnFormatter({ kind: "datetime", unit: "invalid" }), undefined);
  assert.deepEqual(normalizeColumnFormatter({ kind: "datetime", unit: "auto", pattern: 123 }), { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss", timezone: undefined });
});

test("normalizes foreign-key display formatter configuration", () => {
  assert.deepEqual(normalizeColumnFormatter({ kind: "foreign-key-display", refSchema: " public ", refTable: " users ", refColumn: " id ", displayColumn: " name " }), {
    kind: "foreign-key-display",
    refSchema: "public",
    refTable: "users",
    keyPairs: [{ sourceColumn: "", refColumn: "id" }],
    displayColumn: "name",
  });
  assert.deepEqual(normalizeColumnFormatter({ kind: "foreign-key-display", refSchema: " public ", refTable: " users ", refColumn: " id ", displayColumn: " name " }, { fallbackSourceColumn: " user_id " }), {
    kind: "foreign-key-display",
    refSchema: "public",
    refTable: "users",
    keyPairs: [{ sourceColumn: "user_id", refColumn: "id" }],
    displayColumn: "name",
  });
  assert.equal(normalizeColumnFormatter({ kind: "foreign-key-display", refTable: "users", refColumn: "id", displayColumn: "" }), undefined);
});

test("normalizes only supported formatter configs", () => {
  const config: ColumnFormatterConfig = { kind: "mask", prefix: 2, suffix: 4 };

  assert.deepEqual(normalizeColumnFormatter(config), config);
  assert.deepEqual(normalizeColumnFormatter({ kind: "json-path", path: "$.a[0]" }), {
    kind: "json-path",
    path: "$.a[0]",
  });
  assert.equal(normalizeColumnFormatter({ kind: "json-path", path: "a.b" }), undefined);
  assert.deepEqual(normalizeColumnFormatter({ kind: "custom-template", template: "ID-${value}" }), {
    kind: "custom-template",
    template: "ID-${value}",
  });
  assert.deepEqual(normalizeColumnFormatter({ kind: "custom-ref", formatterId: "fmt_1" }), {
    kind: "custom-ref",
    formatterId: "fmt_1",
  });
});

test("builds stable formatter keys for table columns", () => {
  assert.equal(
    buildColumnFormatterKey({
      connectionId: "conn",
      database: "db",
      schema: "public",
      tableName: "users",
      column: "created_at",
    }),
    "conn::db::public::users::created_at",
  );
});

test("applies safe custom formatter templates", () => {
  assert.equal(applyColumnFormatter("ada", { kind: "custom-template", template: "user:${value}" }), "user:ada");
  assert.equal(applyColumnFormatter("Ada", { kind: "custom-template", template: "${upper}" }), "ADA");
  assert.equal(applyColumnFormatter("Ada", { kind: "custom-template", template: "${lower}" }), "ada");
  assert.equal(applyColumnFormatter("Ada", { kind: "custom-template", template: "${length}" }), "3");
  assert.equal(applyColumnFormatter(null, { kind: "custom-template", template: "value=${value}" }), "value=NULL");
});

test("resolves saved custom formatter references", () => {
  assert.deepEqual(resolveColumnFormatter({ kind: "custom-ref", formatterId: "fmt_1" }, { fmt_1: { id: "fmt_1", name: "User label", template: "user:${value}" } }), { kind: "custom-template", template: "user:${value}" });
  assert.equal(resolveColumnFormatter({ kind: "custom-ref", formatterId: "missing" }, {}), undefined);
});

test("normalizes and applies binary UUID column formatters for Oracle RAW(16) values", () => {
  assert.deepEqual(normalizeColumnFormatter({ kind: "binary-uuid" }), { kind: "binary-uuid" });
  assert.deepEqual(normalizeColumnFormatter({ kind: "binary-uuid-swapped" }), { kind: "binary-uuid-swapped" });
  const row = ["0x2aa8e2903ab140c7b5889ced0009e8c1", "2AA8E2903AB140C7B5889CED0009E8C1", "0x1234", null];
  assert.equal(applyColumnFormatter(row[0], { kind: "binary-uuid" }), "2aa8e290-3ab1-40c7-b588-9ced0009e8c1");
  assert.equal(applyColumnFormatter(row[1], { kind: "binary-uuid" }), "2aa8e290-3ab1-40c7-b588-9ced0009e8c1");
  assert.equal(applyColumnFormatter(row[0], { kind: "binary-uuid-swapped" }), "3ab140c7-e290-2aa8-b588-9ced0009e8c1");
  assert.equal(applyColumnFormatter(row[2], { kind: "binary-uuid" }), "0x1234");
  assert.equal(applyColumnFormatter(row[3], { kind: "binary-uuid" }), "NULL");
  assert.deepEqual(row, ["0x2aa8e2903ab140c7b5889ced0009e8c1", "2AA8E2903AB140C7B5889CED0009E8C1", "0x1234", null]);
});

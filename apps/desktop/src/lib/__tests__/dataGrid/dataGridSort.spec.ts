import { describe, expect, it } from "vitest";
import { compareDataGridValues, databaseSortSupportedForDatabase, primaryKeyTieBreakerIndexes, simpleDataGridOrderByColumn, simpleDataGridOrderByMatchesSort, simpleDataGridOrderByReferencesMissingColumn, sortDataGridRows } from "@/lib/dataGrid/dataGridSort";

describe("databaseSortSupportedForDatabase", () => {
  it("keeps database-side sorting for databases that support ORDER BY", () => {
    expect(databaseSortSupportedForDatabase("postgres")).toBe(true);
    expect(databaseSortSupportedForDatabase("mysql")).toBe(true);
    expect(databaseSortSupportedForDatabase(undefined)).toBe(true);
  });

  it("disables database-side sorting for Cassandra browse queries", () => {
    expect(databaseSortSupportedForDatabase("cassandra")).toBe(false);
  });
});

describe("simpleDataGridOrderByColumn", () => {
  it.each([
    ['"old_name" ASC', "old_name"],
    ["`old_name` DESC", "old_name"],
    ["[old_name] ASC", "old_name"],
    ["old_name DESC", "old_name"],
    ['n."old_name" ASC', "old_name"],
    ['"quoted""name" ASC', 'quoted"name'],
  ])("extracts a generated single-column order from %s", (orderBy, expected) => {
    expect(simpleDataGridOrderByColumn(orderBy)).toBe(expected);
  });

  it.each(["LOWER(name) ASC", "users.name ASC", '"name" ASC, "id" DESC', "name"])("leaves complex or incomplete orders untouched: %s", (orderBy) => {
    expect(simpleDataGridOrderByColumn(orderBy)).toBeUndefined();
  });
});

describe("simpleDataGridOrderByReferencesMissingColumn", () => {
  it("validates every key, respecting quoted commas, escapes and case", () => {
    const order = '"a,b" ASC, [x]]y] DESC, n.`a``b` ASC, NAME DESC';
    expect(simpleDataGridOrderByReferencesMissingColumn(order, ["a,b", "x]y", "a`b", "name"])).toBe(false);
    expect(simpleDataGridOrderByReferencesMissingColumn(order, ["a,b", "x]Y", "a`b", "name"])).toBe(true);
    expect(simpleDataGridOrderByReferencesMissingColumn("id ASC, missing DESC", ["id"])).toBe(true);
  });

  it("leaves incomplete lists and mixed expressions untouched", () => {
    for (const input of ["missing ASC,", "missing DESC, LOWER(x) ASC", "missing ASC,, id DESC"]) {
      expect(simpleDataGridOrderByReferencesMissingColumn(input, ["id"])).toBe(false);
    }
  });

  it("detects a generated order for a renamed column", () => {
    expect(simpleDataGridOrderByReferencesMissingColumn('"old_name" ASC', ["id", "new_name"])).toBe(true);
  });

  it("treats quoted identifier case as significant", () => {
    expect(simpleDataGridOrderByReferencesMissingColumn('"NEW_NAME" DESC', ["id", "new_name"])).toBe(true);
  });

  it("accepts an existing unquoted column case-insensitively", () => {
    expect(simpleDataGridOrderByReferencesMissingColumn("NEW_NAME DESC", ["id", "new_name"])).toBe(false);
  });

  it("does not reject a complex manual expression", () => {
    expect(simpleDataGridOrderByReferencesMissingColumn("LOWER(old_name) ASC", ["id", "new_name"])).toBe(false);
  });
});

describe("simpleDataGridOrderByMatchesSort", () => {
  it("matches the primary key of a full generated sort chain", () => {
    const input = 'dept\tDESC, "id" ASC';
    expect(simpleDataGridOrderByMatchesSort(input, "dept", "desc")).toBe(true);
    expect(simpleDataGridOrderByMatchesSort(input, "id", "asc")).toBe(false);
  });

  it("recognizes the generated order owned by a structured sort", () => {
    expect(simpleDataGridOrderByMatchesSort('"created_at" DESC', "created_at", "desc")).toBe(true);
  });

  it("does not treat a manual order as owned by a stale structured sort", () => {
    expect(simpleDataGridOrderByMatchesSort("LOWER(name) ASC", "old_name", "asc")).toBe(false);
    expect(simpleDataGridOrderByMatchesSort('"name" ASC', "old_name", "asc")).toBe(false);
  });
});

describe("compareDataGridValues numeric ordering", () => {
  it("sorts bigint string cells beyond the JS safe range numerically (issue #7832)", () => {
    // BIGINT cells above ±(2^53 - 1) cross the backend boundary as decimal
    // strings, like DECIMAL cells; numeric columns must still order them by
    // magnitude instead of falling back to collation or double rounding.
    const columnType = "bigint";
    expect(compareDataGridValues("1391198305898897409", "1391198305898909792", columnType)).toBeLessThan(0);
    expect(compareDataGridValues("1391198305898909792", "1391198305898897409", columnType)).toBeGreaterThan(0);
    expect(compareDataGridValues("9007199254740993", "1391198305898897409", columnType)).toBeLessThan(0);
    expect(compareDataGridValues(42, "9007199254740993", columnType)).toBeLessThan(0);
    expect(compareDataGridValues("-9007199254740992", "42", columnType)).toBeLessThan(0);
    expect(compareDataGridValues("1391198305898897409", "1391198305898897409", columnType)).toBe(0);
  });

  it("orders exact decimal strings without converting them to rounded JavaScript numbers", () => {
    const columnType = "NUMBER(38,12)";
    expect(compareDataGridValues("9007199254740993.123456789012", "9007199254740993.123456789013", columnType)).toBeLessThan(0);
    expect(compareDataGridValues("-9007199254740993.123456789013", "-9007199254740993.123456789012", columnType)).toBeLessThan(0);
  });

  it("sorts bigint primary keys numerically without columnType (issue #13668)", () => {
    // When columnType is omitted or undefined, numeric strings such as bigint IDs
    // must compare numerically rather than using string dictionary collation.
    expect(compareDataGridValues("9249", "92489")).toBeLessThan(0);
    expect(compareDataGridValues("92489", "9249")).toBeGreaterThan(0);
    expect(compareDataGridValues("92492", "100000")).toBeLessThan(0);
    expect(compareDataGridValues("92492", "1786326962000000000")).toBeLessThan(0);
    expect(compareDataGridValues("-10", "-5")).toBeLessThan(0);
  });

  it("sorts MySQL bigint(20) and unsigned bigint columns numerically (issue #13668)", () => {
    for (const columnType of ["bigint", "bigint(20)", "bigint unsigned", "bigint(20) unsigned", "unsigned bigint"]) {
      expect(compareDataGridValues("9249", "92489", columnType)).toBeLessThan(0);
      expect(compareDataGridValues("92492", "100000", columnType)).toBeLessThan(0);
      expect(compareDataGridValues("92492", "1786326962000000000", columnType)).toBeLessThan(0);
    }
  });

  it("orders native bigint cell values", () => {
    expect(compareDataGridValues(9249n, 92489n)).toBeLessThan(0);
    expect(compareDataGridValues(1786326962000000000n, 92492n)).toBeGreaterThan(0);
    expect(compareDataGridValues(-10n, -5n)).toBeLessThan(0);
    expect(compareDataGridValues(42n, 42n)).toBe(0);
  });

  it("sorts rows by bigint column in descending and ascending order", () => {
    const rows = [["92492"], ["92491"], ["92490"], ["9249"], ["92489"], ["100000"], ["1786326962000000000"]];

    const sortedDesc = sortDataGridRows(rows, 0, "desc", "bigint(20)");
    expect(sortedDesc).toEqual([["1786326962000000000"], ["100000"], ["92492"], ["92491"], ["92490"], ["92489"], ["9249"]]);

    const sortedAsc = sortDataGridRows(rows, 0, "asc", "bigint(20)");
    expect(sortedAsc).toEqual([["9249"], ["92489"], ["92490"], ["92491"], ["92492"], ["100000"], ["1786326962000000000"]]);
  });
});

describe("compareDataGridValues datetime ordering", () => {
  it("orders space-separated timestamps with microsecond precision", () => {
    expect(compareDataGridValues("2024-01-01 12:00:00.123456", "2024-01-01 12:00:00.500000")).toBeLessThan(0);
    expect(compareDataGridValues("2024-01-01 12:00:00.500000", "2024-01-01 12:00:00.123456")).toBeGreaterThan(0);
  });

  it("orders dates before earlier-day late times across midnight", () => {
    expect(compareDataGridValues("2024-01-02 00:00:00", "2024-01-01 23:59:59")).toBeGreaterThan(0);
  });

  it("normalizes numeric UTC offsets so equal instants compare equal", () => {
    expect(compareDataGridValues("2024-01-01 12:00:00+08", "2024-01-01 13:00:00+09")).toBe(0);
    expect(compareDataGridValues("2024-01-01 11:00:00+09", "2024-01-01 12:00:00+08")).toBeLessThan(0);
  });

  it("sorts PostgreSQL infinity sentinels beyond finite timestamps", () => {
    expect(compareDataGridValues("infinity", "9999-12-31 23:59:59")).toBeGreaterThan(0);
    expect(compareDataGridValues("-infinity", "0001-01-01 00:00:00")).toBeLessThan(0);
  });

  it("sorts text that only starts with a date by the whole text", () => {
    const rows = [["2024-12-25-0003"], ["2024-12-25-0001"], ["2024-12-25-0002"]];
    expect(sortDataGridRows(rows, 0, "asc", "varchar")).toEqual([["2024-12-25-0001"], ["2024-12-25-0002"], ["2024-12-25-0003"]]);
    expect(compareDataGridValues("2024-12-25 backup", "2024-12-25 archive")).toBeGreaterThan(0);
  });

  it("keeps a consistent ordering when offset timestamps are mixed with date-like labels", () => {
    const earlier = "2024-01-01 10:00:00 +08:00";
    const later = "2024-01-01 08:00:00 +00:00";
    const label = "2024-01-01 09:00:00 report";
    const expected = [[earlier], [later], [label]];
    for (const order of [
      [earlier, later, label],
      [later, label, earlier],
      [label, earlier, later],
    ]) {
      const rows = order.map((value) => [value]);
      expect(sortDataGridRows(rows, 0, "asc", "varchar")).toEqual(expected);
      expect(sortDataGridRows(rows, 0, "desc", "varchar")).toEqual([...expected].reverse());
    }
    expect(compareDataGridValues(earlier, later, "varchar")).toBeLessThan(0);
    expect(compareDataGridValues(later, label, "varchar")).toBeLessThan(0);
    expect(compareDataGridValues(earlier, label, "varchar")).toBeLessThan(0);
  });

  it("does not move the years 1 to 99 into the 20th century", () => {
    expect(compareDataGridValues("0001-01-01 00:00:00", "1900-01-01 00:00:00")).toBeLessThan(0);
    expect(compareDataGridValues("0044-03-15 BC", "0001-01-01")).toBeLessThan(0);
    expect(compareDataGridValues("0044-03-15 BC", "0043-03-15 BC")).toBeLessThan(0);
  });

  it("reads a UTC offset after a space and an offset with seconds", () => {
    expect(compareDataGridValues("2024-01-01 12:00:00.0000000 +08:00", "2024-01-01 05:00:00.0000000 +00:00")).toBeLessThan(0);
    expect(compareDataGridValues("1900-01-01 05:53:28+05:53:28", "1900-01-01 00:00:00+00")).toBe(0);
  });

  it("orders timestamps with nanosecond precision", () => {
    expect(compareDataGridValues("2024-01-01 12:00:00.123456789", "2024-01-01 12:00:00.123456788")).toBeGreaterThan(0);
    expect(compareDataGridValues("2024-01-01 12:00:00.5", "2024-01-01 12:00:00.500000000")).toBe(0);
  });

  it("still parses ISO-T timestamps with Zulu suffix", () => {
    expect(compareDataGridValues("2024-01-01T12:00:00Z", "2024-01-01T12:00:01Z")).toBeLessThan(0);
  });

  it("falls back to collation for non-datetime strings", () => {
    expect(compareDataGridValues("zebra", "apple")).toBeGreaterThan(0);
  });

  it("keeps null values after populated datetime cells", () => {
    expect(compareDataGridValues(null, "2024-01-01 00:00:00")).toBeGreaterThan(0);
  });
});

describe("primaryKeyTieBreakerIndexes", () => {
  it("maps every primary key column to its result position", () => {
    expect(primaryKeyTieBreakerIndexes(["kdrq", "line_no", "order_id"], ["order_id", "line_no"])).toEqual([2, 1]);
  });

  it("returns no tie-breaker when a key column is missing or ambiguous", () => {
    expect(primaryKeyTieBreakerIndexes(["order_id", "kdrq"], ["order_id", "line_no"])).toEqual([]);
    expect(primaryKeyTieBreakerIndexes(["id", "id"], ["id"])).toEqual([]);
    expect(primaryKeyTieBreakerIndexes(["id", undefined], [])).toEqual([]);
    expect(primaryKeyTieBreakerIndexes(undefined, ["id"])).toEqual([]);
  });
});

it("preserves comparator order, stable ties, null placement and the original row objects", () => {
  for (const type of ["DECIMAL", "timestamp", "varchar", undefined]) {
    for (const direction of ["asc", "desc"] as const) {
      const rows = [null, "3.10", "3.1", "-0.000000000000003", "4e90", "900719925474099300004", 900719925474099300003n, undefined, "2025-01-01 08:00:00+08", "2025-01-01 00:00:00+00", "Z", "z", null].map((value, index) => [value, index]);
      const original = rows.slice();
      const expected = rows.slice().sort(([a], [b]) => compareDataGridValues(a, b, type) * (a == null || b == null || direction === "asc" ? 1 : -1));
      const actual = sortDataGridRows(rows, 0, direction, type);
      actual.forEach((row, i) => expect(row).toBe(expected[i]));
      expect(rows).toEqual(original);
    }
  }
});

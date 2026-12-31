import { expect, it } from "vitest";
import { db2SequenceChange, db2SequenceQuery } from "../db2Sequence";
const seq = { dataType: "DECIMAL", precision: 19, name: 'a "Q"', minValue: "-100", maxValue: "9999999999999999999", increment: "1", cycle: false };
it("quotes exact DB2 sequence names and changes only edited properties", () => {
  expect(db2SequenceQuery("user's")).toContain("SEQSCHEMA = 'user''s'");
  expect(db2SequenceChange("A", seq, { ...seq, increment: "+01" })).toEqual({ sql: "" });
  expect(db2SequenceChange('A"B', seq, { ...seq, increment: "-2", cycle: true, maxValue: "9007199254740993" }).sql).toBe('ALTER SEQUENCE "A""B"."a ""Q"""\n  INCREMENT BY -2\n  MAXVALUE 9007199254740993\n  CYCLE;');
});
it("rejects invalid sequence draft values before exporting SQL", () => {
  for (const increment of ["", "0", "abc", "3;", "2e5"]) expect(db2SequenceChange("A", seq, { ...seq, increment }).error).toBeTruthy();
  expect(db2SequenceChange("A", seq, { ...seq, maxValue: "-101" }).error).toBe("invalidBounds");
});

it.each([
  ["SMALLINT", 5, -32768n, 32767n],
  ["INTEGER", 10, -2147483648n, 2147483647n],
  ["BIGINT", 19, -9223372036854775808n, 9223372036854775807n],
  ["DECIMAL", 5, -99999n, 99999n],
] as const)("applies the actual %s sequence range even for shared precisions", (dataType, precision, min, max) => {
  const base = { ...seq, dataType, precision, minValue: String(min), maxValue: String(max) };
  expect(db2SequenceChange("A", base, base)).toEqual({ sql: "" });
  for (const draft of [{ minValue: String(min - 1n) }, { maxValue: String(max + 1n) }, { increment: String(max + 1n) }]) expect(db2SequenceChange("A", base, { ...base, ...draft }).error).toBeTruthy();
});

it("resolves distinct source types and caps decimal increments at BIGINT", () => {
  expect(db2SequenceQuery("A")).toContain("COALESCE(NULLIF(s.SOURCETYPEID, 0), s.DATATYPEID)");
  expect(db2SequenceChange("A", seq, { ...seq, increment: "9223372036854775808" }).error).toBe("invalidIncrement");
  expect(db2SequenceChange("A", { ...seq, precision: 0 }, seq).error).toBe("invalidMetadata");
});

it("allows constant sequences when narrowing the range or changing only CYCLE", () => {
  const constant = { ...seq, minValue: seq.maxValue };
  expect(db2SequenceChange("A", seq, constant).sql).toContain("MINVALUE " + seq.maxValue);
  expect(db2SequenceChange("A", constant, { ...constant, cycle: true }).sql).toContain("CYCLE;");
  expect(db2SequenceChange("A", constant, { ...constant, maxValue: "1" }).error).toBe("invalidBounds");
});

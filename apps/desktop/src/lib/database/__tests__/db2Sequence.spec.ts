import { expect, it } from "vitest";
import { db2SequenceChange, db2SequenceQuery } from "../db2Sequence";
const seq = { name: 'a "Q"', minValue: "-100", maxValue: "9999999999999999999", increment: "1", cycle: false };
it("quotes exact DB2 sequence names and changes only edited properties", () => {
  expect(db2SequenceQuery("user's")).toContain("SEQSCHEMA = 'user''s'");
  expect(db2SequenceChange("A", seq, { ...seq, increment: "+01" })).toEqual({ sql: "" });
  expect(db2SequenceChange('A"B', seq, { ...seq, increment: "-2", cycle: true, maxValue: "9007199254740993" }).sql).toBe('ALTER SEQUENCE "A""B"."a ""Q"""\n  INCREMENT BY -2\n  MAXVALUE 9007199254740993\n  CYCLE;');
});
it("rejects invalid sequence draft values before exporting SQL", () => {
  for (const increment of ["", "0", "abc", "3;", "2e5"]) expect(db2SequenceChange("A", seq, { ...seq, increment }).error).toBeTruthy();
  expect(db2SequenceChange("A", seq, { ...seq, maxValue: "-101" }).error).toBe("invalidBounds");
});

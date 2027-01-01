import { describe, it, expect, vi } from "vitest";
import { hasRestartEdit, loadSundbSequence, sameSundbDefinition, sundbChanges, sequenceDraft, type SundbSequence } from "../sundbSequence";
import { buildGroupedObjectTreeNodes, buildSimpleObjectTreeNodes } from "@/lib/table/tableTree";
import { buildObjectBrowserRows } from "@/lib/table/objectBrowserRows";

const target = { schema: "Sales' app", name: 'S" Order ' };
const dictionary = { SEQUENCE_SCHEMA: target.schema, SEQUENCE_NAME: target.name, SEQUENCE_OWNER: "APP", DBX_USER: "APP", MIN_VALUE: "1", MAX_VALUE: "9223372036854775807", INCREMENT_BY: "1", CACHE_SIZE: "20", CYCLE_FLAG: "N", ORDER_FLAG: "N", COMMENTS: "Orders", LAST_NUMBER: "9007199254740993" };
const definition = { ...dictionary, START_VALUE: "1", CREATED_TIME: "2025-02-01", CYCLE_OPTION: false, LAST_NUMBER: null, ORDER_FLAG: null };
function result(data: Record<string, unknown>) {
  return { columns: Object.keys(data).map((k) => k.toLowerCase()), rows: [Object.values(data)] };
}
const empty = { columns: [], rows: [] };
const base: SundbSequence = { owner: "APP", created: "2025-02-01", canAlter: true, canComment: true, startValue: "1", minValue: "1", maxValue: dictionary.MAX_VALUE, increment: "1", cacheSize: "20", value: dictionary.LAST_NUMBER, comment: "Orders", ordered: false, cycle: false };
const draft = sequenceDraft(base);

describe("SunDB sequence properties", () => {
  it("combines the original start and exact stored number without consuming any values", async () => {
    const read = vi.fn(async (sql: string) => result(sql.includes("INFORMATION_SCHEMA") ? definition : dictionary));
    expect(await loadSundbSequence(target, read)).toEqual(base);
    expect(read).toHaveBeenCalledTimes(2);
    for (const [sql] of read.mock.calls) {
      expect(sql).toContain("SEQUENCE_SCHEMA = 'Sales'' app'");
      expect(sql).toContain("SEQUENCE_NAME = 'S\" Order '");
      expect(sql).not.toMatch(/NEXTVAL|CURRVAL/i);
      expect(sql).toMatch(/CAST\(MAX(IMUM)?_VALUE AS VARCHAR/);
    }
  });
  it("falls back to the current user dictionary and never substitutes LAST_NUMBER for START_VALUE", async () => {
    const value = await loadSundbSequence(target, async (sql) => {
      if (sql.includes("ALL_SEQUENCES")) throw Error("view unavailable");
      return sql.includes("USER_SEQUENCES") ? result(dictionary) : empty;
    });
    expect(value).toEqual({ ...base, created: "", startValue: "" });
  });
  it("leaves the definition usable when state is not visible and refuses a blind reset", async () => {
    const m = await loadSundbSequence(target, async (sql) => (sql.includes("INFORMATION_SCHEMA") ? result(definition) : empty));
    expect(m.value).toBe("");
    expect(sundbChanges(target, m, { ...m, cacheSize: "30" }).sql).not.toContain("RESTART");
    expect(() => sundbChanges(target, m, { ...m, value: "2" })).toThrow("invalidRestartValue");
  });
  it("does not grant comment permission for a schema ALTER grant alone", async () => {
    const read = async (sql: string) => (sql.includes("SCHEMA_PRIVS") ? result({ PRIVILEGE: "ALTER SEQUENCE" }) : sql.includes("ALL_SEQUENCES") ? result({ ...dictionary, DBX_USER: "OTHER" }) : empty);
    expect(await loadSundbSequence(target, read)).toMatchObject({ canAlter: true, canComment: false });
    expect(await loadSundbSequence(target, async (sql) => (sql.includes("ALL_SEQUENCES") ? result({ ...dictionary, DBX_USER: "OTHER" }) : empty))).toMatchObject({ canAlter: false, canComment: false });
  });
  it("refuses rounded numbers and the wrong schema", async () => {
    await expect(loadSundbSequence(target, async () => result({ ...dictionary, LAST_NUMBER: Number(dictionary.LAST_NUMBER) }))).rejects.toThrow("invalidMetadata");
    await expect(loadSundbSequence(target, async () => result({ ...dictionary, SEQUENCE_SCHEMA: "OTHER" }))).rejects.toThrow("invalidIdentity");
  });
  it("keeps exact identifiers in grouped, flat and browser views", () => {
    const objects = [{ name: target.name, object_type: "SEQUENCE", schema: target.schema }];
    const options = { nodeId: "root", connectionId: "conn", database: "sun", fallbackSchema: "APP", databaseType: "sundb" as const, objects };
    for (const row of [buildGroupedObjectTreeNodes(options)[0].children![0], buildSimpleObjectTreeNodes(options)[0]]) {
      expect(row.objectName).toBe(target.name);
      expect(row.schema).toBe(target.schema);
    }
    expect(buildObjectBrowserRows(options)[0]).toMatchObject(target);
  });
});
describe("SunDB sequence edits", () => {
  it("quotes exact identifiers, escapes comments and omits unchanged options", () => {
    expect(sundbChanges(target, base, draft).sql).toBe("");
    const plan = sundbChanges(target, base, { ...draft, cacheSize: "1", cycle: true, comment: "user's orders", value: "+" + draft.value });
    expect(plan.restart).toBe(false);
    expect(plan.statements).toEqual([`ALTER SEQUENCE "Sales' app"."S"" Order "\n  CYCLE\n  NO CACHE`, `COMMENT ON SEQUENCE "Sales' app"."S"" Order " IS 'user''s orders'`]);
  });
  it("restarts only on an explicit edit and retains all 64 bits", () => {
    const plan = sundbChanges(target, base, { ...draft, value: base.maxValue, increment: "-2" });
    expect(plan.restart).toBe(true);
    expect(plan.sql).toContain("RESTART WITH 9223372036854775807\n  INCREMENT BY -2");
    expect(plan.sql).not.toContain("START WITH 1");
  });
  it.each([{ increment: "0" }, { increment: "1; DROP TABLE x" }, { increment: "1.1" }, { value: "0" }, { value: "9223372036854775808" }, { maxValue: "1" }, { minValue: "2" }, { cacheSize: "0" }, { cacheSize: "2147483648" }, { maxValue: "4", cycle: true, cacheSize: "3" }])(
    "rejects invalid options %o",
    (change) => {
      expect(() => sundbChanges(target, base, { ...draft, ...change })).toThrow();
    },
  );
  it("distinguishes consumption from changes to the definition or identity", () => {
    expect(sameSundbDefinition(base, { ...base, value: "42" })).toBe(true);
    for (const change of [{ created: "later" }, { cacheSize: "21" }, { owner: "OTHER" }, { canComment: false }]) expect(sameSundbDefinition(base, { ...base, ...change })).toBe(false);
  });
});

it("never treats formatting the previous value as a reset during a refresh", () => {
  expect(hasRestartEdit("583180", "  +0583180 ")).toBe(false);
  expect(hasRestartEdit("583180", "583181")).toBe(true);
});

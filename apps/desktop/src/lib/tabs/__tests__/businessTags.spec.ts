import { expect, it } from "vitest";
import { businessTagEntry, businessTagKey, readBusinessTags } from "../businessTags";
import type { QueryTab } from "@/types/database";

const original = { id: "t", connectionId: "one", database: "shop", mode: "data", sql: "SELECT 'not-saved'", tableMeta: { catalog: "local", schema: "sales", tableName: "a.b", tableType: "TABLE", columns: [], primaryKeys: [] } } as unknown as QueryTab;

it("identifies a table by its physical scope and never guesses it from the label", () => {
  const entry = businessTagEntry(original)!;
  expect(entry).toMatchObject({ connectionId: "one", database: "shop", schema: "sales", tableName: "a.b" });
  const others = [
    { ...original, connectionId: "two" },
    { ...original, database: "other" },
    { ...original, tableMeta: { ...original.tableMeta!, schema: "archive" } },
    { ...original, tableMeta: { ...original.tableMeta!, catalog: "remote" } },
  ];
  for (const tab of others) expect(businessTagKey(businessTagEntry(tab)!)).not.toBe(businessTagKey(entry));
  expect(businessTagEntry({ ...original, tableMeta: undefined })).toBeUndefined();
  expect(businessTagEntry({ ...original, mode: "query", savedSqlId: undefined })).toBeUndefined();
});

it("stores only library identities and table locators, never SQL, drafts or rows", () => {
  const query = businessTagEntry({ ...original, mode: "query", savedSqlId: "q" })!;
  const tag = { name: "Billing", entries: [businessTagEntry(original), query] };
  const saved = JSON.stringify([tag]);
  expect(saved).not.toContain("not-saved");
  expect(saved).not.toContain("columns");
  expect(readBusinessTags(saved)).toEqual([tag]);
  expect(readBusinessTags("not JSON")).toBeNull();
  expect(readBusinessTags('[{"name":"group","entries":[{"tableName":"a"}]}]')).toBeNull();
});

import { expect, it, vi } from "vitest";
import { createSqlRecoveryWriter } from "@/lib/app/openTabsRecovery";

it("rewrites only changed SQL, retries failed spills and forgets closed tabs", async () => {
  const write = vi.fn(async (id: string, _sql: string): Promise<string | null> => id + ".sql");
  const save = createSqlRecoveryWriter(write, async () => true);
  const one = { tabId: "one", sql: "select 1" };
  const two = { tabId: "two", sql: "select 2" };
  const changed = { ...two, sql: "select 3" };
  expect(await save([one, two])).toEqual(
    new Map([
      ["one", "one.sql"],
      ["two", "two.sql"],
    ]),
  );
  await save([two, one]);
  expect(write).toHaveBeenCalledTimes(2);
  write.mockResolvedValueOnce(null);
  expect((await save([one, changed])).has("two")).toBe(false);
  expect((await save([changed])).get("two")).toBe("two.sql");
  await save([one, changed]);
  expect(write.mock.calls).toEqual([
    ["one", one.sql],
    ["two", two.sql],
    ["two", changed.sql],
    ["two", changed.sql],
    ["one", one.sql],
  ]);
});

it("recreates externally removed files even when the SQL is unchanged", async () => {
  const write = vi.fn(async () => "one.sql");
  const save = createSqlRecoveryWriter(write, async () => false);
  const spills = [{ tabId: "one", sql: "select 1" }];
  await save(spills);
  await save(spills);
  expect(write).toHaveBeenCalledTimes(2);
});

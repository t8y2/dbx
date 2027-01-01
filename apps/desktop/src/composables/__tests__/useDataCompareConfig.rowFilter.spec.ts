// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { DataCompareConfigSnapshot } from "../useDataCompareConfig";

const snapshot: DataCompareConfigSnapshot = {
  sourceConnectionId: "a",
  sourceDatabase: "db",
  sourceSchema: "public",
  selectedSourceTables: ["people"],
  targetConnectionId: "b",
  targetDatabase: "db",
  targetSchema: "public",
  targetTable: "people",
  detailPreviewLimit: "100",
  keyColumnsByTable: { people: ["id"] },
  globalIgnoredColumns: [],
  ignoredColumnsByTable: {},
};
const read = async () => {
  vi.resetModules();
  return (await import("../useDataCompareConfig")).useDataCompareConfig();
};
afterEach(() => {
  localStorage.removeItem("dbx-data-compare-configs");
});

it("round trips exact row scopes through save, update, reload and duplication without mutating the original", async () => {
  const store = await read();
  const filter = { column: "name", value: " 张三 " };
  const record = store.createConfig("people", { ...snapshot, rowFilter: filter });
  filter.value = "other";
  const copy = store.duplicateConfig(record.id)!;
  expect(copy.rowFilter?.value).toBe(" 张三 ");
  store.updateConfig(copy.id, { rowFilter: { column: "name", value: "Alice" } });
  const restored = await read();
  expect(restored.configs.value.map((config) => config.rowFilter?.value)).toEqual(["Alice", " 张三 "]);
  restored.updateConfig(copy.id, { rowFilter: undefined });
  expect((await read()).configs.value[0]?.rowFilter).toBeUndefined();
});
it("preserves an incomplete scope as blocked and opens legacy configs without a scope", async () => {
  localStorage.setItem(
    "dbx-data-compare-configs",
    JSON.stringify([
      { ...snapshot, name: "draft", rowFilter: { column: "name" } },
      { ...snapshot, name: "legacy" },
    ]),
  );
  expect((await read()).configs.value.map((config) => config.rowFilter)).toEqual([{ column: "name", value: "" }, undefined]);
});

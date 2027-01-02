import { expect, it, vi } from "vitest";
import { emptyDataCompareSyncPlan, startDataCompareSession, type DataCompareSessionConfig } from "../useDataCompareSession";
import * as api from "@/lib/backend/api";
import type { DataCompareFromTablesPreparation } from "@/lib/dataGrid/dataCompare";

vi.mock("@/composables/useDialogSources", () => ({ openDataCompareSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addDataCompareTask: vi.fn(), updateCompareTask: vi.fn() }) }));
vi.mock("@/lib/backend/api", () => ({
  getColumns: async () => ["tenant_id", "id", "note"].map((name) => ({ name, is_primary_key: name !== "note" })),
  prepareDataCompareFromTables: vi.fn(),
  prepareDataCompareMissingTarget: vi.fn(),
  buildDataCompareSyncPlan: vi.fn(),
}));

const config: DataCompareSessionConfig = {
  sourceConnectionId: "a",
  sourceDatabase: "one",
  sourceSchema: "one",
  sourceDatabases: [],
  sourceSchemas: [],
  sourceTables: ["orders"],
  selectedSourceTables: ["orders"],
  targetConnectionId: "b",
  targetDatabase: "two",
  targetSchema: "two",
  targetDatabases: [],
  targetSchemas: [],
  targetTables: ["orders"],
  targetTable: "orders",
  keyColumnsByTable: { orders: ["id", "tenant_id"] },
  label: "orders",
};

function row(tenant: string | number | null, id: number) {
  const keyValues = { tenant_id: tenant, id };
  return { key: JSON.stringify([id, tenant]), keyValues, values: { ...keyValues, note: "new" } };
}

async function compare(scope: Partial<DataCompareSessionConfig>, patch: Partial<DataCompareFromTablesPreparation> = {}) {
  const tenants = [7, 70, "07", null, "9007199254740993"];
  vi.mocked(api.prepareDataCompareFromTables).mockResolvedValue({
    result: {
      added: tenants.map((tenant) => row(tenant, 1)),
      removed: tenants.map((tenant) => row(tenant, 2)),
      modified: tenants.map((tenant) => {
        const item = row(tenant, 3);
        return { ...item, sourceValues: item.values, targetValues: { ...item.values, note: "old" }, changes: [{ column: "note", source: "new", target: "old" }] };
      }),
    },
    sourceRowCount: 10,
    targetRowCount: 10,
    rowBudget: 100,
    sourceTruncated: false,
    targetTruncated: false,
    syncEligible: true,
    preSyncStatements: [],
    syncStatements: [],
    syncSql: "",
    ...patch,
  });
  vi.mocked(api.buildDataCompareSyncPlan).mockClear().mockResolvedValue(emptyDataCompareSyncPlan());
  const session = startDataCompareSession({ ...config, ...scope }, [{ sourceTable: "orders", targetTable: "orders" }], { ensureConnected: async () => {}, getConfig: () => ({ db_type: "mysql" }) });
  await vi.waitFor(() => expect(session.status).toBe("completed"));
  return { result: session.batchResults[0], tables: vi.mocked(api.buildDataCompareSyncPlan).mock.calls.at(-1)![0].tables };
}

it("limits all three kinds of changes before both display and planning", async () => {
  const { result, tables } = await compare({ keyFilter: { column: "tenant_id", value: "7" } });
  expect(result).toMatchObject({ added: 1, removed: 1, modified: 1, sourceRowCount: 10 });
  for (const kind of ["added", "removed", "modified"] as const) {
    expect(tables[0].diff[kind].map((item) => item.keyValues.tenant_id)).toEqual([7]);
  }
});

it("keeps exact strings, never matches NULL as text, and preserves unfiltered comparisons", async () => {
  for (const value of ["07", "9007199254740993"]) {
    const { result } = await compare({ keyFilter: { column: "tenant_id", value } });
    expect(result.diff.added.map((item) => item.keyValues.tenant_id)).toEqual([value]);
  }
  expect((await compare({ keyFilter: { column: "TENANT_ID", value: "7" } })).tables[0].diff.modified).toHaveLength(1);
  expect((await compare({ keyFilter: { column: "tenant_id", value: "null" } })).tables).toEqual([]);
  expect((await compare({})).tables[0].diff.added).toHaveLength(5);
});

it("never expands an invalid scope, a missing target or an incomplete comparison into a write plan", async () => {
  const keyFilter = { column: "tenant_id", value: "7" };
  for (const { result, tables } of [
    await compare({ keyFilter, targetTables: [] }),
    await compare({ keyFilter: { ...keyFilter, column: "note" } }),
    await compare({ keyFilter: { ...keyFilter, value: "" } }),
    await compare({ keyFilter }, { syncEligible: false }),
    await compare({ keyFilter }, { targetTruncated: true }),
    await compare({ keyFilter }, { preSyncStatements: ["unexpected"] }),
    await compare({ keyFilter }, { result: { added: [row(1.5, 1)], removed: [], modified: [] } }),
  ]) {
    expect(result.status).toBe("error");
    expect(tables).toEqual([]);
  }
  expect(api.prepareDataCompareMissingTarget).not.toHaveBeenCalled();
});

it("keeps the table-wide ignored total separate from scoped differences and never schedules ignored rows", async () => {
  const diff = { added: [row(7, 1), row(70, 1)], removed: [], modified: [], ignoredOnlyCount: 3 };
  const filtered = await compare({ keyFilter: { column: "tenant_id", value: "7" } }, { result: diff });
  expect(filtered.result.ignoredOnlyCount).toBe(3);
  expect(filtered.tables[0].diff.added.map((item) => item.keyValues.tenant_id)).toEqual([7]);
  expect(filtered.tables[0].diff.ignoredOnlyCount).toBeUndefined();
  const onlyIgnored = await compare({ keyFilter: { column: "tenant_id", value: "7" } }, { result: { ...diff, added: [] } });
  expect(onlyIgnored.result).toMatchObject({ status: "same", ignoredOnlyCount: 3 });
  expect(onlyIgnored.tables).toEqual([]);
  const all = await compare({}, { result: diff });
  expect(all.result).toMatchObject({ added: 2, ignoredOnlyCount: 3 });
  expect(all.result.diff.ignoredOnlyCount).toBe(3);
  expect(all.tables[0].diff.ignoredOnlyCount).toBeUndefined();
});

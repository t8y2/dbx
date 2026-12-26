import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveObjectSourceTab } from "@/lib/table/objectSourceTabSave";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import type { PostgresViewSavePlan } from "@/lib/table/viewDdl";

const planPostgresViewRebuild = vi.fn();
vi.mock("@/lib/table/postgresViewRebuild", () => ({
  planPostgresViewRebuild: (...args: unknown[]) => planPostgresViewRebuild(...args),
  buildPostgresViewRebuildRequest: (_plan: unknown, name: string) => ({ title: `rebuild ${name}`, message: "message", confirmLabel: "confirm" }),
}));

const executeInTransaction = vi.fn();
vi.mock("@/lib/backend/api", () => ({
  executeInTransaction: (...args: unknown[]) => executeInTransaction(...args),
  buildExecutableObjectSourceStatements: vi.fn(),
  saveOpenTabsState: vi.fn(async () => {}),
}));

vi.mock("@/i18n", () => ({
  default: {
    global: {
      t: (key: string, values?: Record<string, unknown>) => (values?.objects ? `${key}:${values.objects}` : key),
      locale: { value: "en-US" },
    },
  },
}));

function plan(overrides: Partial<PostgresViewSavePlan> = {}): PostgresViewSavePlan {
  return {
    needsRebuild: true,
    changes: [{ kind: "retyped", from: "a", to: "a", fromDataType: "integer", toDataType: "bigint" }],
    impact: { grants: [], columnComments: [], rules: [] },
    dependents: [],
    blockers: [],
    rebuildSql: ['DROP VIEW "public"."daily";', 'CREATE VIEW "public"."daily" AS SELECT 1 AS a;'],
    replaceSql: "",
    ...overrides,
  };
}

function openView() {
  const connection = { id: "pg-view", name: "PG view", db_type: "postgres" } as ConnectionConfig;
  useConnectionStore().connections.push(connection);
  const queryStore = useQueryStore();
  const id = queryStore.openObjectSourceTab({
    connectionId: connection.id,
    database: "app",
    schema: "public",
    title: "daily",
    sql: "SELECT a FROM base",
    objectSource: { name: "daily", schema: "public", objectType: "VIEW" },
  });
  const tab = queryStore.tabs.find((candidate) => candidate.id === id)!;
  const toast = vi.fn();
  const confirm = vi.fn(async () => true);
  return {
    save: () =>
      saveObjectSourceTab(tab, {
        connection,
        queryStore,
        t: (key, values) => (values?.objects ? `${key}:${values.objects}` : key),
        toast,
        confirmPostgresViewRebuild: confirm,
      }),
    toast,
    confirm,
    queryStore,
    tab,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  setActivePinia(createPinia());
  executeInTransaction.mockResolvedValue({});
});

describe("PostgreSQL view rebuild save", () => {
  it("refuses before asking for confirmation when a materialized view blocks the rebuild", async () => {
    planPostgresViewRebuild.mockResolvedValue(plan({ blockers: ["public.mv_daily"] }));
    const draft = openView();

    await expect(draft.save()).resolves.toBe(false);

    // Nothing may run: dropping the view would leave the materialized view behind.
    expect(executeInTransaction).not.toHaveBeenCalled();
    expect(draft.confirm).not.toHaveBeenCalled();
    expect(draft.toast).toHaveBeenCalledWith("objects.postgresViewRebuildBlocked:public.mv_daily", 8000);
  });

  it("executes the planned statements in one transaction once the rebuild is confirmed", async () => {
    const planned = plan();
    planPostgresViewRebuild.mockResolvedValue(planned);
    const draft = openView();

    await expect(draft.save()).resolves.toBe(true);

    expect(draft.confirm).toHaveBeenCalledExactlyOnceWith({ title: "rebuild daily", message: "message", confirmLabel: "confirm" });
    expect(executeInTransaction).toHaveBeenCalledExactlyOnceWith("pg-view", "app", planned.rebuildSql, "public");
    expect(draft.toast).toHaveBeenCalledWith("objects.sourceSaved", 2000);
    expect(draft.queryStore.isTabDirty(draft.tab)).toBe(false);
  });
});

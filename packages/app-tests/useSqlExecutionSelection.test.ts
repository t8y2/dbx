import assert from "node:assert/strict";
import { computed, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, test, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  saveEditorSettings: vi.fn(),
  saveHistory: vi.fn(),
  unlockConnectionWrites: vi.fn(),
  lockConnectionWrites: vi.fn(),
  connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
}));
const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/api", () => apiMock);
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));
vi.mock("vue-i18n", () => ({
  createI18n: () => ({ global: { locale: { value: "en" }, setLocaleMessage: vi.fn(), t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key }),
}));

const { useSqlExecution } = await import("../../apps/desktop/src/composables/useSqlExecution.ts");
const { useQueryStore } = await import("../../apps/desktop/src/stores/queryStore.ts");
const { useConnectionStore } = await import("../../apps/desktop/src/stores/connectionStore.ts");
const { useHistoryStore } = await import("../../apps/desktop/src/stores/historyStore.ts");
const { useSettingsStore } = await import("../../apps/desktop/src/stores/settingsStore.ts");

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function connection() {
  return { id: "conn-1", name: "Local", db_type: "mysql", host: "localhost", port: 3306, username: "root", password: "" };
}

beforeEach(() => {
  installLocalStorage();
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

test.each([
  {
    scope: "contiguous SQL",
    prefix: "-- Unselected title\n",
    selectedSql: "SELECT * FROM orders",
    expectedSql: "SELECT * FROM orders",
  },
  {
    scope: "disjoint SQL",
    prefix: "-- Unselected title\n",
    selectedSql: "SELECT * FROM orders;\nSELECT * FROM customers",
    expectedSql: "SELECT * FROM orders;\nSELECT * FROM customers",
    disjointSelection: true as const,
  },
  {
    scope: "expanded SQL",
    prefix: "@set table_name = orders;\n-- Unselected title\n",
    selectedSql: "SELECT * FROM @table_name",
    expectedSql: "SELECT * FROM orders",
  },
])("passes through manual selection origin for $scope", async ({ prefix, selectedSql, expectedSql, disjointSelection }) => {
  const fullSql = prefix + (disjointSelection ? selectedSql.replace("\n", "\n-- Unselected SQL gap\n") : selectedSql) + ";";
  const selectionFrom = prefix.length;
  const tab = { id: "tab-1", connectionId: "conn-1", database: "app", schema: undefined, title: "SQL", sql: fullSql, mode: "query", isDirty: false, isExecuting: false, isCancelling: false, isExplaining: false };
  const config = connection();
  const store = useQueryStore();
  store.tabs.push(tab as any);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  vi.spyOn(useSettingsStore(), "updateEditorSettings").mockImplementation(() => undefined);
  const executeCurrentSql = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const execution = useSqlExecution({
    activeTab: computed(() => tab as any),
    activeConnection: computed(() => config as any),
    executableSql: computed(() => selectedSql),
    resolveExecutableSql: async () => selectedSql,
    activeOutputView: ref("result"),
  });

  await execution.tryExecute({ fullSql, selectedSql, cursorPos: selectionFrom, selectionFrom, selectionTo: fullSql.length - 1, manualSelection: true, disjointSelection });

  assert.equal(executeCurrentSql.mock.calls.length, 1);
  assert.equal(executeCurrentSql.mock.calls[0]![0], expectedSql);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.sourceOffset, disjointSelection || selectedSql !== expectedSql ? undefined : selectionFrom);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.manualSelection, true);
});

test("a cursor/target snapshot without manualSelection keeps document comment naming", async () => {
  const fullSql = "-- SELECT * FROM commented_out_table\nSELECT * FROM orders;";
  const selectionFrom = fullSql.indexOf("SELECT * FROM orders");
  const selectedSql = fullSql.slice(selectionFrom, fullSql.length - 1);
  const tab = { id: "tab-1", connectionId: "conn-1", database: "app", schema: undefined, title: "SQL", sql: fullSql, mode: "query", isDirty: false, isExecuting: false, isCancelling: false, isExplaining: false };
  const config = connection();
  const store = useQueryStore();
  store.tabs.push(tab as any);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(config as any);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  vi.spyOn(useSettingsStore(), "updateEditorSettings").mockImplementation(() => undefined);
  const executeCurrentSql = vi.spyOn(store, "executeCurrentSql").mockResolvedValue(undefined);
  const execution = useSqlExecution({
    activeTab: computed(() => tab as any),
    activeConnection: computed(() => config as any),
    executableSql: computed(() => selectedSql),
    resolveExecutableSql: async () => selectedSql,
    activeOutputView: ref("result"),
  });

  await execution.tryExecute({ fullSql, selectedSql, cursorPos: selectionFrom, selectionFrom, selectionTo: fullSql.length - 1 });

  assert.equal(executeCurrentSql.mock.calls[0]![1]!.sourceOffset, selectionFrom);
  assert.equal(executeCurrentSql.mock.calls[0]![1]!.manualSelection, undefined);
});

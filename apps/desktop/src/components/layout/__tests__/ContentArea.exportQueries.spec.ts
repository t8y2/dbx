// @vitest-environment happy-dom
import { createApp, defineComponent, h, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QueryTab } from "@/types/database";

const mocks = vi.hoisted(() => ({ tauri: vi.fn(), open: vi.fn(), save: vi.fn(), payload: { value: undefined as unknown } }));
vi.mock("@/lib/backend/tauriRuntime", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/tauriRuntime")>()), isTauriRuntime: mocks.tauri }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));
vi.mock("@/components/transfer/QueryResultTransferDialog.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/grid/DataGrid.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/components/editor/QueryEditor.vue", () => ({
  __esModule: true,
  default: defineComponent({
    emits: ["export-query"],
    setup:
      (_props, { emit }) =>
      () =>
        h("button", { "data-test": "export-query", onClick: () => emit("export-query", mocks.payload.value) }, "Export"),
  }),
}));

import ContentArea from "../ContentArea.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

let unmount: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 5));
});
afterEach(() => {
  unmount?.();
  document.body.replaceChildren();
  window.localStorage?.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function mountContentArea() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connection = { id: "pg-1", name: "Postgres", db_type: "postgres" as const, host: "localhost", port: 5432, username: "test", password: "" };
  useConnectionStore().connections = [connection];
  const tab = reactive<QueryTab>({ id: "source-tab", title: "Query", connectionId: connection.id, database: "app", mode: "query", sql: "SELECT 1; SELECT 2", isExecuting: false });
  const store = useQueryStore();
  store.tabs.push(tab);
  const exportDirect = vi.spyOn(store, "exportQuerySqlDirect").mockResolvedValue(undefined);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(ContentArea, { activeTab: tab, activeConnection: connection, activeOutputView: "result", executableSql: "", formatSqlRequest: null, compressSqlRequest: null, selectedSql: "", cursorPos: 0, blockDangerousRedisCommands: false }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  unmount = () => app.unmount();
  return { host, exportDirect };
}

async function clickExport(host: HTMLElement, payload: unknown) {
  mocks.payload.value = payload;
  await vi.waitFor(() => expect(host.querySelector("[data-test=export-query]")).not.toBeNull());
  host.querySelector<HTMLButtonElement>("[data-test=export-query]")!.click();
}

it("exports each selected statement to its own file in the picked folder", async () => {
  mocks.tauri.mockReturnValue(true);
  mocks.open.mockResolvedValue("/exports");
  const { host, exportDirect } = mountContentArea();

  await clickExport(host, { sql: "SELECT 1; SELECT 2", format: "csv", statements: ["SELECT 1", "SELECT 2"] });

  await vi.waitFor(() => expect(exportDirect).toHaveBeenCalledTimes(2));
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: true, multiple: false }));
  expect(mocks.save).not.toHaveBeenCalled();
  const batch = exportDirect.mock.calls[0][3].match(/^\/exports\/query-result-20260102-030405-(\d{7,9})-1\.csv$/)?.[1];
  expect(batch).toBeDefined();
  expect(exportDirect.mock.calls).toEqual([
    ["source-tab", "SELECT 1", "csv", `/exports/query-result-20260102-030405-${batch}-1.csv`],
    ["source-tab", "SELECT 2", "csv", `/exports/query-result-20260102-030405-${batch}-2.csv`],
  ]);
});

it("starts no export when the folder picker is cancelled", async () => {
  mocks.tauri.mockReturnValue(true);
  mocks.open.mockResolvedValue(null);
  const { host, exportDirect } = mountContentArea();

  await clickExport(host, { sql: "SELECT 1; SELECT 2", format: "xlsx", statements: ["SELECT 1", "SELECT 2"] });

  await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
  expect(exportDirect).not.toHaveBeenCalled();
});

it("keeps the single-file save dialog for a single statement", async () => {
  mocks.tauri.mockReturnValue(true);
  mocks.save.mockResolvedValue("/exports/one.csv");
  const { host, exportDirect } = mountContentArea();

  await clickExport(host, { sql: "SELECT 1", format: "csv" });

  await vi.waitFor(() => expect(exportDirect).toHaveBeenCalledOnce());
  expect(mocks.open).not.toHaveBeenCalled();
  expect(exportDirect).toHaveBeenCalledWith("source-tab", "SELECT 1", "csv", "/exports/one.csv", undefined);
});

it("uses plain file names without a folder picker outside the desktop runtime", async () => {
  mocks.tauri.mockReturnValue(false);
  const { host, exportDirect } = mountContentArea();

  await clickExport(host, { sql: "SELECT 1; SELECT 2", format: "txt", statements: ["SELECT 1", "SELECT 2"] });

  await vi.waitFor(() => expect(exportDirect).toHaveBeenCalledTimes(2));
  expect(mocks.open).not.toHaveBeenCalled();
  const names = exportDirect.mock.calls.map((call) => call[3]);
  const batch = names[0].match(/^query-result-20260102-030405-(\d{7,9})-1\.txt$/)?.[1];
  expect(batch).toBeDefined();
  expect(names).toEqual([`query-result-20260102-030405-${batch}-1.txt`, `query-result-20260102-030405-${batch}-2.txt`]);
});

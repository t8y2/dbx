// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { TABLE_DATA_EXPORT_PAGE_SIZE } from "@/lib/table/tableDataExport";
import QueryResultTransferDialog from "../QueryResultTransferDialog.vue";

vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({
  default: { emits: ["update:modelValue"], template: "<button data-target @click=\"$emit('update:modelValue', 'dst')\">target</button>" },
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDatabases: async () => [{ name: "dest" }],
  getTableDisplayDdl: async () => "CREATE TABLE events (id INT PRIMARY KEY) ENGINE=InnoDB",
  getColumns: async () => [{ name: "id", data_type: "INT", is_primary_key: true }],
  beginManualTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  executeInTransaction: vi.fn(),
}));

it.each(["success", "failure", "cancel", "small"])("writes a large existing MySQL target in a single transaction: %s", async (scenario) => {
  vi.clearAllMocks();
  const pinia = createPinia();
  const connections = useConnectionStore(pinia);
  connections.connections.push({ id: "dst", name: "target", db_type: "mysql", host: "localhost", port: 3306, database: "dest", username: "", password: "" });
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  const open = ref(false);
  const rows = Array.from({ length: scenario === "small" ? 2 : TABLE_DATA_EXPORT_PAGE_SIZE + 1 }, (_, i) => [i]);
  const result = { columns: ["id"], rows, sourceLabel: "events", affected_rows: 0, execution_time_ms: 1 };
  const ok = { columns: [], rows: [], affected_rows: 1, execution_time_ms: 1 };
  vi.mocked(api.beginManualTransaction).mockResolvedValue("destination-session");
  vi.mocked(api.commitManualTransaction).mockResolvedValue(ok);
  vi.mocked(api.rollbackManualTransaction).mockResolvedValue(ok);
  const execute = vi.mocked(api.executeInManualTransaction);
  execute.mockImplementation(async () => {
    if (execute.mock.calls.length === 3) {
      if (scenario === "failure") return [{ ...ok, execution_error: true }];
      if (scenario === "cancel") button(i18n.global.t("transfer.cancel")).click();
    }
    return [ok];
  });
  const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
  const app = createApp({
    render: () => h(QueryResultTransferDialog, { open: open.value, sourceConnectionId: "src", sourceDatabase: "source", sourceDatabaseType: "mysql", result, loadResult: async () => result }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  open.value = true;
  await nextTick();
  document.querySelector<HTMLButtonElement>("[data-target]")!.click();
  await vi.waitFor(() => expect(button(i18n.global.t("transfer.start")).disabled).toBe(false));
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  document.querySelector<HTMLInputElement>('input[value="overwrite"]')!.click();
  await nextTick();
  button(i18n.global.t("transfer.start")).click();
  await nextTick();
  document.querySelector<HTMLButtonElement>('[data-testid="transfer-confirm"]')!.click();
  if (scenario === "small") {
    await vi.waitFor(() => expect(api.executeInTransaction).toHaveBeenCalledOnce());
    expect(api.beginManualTransaction).not.toHaveBeenCalled();
    return;
  }
  await vi.waitFor(() => expect(scenario === "success" ? api.commitManualTransaction : api.rollbackManualTransaction).toHaveBeenCalledWith("destination-session"));
  expect(api.beginManualTransaction).toHaveBeenCalledWith("dst", "dest");
  expect(execute.mock.calls[0]?.[1]).toContain("DELETE FROM");
  expect(execute.mock.calls.every(([session, , database]) => session === "destination-session" && database === "dest")).toBe(true);
  expect(execute).toHaveBeenCalledTimes(scenario === "success" ? 1 + Math.ceil(rows.length / 200) : 3);
  expect(scenario === "success" ? api.rollbackManualTransaction : api.commitManualTransaction).not.toHaveBeenCalled();
  expect(api.executeInTransaction).not.toHaveBeenCalled();
});

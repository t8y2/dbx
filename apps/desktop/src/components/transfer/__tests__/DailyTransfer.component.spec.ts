// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, ref, type App } from "vue";
import DailyTransfer from "../DailyTransfer.vue";

const mocks = vi.hoisted(() => ({ preview: vi.fn(), transfer: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({ previewTransferOwnership: mocks.preview }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ startDataTransferTask: mocks.transfer }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
const connections = reactive(new Map<string, Record<string, unknown>>());
const connected = reactive(new Set<string>());
const saved = reactive({ updatedAt: 0, name: "orders", config: { sourceConnectionId: "src", sourceDatabase: "a", targetConnectionId: "dst", targetDatabase: "b", objects: { TABLE: ["orders"] }, content: "dataOnly", mode: "append", targetTableNameCase: "preserve" } });
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: (id: string) => connections.get(id), connectedIds: connected }) }));
vi.mock("@/stores/transferTaskStore", () => ({ useTransferTaskStore: () => ({ getTask: () => saved }) }));
let app: App | undefined;
let root: HTMLElement;
const disabled = ref(false);
let task = 0;
function button(key: string) {
  return [...root.querySelectorAll("button")].find((b) => b.textContent === "transfer." + key);
}
async function click(key: string) {
  expect(button(key)?.disabled).toBe(false);
  button(key)!.click();
  await nextTick();
}
async function enable() {
  await click("dailyReview");
  await click("dailyEnable");
  expect(button("dailyPause")).toBeDefined();
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 3, 1, 59, 50));
  mocks.preview.mockReset().mockResolvedValue({ missingOwners: [] });
  mocks.transfer.mockReset().mockReturnValue({ status: "Done" });
  for (const id of ["src", "dst"]) {
    connections.set(id, { id, name: id, db_type: "mysql" });
    connected.add(id);
  }
  disabled.value = false;
  const taskId = String(++task);
  root = document.createElement("main");
  app = createApp(() => h(DailyTransfer, { taskId, disabled: disabled.value }));
  app.mount(root);
  await click("dailyTitle");
});
afterEach(() => {
  connected.clear();
  app?.unmount();
  vi.useRealTimers();
});

it.each([{ is_production: true }, { read_only: true }, { init_script: "select 1" }, { url_params: "dataCharset=GBK" }, { db_type: "postgres" }])("rejects unsafe destinations %o", async (change) => {
  Object.assign(connections.get("dst")!, change);
  await nextTick();
  expect(button("dailyReview")?.disabled).toBe(true);
});
it("invalidates a pending confirmation when configuration becomes dirty", async () => {
  await click("dailyReview");
  disabled.value = true;
  await nextTick();
  expect(button("dailyEnable")).toBeUndefined();
  expect(button("dailyReview")?.disabled).toBe(true);
});
it("runs an approved transfer once", async () => {
  await enable();
  await vi.advanceTimersByTimeAsync(30000);
  expect(mocks.transfer).toHaveBeenCalledOnce();
  expect(root.textContent).toContain("dailyStatus.success");
});
it("pauses before the deadline even on a transient disconnect", async () => {
  await enable();
  connected.delete("src");
  connected.add("src");
  await nextTick();
  expect(root.textContent).toContain("dailyStatus.changed");
  expect(button("dailyPause")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(20000);
  expect(mocks.preview).not.toHaveBeenCalled();
});
it("keeps detecting edits after closing the dialog", async () => {
  await enable();
  app?.unmount();
  app = undefined;
  saved.updatedAt++;
  await vi.advanceTimersByTimeAsync(20000);
  expect(mocks.preview).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["ownership", "edit"])("blocks changes during preflight: %s", async (mode) => {
  mocks.preview.mockImplementation(async () => {
    if (mode === "edit") saved.updatedAt++;
    return { missingOwners: mode === "ownership" ? ["owner"] : [] };
  });
  await enable();
  await vi.advanceTimersByTimeAsync(10000);
  expect(mocks.preview).toHaveBeenCalledOnce();
  expect(mocks.transfer).not.toHaveBeenCalled();
  expect(root.textContent).toContain("dailyStatus.changed");
});

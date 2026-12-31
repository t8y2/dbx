// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, reactive, type App } from "vue";
import TransferSequence from "../TransferSequence.vue";

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  read: vi.fn(),
  transfer: vi.fn(),
  execute: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
  addSqlFileTask: vi.fn(),
  updateSqlFileTask: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({
  previewTransferOwnership: mocks.preview,
  readExternalSqlFile: mocks.read,
  listenSqlFileProgress: mocks.listen,
  executeSqlFiles: mocks.execute,
}));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ ...mocks, startDataTransferTask: mocks.transfer }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => "sample.sql" }));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/dialog", () => ({ Dialog: "section", DialogContent: "div", DialogTitle: "h2", DialogHeader: "header" }));

const connections = new Map<string, Record<string, unknown>>();
const task = { id: "append", name: "orders", config: { sourceConnectionId: "source", sourceDatabase: "src", targetConnectionId: "target", targetDatabase: "dst", objects: { TABLE: ["orders"] }, content: "dataOnly", mode: "append", targetTableNameCase: "preserve" } };
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: (id: string) => connections.get(id), connectedIds: new Set(["source", "target"]) }) }));
vi.mock("@/stores/transferTaskStore", () => ({ useTransferTaskStore: () => ({ allTasks: [task], getTask: (id: string) => (id === task.id ? task : undefined) }) }));

let app: App;
let root: HTMLElement;
let emit: (event: Record<string, unknown>) => void;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  vi.resetAllMocks();
  for (const id of ["source", "target"]) connections.set(id, { id, name: id, db_type: "mysql" });
  mocks.read.mockResolvedValue("SELECT 1");
  mocks.preview.mockResolvedValue({ missingOwners: [] });
  mocks.listen.mockImplementation(async (handler) => {
    emit = handler;
    return mocks.unlisten;
  });
  mocks.transfer.mockReturnValue({ status: "Done" });
  root = document.createElement("main");
  app = createApp(TransferSequence, { disabled: false });
});
afterEach(() => {
  app.unmount();
});
async function click(key: string) {
  const button = [...root.querySelectorAll("button")].find((b) => b.textContent === "transfer." + key);
  expect(button?.disabled, key).toBe(false);
  button!.click();
  await flush();
}
async function mount(...steps: string[]) {
  app.mount(root);
  await click("sequenceTitle");
  const select = root.querySelector("select")!;
  select.value = task.id;
  select.dispatchEvent(new Event("change"));
  await flush();
  for (const step of steps) await click(step);
  await click("sequenceStart");
}

it.each([{ is_production: true }, { read_only: true }, { production_databases: ["live"] }, { db_type: "oracle" }, { init_script: "select 1" }, { url_params: "dataCharset=GBK" }])("hides ineligible targets %j", async (patch) => {
  Object.assign(connections.get("target")!, patch);
  app.mount(root);
  await click("sequenceTitle");
  expect(root.querySelectorAll("option")).toHaveLength(1);
});

it.each(["cancelled", "changed"])("rechecks ownership before starting transfer: %s", async (status) => {
  let resume!: () => void;
  mocks.preview.mockImplementation(
    () =>
      new Promise((resolve) => {
        resume = () => resolve({ missingOwners: [] });
      }),
  );
  await mount("addTransferStep");
  await click("approveStep");
  if (status === "cancelled") await click("stopSequence");
  else connections.get("target")!.name = "changed";
  resume();
  await flush();
  expect(mocks.transfer).not.toHaveBeenCalled();
  expect(root.textContent).toContain("sequenceState." + status);
});

it("awaits transfer completion and never retries it after a later exception", async () => {
  const transfer = reactive({ status: "Running" });
  mocks.transfer.mockReturnValue(transfer);
  mocks.read.mockRejectedValueOnce(new Error("file unavailable"));
  await mount("addTransferStep", "addFileStep");
  await click("approveStep");
  expect(mocks.read).not.toHaveBeenCalled();
  transfer.status = "Done";
  await flush();
  expect(root.textContent).toContain("file unavailable");
  expect(root.textContent).toContain("1 / 2");
  expect(root.querySelectorAll("li")).toHaveLength(1);
  await click("sequenceStart");
  expect(root.querySelector("pre")?.textContent).toContain("SELECT 1");
  expect(mocks.transfer).toHaveBeenCalledTimes(1);
});

it("stops when the previewed file changed and releases the listener", async () => {
  mocks.read.mockResolvedValueOnce("SELECT 1").mockResolvedValueOnce("SELECT 2");
  await mount("addFileStep");
  await click("approveStep");
  expect(root.textContent).toContain("sequenceState.changed");
  expect(mocks.execute).not.toHaveBeenCalled();
  expect(mocks.unlisten).toHaveBeenCalledOnce();
});

it.each([
  ["done", 1, "failed"],
  ["error", 0, "failed"],
  ["cancelled", 0, "cancelled"],
  ["done", 0, "done"],
] as const)("waits for terminal SQL event %s (%s failures)", async (status, failureCount, outcome) => {
  await mount("addFileStep");
  await click("approveStep");
  const { executionId } = mocks.execute.mock.calls[0]![0];
  emit({ executionId: "unrelated", status: "done" });
  emit({ executionId, status: "running" });
  await flush();
  expect(mocks.unlisten).not.toHaveBeenCalled();
  emit({ executionId, status, failureCount });
  await flush();
  expect(mocks.unlisten).toHaveBeenCalledOnce();
  expect(root.textContent).toContain("sequenceState." + outcome);
  expect(root.querySelectorAll("li")).toHaveLength(outcome === "done" ? 0 : 1);
});

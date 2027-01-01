// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, ref, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { dropLinkedServerStatement } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { useConnectionStore } from "@/stores/connectionStore";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), executeQuery: mocks.executeQuery }));
vi.mock("@/lib/database/productionExecutionGuard", async (load) => ({ ...(await load<typeof import("@/lib/database/productionExecutionGuard")>()), executeWithProductionContextGuard: mocks.guard }));

import SqlServerServerObjectDropDialog from "../SqlServerServerObjectDropDialog.vue";

const t = i18n.global.t;
const open = ref(true);
const refresh = vi.fn();
let app: App;

const confirm = () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((button) => button.textContent?.trim() === t("common.delete"))!;

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.executeQuery.mockResolvedValue({ columns: [], rows: [] });
  mocks.guard.mockImplementation((options) => options.execute());
  refresh.mockResolvedValue(undefined);
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().addEphemeralConnection({ id: "c", name: "Local", db_type: "sqlserver", host: "localhost", port: 1433, username: "", password: "" });
  open.value = true;
  const name = "S'V";
  const props = { connectionId: "c", title: t("tree.linkedServer.dropTitle"), message: t("tree.linkedServer.dropMessage", { name }), statement: dropLinkedServerStatement(name), done: "done", refresh };
  app = createApp({ render: () => h(SqlServerServerObjectDropDialog, { ...props, open: open.value, "onUpdate:open": (value: boolean) => (open.value = value) }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.body.appendChild(document.createElement("div")));
  await vi.waitFor(() => expect(confirm()).toBeTruthy());
});

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
});

it("deletes only after the confirmation, together with the mappings, and refreshes the list", async () => {
  expect(mocks.executeQuery).not.toHaveBeenCalled();
  expect(document.querySelector("[role=dialog]")!.textContent).toContain(t("tree.linkedServer.dropMessage", { name: "S'V" }));
  confirm().click();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(mocks.executeQuery).toHaveBeenCalledExactlyOnceWith("c", "master", "EXEC master.dbo.sp_dropserver @server = N'S''V', @droplogins = N'droplogins';");
  expect(mocks.guard.mock.calls[0][0].scope).toBe("connection");
  expect(open.value).toBe(false);
});

it("stays open with the error when deleting fails", async () => {
  mocks.executeQuery.mockRejectedValue(new Error("still in use"));
  confirm().click();
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("still in use"));
  expect(open.value).toBe(true);
  expect(refresh).not.toHaveBeenCalled();
});

it("does nothing when the production confirmation is declined", async () => {
  mocks.guard.mockResolvedValue(undefined);
  confirm().click();
  await vi.waitFor(() => expect(confirm().disabled).toBe(false));
  expect(mocks.executeQuery).not.toHaveBeenCalled();
  expect([open.value, refresh.mock.calls.length]).toEqual([true, 0]);
});

// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const mocks = vi.hoisted(() => ({ executeQuery: vi.fn(), support: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), executeQuery: mocks.executeQuery, getSqlServerServerObjectSupport: mocks.support }));
vi.mock("@/lib/database/productionExecutionGuard", async (load) => ({ ...(await load<typeof import("@/lib/database/productionExecutionGuard")>()), executeWithProductionContextGuard: mocks.guard }));

import SqlServerLinkedServerDialog from "../SqlServerLinkedServerDialog.vue";

let app: App;
let root: HTMLElement;
const open = ref(true);
const refresh = vi.fn();
const createTab = vi.fn();

const element = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const action = (name: string) => element<HTMLButtonElement>(`[data-action="${name}"]`);
const field = (name: string) => element<HTMLInputElement>(`[data-field="${name}"]`);

async function type(name: string, value: string) {
  field(name).value = value;
  field(name).dispatchEvent(new Event("input"));
  await nextTick();
}

async function choose(value: string) {
  element<HTMLInputElement>(`input[type=radio][value="${value}"]`).click();
  await nextTick();
}

async function fillWithPassword() {
  await type("name", "SRV");
  await choose("specified");
  await type("remoteLogin", "u");
  await type("remotePassword", "s3cret");
}

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.executeQuery.mockResolvedValue({ columns: [], rows: [] });
  mocks.support.mockResolvedValue({ linked_servers: true, server_triggers: true });
  mocks.guard.mockImplementation((options) => options.execute());
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  connections.addEphemeralConnection({ id: "c", name: "Local", db_type: "sqlserver", host: "localhost", port: 1433, username: "", password: "" });
  vi.spyOn(connections, "loadSqlServerLinkedServers").mockImplementation(refresh);
  vi.spyOn(useQueryStore(), "createTab").mockImplementation(createTab);
  open.value = true;
  root = document.createElement("div");
  document.body.append(root);
  app = createApp({ render: () => h(SqlServerLinkedServerDialog, { connectionId: "c", open: open.value, "onUpdate:open": (value: boolean) => (open.value = value) }) })
    .use(pinia)
    .use(i18n);
  app.mount(root);
  await vi.waitFor(() => expect(field("name")).toBeTruthy());
});

afterEach(() => {
  app.unmount();
  root.remove();
});

describe("new linked server dialog", () => {
  it("creates the server, clears the password and refreshes only the linked servers", async () => {
    expect(action("submit").disabled).toBe(true);
    await fillWithPassword();
    action("submit").click();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith("c", { force: true }));
    const [connectionId, database, sql] = mocks.executeQuery.mock.calls[0];
    expect([connectionId, database]).toEqual(["c", "master"]);
    expect(sql).toContain("@rmtpassword = N's3cret'");
    expect(mocks.guard.mock.calls[0][0]).toMatchObject({ scope: "connection", reviewText: expect.not.stringContaining("s3cret") });
    expect(open.value).toBe(false);
    open.value = true;
    await vi.waitFor(() => expect(field("remotePassword")).toBeTruthy());
    expect(field("remotePassword").value).toBe("");
    expect(field("name").value).toBe("");
  });

  it("stays open with everything filled in when the confirmation is declined", async () => {
    mocks.guard.mockResolvedValue(undefined);
    await fillWithPassword();
    action("submit").click();
    await vi.waitFor(() => expect(action("submit").disabled).toBe(false));
    expect(open.value).toBe(true);
    expect(field("remotePassword").value).toBe("s3cret");
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("shows the server's error and keeps what was typed", async () => {
    mocks.executeQuery.mockRejectedValue(new Error("The server 'SRV' already exists. s3cret"));
    await fillWithPassword();
    action("submit").click();
    await vi.waitFor(() => expect(element("[role=alert]")?.textContent).toBe("The server 'SRV' already exists. ******"));
    expect(open.value).toBe(true);
    expect(field("name").value).toBe("SRV");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not report a failed refresh as a failed creation", async () => {
    refresh.mockRejectedValue(new Error("connection lost"));
    await type("name", "SRV");
    action("submit").click();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(open.value).toBe(false);
  });

  it("opens a masked script in a new tab without running it", async () => {
    await fillWithPassword();
    action("script").click();
    await nextTick();
    expect(createTab).toHaveBeenCalledOnce();
    const args = createTab.mock.calls[0];
    expect([args[0], args[1], args[7]]).toEqual(["c", "master", { forceNew: true }]);
    expect(args[5]).toContain("@rmtpassword = N'******';\nGO");
    expect(args[5]).not.toContain("s3cret");
    expect(mocks.executeQuery).not.toHaveBeenCalled();
    expect(open.value).toBe(false);
  });

  it("closes without running anything on cancel", async () => {
    await fillWithPassword();
    action("cancel").click();
    await nextTick();
    expect(open.value).toBe(false);
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it("suggests the installed providers for another data source", async () => {
    mocks.executeQuery.mockResolvedValue({
      columns: ["Provider Name", "Parse Name"],
      rows: [
        ["SQLNCLI11", "{2}"],
        ["MSOLEDBSQL", "{1}"],
      ],
    });
    expect(field("provider").disabled).toBe(true);
    await choose("other");
    await vi.waitFor(() => expect([...document.querySelectorAll("datalist option")].map((option) => option.getAttribute("value"))).toEqual(["MSOLEDBSQL", "SQLNCLI11"]));
    expect(field("provider").disabled).toBe(false);
  });

  it("accepts a typed provider when the list cannot be read", async () => {
    mocks.executeQuery.mockRejectedValueOnce(new Error("denied"));
    await choose("other");
    await type("name", "SRV");
    await type("provider", "MSDASQL");
    expect(element("[role=alert]")).toBeNull();
    expect(action("submit").disabled).toBe(false);
  });
});

it("refuses servers without linked servers, which simple mode cannot hide", async () => {
  open.value = false;
  await nextTick();
  mocks.support.mockResolvedValue({ linked_servers: false, server_triggers: false });
  open.value = true;
  await vi.waitFor(() => expect(element("[role=alert]")?.textContent).toBe(i18n.global.t("tree.linkedServer.unsupported")));
  await type("name", "SRV");
  expect(action("submit").disabled).toBe(true);
});

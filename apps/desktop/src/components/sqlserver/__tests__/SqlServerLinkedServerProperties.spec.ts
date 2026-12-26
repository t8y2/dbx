// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { SqlServerLinkedServerProperties } from "@/types/sqlServerServerObjects";

const mocks = vi.hoisted(() => ({ properties: vi.fn(), executeQuery: vi.fn(), test: vi.fn(), guard: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), getSqlServerLinkedServerProperties: mocks.properties, executeQuery: mocks.executeQuery, testSqlServerLinkedServer: mocks.test }));
vi.mock("@/lib/database/productionExecutionGuard", async (load) => ({ ...(await load<typeof import("@/lib/database/productionExecutionGuard")>()), executeWithProductionContextGuard: mocks.guard }));

import SqlServerLinkedServerPropertiesDialog from "../SqlServerLinkedServerPropertiesDialog.vue";

const t = i18n.global.t;
const open = ref(true);
const server = ref("SRV");
const createTab = vi.fn();
const changed = vi.fn();
let app: App;

const properties = (overrides: Partial<SqlServerLinkedServerProperties> = {}): SqlServerLinkedServerProperties => ({
  name: "SRV",
  product: "",
  provider: "MSOLEDBSQL",
  data_source: "db01",
  provider_string: "Encrypt=no;PWD=hunter2",
  can_view_provider_string: true,
  collation_compatible: false,
  data_access: true,
  rpc: false,
  rpc_out: true,
  use_remote_collation: true,
  connect_timeout: 0,
  query_timeout: 30,
  promote_rpc_transactions: true,
  lazy_schema_validation: false,
  logins: [
    { local_login: "app", uses_self_credential: false, remote_user: "remote_app" },
    { local_login: "DOM\\ann", uses_self_credential: true },
  ],
  default_login: { uses_self_credential: false, remote_user: "guest" },
  can_view_all_logins: true,
  can_alter_server: false,
  can_alter_logins: false,
  ...overrides,
});

const all = (selector: string) => [...document.querySelectorAll<HTMLTableRowElement>(selector)];
const property = (name: string) => document.querySelector(`[data-property="${name}"]`)?.textContent;
const otherLogins = () => document.querySelector<HTMLElement>("[data-other-logins]")?.dataset.otherLogins;
const script = () => document.querySelector<HTMLButtonElement>('[data-action="script"]')!;
const notice = (name: string) => document.querySelector(`[data-notice="${name}"]`);

async function show(value: SqlServerLinkedServerProperties | null) {
  mocks.properties.mockResolvedValue(value);
  server.value = "SRV";
  open.value = true;
  await vi.waitFor(() => expect(property("name") ?? document.querySelector("[role=alert]")).toBeTruthy());
}

const editable = (overrides: Partial<SqlServerLinkedServerProperties> = {}) => properties({ can_alter_server: true, can_alter_logins: true, ...overrides });
const action = (name: string) => document.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
const field = (name: string) => document.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!;
const alertText = () => document.querySelector("form ~ [role=alert]")?.textContent ?? "";
const cell = (row: number, column: number) => all("[data-mapping]")[row].cells[column].querySelector("input")!;

async function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await nextTick();
}

async function toggle(name: string) {
  field(name).click();
  await nextTick();
}

const failAt = (step: number, message: string) => mocks.executeQuery.mockRejectedValueOnce(new Error(`Token error: '[dbx:${step}:15247]${message}[/dbx]' on server HOST (code: 50000)`));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.executeQuery.mockResolvedValue({ columns: [], rows: [] });
  mocks.guard.mockImplementation((options) => options.execute());
  open.value = false;
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().addEphemeralConnection({ id: "c", name: "Local", db_type: "sqlserver", host: "localhost", port: 1433, username: "", password: "" });
  vi.spyOn(useQueryStore(), "createTab").mockImplementation(createTab);
  app = createApp({ render: () => h(SqlServerLinkedServerPropertiesDialog, { connectionId: "c", server: server.value, open: open.value, onChanged: changed, "onUpdate:open": (value: boolean) => (open.value = value) }) })
    .use(pinia)
    .use(i18n);
  app.mount(document.body.appendChild(document.createElement("div")));
});

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
});

it("shows every setting and lets none be changed without permission", async () => {
  await show(properties());
  expect(mocks.properties).toHaveBeenCalledExactlyOnceWith("c", "SRV");
  expect(["name", "provider", "dataSource", "queryTimeout", "rpc", "rpcOut"].map(property)).toEqual(["SRV", "MSOLEDBSQL", "db01", "30", t("oracleSecurity.no"), t("oracleSecurity.yes")]);
  expect(all("[data-mapping]").map((row) => [row.cells[0].textContent, !!row.querySelector("[role=img]"), row.cells[2].textContent])).toEqual([
    ["app", false, "remote_app"],
    ["DOM\\ann", true, "-"],
  ]);
  expect(otherLogins()).toBe("specified");
  expect(property("remoteLogin")).toBe("guest");
  expect(all("form input, form select, form textarea")).toEqual([]);
  expect(document.querySelector('[data-action="submit"]')).toBeNull();
  document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(mocks.executeQuery).not.toHaveBeenCalled();
});

it("never shows a password and says that it cannot be read", async () => {
  await show(properties());
  expect(property("remotePassword")).toBe(t("tree.linkedServer.passwordUnreadable"));
  const [mapped, impersonated] = all("[data-mapping]").map((row) => row.textContent);
  expect(mapped).toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(impersonated).not.toContain(t("tree.linkedServer.passwordUnreadable"));
  expect(property("providerString")).toBe("Encrypt=no;PWD=******");
});

it("scripts the whole server with masked passwords when nothing can be changed", async () => {
  await show(properties());
  script().click();
  await nextTick();
  const [connectionId, database, title, , , sql] = createTab.mock.calls[0];
  expect([connectionId, database, title]).toEqual(["c", "master", `${t("tree.linkedServer.propertiesTitle")} - SRV`]);
  expect(sql).toContain("@rmtuser = N'remote_app', @rmtpassword = N'******'");
  expect(sql).toContain("PWD=******");
  expect(sql).not.toContain("hunter2");
  expect(open.value).toBe(false);
});

it("tells no mappings apart from mappings that cannot be seen", async () => {
  await show(properties({ logins: [], default_login: null }));
  expect(notice("no-mappings")).toBeTruthy();
  expect(notice("mappings")).toBeNull();
  expect(otherLogins()).toBe("not_made");
  open.value = false;
  await nextTick();

  await show(properties({ logins: [], default_login: null, can_view_all_logins: false }));
  expect(notice("no-mappings")).toBeNull();
  expect(notice("mappings")).toBeTruthy();
  expect(notice("other-logins")).toBeTruthy();
  expect(otherLogins()).toBeUndefined();
  expect(script().disabled).toBe(true);
});

it("explains a provider string that needs a permission", async () => {
  await show(properties({ provider_string: null, can_view_provider_string: false }));
  expect(property("providerString")).toBe(t("tree.linkedServer.providerStringUnreadable"));
  expect(script().disabled).toBe(true);
});

it("shows only the error when the server is gone or reading fails", async () => {
  await show(null);
  expect(document.querySelector("[role=alert]")!.textContent).toBe(t("tree.linkedServer.notFound"));
  expect(all("[data-property]")).toEqual([]);
  expect(script().disabled).toBe(true);
  open.value = false;
  await nextTick();

  mocks.properties.mockRejectedValue(new Error("connection lost"));
  open.value = true;
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")?.textContent).toContain("connection lost"));
  expect(all("[data-property]")).toEqual([]);
});

it("ignores properties that arrive after another server was opened", async () => {
  let resolveFirst!: (value: SqlServerLinkedServerProperties) => void;
  mocks.properties.mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)));
  server.value = "OLD";
  open.value = true;
  await nextTick();
  open.value = false;
  await nextTick();
  await show(properties());
  resolveFirst(properties({ name: "OLD" }));
  await nextTick();
  expect(property("name")).toBe("SRV");
});

it("can be confirmed only while something is changed, and executes just that", async () => {
  await show(editable());
  expect([action("submit").disabled, script().disabled]).toEqual([true, true]);
  await toggle("rpc");
  expect(action("submit").disabled).toBe(false);
  await toggle("rpc");
  expect(action("submit").disabled).toBe(true);
  await toggle("rpc");
  action("submit").click();
  await vi.waitFor(() => expect(open.value).toBe(false));
  const [connectionId, database, sql] = mocks.executeQuery.mock.calls[0];
  expect([connectionId, database]).toEqual(["c", "master"]);
  expect(sql.match(/EXEC .*/g)).toEqual(["EXEC master.dbo.sp_serveroption @server = N'SRV', @optname = N'rpc', @optvalue = N'true';"]);
  expect(mocks.guard.mock.calls[0][0].scope).toBe("connection");
  expect(changed).toHaveBeenCalledOnce();
});

it("asks for the password again when a remote user is changed", async () => {
  await show(editable());
  expect(cell(0, 3).placeholder).toBe(t("tree.linkedServer.passwordKept"));
  await type(cell(0, 2), "other");
  expect(cell(0, 3).placeholder).toBe(t("tree.linkedServer.passwordAgain"));
  expect(action("submit").disabled).toBe(true);
  expect(document.querySelector("[data-hint]")!.textContent).toBe(t("tree.linkedServer.passwordRequired"));
  await type(cell(0, 3), "s3cret");
  action("submit").click();
  await vi.waitFor(() => expect(mocks.executeQuery).toHaveBeenCalledOnce());
  expect(mocks.executeQuery.mock.calls[0][2]).toContain("@locallogin = N'app', @rmtuser = N'other', @rmtpassword = N's3cret'");
  expect(mocks.guard.mock.calls[0][0].reviewText).not.toContain("s3cret");
});

it("scripts the changes alone, with masked passwords", async () => {
  await show(editable());
  await type(cell(0, 3), "s3cret");
  script().click();
  await nextTick();
  expect(createTab.mock.calls[0][5]).toBe("EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'False', @locallogin = N'app', @rmtuser = N'remote_app', @rmtpassword = N'******';\nGO\n");
  expect(mocks.executeQuery).not.toHaveBeenCalled();
});

it("keeps what was entered when the confirmation is declined", async () => {
  mocks.guard.mockResolvedValue(undefined);
  await show(editable());
  await type(cell(0, 3), "s3cret");
  action("submit").click();
  await vi.waitFor(() => expect(action("submit").disabled).toBe(false));
  expect([open.value, cell(0, 3).value, changed.mock.calls.length]).toEqual([true, "s3cret", 0]);
});

it("says what took effect before a failure and keeps the rest", async () => {
  await show(editable());
  await type(cell(0, 3), "s3cret");
  await toggle("rpc");
  await toggle("dataAccess");
  failAt(2, "No permission.");
  mocks.properties.mockResolvedValue(editable());
  action("submit").click();
  await vi.waitFor(() => expect(alertText()).not.toBe(""));
  expect(alertText().split("\n")).toEqual([
    t("tree.linkedServer.changeFailed", { item: t("tree.linkedServer.dataAccess"), error: "No permission. (15247)" }),
    t("tree.linkedServer.changesApplied", { items: t("tree.linkedServer.changeMapping", { login: "app" }) }),
    t("tree.linkedServer.changesSkipped", { items: t("tree.linkedServer.rpc") }),
    t("tree.linkedServer.reread"),
  ]);
  expect([open.value, cell(0, 3).value, field("rpc").checked, field("dataAccess").checked]).toEqual([true, "", true, false]);
  expect(changed).toHaveBeenCalledOnce();

  action("submit").click();
  await vi.waitFor(() => expect(open.value).toBe(false));
  expect(mocks.executeQuery.mock.calls[1][2].match(/@optname = N'[^']+'/g)).toEqual(["@optname = N'data access'", "@optname = N'rpc'"]);
  expect(mocks.executeQuery.mock.calls[1][2]).not.toContain("sp_addlinkedsrvlogin");
});

it("reads the settings before running anything again when it could not after a failure", async () => {
  await show(editable());
  await toggle("rpc");
  await toggle("dataAccess");
  mocks.executeQuery.mockRejectedValueOnce(new Error("connection lost"));
  mocks.properties.mockRejectedValueOnce(new Error("still down"));
  action("submit").click();
  await vi.waitFor(() => expect(alertText()).toContain("still down"));
  expect(alertText()).toContain(t("tree.linkedServer.outcomeUnknown"));

  mocks.properties.mockResolvedValue(editable({ data_access: false }));
  action("submit").click();
  await vi.waitFor(() => expect(alertText()).toBe(t("tree.linkedServer.rereadReview")));
  expect(mocks.executeQuery).toHaveBeenCalledOnce();
  action("submit").click();
  await vi.waitFor(() => expect(open.value).toBe(false));
  expect(mocks.executeQuery.mock.calls[1][2].match(/@optname = N'[^']+'/g)).toEqual(["@optname = N'rpc'"]);
});

it("leaves only the parts alone that may not be changed or were not read completely", async () => {
  await show(editable({ can_alter_logins: false }));
  expect(action("add-mapping")).toBeNull();
  expect(field("rpc")).toBeTruthy();
  open.value = false;
  await nextTick();

  await show(editable({ can_alter_server: false }));
  expect(action("add-mapping")).toBeTruthy();
  expect(field("rpc")).toBeNull();
  open.value = false;
  await nextTick();

  // Hidden login names look alike, which must not count as a change.
  const hidden = { local_login: null, uses_self_credential: false };
  await show(
    editable({
      can_view_all_logins: false,
      logins: [
        { ...hidden, remote_user: "a" },
        { ...hidden, remote_user: "b" },
      ],
    }),
  );
  expect(action("add-mapping")).toBeNull();
  expect(notice("mappings")).toBeTruthy();
  expect(all("[data-mapping]")).toHaveLength(2);
  expect(action("submit").disabled).toBe(true);
  await toggle("rpc");
  action("submit").click();
  await vi.waitFor(() => expect(mocks.executeQuery).toHaveBeenCalledOnce());
  expect(mocks.executeQuery.mock.calls[0][2]).not.toContain("srvlogin");
});

it("tests the connection without blocking the window", async () => {
  let finish!: (value: string) => void;
  mocks.test.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await show(editable());
  action("test").click();
  await nextTick();
  expect(mocks.test).toHaveBeenCalledExactlyOnceWith("c", "SRV");
  expect(action("test").disabled).toBe(true);
  await toggle("rpc");
  expect(action("submit").disabled).toBe(false);
  const result = () => document.querySelector("[data-test-result]")?.textContent;
  finish("connected");
  await vi.waitFor(() => expect(result()).toBe(t("tree.linkedServer.testSucceeded", { name: "SRV" })));

  mocks.test.mockRejectedValueOnce(new Error("Login timeout expired"));
  action("test").click();
  await vi.waitFor(() => expect(result()).toBe(t("tree.linkedServer.testFailed", { name: "SRV", error: "Login timeout expired" })));
  mocks.test.mockResolvedValueOnce("timed_out");
  action("test").click();
  await vi.waitFor(() => expect(result()).toBe(t("tree.linkedServer.testTimedOut", { name: "SRV" })));
});

it("shows and changes lazy schema validation", async () => {
  await show(properties({ lazy_schema_validation: true }));
  expect(property("lazySchemaValidation")).toBe(t("oracleSecurity.yes"));
  open.value = false;
  await nextTick();

  await show(editable({ lazy_schema_validation: true }));
  expect(field("lazySchemaValidation").checked).toBe(true);
  await toggle("lazySchemaValidation");
  action("submit").click();
  await vi.waitFor(() => expect(mocks.executeQuery).toHaveBeenCalledOnce());
  expect(mocks.executeQuery.mock.calls[0][2]).toContain("@optname = N'lazy schema validation', @optvalue = N'false'");
});

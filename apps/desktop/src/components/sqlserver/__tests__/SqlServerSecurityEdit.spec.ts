// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App, type Component } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "@/types/database";
import type { SqlServerSecurable, SqlServerSecurityDetail } from "@/types/sqlServerSecurity";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), listSqlServerSecurityItems: vi.fn(), getSqlServerSecurityDetail: vi.fn(), listSqlServerSecurityPermissions: vi.fn(), listSqlServerLoginMappings: vi.fn() }));
const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: execute }));
vi.mock("vue-i18n", async (original) => {
  const { ref: makeRef } = await import("vue");
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key);
  return { ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t, locale: makeRef("en") }) };
});
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const slot = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  const Dialog = (props: { open: boolean }, { slots }: { slots: { default?: () => unknown } }) => (props.open ? render("div", slots.default?.() as never) : null);
  Dialog.props = ["open"];
  return { Dialog, DialogContent: slot, DialogFooter: slot, DialogHeader: slot, DialogTitle: slot };
});
vi.mock("@/components/editor/DangerConfirmDialog.vue", async () => {
  const { h: render } = await import("vue");
  return {
    default: {
      props: ["open", "sql", "message", "confirmDisabled", "loading", "closeOnConfirm"],
      emits: ["update:open", "confirm"],
      render(this: any) {
        if (!this.open) return null;
        const confirm = () => {
          if (this.closeOnConfirm !== false) this.$emit("update:open", false);
          this.$emit("confirm");
        };
        return render("div", { "data-danger": "" }, [render("p", this.message), render("pre", this.sql), this.$slots.options?.(), render("button", { "data-confirm": "", disabled: !!this.confirmDisabled || !!this.loading, onClick: confirm })]);
      },
    },
  };
});
const input = vi.hoisted(() => async () => {
  const { h: render } = await import("vue");
  return {
    props: ["modelValue", "options", "clearable"],
    emits: ["update:modelValue"],
    render(this: any) {
      return render("input", { "data-options": this.options?.join(","), value: this.modelValue, onInput: (event: any) => this.$emit("update:modelValue", event.target.value) });
    },
  };
});
vi.mock("@/components/ui/PasswordInput.vue", async () => ({ default: await input() }));
vi.mock("@/components/ui/searchable-select", async () => ({ SearchableSelect: await input() }));

import SqlServerSecurityDropDialog from "../SqlServerSecurityDropDialog.vue";
import SqlServerSecurityPropertiesDialog from "../SqlServerSecurityPropertiesDialog.vue";

const PASSWORD = "S3cret'x";
let app: App | undefined;
let root: HTMLElement;
let majorVersion = 16;
const events = { script: vi.fn(), saved: vi.fn(), dropped: vi.fn() };

async function flush() {
  for (let index = 0; index < 25; index++) await Promise.resolve();
  await nextTick();
  for (let index = 0; index < 25; index++) await Promise.resolve();
  await nextTick();
}

async function open(component: Component, node: Partial<TreeNode>) {
  root = document.createElement("div");
  document.body.append(root);
  const dialog = ref();
  const target = { id: "n", type: "sqlserver-security-item", connectionId: "c", ...node } as TreeNode;
  app = createApp({ render: () => h(component, { ref: dialog, node: target, connection: { id: "c", name: "local" }, onScript: events.script, onSaved: events.saved, onDropped: events.dropped } as never) });
  app.mount(root);
  await dialog.value.show();
  await flush();
}

const element = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
const button = (action: string) => element<HTMLButtonElement>(`[data-action="${action}"]`);
async function type(selector: string, value: string) {
  const field = element<HTMLInputElement>(selector);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
}
async function click(selector: string) {
  element(selector).click();
  await flush();
}
/** The statements of the last execution. */
function executed(mask = false): string[] {
  return execute.mock.calls[execute.mock.calls.length - 1]![0].buildScript(mask).statements;
}

const LOGIN_DETAIL: SqlServerSecurityDetail = {
  kind: "logins",
  name: "app_login",
  properties: [
    { key: "type", value: "SQL_LOGIN" },
    { key: "disabled", value: false },
    { key: "connect_denied", value: false },
    { key: "default_database", value: "master" },
    { key: "default_language", value: "us_english" },
    { key: "password_policy", value: true },
    { key: "password_expiration", value: false },
  ],
  member_of: ["dbcreator"],
  editable: ["password", "default_database", "default_language", "disabled", "connect", "member_of", "mappings"],
  ddl: "CREATE LOGIN X;",
};
const USER_DETAIL: SqlServerSecurityDetail = {
  kind: "users",
  name: "alice",
  properties: [{ key: "default_schema", value: "dbo" }],
  member_of: [],
  owned_schemas: ["old"],
  editable: ["default_schema", "login", "member_of", "owned_schemas", "permissions"],
  ddl: "CREATE USER X;",
};
const ORDERS: SqlServerSecurable = {
  class: 1,
  id: 7,
  class_desc: "OBJECT_OR_COLUMN",
  schema: "sales",
  name: "orders",
  type_desc: "USER_TABLE",
  target: "OBJECT::[sales].[orders]",
  permissions: [
    { permission: "SELECT", grantor: "dbo", state: "grant" },
    { permission: "SELECT", column: "price", grantor: "dbo", state: "deny" },
  ],
};
const LOGIN = { label: "app_login", sqlServerSecurityKind: "logins" } as const;
const USER = { label: "alice", database: "app", sqlServerSecurityKind: "users" } as const;

beforeEach(() => {
  vi.resetAllMocks();
  majorVersion = 16;
  execute.mockResolvedValue(true);
  api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => {
    if (sql.includes("EngineEdition")) return { rows: [[3, majorVersion]] };
    if (sql.includes("fn_builtin_permissions")) return { rows: [["DELETE"], ["EXECUTE"], ["SELECT"]] };
    if (sql.includes("sys.all_columns")) return { rows: [["id"], ["price"]] };
    if (sql.includes("schema_name, securable_name")) return { rows: [[1, 9, "sales", "items", "USER_TABLE"]] };
    return { rows: [] };
  });
  api.listSqlServerSecurityItems.mockImplementation(async (_id: string, kind: string) => ({ items: [{ name: `${kind}_1`, type_desc: "SQL_LOGIN", disabled: false }], limited: false }));
  api.listSqlServerSecurityPermissions.mockResolvedValue({ items: [ORDERS], truncated: false, limited: false, ddl: "" });
  api.listSqlServerLoginMappings.mockResolvedValue({
    items: [
      { database: "shop", status: "mapped", user: "shop_user", default_schema: "dbo", roles: ["db_owner"], user_editable: true, roles_editable: true },
      { database: "crm", status: "unmapped", roles: [], user_editable: true, roles_editable: true },
      { database: "locked", status: "mapped", user: "dbo", roles: [], user_editable: false, roles_editable: false },
    ],
    limited: false,
  });
});
afterEach(() => {
  app?.unmount();
  root.remove();
});

describe("editing SQL Server security objects", () => {
  it("stays read-only for built-in objects and without permission", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue({ ...LOGIN_DETAIL, editable: [] });
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(button("submit")).toBeNull();
    expect(root.querySelector("input[type=checkbox], input[type=radio]")).toBeNull();
    expect(element('[data-property="default_database"]').textContent).toBe("master");
    expect(button("script").disabled).toBe(false);
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it("stays read-only when only the mappings could change but no database allows it", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue({ ...LOGIN_DETAIL, editable: ["mappings"] });
    api.listSqlServerLoginMappings.mockResolvedValue({ items: [{ database: "shop", status: "unmapped", roles: [] }], limited: false });
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(button("submit")).toBeNull();
  });

  it("enables OK only for real changes, runs just those and reads the object again", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(LOGIN_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(button("submit").disabled).toBe(true);
    await type('[data-field="default-database"]', "sales");
    expect(button("submit").disabled).toBe(false);
    await type('[data-field="default-database"]', "master");
    expect(button("submit").disabled).toBe(true);
    await click('[data-disabled="true"]');
    await click('[data-action="submit"]');
    expect(root.querySelector("[data-danger]")).toBeNull();
    expect(executed()).toEqual(["ALTER LOGIN [app_login] DISABLE;"]);
    expect(execute.mock.calls[0]![0]).toMatchObject({ database: "master", scope: "connection" });
    expect(events.saved).toHaveBeenCalledWith("app_login", ["c:__sqlserver_security:logins"]);
    expect(api.getSqlServerSecurityDetail).toHaveBeenCalledTimes(2);
    expect(button("submit").disabled).toBe(true);
  });

  it("sets the password of sa and enables it in one go, and leaves the rest read-only", async () => {
    const properties = LOGIN_DETAIL.properties.map((property) => (property.key === "disabled" ? { ...property, value: true } : property));
    api.getSqlServerSecurityDetail.mockResolvedValue({ ...LOGIN_DETAIL, name: "sa", properties, editable: ["password", "disabled"] });
    await open(SqlServerSecurityPropertiesDialog, { ...LOGIN, label: "sa" });
    expect(root.querySelector('[data-field="default-database"], [data-map="crm"], [data-list="memberOf"] input[type="checkbox"], [data-connect]')).toBeNull();
    await type("#sqlserver-security-new-password", PASSWORD);
    await type("#sqlserver-security-confirm-new", PASSWORD);
    await click('[data-disabled="false"]');
    await click('[data-action="submit"]');
    expect(executed(true)).toEqual(["ALTER LOGIN [sa] WITH PASSWORD = N'******';", "ALTER LOGIN [sa] ENABLE;"]);
  });

  it("needs matching passwords and never puts one into the script", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue({ ...LOGIN_DETAIL, current: true });
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(root.querySelector("[data-current-login]")).not.toBeNull();
    await type("#sqlserver-security-new-password", PASSWORD);
    expect(button("submit").disabled).toBe(true);
    await type("#sqlserver-security-confirm-new", PASSWORD);
    await click('[data-action="submit"]');
    expect(executed()[0]).toContain("PASSWORD = N'S3cret''x'");
    expect(execute.mock.calls[0]![0].secrets).toEqual([PASSWORD]);
    expect(executed(true).join()).not.toContain("S3cret");

    await type("#sqlserver-security-new-password", PASSWORD);
    await type("#sqlserver-security-confirm-new", PASSWORD);
    await click('[data-action="script"]');
    expect(events.script.mock.calls[0]![0]).toBe("ALTER LOGIN [app_login] WITH PASSWORD = N'******';\nGO\n");
  });

  it("explains the mappings of a sysadmin member and leaves them editable", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(LOGIN_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(root.querySelector("[data-sysadmin]")).toBeNull();
    app?.unmount();
    root.remove();
    api.getSqlServerSecurityDetail.mockResolvedValue({ ...LOGIN_DETAIL, member_of: ["sysadmin"] });
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(root.querySelector("[data-sysadmin]")).not.toBeNull();
    await click('[data-map="crm"]');
    expect(button("submit").disabled).toBe(false);
  });

  it("confirms before a user is dropped and does nothing when declined", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(LOGIN_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    expect(root.querySelector('[data-map="locked"]')).toBeNull();
    await click('[data-map="shop"]');
    await click('[data-map="crm"]');
    expect(element<HTMLInputElement>("#sqlserver-security-mapped-user").value).toBe("app_login");
    await type("#sqlserver-security-mapped-user", " ");
    expect(button("submit").disabled).toBe(true);
    await type("#sqlserver-security-mapped-user", "crm_user");
    await click('[data-action="submit"]');
    expect(execute).not.toHaveBeenCalled();
    expect(element("[data-danger]").textContent).toContain("DROP USER [shop_user]");
    execute.mockResolvedValueOnce(false);
    await click("[data-confirm]");
    expect(executed().join("\n")).toContain("CREATE USER [crm_user] FOR LOGIN [app_login]");
    expect(events.saved).not.toHaveBeenCalled();
    expect(button("submit").disabled).toBe(false);
  });

  it("does not submit when Enter is pressed in a search box", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(LOGIN_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    element('[data-field="filter"]').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("keeps the input and shows the error after a failure", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(USER_DETAIL);
    execute.mockRejectedValue(new Error("Cannot find the schema"));
    await open(SqlServerSecurityPropertiesDialog, USER);
    await type('[data-field="default-schema"]', "nope");
    await click('[data-action="submit"]');
    expect(element('[role="alert"]').textContent).toBe("Cannot find the schema");
    expect(element<HTMLInputElement>('[data-field="default-schema"]').value).toBe("nope");
    expect(button("submit").disabled).toBe(false);
    expect(events.saved).not.toHaveBeenCalled();
  });

  it("lists what took effect when an old server stops halfway, and offers only the rest", async () => {
    majorVersion = 10;
    api.getSqlServerSecurityDetail.mockResolvedValueOnce(LOGIN_DETAIL).mockResolvedValue({ ...LOGIN_DETAIL, properties: LOGIN_DETAIL.properties.map((property) => (property.key === "default_database" ? { ...property, value: "sales" } : property)) });
    await open(SqlServerSecurityPropertiesDialog, LOGIN);
    await type('[data-field="default-database"]', "sales");
    await click('[data-list="memberOf"] [data-name="server_roles_1"]');
    execute.mockRejectedValueOnce(new Error("DBX_STEP=2 not allowed"));
    await click('[data-action="submit"]');
    const message = element('[role="alert"]').textContent!;
    expect(message).toContain("not allowed");
    expect(message).toContain("ALTER LOGIN [app_login] WITH DEFAULT_DATABASE = [sales];");
    expect(message).not.toContain("sp_addsrvrolemember");
    await click('[data-action="submit"]');
    expect(executed(true)).toEqual(["EXEC sys.sp_addsrvrolemember N'app_login', N'server_roles_1';"]);
  });

  it("transfers schemas after a confirmation, but cannot give one away here", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(USER_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, USER);
    expect(element<HTMLInputElement>('[data-list="ownedSchemas"] [data-name="old"]').disabled).toBe(true);
    await click('[data-list="ownedSchemas"] [data-name="schemas_1"]');
    await click('[data-action="submit"]');
    expect(element("[data-danger]").textContent).toContain("sqlServerSecurity.edit.confirmOwnership");
    await click("[data-confirm]");
    expect(executed()).toEqual(["ALTER AUTHORIZATION ON SCHEMA::[schemas_1] TO [alice];"]);
    expect(events.saved).toHaveBeenCalledWith("alice", ["c:app:__sqlserver_security:schemas"]);
  });

  it("changes object and column permissions", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(USER_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, USER);
    const box = (permission: string, state: string, column?: string) => `[data-permission="${permission}"]${column ? `[data-column="${column}"]` : ":not([data-column])"} [data-state="${state}"] input`;
    expect(root.querySelector('[data-permission="EXECUTE"]')).toBeNull();
    await click(box("DELETE", "deny"));
    await click(box("DELETE", "grant"));
    expect(element<HTMLInputElement>(box("DELETE", "deny")).checked).toBe(false);
    await click('[data-permission="SELECT"] [data-action="columns"]');
    await click(box("SELECT", "deny", "id"));
    await click(box("SELECT", "withGrant"));
    await click('[data-action="submit"]');
    await click("[data-confirm]");
    expect(executed()).toEqual(["GRANT DELETE ON OBJECT::[sales].[orders] TO [alice];", "GRANT SELECT ON OBJECT::[sales].[orders] TO [alice] WITH GRANT OPTION AS [dbo];", "DENY SELECT ON OBJECT::[sales].[orders] ([price]) TO [alice];", "DENY SELECT ON OBJECT::[sales].[orders] ([id]) TO [alice];"]);
  });

  it("adds a securable with what is already set on it", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(USER_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, USER);
    await click('[data-action="add-securable"]');
    const items = { ...ORDERS, id: 9, name: "items", target: "OBJECT::[sales].[items]", permissions: [{ permission: "DELETE", grantor: "dbo", state: "deny" as const }] };
    api.listSqlServerSecurityPermissions.mockResolvedValueOnce({ items: [items], truncated: false, limited: false, ddl: "" });
    await click('[data-candidate="1:9"]');
    expect(api.listSqlServerSecurityPermissions).toHaveBeenLastCalledWith("c", "users", "alice", "app", "sales.items");
    await click('[data-permission="DELETE"] [data-state="deny"] input');
    await click('[data-action="submit"]');
    await click("[data-confirm]");
    expect(executed()).toEqual(["REVOKE DELETE ON OBJECT::[sales].[items] FROM [alice] AS [dbo];"]);
  });

  it("does not add a securable whose permissions cannot be read", async () => {
    api.getSqlServerSecurityDetail.mockResolvedValue(USER_DETAIL);
    await open(SqlServerSecurityPropertiesDialog, USER);
    await click('[data-action="add-securable"]');
    api.listSqlServerSecurityPermissions.mockRejectedValueOnce(new Error("busy"));
    await click('[data-candidate="1:9"]');
    expect(root.textContent).toContain("busy");
    expect(element('[data-table="securables"]').textContent).not.toContain("items");
  });
});

describe("dropping SQL Server security objects", () => {
  it("explains what blocks the drop and does not run it", async () => {
    api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => ({ rows: sql.includes("FROM sys.schemas") ? [["sales"]] : [] }));
    await open(SqlServerSecurityDropDialog, USER);
    expect(element('[data-reason="schemas"]').textContent).toContain("sales");
    expect(element<HTMLButtonElement>("[data-confirm]").disabled).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("drops after the confirmation", async () => {
    await open(SqlServerSecurityDropDialog, LOGIN);
    expect(element("[data-danger]").textContent).toContain("sqlServerSecurity.drop.loginUsers");
    expect(execute).not.toHaveBeenCalled();
    await click("[data-confirm]");
    expect(executed()).toEqual(["DROP LOGIN [app_login];"]);
    expect(execute.mock.calls[0]![0]).toMatchObject({ database: "master", scope: "connection" });
    expect(events.dropped).toHaveBeenCalledWith("app_login");
    expect(root.querySelector("[data-danger]")).toBeNull();
  });

  it("stays open with the server error and looks for the reason again", async () => {
    await open(SqlServerSecurityDropDialog, USER);
    api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => ({ rows: sql.includes("sys.sql_modules") ? [["dbo.report"]] : [] }));
    execute.mockRejectedValue(new Error("cannot be dropped"));
    await click("[data-confirm]");
    expect(element("[data-error]").textContent).toBe("cannot be dropped");
    expect(element('[data-reason="modules"]').textContent).toContain("dbo.report");
    expect(events.dropped).not.toHaveBeenCalled();
  });
});

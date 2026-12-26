// @vitest-environment happy-dom
import { createApp, h, nextTick, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), listSqlServerSecurityItems: vi.fn() }));
const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/sqlserver/executeSqlServerCreate", () => ({ executeSqlServerCreate: execute }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", async () => {
  const { h: render } = await import("vue");
  const slot = (_props: unknown, { slots }: { slots: { default?: () => unknown } }) => render("div", slots.default?.() as never);
  const Dialog = (props: { open: boolean }, { slots }: { slots: { default?: () => unknown } }) => (props.open ? render("div", slots.default?.() as never) : null);
  Dialog.props = ["open"];
  return { Dialog, DialogContent: slot, DialogFooter: slot, DialogHeader: slot, DialogTitle: slot };
});
vi.mock("@/components/ui/PasswordInput.vue", async () => {
  const { h: render } = await import("vue");
  return {
    default: {
      props: ["modelValue"],
      emits: ["update:modelValue"],
      render(this: any) {
        return render("input", { value: this.modelValue, onInput: (event: any) => this.$emit("update:modelValue", event.target.value) });
      },
    },
  };
});
vi.mock("@/components/ui/searchable-select", async () => {
  const { h: render } = await import("vue");
  return {
    SearchableSelect: {
      props: ["modelValue", "options", "allowCustom"],
      emits: ["update:modelValue"],
      render(this: any) {
        return render("input", { class: "select", "data-options": this.options.join(","), "data-custom": String(this.allowCustom), value: this.modelValue, onInput: (event: any) => this.$emit("update:modelValue", event.target.value) });
      },
    },
  };
});

import SqlServerSecurityCreateDialog from "../SqlServerSecurityCreateDialog.vue";
import type { SqlServerSecurityObject } from "@/lib/sqlserver/sqlServerSecurityCreate";

const PASSWORD = "S3cret'x";
let app: App | undefined;
let root: HTMLElement;
let dialog: { show(): Promise<void> };
const events = { created: vi.fn(), script: vi.fn() };

async function flush() {
  for (let index = 0; index < 5; index++) await Promise.resolve();
  await nextTick();
}

async function open(object: SqlServerSecurityObject, database?: string) {
  root = document.createElement("div");
  document.body.append(root);
  const instance = ref();
  app = createApp({ render: () => h(SqlServerSecurityCreateDialog, { ref: instance, connection: { id: "c", name: "local" } as never, object, database, onCreated: events.created, onScript: events.script }) });
  app.mount(root);
  dialog = instance.value;
  await dialog.show();
  await flush();
}

const element = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
async function type(selector: string, value: string) {
  const input = element<HTMLInputElement>(selector);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}
async function click(selector: string) {
  element(selector).click();
  await flush();
}
async function fillLogin() {
  await type("#sqlserver-security-name", "app_login");
  await type("#sqlserver-security-password", PASSWORD);
  await type("#sqlserver-security-confirm", PASSWORD);
}

describe("SqlServerSecurityCreateDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => ({ rows: sql.includes("EngineEdition") ? [[3, 16]] : sql.includes("sys.databases WHERE state") ? [["master"], ["app"]] : [] }));
    api.listSqlServerSecurityItems.mockImplementation(async (_id: string, kind: string) => ({ items: [{ name: `${kind}_1`, type_desc: "SQL_LOGIN", disabled: false }], limited: false }));
  });
  afterEach(() => {
    app?.unmount();
    root.remove();
  });

  it("creates at server level, reports the name and clears the passwords", async () => {
    execute.mockResolvedValue(true);
    await open("login");
    expect(element<HTMLButtonElement>('[data-action="submit"]').disabled).toBe(true);
    await fillLogin();
    await click('[data-action="submit"]');

    const request = execute.mock.calls[0][0];
    expect([request.database, request.scope, request.secrets]).toEqual(["master", "connection", [PASSWORD]]);
    expect(events.created).toHaveBeenCalledWith("app_login");
    expect(element("form")).toBeNull();
    // The builder reads the live form, so it shows whether the password is gone.
    expect(request.buildScript(false).statements[0]).toContain("PASSWORD = N''");
  });

  it("keeps the input and shows the server message when creation fails", async () => {
    execute.mockRejectedValue(new Error("Password validation failed."));
    await open("login");
    await fillLogin();
    await click('[data-action="submit"]');
    expect(element('[role="alert"]').textContent).toBe("Password validation failed.");
    expect(element<HTMLInputElement>("#sqlserver-security-name").value).toBe("app_login");
    expect(element<HTMLInputElement>("#sqlserver-security-password").value).toBe(PASSWORD);
    expect(element<HTMLButtonElement>('[data-action="submit"]').disabled).toBe(false);
    expect(events.created).not.toHaveBeenCalled();
  });

  describe("before SQL Server 2012", () => {
    async function failAtRole() {
      api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => ({ rows: sql.includes("EngineEdition") ? [[3, 10]] : [] }));
      await open("login");
      await fillLogin();
      await click('input[data-name="server_roles_1"]');
      execute.mockRejectedValueOnce(new Error("DBX_STEP=2 Not allowed (15247)"));
      await click('[data-action="submit"]');
    }

    it("lists what took effect and runs only the rest again", async () => {
      await failAtRole();
      const message = element('[role="alert"]').textContent!;
      expect(message).toContain("Not allowed (15247)");
      expect(message).not.toContain("DBX_STEP");
      expect(message).toContain("CREATE LOGIN [app_login] WITH PASSWORD = N'******'");
      expect(message).not.toContain("S3cret");
      expect(message).not.toContain("sp_addsrvrolemember");
      expect(events.created.mock.calls).toEqual([[""]]);

      execute.mockResolvedValue(true);
      let retried: string[] = [];
      let sent = "";
      execute.mockImplementationOnce(async (request: any) => {
        retried = request.buildScript(true).statements;
        sent = request.buildScript(false).statements.join();
        return true;
      });
      await click('[data-action="submit"]');
      expect(retried).toEqual(["EXEC sys.sp_addsrvrolemember N'app_login', N'server_roles_1';"]);
      expect(sent).not.toContain("CREATE LOGIN");
      expect(events.created).toHaveBeenLastCalledWith("app_login");
      expect(element("form")).toBeNull();
    });

    it("does not run while something that took effect is changed", async () => {
      api.executeQuery.mockImplementation(async (_id: string, _database: string, sql: string) => ({ rows: sql.includes("EngineEdition") ? [[3, 10]] : [] }));
      api.listSqlServerSecurityItems.mockImplementation(async (_id: string, kind: string) => ({ items: ["a", "b"].map((name) => ({ name: `${kind}_${name}`, type_desc: "SQL_LOGIN", disabled: false })), limited: false }));
      await open("login");
      await fillLogin();
      await click('input[data-name="server_roles_a"]');
      await click('input[data-name="server_roles_b"]');
      execute.mockRejectedValueOnce(new Error("DBX_STEP=3 Not allowed"));
      await click('[data-action="submit"]');
      const submit = () => element<HTMLButtonElement>('[data-action="submit"]').disabled;
      const locked = () => element("[data-hint]")?.textContent === "sqlServerSecurity.create.appliedLocked";
      expect([submit(), locked()]).toEqual([false, false]);

      // The password is part of CREATE LOGIN.
      await type("#sqlserver-security-password", "other");
      await type("#sqlserver-security-confirm", "other");
      expect([submit(), locked()]).toEqual([true, true]);
      await type("#sqlserver-security-password", PASSWORD);
      await type("#sqlserver-security-confirm", PASSWORD);
      expect([submit(), locked()]).toEqual([false, false]);

      // A role that was already added is not silently kept.
      await click('input[data-name="server_roles_a"]');
      expect([submit(), locked()]).toEqual([true, true]);
      await click('input[data-name="server_roles_a"]');
      // What failed can still be taken out.
      await click('input[data-name="server_roles_b"]');
      expect([submit(), locked()]).toEqual([false, false]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("is done when the failed statement is taken out", async () => {
      await failAtRole();
      await click('input[data-name="server_roles_1"]');
      await click('[data-action="submit"]');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(events.created).toHaveBeenLastCalledWith("app_login");
      expect(element("form")).toBeNull();
    });

    it("runs everything again after the dialog was closed", async () => {
      await failAtRole();
      await click('[data-action="cancel"]');
      await dialog.show();
      await flush();
      await fillLogin();
      execute.mockResolvedValue(false);
      await click('[data-action="submit"]');
      expect(execute.mock.calls[1][0].buildScript(true).statements[0]).toContain("CREATE LOGIN [app_login]");
    });
  });

  it("stays open when the confirmation is declined", async () => {
    execute.mockResolvedValue(false);
    await open("schema", "app");
    await type("#sqlserver-security-name", "sales");
    await click('[data-action="submit"]');
    expect(execute.mock.calls[0][0]).toMatchObject({ database: "app", scope: "database", secrets: [] });
    expect(element("form")).not.toBeNull();
    expect(events.created).not.toHaveBeenCalled();
  });

  it("opens a masked script instead of running it", async () => {
    await open("application_role", "app");
    await type("#sqlserver-security-name", "app_role");
    await type("#sqlserver-security-password", PASSWORD);
    await type("#sqlserver-security-confirm", PASSWORD);
    await click('[data-action="script"]');
    const [sql, database] = events.script.mock.calls[0];
    expect(sql).toContain("CREATE APPLICATION ROLE [app_role] WITH PASSWORD = N'******'");
    expect(sql).not.toContain("S3cret");
    expect(database).toBe("app");
    expect(execute).not.toHaveBeenCalled();
    expect(element("form")).toBeNull();
  });

  it("clears passwords on cancel", async () => {
    await open("login");
    await fillLogin();
    await click('[data-action="cancel"]');
    expect(element("form")).toBeNull();
    await dialog.show();
    await flush();
    expect(element<HTMLInputElement>("#sqlserver-security-password").value).toBe("");
  });

  it("stays usable when no candidate can be read", async () => {
    api.executeQuery.mockRejectedValue(new Error("denied"));
    api.listSqlServerSecurityItems.mockRejectedValue(new Error("denied"));
    await open("user", "app");
    expect(element('[role="status"]').textContent).toBe("sqlServerSecurity.create.incomplete");
    expect(element(".select").dataset.custom).toBe("true");
    await type("#sqlserver-security-name", "bob");
    await type(".select", "typed_login");
    await type('[aria-label="sqlServerSecurity.create.filter"]', "typed_schema");
    await click('[data-action="add-name"]');
    execute.mockResolvedValue(true);
    await click('[data-action="submit"]');
    expect(execute.mock.calls[0][0].buildScript(true).statements).toEqual(["CREATE USER [bob] FOR LOGIN [typed_login];", "ALTER AUTHORIZATION ON SCHEMA::[typed_schema] TO [bob];"]);
  });

  it("maps a login to a database with its own user and roles", async () => {
    await open("login");
    await fillLogin();
    await click('input[data-name="app"]');
    expect(element<HTMLInputElement>("#sqlserver-security-mapped-user").value).toBe("app_login");
    await click('input[data-name="database_roles_1"]');
    execute.mockResolvedValue(false);
    await click('[data-action="submit"]');
    expect(execute.mock.calls[0][0].buildScript(true).statements.slice(1)).toEqual(["EXEC [app].sys.sp_executesql N'CREATE USER [app_login] FOR LOGIN [app_login];';", "EXEC [app].sys.sp_executesql N'ALTER ROLE [database_roles_1] ADD MEMBER [app_login];';"]);
  });

  it("unchecks dependent password rules", async () => {
    await open("login");
    await click('[data-field="policy"]');
    expect(element<HTMLInputElement>('[data-field="expiration"]').checked).toBe(false);
    expect(element<HTMLInputElement>('[data-field="must-change"]').checked).toBe(false);
    expect(element<HTMLInputElement>('[data-field="must-change"]').disabled).toBe(true);
  });

  it("blocks server objects on Azure SQL Database", async () => {
    api.executeQuery.mockResolvedValue({ rows: [[5, 12]] });
    await open("server_role");
    await type("#sqlserver-security-name", "r");
    expect(element('[role="status"]').textContent).toBe("sqlServerSecurity.notices.unsupported");
    expect(element<HTMLButtonElement>('[data-action="submit"]').disabled).toBe(true);
  });
});

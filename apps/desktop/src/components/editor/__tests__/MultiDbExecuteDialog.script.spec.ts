// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import type { MultiDbExecutionAdapter } from "@/composables/useMultiDbExecution";
import MultiDbExecuteDialog from "../MultiDbExecuteDialog.vue";

const sql = "-- @dbx connection=first\nUPDATE t SET x=1;\n-- @dbx connection=second\nUSE tenant;\nUPDATE t SET x=2;";
function mountScript(executeTarget: MultiDbExecutionAdapter["executeTarget"], databaseType: "mysql" | "postgres" = "mysql") {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const database = databaseType === "postgres" ? "app" : "";
  store.connections = ["first", "second"].map((id) => ({ id, name: id, db_type: databaseType, database, default_schema: id === "second" ? "reporting" : undefined }) as ConnectionConfig);
  if (databaseType === "postgres") vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(MultiDbExecuteDialog, { open: true, sql, launchId: 1, sourceTabId: "tab", databaseType, syntaxDialect: databaseType, initialTargets: [{ connectionId: "first", database }], executeTarget }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(host);
  const execute = () => document.querySelector<HTMLButtonElement>("[data-execute-script]")!;
  return {
    store,
    execute,
    dispose: () => {
      app.unmount();
      host.remove();
    },
  };
}

it.each([false, true])("previews separate SQL and requires explicit execution, continue=%s", async (keepGoing) => {
  const run = vi.fn<MultiDbExecutionAdapter["executeTarget"]>().mockResolvedValueOnce({ status: "failed", errorMessage: "first rejected" }).mockResolvedValue({ status: "success", affectedRows: 17 });
  const { execute, dispose } = mountScript(run);
  try {
    await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
    expect([...document.querySelectorAll("[data-connection-script] pre")].map((e) => e.textContent)).toEqual(["UPDATE t SET x=1;", "USE tenant;\nUPDATE t SET x=2;"]);
    expect(run).not.toHaveBeenCalled();
    if (keepGoing) document.querySelector<HTMLInputElement>('[data-connection-script] input[type="checkbox"]')!.click();
    execute().click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("first rejected"));
    expect(run).toHaveBeenCalledTimes(keepGoing ? 2 : 1);
    const first = run.mock.calls[0]![0];
    expect(first.sql).toBe("UPDATE t SET x=1;");
    expect(first.target.connectionId).toBe("first");
    if (keepGoing) {
      const second = run.mock.calls[1]![0];
      expect(second.sql).toBe("USE tenant;\nUPDATE t SET x=2;");
      expect(second.target.connectionId).toBe("second");
      expect(second.scopeId).not.toBe(first.scopeId);
      expect(second.context.sql).toBe(second.sql);
      expect(second.context.targets).toEqual([second.target]);
      expect(second.context.sourceOffset).toBe(sql.indexOf("USE tenant"));
      expect(document.body.textContent).toContain("17");
    } else expect(document.body.textContent).toContain("multiDbExecute.notExecuted");
  } finally {
    dispose();
  }
});

it("does not silently rebind a removed target to a different connection with the same name", async () => {
  const run = vi.fn();
  const { store, execute, dispose } = mountScript(run);
  try {
    await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
    store.connections[1]!.id = "replaced";
    await nextTick();
    expect(execute().disabled).toBe(true);
    execute().click();
    expect(run).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("previews and validates the destination default schema before allowing execution", async () => {
  vi.spyOn(api, "listDatabases").mockResolvedValue([{ name: "app" }]);
  const schemas = vi.spyOn(api, "listSchemas").mockResolvedValue(["public"]);
  const run = vi.fn();
  const { execute, dispose } = mountScript(run, "postgres");
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("multiDbExecute.targetSchemaMissing"));
    expect(schemas).toHaveBeenCalledWith("second", "app");
    expect(document.body.textContent).toContain("second / app / reporting");
    expect(execute().disabled).toBe(true);
    execute().click();
    expect(run).not.toHaveBeenCalled();
  } finally {
    dispose();
    vi.restoreAllMocks();
  }
});

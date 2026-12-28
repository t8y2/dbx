// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, defineAsyncComponent, h, nextTick, reactive, ref, toRef } from "vue";
import { useMountedOnce } from "@/composables/useMountedOnce";
import { useExportTracker } from "@/composables/useExportTracker";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import type { MultiDbExecutionAdapter } from "@/composables/useMultiDbExecution";
import MultiDbExecuteDialog from "../MultiDbExecuteDialog.vue";

const sql = "-- @dbx connection=first\nUPDATE t SET x=1;\n-- @dbx connection=second\nUSE tenant;\nUPDATE t SET x=2;";
function mountScript(executeTarget: MultiDbExecutionAdapter["executeTarget"], databaseType: "mysql" | "postgres" = "mysql", script = sql) {
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  const database = databaseType === "postgres" ? "app" : "";
  store.connections = ["first", "second"].map((id) => ({ id, name: id, db_type: databaseType, database, schema_visibility: { migrate_legacy: false, databases: {} }, default_schema: id === "second" ? "reporting" : undefined }) as ConnectionConfig);
  if (databaseType === "postgres") vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const launch = reactive({ open: false, sql: script, launchId: 1, sourceTabId: "tab", databaseType, initialTargets: [{ connectionId: "first", database }] });
  const open = toRef(launch, "open");
  const sourceValid = ref(true);
  const dialog = ref<InstanceType<typeof MultiDbExecuteDialog>>();
  const LazyDialog = defineAsyncComponent(async () => MultiDbExecuteDialog);
  const app = createApp({
    setup() {
      const mounted = useMountedOnce(() => open.value);
      return () =>
        mounted.value
          ? h(LazyDialog, {
              ...launch,
              ref: dialog,
              "onUpdate:open": (value: boolean) => (open.value = value),
              syntaxDialect: launch.databaseType,
              scriptSourceValid: () => sourceValid.value,
              executeTarget,
            })
          : null;
    },
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  app.mount(host);
  open.value = true;
  const execute = () => document.querySelector<HTMLButtonElement>("[data-execute-script]")!;
  return {
    store,
    launch,
    execute,
    open,
    sourceValid,
    requestAnotherLaunch() {
      if (dialog.value?.reopenIfRunning()) return;
      Object.assign(launch, { open: true, sql: "-- @dbx connection=first\nSELECT 3;", launchId: 2, sourceTabId: "other" });
    },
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
  const schemas = vi.spyOn(api, "listSchemaInfos").mockResolvedValue([{ name: "public" }]);
  const run = vi.fn();
  const { execute, dispose } = mountScript(run, "postgres");
  try {
    await vi.waitFor(() => expect(document.body.textContent).toContain("multiDbExecute.targetSchemaMissing"));
    expect(schemas).toHaveBeenCalledWith("second", "app", true);
    expect(document.body.textContent).toContain("second / app / reporting");
    expect(execute().disabled).toBe(true);
    execute().click();
    expect(run).not.toHaveBeenCalled();
  } finally {
    dispose();
    vi.restoreAllMocks();
  }
});

it.each([false, true])("revalidates the minimized script against live connections, not the next launch (removed=%s)", async (removed) => {
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const run = vi
    .fn<MultiDbExecutionAdapter["executeTarget"]>()
    .mockImplementationOnce(async () => {
      await pending;
      return { status: "success" as const };
    })
    .mockResolvedValue({ status: "success", affectedRows: 23 });
  const { launch, store, execute, dispose } = mountScript(run);
  try {
    await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
    execute().click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    launch.open = false;
    await nextTick();
    Object.assign(launch, { open: true, sql: "SELECT 1", launchId: 2, sourceTabId: "other", databaseType: "postgres", initialTargets: [{ connectionId: "other", database: "app" }] });
    if (removed) store.connections.pop();
    await nextTick();
    complete();
    if (removed) {
      await vi.waitFor(() => expect(document.body.textContent).toContain("multiDbExecute.scriptConnection"));
      expect(run).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1]![0]).toMatchObject({ sourceTabId: "tab", target: { connectionId: "second" }, sql: "USE tenant;\nUPDATE t SET x=2;" });
    }
  } finally {
    complete();
    dispose();
  }
});

it("identifies each pending transaction by section and SQL when the same destination repeats", async () => {
  const finish = [vi.fn().mockResolvedValue(undefined), vi.fn().mockResolvedValue(undefined)];
  const run = vi
    .fn<MultiDbExecutionAdapter["executeTarget"]>()
    .mockResolvedValueOnce({ status: "pending_commit", transaction: { canCommit: true, finish: finish[0]! } })
    .mockResolvedValueOnce({ status: "pending_commit", transaction: { canCommit: true, finish: finish[1]! } });
  const { execute, dispose } = mountScript(run, "mysql", sql.replace("connection=second", "connection=first"));
  try {
    await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
    execute().click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    const sections = document.querySelectorAll("[data-executed-section]");
    expect([...sections].map((row) => row.querySelector("pre")?.textContent)).toEqual(["UPDATE t SET x=1;", "USE tenant;\nUPDATE t SET x=2;"]);
    expect(sections[1]!.textContent).toContain("2. first");
    sections[1]!.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(finish[1]).toHaveBeenCalledWith("commit"));
    expect(finish[0]).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it.each([false, true])("restores the minimized script without rebinding its remaining sections (source changed: %s)", async (changed) => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const run = vi
    .fn<MultiDbExecutionAdapter["executeTarget"]>()
    .mockImplementationOnce(async () => {
      await pending;
      return { status: "success" };
    })
    .mockResolvedValue({ status: "success" });
  const { execute, open, sourceValid, requestAnotherLaunch, dispose } = mountScript(run);
  const { tasks } = useExportTracker();
  const currentTask = () => tasks.value.find((task) => task.exportId === run.mock.calls[0]?.[0].context.batchId);
  try {
    await vi.waitFor(() => expect(execute()?.disabled).toBe(false));
    execute().click();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    const minimize = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("exportProgress.minimize"))!.click();
    minimize();
    await nextTick();
    expect(open.value).toBe(false);
    currentTask()!.onOpen!();
    await nextTick();
    expect(open.value).toBe(true);
    minimize();
    await nextTick();
    requestAnotherLaunch();
    await nextTick();
    expect(open.value).toBe(true);
    sourceValid.value = !changed;
    finish();
    await vi.waitFor(() => expect(currentTask()?.status).toBe(changed ? "Error" : "Done"));
    expect(run).toHaveBeenCalledTimes(changed ? 1 : 2);
    if (!changed) {
      expect(run.mock.calls[1]![0]).toMatchObject({ sourceTabId: "tab", target: { connectionId: "second" }, sql: "USE tenant;\nUPDATE t SET x=2;" });
      requestAnotherLaunch();
      await vi.waitFor(() => expect(document.querySelector("[data-connection-script] pre")?.textContent).toBe("SELECT 3;"));
      expect(currentTask()!.onOpen).toBeUndefined();
    }
  } finally {
    finish();
    dispose();
  }
  expect(currentTask()!.onOpen).toBeUndefined();
});

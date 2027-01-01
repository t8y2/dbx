// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import MultiDbExecuteDialog from "../MultiDbExecuteDialog.vue";

const secondType = ref("jdbc");
vi.mock("@/lib/backend/tauriRuntime", async (load) => ({ ...(await load<typeof import("@/lib/backend/tauriRuntime")>()), isTauriRuntime: () => true }));
vi.mock("@/composables/useMultiDbTargetSelection", () => ({
  useMultiDbTargetSelection: () => ({
    compatibleConnections: ref([]),
    connection: (id: string) => ({ id, db_type: id === "first" ? "jdbc" : secondType.value, name: id }),
    loadConnection: async () => {},
    validateTargets: async (targets: MultiDbExecutionTarget[]) => targets.map((target) => ({ target, state: "valid" })),
  }),
}));

it("keeps a manual Redshift JDBC batch from silently switching to auto-commit when targets change", async () => {
  const initialTargets = [
    { connectionId: "first", database: "demo" },
    { connectionId: "second", database: "other" },
  ];
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(MultiDbExecuteDialog, { open: true, sql: "select 1", launchId: 1, sourceTabId: "tab", databaseType: "redshift", initialTargets, initialManualTransaction: true, executeTarget: vi.fn() }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  try {
    app.mount(host);
    await vi.waitFor(() => expect(document.body.textContent).toContain("multiDbExecute.manualTransaction"));
    const execute = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === "multiDbExecute.execute")!;
    expect(execute.disabled).toBe(false);
    expect(document.body.textContent).toContain("multiDbExecute.manualWarning");
    expect(document.querySelector<HTMLInputElement>('[data-test="multi-db-mixed"]')?.disabled).toBe(true);
    secondType.value = "redshift";
    await nextTick();
    expect(document.body.textContent).toContain("multiDbExecute.manualUnsupported");
    expect(execute.disabled).toBe(true);
    document.querySelectorAll<HTMLButtonElement>('button[title="multiDbExecute.removeTarget"]')[1]!.click();
    await vi.waitFor(() => expect(execute.disabled).toBe(false));
    expect(document.body.textContent).toContain("multiDbExecute.manualWarning");

    const clear = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === "multiDbExecute.clearTargets")!;
    clear.click();
    await nextTick();
    expect(document.body.textContent).not.toContain("multiDbExecute.manualUnsupported");
    const manual = Array.from(document.querySelectorAll("label")).find((label) => label.textContent?.trim() === "multiDbExecute.manualTransaction");
    expect(manual?.querySelector("input")?.checked).toBe(true);
    expect(execute.disabled).toBe(true);
  } finally {
    app.unmount();
    host.remove();
  }
});

it("allows explicit mixed mode from the group manager and keeps the selection in sync", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(MultiDbExecuteDialog, { open: true, sql: "select 1", launchId: 1, sourceTabId: "tab", databaseType: "clickhouse", initialTargets: [], executeTarget: vi.fn() }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  try {
    app.mount(host);
    const button = (key: string) => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === key);
    await vi.waitFor(() => expect(button("multiDbExecute.manageGroups")).toBeDefined());
    button("multiDbExecute.manageGroups")!.click();
    await nextTick();
    const toggle = document.querySelector<HTMLInputElement>('[data-test="multi-db-manage-mixed"]')!;
    expect(toggle.checked).toBe(false);
    toggle.click();
    await nextTick();
    expect(toggle.checked).toBe(true);
    button("common.close")!.click();
    await nextTick();
    expect(document.querySelector<HTMLInputElement>('[data-test="multi-db-mixed"]')?.checked).toBe(true);
  } finally {
    app.unmount();
    host.remove();
  }
});

// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, reactive } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as api from "@/lib/backend/api";
import { useToast } from "@/composables/useToast";
import ObjectBrowser from "../ObjectBrowser.vue";
import ObjectSourceDialog from "../ObjectSourceDialog.vue";

const definition = "ALTER PROCEDURE [reports].[orders] AS SELECT 1 AS amount";
const edited = definition.replace("SELECT 1", "SELECT 2");

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listSchemas: vi.fn(async () => ["reports"]),
  listObjects: vi.fn(async () => [{ schema: "reports", name: "orders", object_type: "PROCEDURE", valid: true }]),
  getObjectSource: vi.fn(async () => ({ source: definition, editable: true })),
  buildEditableObjectSource: vi.fn(async ({ source }) => source),
  buildExecutableObjectSourceStatements: vi.fn(async ({ source }) => [source]),
  executeQuery: vi.fn(async () => ({ rows: [], columns: [] })),
  executeScript: vi.fn(async () => ({})),
  checkConnectionHealth: vi.fn(),
}));
vi.mock("@/components/editor/QueryEditor.vue", () => ({
  default: {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template: '<textarea data-draft :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}));

async function mountProcedure(browser = false) {
  vi.clearAllMocks();
  const props = reactive({ open: true, connectionId: "c", database: "shop", schema: "reports", name: "orders", objectType: "PROCEDURE" as const, databaseType: "sqlserver" as const, dialect: "sqlserver" as const, initialEditing: true });
  const pinia = createPinia();
  const store = useConnectionStore(pinia);
  store.connections = [{ id: "c", name: "local", db_type: "sqlserver", database: "shop", host: "", port: 1433, username: "", password: "" }];
  store.connectedIds.add("c");
  const app = createApp({
    render: () => h(TooltipProvider, {}, () => (browser ? h(ObjectBrowser, { connection: store.connections[0]!, database: props.database, schema: props.schema, initialObjectFilter: "procedures" }) : h(ObjectSourceDialog, props))),
  })
    .use(pinia)
    .use(i18n);
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  if (browser) {
    const row = () =>
      Array.from(root.querySelectorAll("span,td,div"))
        .reverse()
        .find((el) => el.textContent.trim() === "orders");
    await vi.waitFor(() => expect(row()).toBeDefined());
    row()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    row()!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  }
  const draft = () => document.querySelector<HTMLTextAreaElement>("[data-draft]")!;
  await vi.waitFor(() => expect(draft()?.value).toBe(definition));
  function edit(sql: string) {
    draft().value = sql;
    draft().dispatchEvent(new Event("input", { bubbles: true }));
  }
  edit(edited);
  await nextTick();
  const save = browser ? Array.from(root.querySelectorAll("button")).find((button) => button.textContent.trim() === i18n.global.t("objects.saveSource")) : document.querySelector<HTMLButtonElement>('[data-test="object-source-save-db"]');
  save!.click();
  await vi.waitFor(() => expect(document.querySelector('[data-test="object-source-save-confirm-dialog"]')?.textContent).toContain("reports.orders"));
  expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeScript).not.toHaveBeenCalled();
  return { props, draft, edit, store };
}

it.each([false, true])("cancels a procedure save without losing the draft (browser %s)", async (browser) => {
  const { draft } = await mountProcedure(browser);
  document.querySelector<HTMLButtonElement>('[data-test="object-source-save-cancel"]')!.click();
  await nextTick();
  expect(draft().value).toBe(edited);
  expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
  expect(api.executeQuery).not.toHaveBeenCalled();
});

it.each([false, true])("executes only the reviewed version once in the selected schema (browser %s)", async (browser) => {
  await mountProcedure(browser);
  document.querySelector<HTMLButtonElement>('[data-test="object-source-save-confirm"]')!.click();
  await vi.waitFor(() => expect(api.executeQuery).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.executeQuery).mock.calls[0].slice(0, 4)).toEqual(["c", "shop", edited, "reports"]);
});

it.each([false, true])("warns instead of writing a stale draft (browser %s)", async (browser) => {
  const { edit } = await mountProcedure(browser);
  const { message, visible, dismissToast } = useToast();
  dismissToast();
  edit(edited + " -- extra");
  await nextTick();
  document.querySelector<HTMLButtonElement>('[data-test="object-source-save-confirm"]')!.click();
  await vi.waitFor(() => expect(visible.value).toBe(true));
  expect(message.value).toBe(i18n.global.t("objects.sourceIdentityChanged"));
  expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeScript).not.toHaveBeenCalled();
});

it.each(["target", "connection"])("invalidates the preview when the %s changes", async (change) => {
  const { props, store } = await mountProcedure();
  const confirm = document.querySelector<HTMLButtonElement>('[data-test="object-source-save-confirm"]')!;
  if (change === "target") props.schema = "other";
  if (change === "connection") store.connections[0]!.host = "elsewhere";
  await nextTick();
  confirm.click();
  await nextTick();
  expect(api.buildExecutableObjectSourceStatements).not.toHaveBeenCalled();
  expect(api.executeQuery).not.toHaveBeenCalled();
  expect(api.executeScript).not.toHaveBeenCalled();
});

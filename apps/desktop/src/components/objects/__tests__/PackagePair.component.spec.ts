// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { it, expect, vi, afterEach } from "vitest";
import ObjectSourceDialog from "../ObjectSourceDialog.vue";
const calls = vi.hoisted(() => ({ read: vi.fn(), prepare: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({ getObjectSource: calls.read }));
vi.mock("vue-i18n", async (load) => ({ ...(await load<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ ensureConnected: async () => {}, getConfig: () => ({ id: "demo" }) }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({}) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/lib/table/objectSourceEditor", () => ({
  buildEditableObjectSource: async (target: { source: string }) => target.source,
  resolveObjectSourceEditDraft: (_db: string, _type: string, _content: string, editable: string) => editable,
  prepareObjectSourceSave: calls.prepare,
  buildExecutableObjectSourceStatements: async ({ source }: { source: string }) => [source],
  objectSourceSaveSuccessMessage: () => "ok",
  formatObjectSourceSaveError: () => "error",
}));
vi.mock("@/lib/database/productionExecutionGuard", () => ({ executeWithProductionSqlGuard: ({ execute }: { execute: () => unknown }) => execute() }));
vi.mock("@/lib/database/readOnlyWriteAccess", () => ({ connectionIsEffectivelyReadOnly: () => false }));
vi.mock("@/lib/database/objectDependencyDetails", () => ({ objectDependencyTarget: () => undefined }));
vi.mock("@/lib/sql/sqlFormatter", () => ({ formatSqlForDisplay: async (text: string) => text }));
vi.mock("@/components/objects/ObjectDependenciesPanel.vue", () => ({ default: { template: "<div><slot /></div>" } }));
vi.mock("@/components/objects/ObjectSourceSaveMenu.vue", () => ({ default: { template: "<span />" } }));
vi.mock("@/components/objects/ObjectSourceSqlPreview.vue", () => ({ default: { template: "<span />" } }));
vi.mock("@/components/objects/OracleTriggerStatus.vue", () => ({ default: { template: "<span />" } }));
vi.mock("@/components/objects/RoutineMetadataPanel.vue", () => ({ default: { template: "<span />" } }));
vi.mock("@/components/editor/QueryEditor.vue", () => ({
  default: {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    render(this: { modelValue: string; $emit: (name: string, value: string) => void }) {
      return h("textarea", { value: this.modelValue, onInput: (event: Event) => this.$emit("update:modelValue", (event.target as HTMLTextAreaElement).value) });
    },
  },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});
it.each(["oracle", "dameng"] as const)("preserves both %s drafts across switches and stops at cancelled close", async (databaseType) => {
  calls.read.mockImplementation(async (_connection, _database, _schema, _name, kind) => ({ source: kind === "PACKAGE" ? "spec" : "body" }));
  const commits: string[] = [];
  calls.prepare.mockImplementation(async (_connection, _database, _type, statements: string[]) => async () => {
    commits.push(statements[0]!);
    if (databaseType === "dameng" && commits.length === 2) throw new Error("body compilation failed");
  });
  const close = vi.fn();
  const app = createApp({ render: () => h(ObjectSourceDialog, { open: true, databaseType, dialect: "mysql", connectionId: "demo", database: "test", schema: "HR", name: "P", objectType: "PACKAGE", initialEditing: true, "onUpdate:open": close }) });
  const root = document.createElement("div");
  document.body.append(root);
  const editor = () => document.querySelector("textarea")!;
  const action = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(label))!;
  const type = async (text: string) => {
    editor().value = text;
    editor().dispatchEvent(new Event("input"));
    await nextTick();
  };
  try {
    app.mount(root);
    await vi.waitFor(() => expect(editor()?.value).toBe("spec"));
    await type("new spec");
    action("objects.packageBodySource").click();
    await vi.waitFor(() => expect(editor()?.value).toBe("body"));
    await type("new body");
    action("objects.packageSpecSource").click();
    await nextTick();
    expect(editor().value).toBe("new spec");
    vi.stubGlobal("confirm", vi.fn().mockReturnValueOnce(false).mockReturnValue(true));
    action("common.close").click();
    expect(close).not.toHaveBeenCalled();
    action("objects.compilePackagePair").click();
    await vi.waitFor(() => expect(commits).toEqual(["new spec", "new body"]));
    if (databaseType === "dameng") {
      await vi.waitFor(() => expect(action("objects.packageBodySource").textContent).toContain("*"));
      expect(editor().value).toBe("new body");
      expect(action("objects.packageSpecSource").textContent).not.toContain("*");
      action("objects.packageSpecSource").click();
      await nextTick();
      action("objects.packageBodySource").click();
      await nextTick();
      expect(editor().value).toBe("new body");
      expect(document.body.textContent).toContain("error");
      document.querySelector<HTMLButtonElement>('[data-test="object-source-save-db"]')!.click();
      await vi.waitFor(() => expect(commits).toEqual(["new spec", "new body", "new body"]));
    }
  } finally {
    app.unmount();
    root.remove();
  }
});

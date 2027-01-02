// @vitest-environment happy-dom
import { createApp, h, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import type { QueryResult } from "@/types/database";
import { useToast } from "@/composables/useToast";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn().mockResolvedValue([]),
  executeQuery: vi.fn(),
  buildCreateDatabaseSql: vi.fn().mockResolvedValue("CREATE DATABASE [sales];"),
}));

function mountDatabaseDialog() {
  vi.mocked(api.executeQuery).mockReset();
  vi.mocked(api.buildCreateDatabaseSql).mockClear();
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  store.connections = ["first", "second"].map((id) => ({ id, name: id, db_type: "sqlserver", host: "localhost", port: 1433, username: "sa", password: "" }));
  vi.spyOn(store, "ensureConnected").mockResolvedValue(undefined);
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const node = (id: string) => ({ type: "connection" as const, id, label: id, connectionId: id });
  let dialog!: Record<string, any>;
  const app = createApp(() =>
    h(SidebarTreeRuntimeHost, {
      ref: host,
      node: node("first"),
      depth: 0,
      onOpenDialogController: (value: Record<string, any> | null) => {
        if (value) dialog = value;
      },
    }),
  );
  app.use(pinia).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => {
    if (dialog) {
      dialog.showCreateDatabaseDialog = false;
      dialog.showCreateDatabasePreviewDialog = false;
    }
    app.unmount();
  });
  return (id: string) => {
    expect(host.value!.createDatabaseForSelection(node(id))).toBe(true);
    return dialog;
  };
}

it("scopes SQL Server collations to the current dialog and forwards the selection to preview", async () => {
  const open = mountDatabaseDialog();
  let resolveFirst!: (result: QueryResult) => void;
  const first = new Promise<QueryResult>((resolve) => {
    resolveFirst = resolve;
  });
  const rows = (name: string) => ({ columns: ["name"], rows: [[name]], affected_rows: 0, execution_time_ms: 1 });
  vi.mocked(api.executeQuery).mockReturnValueOnce(first).mockResolvedValueOnce(rows("Latin1_General_100_CI_AS_SC"));
  let dialog = open("first");
  await vi.waitFor(() => expect(api.executeQuery).toHaveBeenCalled());
  dialog.showCreateDatabaseDialog = false;
  dialog = open("second");
  await vi.waitFor(() => expect(dialog.sqlServerCollation.loading).toBe(false));
  resolveFirst(rows("Chinese_PRC_CI_AS"));
  await first;
  expect(dialog.sqlServerCollation.options).toEqual(["Latin1_General_100_CI_AS_SC"]);
  expect(dialog.sqlServerCollation.selected).toBe("");
  dialog.sqlServerCollation.selected = dialog.sqlServerCollation.options[0];
  dialog.createDatabaseName = "sales";
  let finishPreview!: (sql: string) => void;
  vi.mocked(api.buildCreateDatabaseSql).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishPreview = resolve;
      }),
  );
  const pending = dialog.confirmCreateDatabase();
  await vi.waitFor(() => expect(api.buildCreateDatabaseSql).toHaveBeenCalled());
  expect(api.buildCreateDatabaseSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "sqlserver", name: "sales", collation: "Latin1_General_100_CI_AS_SC", charset: undefined }));
  dialog.showCreateDatabaseDialog = false;
  vi.mocked(api.executeQuery).mockResolvedValueOnce(rows("Chinese_PRC_CI_AS"));
  dialog = open("first");
  dialog.createDatabaseName = "sales";
  finishPreview("CREATE DATABASE [sales] COLLATE Latin1_General_100_CI_AS_SC;");
  await pending;
  expect(dialog.showCreateDatabaseDialog).toBe(true);
  expect(dialog.sqlServerCollation.selected).toBe("");
  await vi.waitFor(() => expect(dialog.sqlServerCollation.loading).toBe(false));
  dialog.sqlServerCollation.selected = dialog.sqlServerCollation.options[0];
  expect(dialog.sqlServerCollation.selected).toBe("Chinese_PRC_CI_AS");
  dialog.sqlServerCollation.selected = "";
  await dialog.confirmCreateDatabase();
  expect(api.buildCreateDatabaseSql).toHaveBeenNthCalledWith(2, expect.objectContaining({ collation: "", charset: undefined }));
  expect(dialog.createDatabasePreviewSql).toContain("CREATE DATABASE [sales];");
});

it("reports a SQL Server collation lookup failure and still allows the default preview", async () => {
  const open = mountDatabaseDialog();
  const { visible, message, dismissToast } = useToast();
  onTestFinished(() => dismissToast());
  vi.mocked(api.executeQuery).mockRejectedValueOnce(new Error("Collation lookup failed"));
  const dialog = open("first");
  await vi.waitFor(() => expect(dialog.sqlServerCollation.loading).toBe(false));
  expect(visible.value).toBe(true);
  expect(message.value).toContain("Collation lookup failed");
  dialog.createDatabaseName = "sales";
  await dialog.confirmCreateDatabase();
  expect(api.buildCreateDatabaseSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "sqlserver", name: "sales", collation: "", charset: undefined }));
  expect(dialog.showCreateDatabasePreviewDialog).toBe(true);
});

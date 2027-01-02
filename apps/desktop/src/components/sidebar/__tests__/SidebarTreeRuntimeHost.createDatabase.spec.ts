// @vitest-environment happy-dom
import { createApp, h, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";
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

it("scopes SQL Server collations to the current dialog and forwards the selection to preview", async () => {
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
  let resolveFirst!: (result: QueryResult) => void;
  const first = new Promise<QueryResult>((resolve) => {
    resolveFirst = resolve;
  });
  const rows = (name: string) => ({ columns: ["name"], rows: [[name]], affected_rows: 0, execution_time_ms: 1 });
  vi.mocked(api.executeQuery).mockReturnValueOnce(first).mockResolvedValueOnce(rows("Latin1_General_100_CI_AS_SC"));
  try {
    app.mount(document.createElement("div"));
    expect(host.value!.createDatabaseForSelection(node("first"))).toBe(true);
    await vi.waitFor(() => expect(api.executeQuery).toHaveBeenCalled());
    dialog.showCreateDatabaseDialog = false;
    host.value!.createDatabaseForSelection(node("second"));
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
    host.value!.createDatabaseForSelection(node("first"));
    dialog.createDatabaseName = "sales";
    finishPreview("CREATE DATABASE [sales] COLLATE Latin1_General_100_CI_AS_SC;");
    await pending;
    expect(dialog.showCreateDatabaseDialog).toBe(true);
    expect(dialog.sqlServerCollation.selected).toBe("");
    await dialog.confirmCreateDatabase();
    expect(dialog.createDatabasePreviewSql).toContain("CREATE DATABASE [sales];");
  } finally {
    app.unmount();
  }
});

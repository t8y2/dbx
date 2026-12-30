// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { loadRoutineParameters } from "@/lib/table/routineParameters";
import ConnectionTree from "../ConnectionTree.vue";

vi.mock("../SidebarTreeRuntimeHost.vue", () => ({
  default: {
    emits: ["open-procedure"],
    mounted() {
      this.$emit("open-procedure", { id: "proc", type: "procedure", label: "P_TEST(integer)", objectName: "P_TEST", signature: "integer", connectionId: "hana", database: "", schema: "LAB" });
    },
    render: () => null,
  },
}));

vi.mock("@/lib/table/routineParameters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/table/routineParameters")>()),
  loadRoutineParameters: vi.fn().mockResolvedValue([]),
}));

it.each(["openInSqlEditor", "executeProcedure"])("keeps the default database through the procedure dialog: %s", async (action) => {
  const pinia = createPinia();
  const app = createApp(ConnectionTree).use(pinia).use(i18n);
  useConnectionStore(pinia).connections = [{ id: "hana", name: "HANA", db_type: "saphana", host: "localhost", port: 39041, username: "test", password: "" }];
  const queries = useQueryStore(pinia);
  const createTab = vi.spyOn(queries, "createTab").mockReturnValue("tab");
  const updateSql = vi.spyOn(queries, "updateSql").mockImplementation(() => {});
  const execute = vi.spyOn(queries, "executeTabSql").mockResolvedValue(undefined);
  const root = document.createElement("div");
  document.body.append(root);
  try {
    // 弹窗按需加载，先完成模块导入，避免冷启动占用等待界面渲染的时间。
    await import("@/components/objects/ProcedureExecutionDialog.vue");
    app.mount(root);
    const dialog = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>("[role=dialog]");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(loadRoutineParameters).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "hana", database: "", schema: "LAB", routineName: "P_TEST", routineSignature: "integer" }));
    const sql = dialog.querySelector("textarea")!.value;
    expect(sql).toContain("P_TEST");
    expect(sql).not.toContain("(integer)");
    expect(execute).not.toHaveBeenCalled();
    const button = [...dialog.querySelectorAll("button")].find((item) => item.textContent?.trim() === i18n.global.t(`contextMenu.${action}`));
    button!.click();
    expect(createTab).toHaveBeenCalledWith("hana", "", "Execute - P_TEST(integer)", "query", "LAB", undefined, undefined);
    expect(updateSql).toHaveBeenCalledWith("tab", sql);
    if (action === "executeProcedure") expect(execute).toHaveBeenCalledExactlyOnceWith("tab", sql);
    else expect(execute).not.toHaveBeenCalled();
  } finally {
    app.unmount();
    root.remove();
    vi.clearAllMocks();
  }
});

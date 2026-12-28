// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TreeNode } from "@/types/database";
import SidebarTreeRuntimeHost from "../SidebarTreeRuntimeHost.vue";

const connection: TreeNode = { id: "hana", type: "connection", connectionId: "hana", label: "HANA" };

async function procedureActions(database: string | undefined, mode: "query-tab" | "dialog") {
  const pinia = createPinia();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost>>();
  const onOpenProcedure = vi.fn();
  const onOpenObjectSource = vi.fn();
  const app = createApp({ render: () => h(SidebarTreeRuntimeHost, { ref: host, node: connection, depth: 0, onOpenProcedure, onOpenObjectSource }) })
    .use(pinia)
    .use(i18n);
  useConnectionStore(pinia).connections = [{ id: "hana", name: "HANA", db_type: "saphana", host: "localhost", port: 39041, username: "test", password: "" }];
  useSettingsStore(pinia).editorSettings.routineSourceOpenMode = mode;
  const openTab = vi.spyOn(useQueryStore(pinia), "openObjectSourceTabPending").mockReturnValue("source-tab");
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  await nextTick();
  const menu = host.value!.buildContextMenu({ id: "proc", type: "procedure", connectionId: "hana", database, schema: "LAB", label: "P_TEST", objectName: "P_TEST" });
  const run = async (action: string) => {
    const item = menu.find((entry) => entry.label === i18n.global.t(`contextMenu.${action}`));
    expect(item?.action).toBeTypeOf("function");
    await item!.action!();
  };
  return { run, openTab, onOpenObjectSource, onOpenProcedure };
}

it.each([
  ["query-tab", ""],
  ["dialog", ""],
  ["query-tab", "HXE"],
] as const)("keeps the HANA procedure context in %s mode (database: '%s')", async (mode, database) => {
  const { run, openTab, onOpenObjectSource, onOpenProcedure } = await procedureActions(database, mode);
  const target = expect.objectContaining({ connectionId: "hana", database, schema: "LAB" });
  for (const [action, editing] of [
    ["viewSource", false],
    ["editObject", true],
  ] as const) {
    await run(action);
    if (mode === "query-tab") {
      expect(openTab).toHaveBeenLastCalledWith(expect.objectContaining({ database, schema: "LAB", initialEditing: editing, request: expect.objectContaining({ name: "P_TEST", objectType: "PROCEDURE" }) }));
    } else {
      expect(onOpenObjectSource).toHaveBeenLastCalledWith(target, editing, undefined);
    }
  }
  await run("executeProcedure");
  expect(onOpenProcedure).toHaveBeenCalledExactlyOnceWith(target);
});

it("ignores procedure actions when the database context is missing", async () => {
  const { run, openTab, onOpenProcedure } = await procedureActions(undefined, "query-tab");
  for (const action of ["viewSource", "editObject", "executeProcedure"]) await run(action);
  expect(openTab).not.toHaveBeenCalled();
  expect(onOpenProcedure).not.toHaveBeenCalled();
});

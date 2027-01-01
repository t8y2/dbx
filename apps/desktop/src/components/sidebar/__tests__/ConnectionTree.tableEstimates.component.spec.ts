// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { listObjectStatistics } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { normalizeEditorSettings, useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listObjectStatistics: vi.fn(),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

it("renders available counts on demand and removes them when the mode or connection changes", async () => {
  const pinia = createPinia();
  const app = createApp(ConnectionTree).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  const settings = useSettingsStore(pinia);
  expect(normalizeEditorSettings({}).sidebarObjectInfoMode).toBe("comment-inline");
  const info = { connectionId: "test", database: "shop" };
  store.connections = [{ id: "test", name: "store", db_type: "mysql", database: "shop", host: "", port: 0, username: "", password: "" }];

  store.treeNodes = [
    {
      id: "test",
      type: "connection",
      label: "store",
      connectionId: "test",
      isExpanded: true,
      children: [{ ...info, id: "shop", label: "shop", type: "database", isExpanded: true, children: ["purchases", "items", "empty", "unknown"].map((label) => ({ ...info, id: label, label, type: "table" as const, tableName: label })) }],
    },
  ];
  const root = document.body.appendChild(document.createElement("div"));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  expect(listObjectStatistics).not.toHaveBeenCalled();
  vi.mocked(listObjectStatistics).mockResolvedValue([
    { schema: "shop", name: "purchases", estimated_rows: 12500, total_bytes: 1024 },
    { name: "empty", estimated_rows: 0 },
    { schema: "other", name: "items", estimated_rows: 47 },
  ]);
  const selectMode = () => {
    settings.editorSettings.sidebarObjectInfoMode = normalizeEditorSettings({ sidebarObjectInfoMode: "estimated-rows" }).sidebarObjectInfoMode;
  };
  selectMode();
  await nextTick();
  expect(listObjectStatistics).not.toHaveBeenCalled();
  store.connectedIds.add("test");
  await vi.waitFor(() => expect(root.textContent).toContain("≈12.5K"));
  expect(root.textContent).toContain("≈0");
  expect(root.textContent).not.toContain("≈47");
  expect(root.querySelector('[data-node-id="unknown"]')?.textContent).toContain("unknown");
  expect(root.querySelector('[data-node-id="unknown"]')?.textContent).not.toContain("≈");
  settings.editorSettings.sidebarObjectInfoMode = "size";
  await vi.waitFor(() => expect(root.textContent).toContain("1 KB"));
  expect(root.textContent).not.toContain("≈");
  selectMode();
  await vi.waitFor(() => expect(root.textContent).toContain("≈12.5K"));
  expect(listObjectStatistics).toHaveBeenCalledTimes(1);
  const paused = Promise.withResolvers<never[]>();
  vi.mocked(listObjectStatistics).mockClear().mockReturnValue(paused.promise);
  const db = store.treeNodes[0]!.children![0]!;
  db.children = Array.from({ length: 100 }, (_, index) => ({ ...info, type: "table" as const, id: "t" + index, schema: "schema" + index, label: "users" }));
  await vi.waitFor(() => expect(listObjectStatistics).toHaveBeenCalledTimes(2));
  settings.editorSettings.sidebarObjectInfoMode = "hidden";
  await nextTick();
  paused.resolve([]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(listObjectStatistics).toHaveBeenCalledTimes(2);
  // Horizontal measurement and mounted off-screen rows inspect the full
  // tree. Neither may push the top of the viewport out of the LRU on return.
  settings.editorSettings.sidebarAllowHorizontalScroll = true;
  vi.mocked(listObjectStatistics)
    .mockClear()
    .mockResolvedValue([{ name: "users", estimated_rows: 25 }]);
  const waitForRows = (requested: number, ...neighbors: number[]) =>
    vi.waitFor(
      () => {
        expect(listObjectStatistics).toHaveBeenCalledWith("test", "shop", "schema" + requested);
        for (const i of [requested, ...neighbors]) expect(root.querySelector(`[data-node-id="t${i}"]`)?.textContent).toContain("≈25");
      },
      { timeout: 3000 },
    );
  selectMode();
  // The two requests paused above have cached empty results for t0 and t1.
  await waitForRows(2);
  const viewport = root.querySelector<HTMLElement>(".connection-tree-scroller")!;
  expect(viewport).toBeTruthy();
  viewport.scrollTop = 85 * 28;
  viewport.dispatchEvent(new Event("scroll"));
  await waitForRows(99);
  vi.mocked(listObjectStatistics).mockClear();
  viewport.scrollTop = 0;
  viewport.dispatchEvent(new Event("scroll"));
  await waitForRows(2, 3, 20, 40, 60);
  vi.mocked(listObjectStatistics).mockClear();
  for (let i = 0; i < 6; i++) await store.loadSidebarTableStorage({ ...info, schema: "offscreen" + i }, { force: true });
  await waitForRows(2);
  vi.mocked(listObjectStatistics).mockClear();
  const top = root.querySelector<HTMLElement>('[data-node-id="t40"]')!;
  vi.spyOn(top, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -8, 100, 60));
  vi.spyOn(root.querySelector<HTMLElement>('[data-node-id="t41"]')!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 52, 100, 60));
  viewport.scrollTop = 40 * 60;
  viewport.dispatchEvent(new Event("scroll"));
  await waitForRows(70, 40);
  viewport.scrollTop = 0;
  viewport.dispatchEvent(new Event("scroll"));
  vi.mocked(listObjectStatistics).mockResolvedValue([{ name: "purchases", estimated_rows: 12500 }]);
  db.children = [{ ...info, type: "table", label: "purchases", id: "purchases" }];
  selectMode();
  await vi.waitFor(() => expect(root.textContent).toContain("≈12.5K"));
  store.connectedIds.delete("test");
  await nextTick();
  expect(root.textContent).not.toContain("≈");
});

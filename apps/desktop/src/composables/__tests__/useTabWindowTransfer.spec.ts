// @vitest-environment happy-dom
import { createApp } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { createDetachedTabWindow, sendTabWindowTransfer, storeDetachedTabTransfer } from "@/lib/tabs/tabWindowTransfer";
import { useTabWindowTransfer } from "../useTabWindowTransfer";

vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    activeTabId: "routine",
    tabs: [
      { id: "routine", connectionId: "saved", mode: "pl-routine", title: "Procedure", sql: "" },
      { id: "temporary", connectionId: "plugin-temporary-test", mode: "query", title: "Temporary", sql: "select 1" },
      { id: "sql", connectionId: "saved", mode: "query", title: "Query", sql: "select 1" },
    ],
  }),
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { crossWindowTabDragPreviewEnabled: true } }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/backend/api", () => ({ requestAppClose: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: vi.fn(() => false) }));
vi.mock("@/lib/tabs/tabWindowTransfer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowTransfer")>()),
  createDetachedTabWindow: vi.fn().mockResolvedValue(false),
  sendTabWindowTransfer: vi.fn().mockResolvedValue(false),
  storeDetachedTabTransfer: vi.fn(),
}));

it("leaves routine and temporary plugin drags to the local tab bar and never sends a partial group", async () => {
  let transfer!: ReturnType<typeof useTabWindowTransfer>;
  const app = createApp({
    setup() {
      transfer = useTabWindowTransfer();
      return () => null;
    },
  });
  app.use(i18n);
  app.mount(document.createElement("div"));
  try {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    const event = new PointerEvent("pointermove", { clientX: 800, clientY: 600 });
    const [routine, temporary, sql] = useQueryStore().tabs;
    for (const tab of [routine, temporary]) {
      expect(transfer.move(tab.id, event, vi.fn())).toBe(false);
      expect(transfer.end(tab.id, event)).toBe(false);
      expect(storeDetachedTabTransfer).not.toHaveBeenCalled();
      await transfer.openTabInNewWindow(tab);
      await transfer.moveTabToWindow(tab, "other");
      await transfer.openTabsInNewWindow([tab, sql]);
      await transfer.moveTabsToWindow([sql, tab], "other");
    }
    expect(createDetachedTabWindow).not.toHaveBeenCalled();
    expect(sendTabWindowTransfer).not.toHaveBeenCalled();
    await transfer.openTabInNewWindow(sql);
    expect(createDetachedTabWindow).toHaveBeenCalledOnce();
  } finally {
    vi.mocked(isTauriRuntime).mockReturnValue(false);
    app.unmount();
  }
});

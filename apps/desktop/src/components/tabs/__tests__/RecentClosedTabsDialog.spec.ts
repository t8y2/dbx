// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig, QueryTab } from "@/types/database";
import RecentClosedTabsDialog from "../RecentClosedTabsDialog.vue";

async function mountRecent(props = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore().connections = ["East", "West"].map((id) => ({ id, name: id, db_type: "postgres" }) as ConnectionConfig);
  const store = useQueryStore();
  const closed = (id: string, connectionId: string, catalog?: string) => ({ tab: { id, title: id, mode: "query", sql: "SELECT " + id, connectionId, database: "demo", catalog } as QueryTab });
  store.closedTabsHistory = [closed("oldest", "East"), closed("other", "West"), closed("catalog", "East", "sales"), closed("latest", "East")];
  const reopen = vi.spyOn(store, "reopenClosedTabEntry").mockReturnValue("draft");
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(RecentClosedTabsDialog, { open: true, ...props }));
  app.use(pinia);
  app.use(i18n);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  app.mount(host);
  const list = await vi.waitFor(() => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    return dialog!;
  });
  return { list, store, reopen };
}

it("groups by connection, catalog and database without reordering history or counting headers as options", async () => {
  const { list, store, reopen } = await mountRecent();
  const options = () => [...list.querySelectorAll("[data-recent-closed-tab]")].map((item) => item.textContent?.match(/SELECT (\w+)/)?.[1]);
  expect(options()).toEqual(["latest", "catalog", "other", "oldest"]);
  const toggle = list.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(toggle).not.toBeNull();
  toggle!.click();
  await nextTick();
  expect(options()).toEqual(["latest", "oldest", "catalog", "other"]);
  expect(list.querySelectorAll("[data-closed-database]")).toHaveLength(3);
  expect(store.closedTabsHistory.map(({ tab }) => tab.id)).toEqual(["oldest", "other", "catalog", "latest"]);
  const input = list.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  expect(reopen).toHaveBeenCalledWith(store.closedTabsHistory[0]);
});

// @vitest-environment happy-dom
import { createPinia, disposePinia, setActivePinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES } from "@/lib/sql/sqlFileOpen";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import QueryTabGroupFileDialog from "../QueryTabGroupFileDialog.vue";

vi.mock("@/lib/export/saveTextFile", async (load) => ({ ...(await load<typeof import("@/lib/export/saveTextFile")>()), saveTextFile: vi.fn(async () => true) }));

async function mountGroup() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useQueryStore();
  useConnectionStore().connections.push({ id: "demo", name: "Reports", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" });
  const id = store.createTab("demo", "shop", undefined, "query");
  store.updateSql(id, "SELECT 1;");
  store.createTab("demo", "shop", "Monthly", "query", undefined, "SELECT 2;");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(QueryTabGroupFileDialog, { tabs: store.tabs, source: store.tabs[0], groupId: store.groups[0].id }) });
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    disposePinia(pinia);
    setActivePinia(undefined);
  });
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] input[type="checkbox"]')).toBeTruthy());
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

it("uses the same visible titles for the checkbox list and the exported SQL", async () => {
  const dialog = await mountGroup();
  expect(dialog.textContent).toContain("Reports");
  expect(dialog.textContent).not.toContain("query_1");
  useSettingsStore().editorSettings.compactTabTitle = false;
  await nextTick();
  expect(dialog.textContent).toContain("Reports@shop");
  const name = dialog.querySelector<HTMLInputElement>("input[data-slot=input]")!;
  name.value = "Reports";
  name.dispatchEvent(new Event("input", { bubbles: true }));
  dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click();
  await nextTick();
  const save = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent?.trim() === i18n.global.t("tabs.saveQueryGroup"));
  save!.click();
  await vi.waitFor(() => expect(saveTextFile).toHaveBeenCalledOnce());
  expect(JSON.parse(vi.mocked(saveTextFile).mock.calls[0][0]).tabs).toEqual([
    { title: "Reports@shop", sql: "SELECT 1;" },
    { title: "Monthly", sql: "SELECT 2;" },
  ]);
});

it("clears a valid preview when a replacement file cannot be read", async () => {
  const dialog = await mountGroup();
  const input = dialog.querySelector<HTMLInputElement>("input[type=file]")!;
  const choose = (file: File) => {
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  choose(new File([JSON.stringify({ format: "dbx-query-group", version: 1, name: "Team", tabs: [{ title: "Original", sql: "SELECT 1" }] })], "group.json"));
  await vi.waitFor(() => expect(dialog.querySelector("li")?.textContent).toBe("Original"));
  const large = new File([], "large.json");
  Object.defineProperty(large, "size", { value: MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES + 1 });
  choose(large);
  await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).toBeTruthy());
  expect(dialog.querySelector("li")).toBeNull();
  expect(dialog.textContent).not.toContain(i18n.global.t("tabs.openQueryGroup"));
});

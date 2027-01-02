// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h } from "vue";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { TooltipProvider } from "@/components/ui/tooltip";
import SqlFilePanel from "@/components/layout/SqlFilePanel.vue";
import { canPasteSqlEntries, topLevelSqlSources } from "@/lib/sqlFile/sqlFileTransfer";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem("dbx-sql-file-folders");
});

it("reduces nested selections and rejects recursive directory pastes", () => {
  const dir = { root: "C:/work", path: "C:\\work\\a", directory: true };
  const child = { ...dir, path: "C:/work/a/one.sql", directory: false };
  const sibling = { ...child, path: "C:/work/ab/two.sql" };
  expect(topLevelSqlSources([child, dir, sibling, dir])).toEqual([dir, sibling]);
  expect(canPasteSqlEntries([dir], "C:/work/a")).toBe(false);
  expect(canPasteSqlEntries([dir], "C:/work/a/b")).toBe(false);
  expect(canPasteSqlEntries([dir], "C:/work/ab")).toBe(true);
  expect(canPasteSqlEntries([], "C:/work")).toBe(false);
});

it.each(["x", "c", "Escape"])("transfers folders from the focused tree with Ctrl+%s and Ctrl+V", async (key) => {
  const pinia = createPinia();
  setActivePinia(pinia);
  localStorage.setItem("dbx-sql-file-folders", JSON.stringify(["/src", "/dst"]));
  vi.spyOn(api, "listSqlFilesInFolder").mockImplementation(async (path) => (path === "/src" ? [{ name: "scripts", path: "/src/scripts", is_dir: true, children: [], modified_at: 0 }] : []));
  vi.spyOn(api, "watchSqlFileFolder").mockResolvedValue(async () => {});
  const transfer = vi.spyOn(api, "transferSqlEntryInFolder").mockResolvedValue("/dst/scripts");
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(SqlFilePanel)));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  const select = (selector: string) => host.querySelector<HTMLElement>(selector)!.click();
  const shortcut = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true, bubbles: true }));
  await vi.waitFor(() => expect(host.querySelector('[data-sql-file-path="/src/scripts"]')).toBeTruthy());
  select('[data-sql-file-path="/src/scripts"]');
  shortcut(key === "Escape" ? "x" : key);
  if (key === "Escape") {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    select('[data-sql-file-drop-path="/dst"]');
    shortcut("v");
    expect(transfer).not.toHaveBeenCalled();
    return;
  }
  select('[data-sql-file-drop-path="/dst"]');
  shortcut("v");
  await vi.waitFor(() => expect(transfer).toHaveBeenCalledWith("/src", "/src/scripts", "/dst", "/dst", true, key === "x"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  select('[data-sql-file-drop-path="/dst"]');
  shortcut("v");
  expect(transfer).toHaveBeenCalledTimes(key === "x" ? 1 : 2);
});

// @vitest-environment happy-dom
import { createApp } from "vue";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import zhMessages from "@/i18n/locales/zh-CN";
import { openSavedSqlStorageDir } from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import SqlLibraryStorageHelp from "./SqlLibraryStorageHelp.vue";

vi.mock("@/lib/backend/api", () => ({ openSavedSqlStorageDir: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: vi.fn() }));
vi.mock("@/components/ui/tooltip/HelpTooltip.vue", () => ({ default: { template: "<div><slot /></div>" } }));

it.each([true, false])("links only the app data phrase on desktop (desktop=%s)", (desktop) => {
  vi.mocked(isTauriRuntime).mockReturnValue(desktop);
  const host = document.createElement("div");
  const app = createApp(SqlLibraryStorageHelp);
  const zh = zhMessages as { sqlLibrary: Record<string, string>; migration: Record<string, string> };
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: { sqlLibrary: { storageHelp: zh.sqlLibrary.storageHelp, storageAppData: zh.sqlLibrary.storageAppData }, migration: { openDataDir: zh.migration.openDataDir } } } }));
  app.mount(host);
  try {
    expect(host.textContent).toContain("保存在 DBX 应用数据中");
    expect(host.textContent).toContain("请导出 SQL 库");
    const button = host.querySelector("button");
    if (desktop) {
      expect(button?.textContent).toBe("应用数据");
      button!.click();
      expect(openSavedSqlStorageDir).toHaveBeenCalledWith();
    } else {
      expect(button).toBeNull();
    }
  } finally {
    app.unmount();
  }
});

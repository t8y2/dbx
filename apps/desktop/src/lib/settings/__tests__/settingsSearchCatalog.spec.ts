import { describe, expect, it } from "vitest";
import { buildSettingsCategoryNav, buildSettingsSearchCatalog, createSettingsSearchTranslator, settingsSearchEntryToQuickOpenItem } from "@/lib/settings/settingsSearchCatalog";

describe("settingsSearchCatalog", () => {
  const translate = (key: string) => key;

  it("includes security category only on web", () => {
    const desktopNav = buildSettingsCategoryNav(translate, false);
    const webNav = buildSettingsCategoryNav(translate, true);
    expect(desktopNav.map((item) => item.value)).not.toContain("security");
    expect(webNav.map((item) => item.value)).toContain("security");
    expect(webNav.length).toBe(desktopNav.length + 1);
  });

  it("resolves static settings and shortcut entries from a single catalog", () => {
    const catalog = buildSettingsSearchCatalog({
      isWeb: false,
      hasSqlServerConnection: false,
      sqlServerSpaceConfirmsCompletionEnabled: false,
      translate: createSettingsSearchTranslator((key, params) => (params?.shortcut ? `${key}:${params.shortcut}` : key), "Mod+Enter"),
    });

    expect(catalog.entries.some((entry) => entry.id === "editor-line-numbers")).toBe(true);
    expect(catalog.entries.some((entry) => entry.shortcutId === "executeSql")).toBe(true);
    expect(catalog.entries.some((entry) => entry.id === "security-login-password")).toBe(false);
  });

  it("maps SettingsSearchEntry into a Global Search QuickOpenItem", () => {
    const item = settingsSearchEntryToQuickOpenItem({
      id: "formatter-json",
      category: "formatter",
      title: "SQL 格式化 JSON 配置",
      description: "直接编辑格式化 JSON 规则",
      keywords: "json\nformatter\nformat",
      categoryLabel: "SQL 格式化",
      targetId: "formatter-json",
      route: { formatterMode: "json" },
    });

    expect(item).toMatchObject({
      id: "setting-formatter-json",
      type: "setting",
      label: "SQL 格式化 JSON 配置",
      description: "直接编辑格式化 JSON 规则",
      connectionId: "",
      settingId: "formatter-json",
      settingCategory: "formatter",
      settingCategoryLabel: "SQL 格式化",
      source: "setting",
    });
    expect(item.searchText).not.toContain("\n");
    expect(item.searchText).toContain("SQL 格式化");
    expect(item.searchText).toContain("formatter");
  });
});

// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { effectScope, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQuickOpen, type QuickOpenItem } from "@/composables/useQuickOpen";
import { settingsSearchEntryToQuickOpenItem } from "@/lib/settings/settingsSearchCatalog";
import { resetGlobalSearchSettings, saveGlobalSearchItemTypes, type GlobalSearchMatchMode } from "@/lib/globalSearch/globalSearchSettings";
import type { QuickSearchCategory, QuickSearchStructuredFilters } from "@/lib/quickOpen/quickSearch";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadSchemaCache: async () => null,
  saveGlobalSearchSettings: async () => undefined,
  loadGlobalSearchSettings: async () => null,
}));

const sampleSettings: QuickOpenItem[] = [
  settingsSearchEntryToQuickOpenItem({
    id: "appearance-ui-scale",
    category: "appearance",
    title: "界面缩放",
    description: "调整应用整体缩放比例",
    keywords: "zoom\nscale\nui",
    categoryLabel: "外观",
    targetId: "appearance",
  }),
  settingsSearchEntryToQuickOpenItem({
    id: "appearance-theme-palette",
    category: "appearance",
    title: "配色主题",
    description: "切换应用配色风格",
    keywords: "theme\npalette\ncolor",
    categoryLabel: "外观",
    targetId: "appearance",
  }),
  settingsSearchEntryToQuickOpenItem({
    id: "formatter-json",
    category: "formatter",
    title: "JSON 规则配置",
    description: "以 JSON 格式编辑 SQL 格式化配置",
    keywords: "sql\nformat\njson",
    categoryLabel: "SQL 格式化",
    targetId: "formatter-json",
    route: { formatterMode: "json" },
  }),
];

describe("useQuickOpen settings search", () => {
  beforeEach(() => {
    localStorage.clear();
    resetGlobalSearchSettings("all");
  });

  afterEach(() => {
    localStorage.clear();
    resetGlobalSearchSettings("all");
    vi.restoreAllMocks();
  });

  function setup(mode: GlobalSearchMatchMode = "enhanced") {
    const scope = effectScope();
    setActivePinia(createPinia());
    const connectionStore = useConnectionStore();
    connectionStore.connections.push({
      id: "conn-1",
      name: "analytics-prod",
      db_type: "mysql",
      host: "localhost",
      port: 3306,
      username: "",
      password: "",
      database: "analytics",
    });
    const extraItems = ref<QuickOpenItem[]>(sampleSettings);
    const category = ref<QuickSearchCategory>("all");
    const matchMode = ref<GlobalSearchMatchMode>(mode);
    const structuredFilters = ref<QuickSearchStructuredFilters>({});
    const search = scope.run(() => useQuickOpen({ extraItems, category, matchMode, structuredFilters }))!;
    return { scope, search, extraItems, category, matchMode, structuredFilters };
  }

  it("matches settings by Chinese title, English keyword, pinyin initials, and multi-term query", () => {
    const { scope, search } = setup("enhanced");
    try {
      search.setQuery("配色");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toContain("appearance-theme-palette");
      expect(search.displayedCategoryCounts.value.settings).toBe(1);

      search.setQuery("palette");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toContain("appearance-theme-palette");

      search.setQuery("pszt");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toContain("appearance-theme-palette");

      search.setQuery("外观 缩放");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toContain("appearance-ui-scale");
    } finally {
      scope.stop();
    }
  });

  it("supports kind:setting / category:settings and excludes settings from kind:object and db: filters", () => {
    const { scope, search } = setup("precise");
    try {
      search.setQuery("kind:setting 缩放");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toEqual(["appearance-ui-scale"]);

      search.setQuery("category:settings");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toEqual(["appearance-ui-scale", "appearance-theme-palette", "formatter-json"]);

      search.setQuery("kind:object");
      expect(search.displayedFilteredItems.value.some((item) => item.type === "setting")).toBe(false);

      search.setQuery("db:analytics 缩放");
      expect(search.displayedFilteredItems.value.some((item) => item.type === "setting")).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("respects the setting item type toggle", () => {
    const { scope, search } = setup("precise");
    try {
      saveGlobalSearchItemTypes({ setting: false });
      search.setQuery("配色");
      expect(search.displayedFilteredItems.value.some((item) => item.type === "setting")).toBe(false);
      expect(search.displayedCategoryCounts.value.settings).toBe(0);
    } finally {
      scope.stop();
    }
  });

  it("records opened settings in recent items and refreshes them from live catalog", () => {
    const { scope, search, extraItems } = setup("precise");
    try {
      expect(search.homeItems.value.some((item) => item.type === "setting")).toBe(false);

      search.recordRecentItem(sampleSettings[0]!);
      expect(search.recentHomeIds.value.has("setting-appearance-ui-scale")).toBe(true);
      expect(search.homeItems.value[0]?.settingId).toBe("appearance-ui-scale");

      // Removing a setting from the live catalog drops it cleanly from homeItems.
      extraItems.value = sampleSettings.slice(1);
      expect(search.homeItems.value.some((item) => item.settingId === "appearance-ui-scale")).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("applies interactive structured filters without requiring kind: or source: text in the query", () => {
    const { scope, search, structuredFilters } = setup("precise");
    try {
      structuredFilters.value = { kind: "setting" };
      search.setQuery("");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toEqual(["appearance-ui-scale", "appearance-theme-palette", "formatter-json"]);

      search.setQuery("缩放");
      expect(search.displayedFilteredItems.value.map((item) => item.settingId)).toEqual(["appearance-ui-scale"]);

      structuredFilters.value = { kind: "table" };
      expect(search.displayedFilteredItems.value.some((item) => item.type === "setting")).toBe(false);
    } finally {
      scope.stop();
    }
  });

  it("keeps empty-query commentOnly strict and preserves full order/pagination for empty-query setting filter", () => {
    const { scope, search, extraItems, structuredFilters } = setup("precise");
    try {
      // Empty query + commentOnly must never dump commentless settings or connections.
      structuredFilters.value = { commentOnly: true };
      search.setQuery("");
      expect(search.displayedFilteredItems.value).toEqual([]);

      // Empty query + kind:setting must preserve canonical order without Top-200 truncation.
      const manySettings: QuickOpenItem[] = Array.from({ length: 240 }, (_, index) =>
        settingsSearchEntryToQuickOpenItem({
          id: `bulk-setting-${index}`,
          category: "appearance",
          title: `Setting ${240 - index}`,
          description: "",
          categoryLabel: "外观",
          targetId: "appearance",
        }),
      );
      extraItems.value = manySettings;
      structuredFilters.value = { kind: "setting" };
      expect(search.displayedCategoryCounts.value.settings).toBe(240);
      expect(search.displayedFilteredItems.value[0]?.settingId).toBe("bulk-setting-0");
      expect(search.displayedFilteredItems.value[1]?.settingId).toBe("bulk-setting-1");
    } finally {
      scope.stop();
    }
  });
});

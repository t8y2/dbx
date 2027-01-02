import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { formatShortcutDisplay } from "@/lib/editor/shortcutDisplay";
import { SHORTCUT_DEFINITIONS, normalizeShortcutSettings } from "@/lib/editor/shortcutRegistry";
import { SETTINGS_SEARCH_DEFINITIONS, createShortcutSettingsSearchDefinitions, resolveSettingsSearchEntries, type SettingsCategory, type SettingsSearchEntry, type Translate } from "@/lib/settings/settingsSearch";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QuickOpenItem } from "@/composables/useQuickOpen";

export interface SettingsCategoryNavItem {
  value: SettingsCategory;
  label: string;
}

export function buildSettingsCategoryNav(translate: Translate, isWeb: boolean): SettingsCategoryNavItem[] {
  return [
    { value: "appearance", label: translate("settings.appearanceTab") },
    { value: "editor", label: translate("settings.editorTab") },
    { value: "formatter", label: translate("settings.sqlFormatterTab") },
    { value: "navigation", label: translate("settings.navigationTab") },
    { value: "data", label: translate("settings.dataTab") },
    { value: "backups", label: translate("databaseBackup.title") },
    { value: "tunnels", label: translate("settings.tunnelsTab") },
    { value: "shortcuts", label: translate("settings.shortcutsTab") },
    { value: "snippets", label: translate("settings.snippetsTab") },
    { value: "sync", label: translate("settings.syncTab") },
    { value: "ai", label: translate("settings.aiTab") },
    { value: "mcp", label: translate("settings.mcpTab") },
    { value: "updates", label: translate("settings.updatesTab") },
    ...(isWeb ? [{ value: "security" as const, label: translate("settings.securityTab") }] : []),
    { value: "about", label: translate("settings.aboutTab") },
  ];
}

export function createSettingsSearchTranslator(t: (key: string, params?: Record<string, unknown>) => string, executeSqlShortcut?: string): Translate {
  const formattedExecuteShortcut = formatShortcutDisplay(executeSqlShortcut || normalizeShortcutSettings().executeSql);
  return (key: string) => t(key, { shortcut: formattedExecuteShortcut });
}

export function buildSettingsSearchCatalog(options: { isWeb: boolean; hasSqlServerConnection: boolean; sqlServerSpaceConfirmsCompletionEnabled: boolean; translate: Translate }): {
  categoryNav: SettingsCategoryNavItem[];
  categoryLabels: Record<SettingsCategory, string>;
  entries: SettingsSearchEntry[];
} {
  const categoryNav = buildSettingsCategoryNav(options.translate, options.isWeb);
  const categoryLabels = Object.fromEntries(categoryNav.map((category) => [category.value, category.label])) as Record<SettingsCategory, string>;
  const entries = resolveSettingsSearchEntries(
    [...SETTINGS_SEARCH_DEFINITIONS, ...createShortcutSettingsSearchDefinitions(SHORTCUT_DEFINITIONS)],
    {
      isWeb: options.isWeb,
      hasSqlServerConnection: options.hasSqlServerConnection,
      sqlServerSpaceConfirmsCompletionEnabled: options.sqlServerSpaceConfirmsCompletionEnabled,
      visibleCategories: new Set(categoryNav.map((category) => category.value)),
    },
    options.translate,
    categoryLabels,
  );
  return { categoryNav, categoryLabels, entries };
}

export function settingsSearchEntryToQuickOpenItem(entry: SettingsSearchEntry): QuickOpenItem {
  const keywords = entry.keywords?.replaceAll("\n", " ");
  return {
    id: `setting-${entry.id}`,
    type: "setting",
    label: entry.title,
    description: entry.description || entry.categoryLabel,
    connectionId: "",
    settingId: entry.id,
    settingCategory: entry.category,
    settingCategoryLabel: entry.categoryLabel,
    settingEntry: entry,
    source: "setting",
    searchText: [entry.categoryLabel, entry.title, entry.description, keywords].filter(Boolean).join(" "),
  };
}

export function useSettingsSearchCatalog() {
  const { t, locale } = useI18n();
  const settingsStore = useSettingsStore();
  const connectionStore = useConnectionStore();
  const isWeb = !isTauriRuntime();

  const hasSqlServerConnection = computed(() => connectionStore.connections.some((connection) => effectiveDatabaseTypeForConnection(connection) === "sqlserver"));

  const catalog = computed(() => {
    // Establish reactive dependency on locale so entries rebuild on language switch.
    void locale.value;
    const translate = createSettingsSearchTranslator((key, params) => (params ? t(key, params) : t(key)), settingsStore.editorSettings.shortcuts?.executeSql);
    return buildSettingsSearchCatalog({
      isWeb,
      hasSqlServerConnection: hasSqlServerConnection.value,
      sqlServerSpaceConfirmsCompletionEnabled: settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion,
      translate,
    });
  });

  const categoryNav = computed(() => catalog.value.categoryNav);
  const categoryLabels = computed(() => catalog.value.categoryLabels);
  const entries = computed(() => catalog.value.entries);
  const entriesById = computed(() => new Map(entries.value.map((entry) => [entry.id, entry])));
  const quickOpenItems = computed<QuickOpenItem[]>(() => entries.value.map(settingsSearchEntryToQuickOpenItem));

  return {
    categoryNav,
    categoryLabels,
    entries,
    entriesById,
    quickOpenItems,
  };
}

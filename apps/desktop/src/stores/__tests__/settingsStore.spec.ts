import { applySharedLocale, currentLocale, previewLocale, restoreLocalePreview } from "@/i18n";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isProxy } from "vue";
import {
  AI_PROVIDER_PARTNER_PRESETS,
  AI_PROVIDER_VARIANT_PRESETS,
  CC_SWITCH_PROVIDER_ID,
  CC_SWITCH_PROVIDER_PRESET,
  AI_PROVIDER_PRESETS,
  DEFAULT_CUSTOM_THEMES,
  DEFAULT_CUSTOM_THEME_COLORS,
  DEFAULT_EDITOR_SETTINGS,
  type CustomThemeColors,
  EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
  SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
  enforceRightSidebarPanelExclusivity,
  getAiProviderPreset,
  getAiProviderPresetDefaultEndpoint,
  getAiProviderPresetId,
  getAiProviderPresetOption,
  normalizeAiConfig,
  normalizeDesktopSettings,
  normalizeEditorSettings,
  normalizeMcpGlobalPolicy,
  type RightSidebarPanelState,
  transitionRightSidebarPanels,
  WELCOME_PAGE_DEFAULT_VERSION,
  COMPACT_TAB_TITLE_DEFAULT_VERSION,
  COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION,
} from "@/stores/settingsStore";
import type { AiConfigItem } from "@/types/ai";
import { DATA_GRID_DEFAULT_VISIBLE_COPY_EXTRACTORS, DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION, DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION } from "@/lib/dataGrid/dataGridCopyExtractor";
import { DEFAULT_MONO_FONT_FAMILY, TYPOGRAPHY_VERSION, typographyDefaults, DEFAULT_DATA_GRID_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY } from "@/lib/app/appFonts";

describe("normalizeEditorSettings", () => {
  it("defaults sidebar hover to enabled with a 300ms delay and validates saved values", () => {
    const defaults = { sidebarHoverEnabled: true, sidebarHoverDelay: 300 };
    expect(DEFAULT_EDITOR_SETTINGS).toMatchObject(defaults);
    expect(normalizeEditorSettings({})).toMatchObject(defaults);
    expect(normalizeEditorSettings({ sidebarHoverEnabled: false, sidebarHoverDelay: 750 })).toMatchObject({ sidebarHoverEnabled: false, sidebarHoverDelay: 750 });
    expect(normalizeEditorSettings({ sidebarHoverEnabled: "false", sidebarHoverDelay: "500" } as any)).toMatchObject(defaults);
    for (const invalid of [NaN, Infinity, null]) expect(normalizeEditorSettings({ sidebarHoverDelay: invalid } as any).sidebarHoverDelay).toBe(300);
    expect(normalizeEditorSettings({ sidebarHoverDelay: 0 }).sidebarHoverDelay).toBe(100);
    expect(normalizeEditorSettings({ sidebarHoverDelay: 9999 }).sidebarHoverDelay).toBe(2000);
    expect(normalizeEditorSettings({ sidebarHoverDelay: 499.7 }).sidebarHoverDelay).toBe(500);
  });

  it("keeps manual export and toolbar preferences across updates and reloads", async () => {
    const defaults = { defaultExportMode: "immediate", dataGridHideToolbarLabels: false };
    expect(DEFAULT_EDITOR_SETTINGS).toMatchObject(defaults);
    expect(normalizeEditorSettings({})).toMatchObject(defaults);
    expect(normalizeEditorSettings({ defaultExportMode: "invalid", dataGridHideToolbarLabels: "true" } as any)).toMatchObject(defaults);
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    const changes = { defaultExportMode: "queued" as const, dataGridHideToolbarLabels: true };
    settings.updateEditorSettings(changes);
    expect(normalizeEditorSettings(JSON.parse(JSON.stringify(settings.editorSettings)))).toMatchObject(changes);
    settings.updateEditorSettings(defaults as { defaultExportMode: "immediate"; dataGridHideToolbarLabels: boolean });
    expect(settings.editorSettings).toMatchObject(defaults);
  });

  it("defaults dataGridOrderByVisible to true and dataGridWhereRatio to 0.5", () => {
    expect(DEFAULT_EDITOR_SETTINGS.dataGridOrderByVisible).toBe(true);
    expect(DEFAULT_EDITOR_SETTINGS.dataGridWhereRatio).toBe(0.5);
    expect(normalizeEditorSettings({}).dataGridOrderByVisible).toBe(true);
    expect(normalizeEditorSettings({}).dataGridWhereRatio).toBe(0.5);
    expect(normalizeEditorSettings({ dataGridOrderByVisible: false }).dataGridOrderByVisible).toBe(false);
    expect(normalizeEditorSettings({ dataGridWhereRatio: 0.7 }).dataGridWhereRatio).toBe(0.7);
    expect(normalizeEditorSettings({ dataGridWhereRatio: 0.1 as any }).dataGridWhereRatio).toBe(0.5);
    expect(normalizeEditorSettings({ dataGridWhereRatio: 0.95 as any }).dataGridWhereRatio).toBe(0.5);
    expect(normalizeEditorSettings({ dataGridWhereRatio: "0.7" as any }).dataGridWhereRatio).toBe(0.5);
  });

  it("defaults the selection statistic to sum and validates every saved metric", () => {
    expect(DEFAULT_EDITOR_SETTINGS.dataGridSelectionSummaryMetric).toBe("sum");
    expect(normalizeEditorSettings({}).dataGridSelectionSummaryMetric).toBe("sum");
    expect(normalizeEditorSettings({ dataGridSelectionSummaryMetric: "unknown" as any }).dataGridSelectionSummaryMetric).toBe("sum");
    for (const metric of ["sum", "average", "median", "min", "max", "count", "distinct", "cells", "rows"] as const) {
      expect(normalizeEditorSettings({ dataGridSelectionSummaryMetric: metric }).dataGridSelectionSummaryMetric).toBe(metric);
    }
  });

  it("retains only an explicit legacy sidebar value without creating a global default", () => {
    expect(DEFAULT_EDITOR_SETTINGS).not.toHaveProperty("sidebarShowUserAdmin");
    expect(normalizeEditorSettings({})).not.toHaveProperty("sidebarShowUserAdmin");
    for (const visible of [false, true]) {
      expect(normalizeEditorSettings({ sidebarShowUserAdmin: visible }).sidebarShowUserAdmin).toBe(visible);
    }
    expect(normalizeEditorSettings({ sidebarShowUserAdmin: "false" as any })).not.toHaveProperty("sidebarShowUserAdmin");
  });

  it("preserves result export view options across settings updates and reload normalization", async () => {
    const defaults = { dataGridExportInToolbar: false, dataGridLoadAllInToolbar: false, showSaveResult: true, warnIncompleteExport: true };
    expect(normalizeEditorSettings({})).toMatchObject(defaults);
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    const changes = { dataGridExportInToolbar: true, dataGridLoadAllInToolbar: true, showSaveResult: false, warnIncompleteExport: false };
    settings.updateEditorSettings(changes);
    expect(normalizeEditorSettings(JSON.parse(JSON.stringify(settings.editorSettings)))).toMatchObject(changes);
  });

  it("defaults query connection group paths to hidden and validates the toggle", () => {
    expect(DEFAULT_EDITOR_SETTINGS.showConnectionGroupPath).toBe(false);
    expect(normalizeEditorSettings({}).showConnectionGroupPath).toBe(false);
    expect(normalizeEditorSettings({ showConnectionGroupPath: true }).showConnectionGroupPath).toBe(true);
    expect(normalizeEditorSettings({ showConnectionGroupPath: "true" as any }).showConnectionGroupPath).toBe(false);
  });

  it("migrates legacy partial DDL settings before applying and tracking the patch", async () => {
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    settings.updateEditorSettings({ excludeDdlStorage: false } as any);
    expect(settings.editorSettings.includeDdlStorage).toBe(true);
    settings.updateEditorSettings({ includeDdlStorage: false, excludeDdlStorage: false } as any);
    expect(settings.editorSettings.includeDdlStorage).toBe(false);
    expect(settings.editorSettings).not.toHaveProperty("excludeDdlStorage");
  });

  it("migrates the legacy sidebar table click boolean in partial patches", async () => {
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    settings.updateEditorSettings({ sidebarTableClickNavigation: true } as any);
    expect(settings.editorSettings.sidebarTableDoubleClickAction).toBe("new-tab");
    expect(settings.editorSettings).not.toHaveProperty("sidebarTableClickNavigation");
    settings.updateEditorSettings({ sidebarTableClickNavigation: false } as any);
    expect(settings.editorSettings.sidebarTableDoubleClickAction).toBe("default");
    expect(settings.editorSettings).not.toHaveProperty("sidebarTableClickNavigation");
    settings.updateEditorSettings({ sidebarTableDoubleClickAction: "structure", sidebarTableClickNavigation: true } as any);
    expect(settings.editorSettings.sidebarTableDoubleClickAction).toBe("structure");
    expect(settings.editorSettings).not.toHaveProperty("sidebarTableClickNavigation");
  });

  it("migrates DDL storage choices to positive settings without retaining the legacy key", () => {
    const defaults = normalizeEditorSettings({});
    expect(defaults).toMatchObject({ includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false });
    for (const excludeDdlStorage of [true, false]) {
      const migrated = normalizeEditorSettings({ excludeDdlStorage } as any);
      expect(migrated.includeDdlStorage).toBe(!excludeDdlStorage);
      expect(migrated).not.toHaveProperty("excludeDdlStorage");
      expect(normalizeEditorSettings(JSON.parse(JSON.stringify(migrated))).includeDdlStorage).toBe(!excludeDdlStorage);
    }
    expect(normalizeEditorSettings({ includeDdlStorage: true, excludeDdlStorage: true } as any).includeDdlStorage).toBe(true);
    expect(normalizeEditorSettings({ includeDdlStorage: false, excludeDdlStorage: false } as any).includeDdlStorage).toBe(false);
    expect(normalizeEditorSettings({ compactDdlSql: false, separateDdlIndexes: true })).toMatchObject({ compactDdlSql: false, separateDdlIndexes: true });
  });

  it("preserves the compact object browser view and rejects unknown modes", () => {
    expect(normalizeEditorSettings({ objectBrowserViewMode: "compact" }).objectBrowserViewMode).toBe("compact");
    expect(normalizeEditorSettings({ objectBrowserViewMode: "unknown" as any }).objectBrowserViewMode).toBe(DEFAULT_EDITOR_SETTINGS.objectBrowserViewMode);
  });

  it("defaults tab titles to the compact presentation while preserving an explicit opt-out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.compactTabTitle).toBe(true);
    expect(normalizeEditorSettings({}).compactTabTitle).toBe(true);
    expect(normalizeEditorSettings({ compactTabTitle: false }).compactTabTitle).toBe(true);
    expect(normalizeEditorSettings({ compactTabTitle: false, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }).compactTabTitle).toBe(false);
    expect(normalizeEditorSettings({ compactTabTitle: "false" } as any).compactTabTitle).toBe(true);
  });

  it("keeps empty-column hiding opt-in and independent from NULL-only hiding", () => {
    expect(normalizeEditorSettings({})).toMatchObject({ dataGridHideNullColumns: false, dataGridHideEmptyColumns: false });
    expect(normalizeEditorSettings({ dataGridHideNullColumns: true })).toMatchObject({ dataGridHideNullColumns: true, dataGridHideEmptyColumns: false });
    expect(normalizeEditorSettings({ dataGridHideEmptyColumns: true })).toMatchObject({ dataGridHideNullColumns: false, dataGridHideEmptyColumns: true });
    expect(normalizeEditorSettings({ dataGridHideEmptyColumns: "true" } as any).dataGridHideEmptyColumns).toBe(false);
  });
  it("preserves comment-first naming for existing settings and permits opting out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.resultTabPreferComments).toBe(true);
    expect(normalizeEditorSettings({}).resultTabPreferComments).toBe(true);
    expect(normalizeEditorSettings({ resultTabPreferComments: false }).resultTabPreferComments).toBe(false);
    expect(normalizeEditorSettings({ resultTabPreferComments: "false" } as any).resultTabPreferComments).toBe(true);
  });

  it("defaults webLogoPosition to left and validates positions (#11053)", () => {
    expect(DEFAULT_EDITOR_SETTINGS.webLogoPosition).toBe("left");
    expect(normalizeEditorSettings({}).webLogoPosition).toBe("left");
    expect(normalizeEditorSettings({ webLogoPosition: "right" }).webLogoPosition).toBe("right");
    expect(normalizeEditorSettings({ webLogoPosition: "hidden" }).webLogoPosition).toBe("hidden");
    expect(normalizeEditorSettings({ webLogoPosition: "invalid" as any }).webLogoPosition).toBe("left");
    expect(normalizeEditorSettings({ webLogoPosition: undefined }).webLogoPosition).toBe("left");
  });

  it("defaults queryResultExportFileNameSource to result-label and validates options (#12092)", () => {
    expect(DEFAULT_EDITOR_SETTINGS.queryResultExportFileNameSource).toBe("result-label");
    expect(normalizeEditorSettings({}).queryResultExportFileNameSource).toBe("result-label");
    expect(normalizeEditorSettings({ queryResultExportFileNameSource: "tab-title" }).queryResultExportFileNameSource).toBe("tab-title");
    expect(normalizeEditorSettings({ queryResultExportFileNameSource: "result-label" }).queryResultExportFileNameSource).toBe("result-label");
    expect(normalizeEditorSettings({ queryResultExportFileNameSource: "invalid" as any }).queryResultExportFileNameSource).toBe("result-label");
    expect(normalizeEditorSettings({ queryResultExportFileNameSource: undefined }).queryResultExportFileNameSource).toBe("result-label");
  });

  it("defaults aiSqlApplyTargetMode to current and validates options (#12438)", () => {
    expect(DEFAULT_EDITOR_SETTINGS.aiSqlApplyTargetMode).toBe("current");
    expect(normalizeEditorSettings({}).aiSqlApplyTargetMode).toBe("current");
    expect(normalizeEditorSettings({ aiSqlApplyTargetMode: "current" }).aiSqlApplyTargetMode).toBe("current");
    expect(normalizeEditorSettings({ aiSqlApplyTargetMode: "first" }).aiSqlApplyTargetMode).toBe("first");
    expect(normalizeEditorSettings({ aiSqlApplyTargetMode: "new" }).aiSqlApplyTargetMode).toBe("new");
    expect(normalizeEditorSettings({ aiSqlApplyTargetMode: "invalid" as any }).aiSqlApplyTargetMode).toBe("current");
  });

  it("defaults caretBrowsingEnabled to false and normalizes boolean values (#11827)", () => {
    expect(DEFAULT_EDITOR_SETTINGS.caretBrowsingEnabled).toBe(false);
    expect(normalizeEditorSettings({}).caretBrowsingEnabled).toBe(false);
    expect(normalizeEditorSettings({ caretBrowsingEnabled: true }).caretBrowsingEnabled).toBe(true);
    expect(normalizeEditorSettings({ caretBrowsingEnabled: false }).caretBrowsingEnabled).toBe(false);
    expect(normalizeEditorSettings({ caretBrowsingEnabled: "true" as any }).caretBrowsingEnabled).toBe(false);
  });

  it("defaults the welcome page to the workspace overview and honors an explicitly saved intro mode", () => {
    expect(DEFAULT_EDITOR_SETTINGS.welcomePageMode).toBe("workspace");
    expect(normalizeEditorSettings({}).welcomePageMode).toBe("workspace");
    expect(normalizeEditorSettings({ welcomePageMode: "bogus", welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION }).welcomePageMode).toBe("workspace");
    // A persisted intro from the intro-default builds carries no version marker and migrates back.
    expect(normalizeEditorSettings({ welcomePageMode: "intro" }).welcomePageMode).toBe("workspace");
    expect(normalizeEditorSettings({ welcomePageMode: "intro", welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION }).welcomePageMode).toBe("intro");
    expect(normalizeEditorSettings({ welcomePageMode: "workspace", welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION }).welcomePageMode).toBe("workspace");
  });

  it("defaults SQL formatter layout to DBX and preserves an explicitly selected Classic or ClauseNewline layout", () => {
    expect(DEFAULT_EDITOR_SETTINGS.sqlFormatter.layoutStyle).toBe("dbx");
    expect(normalizeEditorSettings({}).sqlFormatter.layoutStyle).toBe("dbx");
    expect(
      normalizeEditorSettings({
        sqlFormatter: { ...DEFAULT_EDITOR_SETTINGS.sqlFormatter, layoutStyle: "classic" },
      }).sqlFormatter.layoutStyle,
    ).toBe("classic");
    expect(
      normalizeEditorSettings({
        sqlFormatter: { ...DEFAULT_EDITOR_SETTINGS.sqlFormatter, layoutStyle: "clauseNewline" },
      }).sqlFormatter.layoutStyle,
    ).toBe("clauseNewline");
  });

  it("defaults compact tab titles on and keeps an explicit choice packed with its version marker", () => {
    expect(DEFAULT_EDITOR_SETTINGS.compactTabTitle).toBe(true);
    // Fresh blobs never saw the old unwrapped default, so they take the marker and the new default.
    expect(normalizeEditorSettings({})).toMatchObject({ compactTabTitle: true, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION });
    // A persisted `false` from the unwrapped-title builds carries no marker and migrates on.
    expect(normalizeEditorSettings({ compactTabTitle: false }).compactTabTitle).toBe(true);
    expect(normalizeEditorSettings({ compactTabTitle: false }).compactTabTitleDefaultVersion).toBe(COMPACT_TAB_TITLE_DEFAULT_VERSION);
    // With the marker the value is the user's own and must survive untouched, including `false`.
    expect(normalizeEditorSettings({ compactTabTitle: false, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }).compactTabTitle).toBe(false);
    expect(normalizeEditorSettings({ compactTabTitle: true, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }).compactTabTitle).toBe(true);
    expect(normalizeEditorSettings({ compactTabTitle: "yes" as any, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }).compactTabTitle).toBe(false);
  });

  it("defaults and sanitizes AI conversation typography independently", () => {
    expect(normalizeEditorSettings({})).toMatchObject({ aiFontFamily: DEFAULT_UI_FONT_FAMILY, aiFontSize: 12 });
    expect(
      normalizeEditorSettings({
        fontFamily: "SQL editor font",
        uiFontFamily: "Interface font",
        aiFontFamily: "  'Atkinson Hyperlegible', sans-serif\n",
        aiFontSize: 17.6,
      }),
    ).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: "'Atkinson Hyperlegible', sans-serif",
      aiFontSize: 18,
    });
    expect(normalizeEditorSettings({ aiFontFamily: null, aiFontSize: 999 } as any)).toMatchObject({ aiFontFamily: DEFAULT_UI_FONT_FAMILY, aiFontSize: 24 });
    expect(normalizeEditorSettings({ aiFontSize: "18" } as any).aiFontSize).toBe(12);
  });

  it("defaults DDL viewing to a dialog and preserves the selected open mode", () => {
    expect(DEFAULT_EDITOR_SETTINGS.ddlOpenMode).toBe("dialog");
    expect(normalizeEditorSettings({}).ddlOpenMode).toBe("dialog");
    expect(normalizeEditorSettings({ ddlOpenMode: "tab" }).ddlOpenMode).toBe("tab");
    expect(normalizeEditorSettings({ ddlOpenMode: "invalid" } as any).ddlOpenMode).toBe("dialog");
  });

  it("defaults DDL display mode to formatted and preserves original (#16751)", () => {
    expect(DEFAULT_EDITOR_SETTINGS.ddlDisplayMode).toBe("formatted");
    expect(normalizeEditorSettings({}).ddlDisplayMode).toBe("formatted");
    expect(normalizeEditorSettings({ ddlDisplayMode: "original" }).ddlDisplayMode).toBe("original");
    expect(normalizeEditorSettings({ ddlDisplayMode: "invalid" } as any).ddlDisplayMode).toBe("formatted");
  });

  it("keeps automatic DDL refresh disabled unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).refreshDdlOnOpen).toBe(false);
    expect(normalizeEditorSettings({ refreshDdlOnOpen: true }).refreshDdlOnOpen).toBe(true);
    expect(normalizeEditorSettings({ refreshDdlOnOpen: false }).refreshDdlOnOpen).toBe(false);
    expect(normalizeEditorSettings({ refreshDdlOnOpen: "true" } as any).refreshDdlOnOpen).toBe(false);
  });

  it("keeps table-info drawer pinning disabled unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).tableInfoDrawerPinned).toBe(false);
    expect(normalizeEditorSettings({ tableInfoDrawerPinned: true }).tableInfoDrawerPinned).toBe(true);
    expect(normalizeEditorSettings({ tableInfoDrawerPinned: false }).tableInfoDrawerPinned).toBe(false);
    expect(normalizeEditorSettings({ tableInfoDrawerPinned: "true" } as any).tableInfoDrawerPinned).toBe(false);
  });

  it("enables SQL variable substitution by default and only preserves booleans", () => {
    expect(normalizeEditorSettings({}).sqlVariableSubstitutionEnabled).toBe(true);
    expect(normalizeEditorSettings({ sqlVariableSubstitutionEnabled: true }).sqlVariableSubstitutionEnabled).toBe(true);
    expect(normalizeEditorSettings({ sqlVariableSubstitutionEnabled: false }).sqlVariableSubstitutionEnabled).toBe(false);
    expect(normalizeEditorSettings({ sqlVariableSubstitutionEnabled: "false" } as any).sqlVariableSubstitutionEnabled).toBe(true);
    expect(normalizeEditorSettings({ sqlVariableSubstitutionEnabled: null } as any).sqlVariableSubstitutionEnabled).toBe(true);
  });

  it("enables source-code SQL restore on paste by default and only preserves booleans", () => {
    expect(DEFAULT_EDITOR_SETTINGS.restoreSqlFromSourcePasteEnabled).toBe(true);
    expect(normalizeEditorSettings({}).restoreSqlFromSourcePasteEnabled).toBe(true);
    expect(normalizeEditorSettings({ restoreSqlFromSourcePasteEnabled: false }).restoreSqlFromSourcePasteEnabled).toBe(false);
    expect(normalizeEditorSettings({ restoreSqlFromSourcePasteEnabled: "false" } as any).restoreSqlFromSourcePasteEnabled).toBe(true);
    expect(normalizeEditorSettings({ restoreSqlFromSourcePasteEnabled: null } as any).restoreSqlFromSourcePasteEnabled).toBe(true);
  });

  it("keeps the quick filter view by default and preserves fixed filter views", () => {
    expect(normalizeEditorSettings({}).dataGridFilterEditorView).toBe("quick");
    expect(normalizeEditorSettings({ dataGridFilterEditorView: "conditions" }).dataGridFilterEditorView).toBe("conditions");
    expect(normalizeEditorSettings({ dataGridFilterEditorView: "text" }).dataGridFilterEditorView).toBe("text");
    expect(normalizeEditorSettings({ dataGridFilterEditorView: "invalid" } as any).dataGridFilterEditorView).toBe("quick");
    expect(normalizeEditorSettings({}).dataGridToolbarLayout).toBe("single");
    expect(normalizeEditorSettings({ dataGridToolbarLayout: "split" }).dataGridToolbarLayout).toBe("split");
    expect(normalizeEditorSettings({ dataGridToolbarLayout: "invalid" } as any).dataGridToolbarLayout).toBe("single");
  });

  it("keeps initial filter editor expansion disabled unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: true }).dataGridKeepFilterEditorExpanded).toBe(true);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: false }).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: "true" } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: null } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: "true", dataGridAutoHideFilterBuilder: false } as any).dataGridKeepFilterEditorExpanded).toBe(false);
  });

  it("normalizes the legacy auto-hide preference into the initial expansion preference", () => {
    expect(normalizeEditorSettings({ dataGridAutoHideFilterBuilder: false } as any).dataGridKeepFilterEditorExpanded).toBe(true);
    expect(normalizeEditorSettings({ dataGridAutoHideFilterBuilder: true } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: false, dataGridAutoHideFilterBuilder: false } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridKeepFilterEditorExpanded: true, dataGridAutoHideFilterBuilder: true } as any).dataGridKeepFilterEditorExpanded).toBe(true);
  });

  it("ignores malformed legacy auto-hide values during expansion normalization", () => {
    expect(normalizeEditorSettings({ dataGridAutoHideFilterBuilder: "false" } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridAutoHideFilterBuilder: 0 } as any).dataGridKeepFilterEditorExpanded).toBe(false);
    expect(normalizeEditorSettings({ dataGridAutoHideFilterBuilder: null } as any).dataGridKeepFilterEditorExpanded).toBe(false);
  });

  it("normalizes persisted tab group names and colors", () => {
    expect(normalizeEditorSettings({}).tabGroupCustomizations).toEqual({});
    expect(
      normalizeEditorSettings({
        tabGroupCustomizations: {
          "connection:local": { name: " Local services ", color: "#E11D48" },
          "database-type:mysql": { name: "", color: "invalid" },
          broken: "value",
        },
      } as any).tabGroupCustomizations,
    ).toEqual({
      "connection:local": { name: "Local services", color: "#e11d48" },
    });
  });

  it("preserves optional UI colors in customThemes and customThemeColors", () => {
    const customColors: CustomThemeColors = {
      ...DEFAULT_CUSTOM_THEME_COLORS,
      schema: "#89b4fa",
      alias: "#f5c2e7",
      background: "#101010",
      foreground: "#f0f0f0",
      activeLine: "#202020",
      selection: "#303030",
      cursor: "#ff00ff",
      gutterBackground: "#151515",
      lineNumber: "#666666",
      matchingBracket: "#444444",
    };
    const normalized = normalizeEditorSettings({
      customThemeColors: customColors,
      customThemes: [
        {
          id: "custom-1",
          name: "My Custom",
          colors: customColors,
          ddlColors: DEFAULT_CUSTOM_THEMES[0].ddlColors,
        },
      ],
    });
    expect(DEFAULT_CUSTOM_THEME_COLORS.schema).toBeUndefined();
    expect(DEFAULT_CUSTOM_THEME_COLORS.alias).toBeUndefined();
    expect(normalized.customThemeColors.schema).toBe("#89b4fa");
    expect(normalized.customThemeColors.alias).toBe("#f5c2e7");
    expect(normalized.customThemeColors.activeLine).toBe("#202020");
    expect(normalized.customThemeColors.selection).toBe("#303030");
    expect(normalized.customThemeColors.cursor).toBe("#ff00ff");
    expect(normalized.customThemeColors.gutterBackground).toBe("#151515");
    expect(normalized.customThemeColors.lineNumber).toBe("#666666");
    expect(normalized.customThemeColors.matchingBracket).toBe("#444444");
    expect(normalized.customThemes[0].colors.schema).toBe("#89b4fa");
    expect(normalized.customThemes[0].colors.alias).toBe("#f5c2e7");
    expect(normalized.customThemes[0].colors.activeLine).toBe("#202020");
    expect(normalized.customThemes[0].colors.gutterBackground).toBe("#151515");
  });

  it("normalizes customThemes when empty or absent by seeding DEFAULT_CUSTOM_THEMES", () => {
    // When customThemes is an empty array
    const normalizedEmpty = normalizeEditorSettings({ customThemes: [] });
    expect(normalizedEmpty.customThemes).toEqual(DEFAULT_CUSTOM_THEMES);
    expect(normalizedEmpty.activeCustomThemeId).toBe("default");

    // When customThemes is absent
    const normalizedAbsent = normalizeEditorSettings({});
    expect(normalizedAbsent.customThemes).toEqual(DEFAULT_CUSTOM_THEMES);
    expect(normalizedAbsent.activeCustomThemeId).toBe("default");

    // When customThemes has invalid activeCustomThemeId, fall back to first theme id
    const customList = [{ id: "my-theme", name: "My Theme", colors: DEFAULT_CUSTOM_THEMES[0].colors, ddlColors: DEFAULT_CUSTOM_THEMES[0].ddlColors }];
    const normalizedInvalidActive = normalizeEditorSettings({
      customThemes: customList,
      activeCustomThemeId: "nonexistent",
    });
    expect(normalizedInvalidActive.customThemes).toHaveLength(1);
    expect(normalizedInvalidActive.activeCustomThemeId).toBe("my-theme");

    // When legacy customThemeColors is provided and customThemes is empty
    const legacyColors = { ...DEFAULT_CUSTOM_THEMES[0].colors, keyword: "#ff0000" };
    const normalizedLegacy = normalizeEditorSettings({
      customThemes: [],
      customThemeColors: legacyColors,
    });
    expect(normalizedLegacy.customThemes).toHaveLength(1);
    expect(normalizedLegacy.customThemes[0].id).toBe("migrated");
    expect(normalizedLegacy.customThemes[0].colors.keyword).toBe("#ff0000");
  });

  it("defaults and bounds the persisted text filter panel height", () => {
    expect(normalizeEditorSettings({}).dataGridTextFilterPanelHeight).toBe(168);
    expect(normalizeEditorSettings({ dataGridTextFilterPanelHeight: 236.4 }).dataGridTextFilterPanelHeight).toBe(236);
    expect(normalizeEditorSettings({ dataGridTextFilterPanelHeight: 20 }).dataGridTextFilterPanelHeight).toBe(96);
    expect(normalizeEditorSettings({ dataGridTextFilterPanelHeight: 900 }).dataGridTextFilterPanelHeight).toBe(420);
  });

  it("defaults and bounds the persisted local filter popover width", () => {
    expect(normalizeEditorSettings({}).localFilterPopoverWidth).toBe(360);
    expect(normalizeEditorSettings({ localFilterPopoverWidth: 412.6 }).localFilterPopoverWidth).toBe(413);
    expect(normalizeEditorSettings({ localFilterPopoverWidth: 120 }).localFilterPopoverWidth).toBe(240);
    expect(normalizeEditorSettings({ localFilterPopoverWidth: 5000 }).localFilterPopoverWidth).toBe(900);
    expect(normalizeEditorSettings({ localFilterPopoverWidth: "wide" }).localFilterPopoverWidth).toBe(360);
  });

  it("keeps data type colors disabled by default and preserves an explicit opt-in", () => {
    expect(normalizeEditorSettings({}).colorizeDataGridCellTypes).toBe(false);
    expect(normalizeEditorSettings({ colorizeDataGridCellTypes: true }).colorizeDataGridCellTypes).toBe(true);
    expect(normalizeEditorSettings({ colorizeDataGridCellTypes: false }).colorizeDataGridCellTypes).toBe(false);
  });

  it("defaults and migrates the data-tab reuse mode", () => {
    expect(normalizeEditorSettings({}).dataTabReuseMode).toBe("same-table");
    expect(normalizeEditorSettings({ dataTabReuseMode: "always-new" }).dataTabReuseMode).toBe("always-new");
    expect(normalizeEditorSettings({ dataTabReuseMode: "active-tab" }).dataTabReuseMode).toBe("active-tab");
    expect(normalizeEditorSettings({ dataTabReuseMode: "invalid" } as any).dataTabReuseMode).toBe("same-table");
    expect(normalizeEditorSettings({ reuseDataTab: false } as any).dataTabReuseMode).toBe("always-new");
    expect(normalizeEditorSettings({ reuseDataTab: true } as any).dataTabReuseMode).toBe("same-table");
  });

  it("keeps adjacent data-tab opening disabled unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).openDataTabsNextToActive).toBe(false);
    expect(normalizeEditorSettings({ openDataTabsNextToActive: true }).openDataTabsNextToActive).toBe(true);
    expect(normalizeEditorSettings({ openDataTabsNextToActive: false }).openDataTabsNextToActive).toBe(false);
    expect(normalizeEditorSettings({ openDataTabsNextToActive: "true" } as any).openDataTabsNextToActive).toBe(false);
    expect(normalizeEditorSettings({ openDataTabsNextToActive: null } as any).openDataTabsNextToActive).toBe(false);
  });

  it("quotes generated SQL identifiers by default and preserves an explicit opt-out", () => {
    expect(normalizeEditorSettings({}).generateSqlQuoteIdentifiers).toBe(true);
    expect(normalizeEditorSettings({ generateSqlQuoteIdentifiers: true }).generateSqlQuoteIdentifiers).toBe(true);
    expect(normalizeEditorSettings({ generateSqlQuoteIdentifiers: false }).generateSqlQuoteIdentifiers).toBe(false);
    expect(normalizeEditorSettings({ generateSqlQuoteIdentifiers: "false" } as any).generateSqlQuoteIdentifiers).toBe(true);
  });

  it("enables data grid striped rows by default and permits opting out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.dataGridStripedRows).toBe(true);
    expect(normalizeEditorSettings({}).dataGridStripedRows).toBe(true);
    expect(normalizeEditorSettings({ dataGridStripedRows: true }).dataGridStripedRows).toBe(true);
    expect(normalizeEditorSettings({ dataGridStripedRows: false }).dataGridStripedRows).toBe(false);
    expect(normalizeEditorSettings({ dataGridStripedRows: "false" } as any).dataGridStripedRows).toBe(true);
    expect(normalizeEditorSettings({ dataGridStripedRows: null } as any).dataGridStripedRows).toBe(true);
  });

  it("keeps SQL-file save formatting disabled unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).formatSqlOnSqlFileSave).toBe(false);
    expect(normalizeEditorSettings({ formatSqlOnSqlFileSave: true }).formatSqlOnSqlFileSave).toBe(true);
    expect(normalizeEditorSettings({ formatSqlOnSqlFileSave: false }).formatSqlOnSqlFileSave).toBe(false);
    expect(normalizeEditorSettings({ formatSqlOnSqlFileSave: "true" } as any).formatSqlOnSqlFileSave).toBe(false);
    expect(normalizeEditorSettings({ formatSqlOnSqlFileSave: null } as any).formatSqlOnSqlFileSave).toBe(false);
  });

  it("defaults and bounds the regular expression match limit", () => {
    expect(normalizeEditorSettings({}).regexMaxMatchCount).toBe(1000);
    expect(normalizeEditorSettings({ regexMaxMatchCount: 2500 }).regexMaxMatchCount).toBe(2500);
    expect(normalizeEditorSettings({ regexMaxMatchCount: 99 }).regexMaxMatchCount).toBe(1000);
    expect(normalizeEditorSettings({ regexMaxMatchCount: Number.POSITIVE_INFINITY }).regexMaxMatchCount).toBe(1000);
    expect(normalizeEditorSettings({ regexMaxMatchCount: Number.NaN }).regexMaxMatchCount).toBe(1000);
  });
  it("defaults and bounds the sidebar indent and font size", () => {
    expect(normalizeEditorSettings({}).sidebarIndent).toBe(16);
    expect(normalizeEditorSettings({}).sidebarFontSize).toBe(14);
    expect(normalizeEditorSettings({ sidebarIndent: 24, sidebarFontSize: 18 }).sidebarIndent).toBe(24);
    expect(normalizeEditorSettings({ sidebarIndent: 24, sidebarFontSize: 18 }).sidebarFontSize).toBe(18);
    expect(normalizeEditorSettings({ sidebarIndent: 999, sidebarFontSize: 1 } as any).sidebarIndent).toBe(32);
    expect(normalizeEditorSettings({ sidebarIndent: 999, sidebarFontSize: 1 } as any).sidebarFontSize).toBe(9);
    expect(normalizeEditorSettings({ sidebarIndent: 1.4, sidebarFontSize: 13.6 } as any).sidebarIndent).toBe(4);
    expect(normalizeEditorSettings({ sidebarIndent: 1.4, sidebarFontSize: 13.6 } as any).sidebarFontSize).toBe(14);
    expect(normalizeEditorSettings({}).sidebarDensity).toBe("default");
    expect(normalizeEditorSettings({ sidebarDensity: "compact" }).sidebarDensity).toBe("compact");
    expect(normalizeEditorSettings({ sidebarDensity: "default" }).sidebarDensity).toBe("default");
    expect(normalizeEditorSettings({ sidebarDensity: "comfortable" } as any).sidebarDensity).toBe("default");
    expect(normalizeEditorSettings({ sidebarDensity: 123 } as any).sidebarDensity).toBe("default");
  });

  it("keeps original connection icons for missing or invalid saved preferences", () => {
    expect(normalizeEditorSettings({}).sidebarConnectionIconStyle).toBe("classic");
    expect(normalizeEditorSettings({ sidebarConnectionIconStyle: "badge" }).sidebarConnectionIconStyle).toBe("badge");
    expect(normalizeEditorSettings({ sidebarConnectionIconStyle: "unknown" } as any).sidebarConnectionIconStyle).toBe("classic");
  });

  it("uses inline comments by default and preserves legacy comment visibility", () => {
    expect(normalizeEditorSettings({}).sidebarObjectInfoMode).toBe("comment-inline");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "comment-aligned" }).sidebarObjectInfoMode).toBe("comment-aligned");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "comment-inline" }).sidebarObjectInfoMode).toBe("comment-inline");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "comment-right" }).sidebarObjectInfoMode).toBe("comment-right");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "size" }).sidebarObjectInfoMode).toBe("size");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "comment-and-size" }).sidebarObjectInfoMode).toBe("comment-and-size");
    expect(normalizeEditorSettings({ sidebarTableCommentLayout: "aligned" } as any).sidebarObjectInfoMode).toBe("comment-aligned");
    expect(normalizeEditorSettings({ sidebarTableCommentLayout: "hidden" } as any).sidebarObjectInfoMode).toBe("hidden");
    expect(normalizeEditorSettings({ sidebarHideTableComments: false } as any).sidebarObjectInfoMode).toBe("comment-inline");
    expect(normalizeEditorSettings({ sidebarHideTableComments: true } as any).sidebarObjectInfoMode).toBe("hidden");
    expect(
      normalizeEditorSettings({
        sidebarHideTableComments: true,
        sidebarShowDatabaseSizes: true,
      } as any).sidebarObjectInfoMode,
    ).toBe("hidden");
    expect(normalizeEditorSettings({ sidebarShowDatabaseSizes: true } as any).sidebarObjectInfoMode).toBe("size");
    expect(normalizeEditorSettings({ sidebarObjectInfoMode: "invalid" } as any).sidebarObjectInfoMode).toBe("comment-inline");
  });

  it("hides connection notes by default and preserves an explicit opt-in", () => {
    expect(normalizeEditorSettings({}).sidebarShowConnectionNotes).toBe(false);
    expect(normalizeEditorSettings({ sidebarShowConnectionNotes: true }).sidebarShowConnectionNotes).toBe(true);
    expect(normalizeEditorSettings({ sidebarShowConnectionNotes: false }).sidebarShowConnectionNotes).toBe(false);
  });

  it("hides connection endpoints by default and normalizes non-boolean values", () => {
    expect(normalizeEditorSettings({}).sidebarShowConnectionEndpoints).toBe(false);
    expect(normalizeEditorSettings({ sidebarShowConnectionEndpoints: true }).sidebarShowConnectionEndpoints).toBe(true);
    expect(normalizeEditorSettings({ sidebarShowConnectionEndpoints: false }).sidebarShowConnectionEndpoints).toBe(false);
    expect(normalizeEditorSettings({ sidebarShowConnectionEndpoints: "yes" } as any).sidebarShowConnectionEndpoints).toBe(false);
  });

  it("shows sidebar tooltips by default and preserves an explicit opt-out", () => {
    expect(normalizeEditorSettings({}).sidebarShowTooltips).toBe(true);
    expect(normalizeEditorSettings({ sidebarShowTooltips: false }).sidebarShowTooltips).toBe(false);
    expect(normalizeEditorSettings({ sidebarShowTooltips: true }).sidebarShowTooltips).toBe(true);
  });

  it("defaults SQL execution to the current statement and migrates legacy execute-all settings", () => {
    expect(normalizeEditorSettings({}).executeMode).toBe("current");
    expect(normalizeEditorSettings({ executeMode: "all" }).executeMode).toBe("current");
    expect(
      normalizeEditorSettings({
        executeMode: "all",
        executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      }).executeMode,
    ).toBe("all");
  });

  it("keeps blank-line execute-all disabled by default and preserves an explicit opt-in", () => {
    expect(normalizeEditorSettings({}).executeAllOnBlankLine).toBe(false);
    expect(normalizeEditorSettings({ executeAllOnBlankLine: false }).executeAllOnBlankLine).toBe(false);
    expect(normalizeEditorSettings({ executeAllOnBlankLine: true }).executeAllOnBlankLine).toBe(true);
  });

  it("enables automatic table aliases by default", () => {
    expect(normalizeEditorSettings({}).autoAliasTables).toBe(true);
  });

  it("preserves legacy column comments by default and accepts an explicit opt-out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.batchColumnSelectionIncludeComments).toBe(true);
    expect(normalizeEditorSettings({}).batchColumnSelectionIncludeComments).toBe(true);
    expect(normalizeEditorSettings({ batchColumnSelectionIncludeComments: false }).batchColumnSelectionIncludeComments).toBe(false);
    expect(normalizeEditorSettings({ batchColumnSelectionIncludeComments: "false" as any }).batchColumnSelectionIncludeComments).toBe(true);
  });

  it("preserves disabled automatic table aliases", () => {
    expect(normalizeEditorSettings({ autoAliasTables: false }).autoAliasTables).toBe(false);
  });

  it("defaults table completion schema qualification to collision and preserves valid modes", () => {
    expect(normalizeEditorSettings({}).tableCompletionSchemaQualification).toBe("collision");
    expect(normalizeEditorSettings({ tableCompletionSchemaQualification: "never" }).tableCompletionSchemaQualification).toBe("never");
    expect(normalizeEditorSettings({ tableCompletionSchemaQualification: "always" }).tableCompletionSchemaQualification).toBe("always");
    expect(normalizeEditorSettings({ tableCompletionSchemaQualification: "invalid" } as any).tableCompletionSchemaQualification).toBe("collision");
  });

  it("enables a trailing space after completion by default and preserves the opt-out", () => {
    expect(normalizeEditorSettings({}).insertSpaceAfterCompletion).toBe(true);
    expect(normalizeEditorSettings({ insertSpaceAfterCompletion: false }).insertSpaceAfterCompletion).toBe(false);
  });

  it("keeps SQL Server space-confirm completion off by default and preserves an explicit opt-in", () => {
    expect(normalizeEditorSettings({}).sqlServerSpaceConfirmsCompletion).toBe(false);
    expect(normalizeEditorSettings({ sqlServerSpaceConfirmsCompletion: true }).sqlServerSpaceConfirmsCompletion).toBe(true);
    expect(normalizeEditorSettings({ sqlServerSpaceConfirmsCompletion: "yes" as unknown as boolean }).sqlServerSpaceConfirmsCompletion).toBe(false);
  });

  it("enables function completion parameter examples by default and preserves an explicit opt-out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.functionCompletionIncludeParams).toBe(true);
    expect(normalizeEditorSettings({}).functionCompletionIncludeParams).toBe(true);
    expect(normalizeEditorSettings({ functionCompletionIncludeParams: false }).functionCompletionIncludeParams).toBe(false);
    expect(normalizeEditorSettings({ functionCompletionIncludeParams: "yes" as unknown as boolean }).functionCompletionIncludeParams).toBe(true);
  });

  it("enables sequence completion by default and preserves an explicit opt-out", () => {
    expect(DEFAULT_EDITOR_SETTINGS.sequenceCompletionEnabled).toBe(true);
    expect(normalizeEditorSettings({}).sequenceCompletionEnabled).toBe(true);
    expect(normalizeEditorSettings({ sequenceCompletionEnabled: false }).sequenceCompletionEnabled).toBe(false);
    expect(normalizeEditorSettings({ sequenceCompletionEnabled: "yes" as unknown as boolean }).sequenceCompletionEnabled).toBe(true);
  });

  it("defaults snippetTriggerKey to tab and preserves valid options while falling back on invalid values", () => {
    expect(normalizeEditorSettings({}).snippetTriggerKey).toBe("tab");
    expect(normalizeEditorSettings({ snippetTriggerKey: "tab" }).snippetTriggerKey).toBe("tab");
    expect(normalizeEditorSettings({ snippetTriggerKey: "space" }).snippetTriggerKey).toBe("space");
    expect(normalizeEditorSettings({ snippetTriggerKey: "both" }).snippetTriggerKey).toBe("both");
    expect(normalizeEditorSettings({ snippetTriggerKey: "enter" as any }).snippetTriggerKey).toBe("tab");
  });

  it("selects the first completion candidate by default and preserves the opt-out", () => {
    expect(normalizeEditorSettings({}).selectFirstCompletionOnOpen).toBe(true);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: true }).selectFirstCompletionOnOpen).toBe(true);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: false }).selectFirstCompletionOnOpen).toBe(false);
    expect(normalizeEditorSettings({ selectFirstCompletionOnOpen: "true" } as any).selectFirstCompletionOnOpen).toBe(true);
  });

  it("defaults sidebar connection sorting to manual order and preserves valid alphabetical modes", () => {
    expect(normalizeEditorSettings({}).sidebarConnectionSortMode).toBe("manual");
    expect(normalizeEditorSettings({ sidebarConnectionSortMode: "asc" }).sidebarConnectionSortMode).toBe("asc");
    expect(normalizeEditorSettings({ sidebarConnectionSortMode: "desc" }).sidebarConnectionSortMode).toBe("desc");
    expect(normalizeEditorSettings({ sidebarConnectionSortMode: "invalid" as any }).sidebarConnectionSortMode).toBe("manual");
  });

  it("shows line numbers by default and preserves an explicit opt-out", () => {
    expect(normalizeEditorSettings({}).showLineNumbers).toBe(true);
    expect(normalizeEditorSettings({ showLineNumbers: false }).showLineNumbers).toBe(false);
    expect(normalizeEditorSettings({ showLineNumbers: "false" } as any).showLineNumbers).toBe(true);
  });

  it("shows the current statement frame by default", () => {
    expect(normalizeEditorSettings({}).showCurrentStatementFrame).toBe(true);
  });

  it("preserves disabled current statement frames", () => {
    expect(normalizeEditorSettings({ showCurrentStatementFrame: false }).showCurrentStatementFrame).toBe(false);
  });

  it("shows INSERT value column hints by default", () => {
    expect(normalizeEditorSettings({}).showInsertValueHints).toBe(true);
  });

  it("preserves disabled INSERT value column hints", () => {
    expect(normalizeEditorSettings({ showInsertValueHints: false }).showInsertValueHints).toBe(false);
  });

  it("keeps SQL semantic diagnostics in auto mode and disabled by default", () => {
    const settings = normalizeEditorSettings({});
    expect(settings.sqlSemanticDiagnosticsMode).toBe("auto");
    expect(settings.sqlSemanticDiagnosticsEnabled).toBe(false);
  });

  it("preserves explicit SQL semantic diagnostics modes", () => {
    expect(normalizeEditorSettings({ sqlSemanticDiagnosticsMode: "enabled" }).sqlSemanticDiagnosticsEnabled).toBe(true);
    expect(normalizeEditorSettings({ sqlSemanticDiagnosticsMode: "disabled" }).sqlSemanticDiagnosticsEnabled).toBe(false);
  });

  it("migrates legacy SQL semantic diagnostics booleans to explicit modes", () => {
    expect(normalizeEditorSettings({ sqlSemanticDiagnosticsEnabled: true } as any).sqlSemanticDiagnosticsMode).toBe("enabled");
    expect(normalizeEditorSettings({ sqlSemanticDiagnosticsEnabled: false } as any).sqlSemanticDiagnosticsMode).toBe("disabled");
  });

  it("defaults the transaction commit mode to auto and preserves manual", () => {
    expect(normalizeEditorSettings({}).defaultTransactionMode).toBe("auto");
    expect(normalizeEditorSettings({ defaultTransactionMode: "manual" }).defaultTransactionMode).toBe("manual");
    expect(normalizeEditorSettings({ defaultTransactionMode: "bogus" } as any).defaultTransactionMode).toBe("auto");
  });

  it("defaults update downloads to the official source", () => {
    expect(normalizeEditorSettings({}).updateDownloadSource).toBe("official");
  });

  it("migrates legacy update opt-outs without overriding explicit category settings", () => {
    expect(normalizeEditorSettings({}).autoDownloadUpdates).toBe(true);
    expect(normalizeEditorSettings({ autoDownloadUpdates: true }).autoDownloadUpdates).toBe(true);
    expect(normalizeEditorSettings({ autoDownloadUpdates: false }).autoDownloadUpdates).toBe(false);
    expect(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdateDrivers).toBe(true);
    expect(normalizeEditorSettings({ updateNotificationsEnabled: false }).autoUpdateApp).toBe(false);
    expect(normalizeEditorSettings({ updateNotificationsEnabled: false }).autoUpdateDrivers).toBe(false);
    expect(normalizeEditorSettings({ updateNotificationsEnabled: false }).autoUpdateJdbc).toBe(false);
    expect(normalizeEditorSettings({ updateNotificationsEnabled: false }).autoUpdateMcp).toBe(false);
    expect(normalizeEditorSettings({ updateNotificationsEnabled: false }).autoUpdatePlugins).toBe(false);
    expect(normalizeEditorSettings({ autoUpdateApp: false }).autoDownloadUpdates).toBe(false);
  });

  it("preserves explicit editor themes from saved settings", () => {
    expect(normalizeEditorSettings({ theme: "xcode" }).theme).toBe("xcode");
    expect(normalizeEditorSettings({ theme: "one-dark" }).theme).toBe("one-dark");
    expect(normalizeEditorSettings({ theme: "custom" }).theme).toBe("custom");
  });

  it("restores all open tabs on launch by default", () => {
    expect(normalizeEditorSettings({}).openTabsRestoreMode).toBe("all");
  });

  it("preserves explicit open tab restore modes", () => {
    expect(normalizeEditorSettings({ openTabsRestoreMode: "pinned" }).openTabsRestoreMode).toBe("pinned");
    expect(normalizeEditorSettings({ openTabsRestoreMode: "none" }).openTabsRestoreMode).toBe("none");
    expect(normalizeEditorSettings({ openTabsRestoreMode: "invalid" as any }).openTabsRestoreMode).toBe("all");
  });

  it("migrates legacy open tab restore booleans", () => {
    expect(normalizeEditorSettings({ restoreOpenTabsOnLaunch: false } as any).openTabsRestoreMode).toBe("none");
    expect(normalizeEditorSettings({ restoreOpenTabsOnLaunch: true } as any).openTabsRestoreMode).toBe("all");
  });

  it("keeps auto-reload of restored data tabs off unless explicitly enabled", () => {
    expect(normalizeEditorSettings({}).autoReloadRestoredDataTabsOnOpen).toBe(false);
    expect(normalizeEditorSettings({ autoReloadRestoredDataTabsOnOpen: true }).autoReloadRestoredDataTabsOnOpen).toBe(true);
    expect(normalizeEditorSettings({ autoReloadRestoredDataTabsOnOpen: "true" as any }).autoReloadRestoredDataTabsOnOpen).toBe(false);
    expect(normalizeEditorSettings({ autoReloadRestoredDataTabsOnOpen: undefined }).autoReloadRestoredDataTabsOnOpen).toBe(false);
  });

  it("defaults the delete-time tab handling to closing tabs and preserves explicit modes", () => {
    expect(normalizeEditorSettings({}).deleteConnectionTabHandlingMode).toBe("close-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-sql-tabs" }).deleteConnectionTabHandlingMode).toBe("keep-sql-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-pinned-sql-tabs" }).deleteConnectionTabHandlingMode).toBe("keep-pinned-sql-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-all-tabs" }).deleteConnectionTabHandlingMode).toBe("keep-all-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "invalid" as any }).deleteConnectionTabHandlingMode).toBe("close-tabs");
    // 早期试验值收敛到最接近的正式取值。
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-tabs" } as any).deleteConnectionTabHandlingMode).toBe("keep-sql-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-pinned" } as any).deleteConnectionTabHandlingMode).toBe("keep-pinned-sql-tabs");
    expect(normalizeEditorSettings({ deleteConnectionTabHandlingMode: "keep-all" } as any).deleteConnectionTabHandlingMode).toBe("keep-all-tabs");
  });

  it("defaults DeepLink confirmation to always and maps the legacy boolean switch", () => {
    // 默认都要确认：深链打开连接仍然要用户在弹窗里确认一次。
    expect(normalizeEditorSettings({}).deepLinkConnectionConfirmMode).toBe("always");
    for (const mode of ["always", "create", "update", "all"] as const) {
      expect(normalizeEditorSettings({ deepLinkConnectionConfirmMode: mode }).deepLinkConnectionConfirmMode).toBe(mode);
    }
    // 上一版的布尔开关只覆盖新建连接，true 收敛成 create。
    expect(normalizeEditorSettings({ deepLinkConnectionAutoCreate: true } as any).deepLinkConnectionConfirmMode).toBe("create");
    expect(normalizeEditorSettings({ deepLinkConnectionAutoCreate: false } as any).deepLinkConnectionConfirmMode).toBe("always");
    // 非法值一律回落默认值。
    expect(normalizeEditorSettings({ deepLinkConnectionConfirmMode: "sometimes" } as any).deepLinkConnectionConfirmMode).toBe("always");
  });

  it("keeps duplicate tab titles on ordinal by default and accepts the connection-name mode", () => {
    // 老配置文件没有这个字段时保持历史行为（序号），升级不该改变已有标签栏。
    expect(normalizeEditorSettings({}).duplicateTabTitleMode).toBe("ordinal");
    expect(DEFAULT_EDITOR_SETTINGS.duplicateTabTitleMode).toBe("ordinal");
    expect(normalizeEditorSettings({ duplicateTabTitleMode: "ordinal" }).duplicateTabTitleMode).toBe("ordinal");
    expect(normalizeEditorSettings({ duplicateTabTitleMode: "connection" }).duplicateTabTitleMode).toBe("connection");
    // 非法值（含旧版布尔/数字）一律回落默认值。
    for (const invalid of ["connection-name", "", null, true, 1] as unknown[]) {
      expect(normalizeEditorSettings({ duplicateTabTitleMode: invalid } as any).duplicateTabTitleMode).toBe("ordinal");
    }
  });

  it("keeps connection tab titles on connection name by default and accepts user-at-connection", () => {
    expect(normalizeEditorSettings({}).connectionTabTitleFormat).toBe("connection");
    expect(DEFAULT_EDITOR_SETTINGS.connectionTabTitleFormat).toBe("connection");
    expect(normalizeEditorSettings({ connectionTabTitleFormat: "connection" }).connectionTabTitleFormat).toBe("connection");
    expect(normalizeEditorSettings({ connectionTabTitleFormat: "user-at-connection" }).connectionTabTitleFormat).toBe("user-at-connection");
    for (const invalid of ["user@connection", "", null, true, 1] as unknown[]) {
      expect(normalizeEditorSettings({ connectionTabTitleFormat: invalid } as any).connectionTabTitleFormat).toBe("connection");
    }
  });

  it("remembers connection databases by default and sanitizes the stored map", () => {
    expect(normalizeEditorSettings({}).rememberConnectionDatabaseOnDelete).toBe(true);
    expect(normalizeEditorSettings({ rememberConnectionDatabaseOnDelete: false }).rememberConnectionDatabaseOnDelete).toBe(false);
    expect(normalizeEditorSettings({ rememberConnectionDatabaseOnDelete: "true" } as any).rememberConnectionDatabaseOnDelete).toBe(true);
    expect(normalizeEditorSettings({ rememberedConnectionDatabases: { prod: { database: "app", dbType: "postgres" } } }).rememberedConnectionDatabases).toEqual({ prod: { database: "app", dbType: "postgres" } });
    // 空名、缺库名/类型、以及非对象条目全部丢弃。
    expect(
      normalizeEditorSettings({
        rememberedConnectionDatabases: {
          "  ": { database: "app", dbType: "postgres" },
          dev: { database: "shop", dbType: "mysql" },
          noDb: { database: "   ", dbType: "mysql" },
          noType: { database: "shop" },
          legacyString: "shop",
          bad: 3,
          other: null,
        },
      } as any).rememberedConnectionDatabases,
    ).toEqual({ dev: { database: "shop", dbType: "mysql" } });
    expect(normalizeEditorSettings({ rememberedConnectionDatabases: [] } as any).rememberedConnectionDatabases).toEqual({});
    expect(normalizeEditorSettings({ rememberedConnectionDatabases: "prod" } as any).rememberedConnectionDatabases).toEqual({});
  });

  it("keeps unsaved SQL drafts on quit by default and preserves explicit modes", () => {
    expect(normalizeEditorSettings({}).appCloseUnsavedTabsMode).toBe("keep-drafts");
    expect(normalizeEditorSettings({ appCloseUnsavedTabsMode: "prompt" }).appCloseUnsavedTabsMode).toBe("prompt");
    expect(normalizeEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" }).appCloseUnsavedTabsMode).toBe("keep-drafts");
    expect(normalizeEditorSettings({ appCloseUnsavedTabsMode: "invalid" as any }).appCloseUnsavedTabsMode).toBe("keep-drafts");
  });

  it.each(["zh-CN", "zh-TW", "en", "ja"] as const)("uses the %s locale for missing and reset download sources only", async (locale) => {
    const initial = currentLocale();
    try {
      await applySharedLocale(locale);
      const expected = locale.startsWith("zh-") ? "cnb" : "official";
      expect(DEFAULT_EDITOR_SETTINGS.updateDownloadSource).toBe(expected);
      expect(normalizeEditorSettings({}).updateDownloadSource).toBe(expected);
      expect(normalizeEditorSettings({ updateDownloadSource: "official" }).updateDownloadSource).toBe("official");
      expect(normalizeEditorSettings({ updateDownloadSource: "cnb" }).updateDownloadSource).toBe("cnb");
    } finally {
      await applySharedLocale(initial);
    }
  });

  it("keeps the saved language default during a temporary language preview", async () => {
    const initial = DEFAULT_EDITOR_SETTINGS.updateDownloadSource;
    try {
      await previewLocale(initial === "official" ? "zh-CN" : "en");
      expect(normalizeEditorSettings({}).updateDownloadSource).toBe(initial);
    } finally {
      await restoreLocalePreview();
    }
  });

  it("preserves CNB, migrates AtomGit to CNB, and rejects invalid values", () => {
    expect(normalizeEditorSettings({ updateDownloadSource: "cnb" }).updateDownloadSource).toBe("cnb");
    expect(normalizeEditorSettings({ updateDownloadSource: "atomgit" as any }).updateDownloadSource).toBe("cnb");
    expect(normalizeEditorSettings({ updateDownloadSource: "mirror" as any }).updateDownloadSource).toBe("official");
  });

  it("defaults data grid search to row filtering and preserves highlight mode", () => {
    expect(normalizeEditorSettings({}).dataGridSearchMode).toBe("filter");
    expect(normalizeEditorSettings({ dataGridSearchMode: "highlight" }).dataGridSearchMode).toBe("highlight");
    expect(normalizeEditorSettings({ dataGridSearchMode: "invalid" as any }).dataGridSearchMode).toBe("filter");
  });

  it("defaults double-click inside a string to selecting the whole value and preserves word mode", () => {
    expect(normalizeEditorSettings({}).doubleClickStringSelectionMode).toBe("content");
    expect(normalizeEditorSettings({ doubleClickStringSelectionMode: "word" }).doubleClickStringSelectionMode).toBe("word");
    expect(normalizeEditorSettings({ doubleClickStringSelectionMode: "invalid" as any }).doubleClickStringSelectionMode).toBe("content");
  });

  it("defaults the data grid row number column to the view position and preserves original row numbers", () => {
    expect(normalizeEditorSettings({}).dataGridRowNumberMode).toBe("view");
    expect(normalizeEditorSettings({ dataGridRowNumberMode: "source" }).dataGridRowNumberMode).toBe("source");
    expect(normalizeEditorSettings({ dataGridRowNumberMode: "invalid" as any }).dataGridRowNumberMode).toBe("view");
  });

  it("defaults the global data grid copy preference and preserves valid choices", () => {
    expect(normalizeEditorSettings({}).dataGridCopyExtractor).toBe("smart");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "smart" }).dataGridCopyExtractor).toBe("smart");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "raw" }).dataGridCopyExtractor).toBe("raw");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "tsv" }).dataGridCopyExtractor).toBe("tsv");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "sql-updates" }).dataGridCopyExtractor).toBe("sql-updates");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "markdown" }).dataGridCopyExtractor).toBe("markdown");
    expect(normalizeEditorSettings({ dataGridCopyExtractor: "invalid" as any }).dataGridCopyExtractor).toBe("smart");
  });

  it("normalizes the persisted Smart Copy single-column format", () => {
    expect(normalizeEditorSettings({}).dataGridSmartSingleColumnFormat).toBe("default");
    expect(normalizeEditorSettings({ dataGridSmartSingleColumnFormat: "json" }).dataGridSmartSingleColumnFormat).toBe("json");
    expect(normalizeEditorSettings({ dataGridSmartSingleColumnFormat: "sql-inserts" as any }).dataGridSmartSingleColumnFormat).toBe("default");
    expect(normalizeEditorSettings({ dataGridSmartSingleColumnFormat: "invalid" as any }).dataGridSmartSingleColumnFormat).toBe("default");
  });

  it("normalizes persistent extractor configuration fail-fast defaults", () => {
    const defaults = normalizeEditorSettings({}).dataGridExtractorOptions;
    expect(defaults.dsv).toMatchObject({
      columnSeparator: ",",
      rowSeparator: "\n",
      quote: '"',
      quotePolicy: "minimal",
    });
    expect(defaults.valueFormat).toBe("default");
    expect(normalizeEditorSettings({}).dataGridVisibleCopyExtractors).toEqual(DATA_GRID_DEFAULT_VISIBLE_COPY_EXTRACTORS);
    expect(defaults.sql).toMatchObject({
      skipComputedColumns: true,
      skipGeneratedColumns: true,
      insertMode: "merged",
    });

    const configured = normalizeEditorSettings({
      dataGridExtractorOptions: {
        dsv: { ...defaults.dsv, columnSeparator: "|", quotePolicy: "always" },
        sql: { ...defaults.sql, insertMode: "row-by-row" },
        json: { pretty: false },
      },
    }).dataGridExtractorOptions;
    expect(configured.dsv.columnSeparator).toBe("|");
    expect(configured.dsv.quotePolicy).toBe("always");
    expect(configured.sql.insertMode).toBe("row-by-row");
    expect(configured.json.pretty).toBe(false);
    const visible = normalizeEditorSettings({ dataGridVisibleCopyExtractorsMigrationVersion: DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION, dataGridVisibleCopyExtractors: ["php", "php", "unknown"] }).dataGridVisibleCopyExtractors;
    expect(visible).toEqual(["php"]);
    expect(normalizeEditorSettings({ dataGridVisibleCopyExtractors: [] }).dataGridVisibleCopyExtractors).toEqual([]);
  });

  it("adds SQL DELETE to legacy visible copy formats without restoring hidden formats", () => {
    const legacy = normalizeEditorSettings({ dataGridVisibleCopyExtractors: ["raw", "php"] });
    expect(legacy.dataGridVisibleCopyExtractors).toEqual(["raw", "sql-deletes", "php"]);
    expect(legacy.dataGridVisibleCopyExtractorsMigrationVersion).toBe(DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION);

    const current = normalizeEditorSettings({
      dataGridVisibleCopyExtractorsMigrationVersion: DATA_GRID_VISIBLE_COPY_EXTRACTORS_MIGRATION_VERSION,
      dataGridVisibleCopyExtractors: ["raw", "php"],
    });
    expect(current.dataGridVisibleCopyExtractors).toEqual(["raw", "php"]);

    const intentionallyEmpty = normalizeEditorSettings({ dataGridVisibleCopyExtractors: [] });
    expect(intentionallyEmpty.dataGridVisibleCopyExtractors).toEqual([]);
  });

  it("migrates the legacy NULL clipboard sentinel once", () => {
    const legacy = normalizeEditorSettings({
      dataGridExtractorOptions: {
        dsv: { ...DEFAULT_EDITOR_SETTINGS.dataGridExtractorOptions.dsv, nullText: "NULL" },
      },
    });
    expect(legacy.dataGridExtractorOptions.dsv.nullText).toBe("");
    expect(legacy.dataGridExtractorOptionsMigrationVersion).toBe(DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION);

    const configured = normalizeEditorSettings({
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
      dataGridExtractorOptions: {
        dsv: { ...DEFAULT_EDITOR_SETTINGS.dataGridExtractorOptions.dsv, nullText: "NULL" },
      },
    });
    expect(configured.dataGridExtractorOptions.dsv.nullText).toBe("NULL");
  });

  it("restores the copy extractor database-name opt-in default when migrating to v3 (#12146)", () => {
    const legacy = normalizeEditorSettings({
      dataGridExtractorOptionsMigrationVersion: 2,
      dataGridExtractorOptions: { sql: { includeDatabaseName: false } },
    });
    // v2 中被重置为 false 的历史配置重新恢复为新默认：复制/导出 SQL 默认带库名/模式名
    expect(legacy.dataGridExtractorOptions.sql.includeDatabaseName).toBe(true);
    expect(legacy.dataGridExtractorOptionsMigrationVersion).toBe(DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION);

    const currentExplicitFalse = normalizeEditorSettings({
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
      dataGridExtractorOptions: { sql: { includeDatabaseName: false } },
    });
    // v3 迁移之后用户的显式取消勾选必须被保留
    expect(currentExplicitFalse.dataGridExtractorOptions.sql.includeDatabaseName).toBe(false);

    const currentExplicitTrue = normalizeEditorSettings({
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
      dataGridExtractorOptions: { sql: { includeDatabaseName: true } },
    });
    expect(currentExplicitTrue.dataGridExtractorOptions.sql.includeDatabaseName).toBe(true);
  });

  it("defaults retained result runs to tiled tabs and preserves list mode", () => {
    expect(normalizeEditorSettings({}).resultRunDisplayMode).toBe("tabs");
    expect(normalizeEditorSettings({ resultRunDisplayMode: "list" }).resultRunDisplayMode).toBe("list");
    expect(normalizeEditorSettings({ resultRunDisplayMode: "invalid" as any }).resultRunDisplayMode).toBe("tabs");
  });

  it("keeps the DDL button visible unless explicitly disabled", () => {
    expect(normalizeEditorSettings({}).showQueryResultDdlButton).toBe(true);
    expect(normalizeEditorSettings({ showQueryResultDdlButton: false }).showQueryResultDdlButton).toBe(false);
    expect(normalizeEditorSettings({ showQueryResultDdlButton: "false" } as any).showQueryResultDdlButton).toBe(true);
  });

  it("defaults multi-statement execution to the result table and preserves the summary option", () => {
    expect(normalizeEditorSettings({}).multiStatementDefaultView).toBe("result");
    expect(normalizeEditorSettings({ multiStatementDefaultView: "summary" }).multiStatementDefaultView).toBe("summary");
    expect(normalizeEditorSettings({ multiStatementDefaultView: "invalid" as any }).multiStatementDefaultView).toBe("result");
  });

  it("defaults execution plan view to canvas and preserves valid options", () => {
    expect(normalizeEditorSettings({}).defaultExplainView).toBe("canvas");
    expect(normalizeEditorSettings({ defaultExplainView: "table" }).defaultExplainView).toBe("table");
    expect(normalizeEditorSettings({ defaultExplainView: "tree" }).defaultExplainView).toBe("tree");
    expect(normalizeEditorSettings({ defaultExplainView: "summary" }).defaultExplainView).toBe("summary");
    expect(normalizeEditorSettings({ defaultExplainView: "raw" }).defaultExplainView).toBe("raw");
    expect(normalizeEditorSettings({ defaultExplainView: "invalid" as any }).defaultExplainView).toBe("canvas");
  });

  it("defaults persistent data grid view options off and preserves enabled values", () => {
    const defaults = normalizeEditorSettings({});
    expect(defaults.dataGridMultiRowTranspose).toBe(false);
    expect(defaults.dataGridHideNullColumns).toBe(false);
    expect(defaults.dataGridBooleanDisplayMode).toBe("dropdown");

    const enabled = normalizeEditorSettings({
      dataGridMultiRowTranspose: true,
      dataGridHideNullColumns: true,
      dataGridBooleanDisplayMode: "dropdown",
    });
    expect(enabled.dataGridMultiRowTranspose).toBe(true);
    expect(enabled.dataGridHideNullColumns).toBe(true);
    expect(enabled.dataGridBooleanDisplayMode).toBe("dropdown");

    const invalid = normalizeEditorSettings({
      dataGridMultiRowTranspose: "true" as any,
      dataGridHideNullColumns: 1 as any,
      dataGridBooleanDisplayMode: "invalid" as any,
    });
    expect(invalid.dataGridMultiRowTranspose).toBe(false);
    expect(invalid.dataGridHideNullColumns).toBe(false);
    expect(invalid.dataGridBooleanDisplayMode).toBe("dropdown");
  });

  it("normalizes the persistent data grid column width mode", () => {
    expect(DEFAULT_EDITOR_SETTINGS.dataGridColumnWidthMode).toBe("content");
    expect(normalizeEditorSettings({}).dataGridColumnWidthMode).toBe("content");
    expect(normalizeEditorSettings({ dataGridColumnWidthMode: "fill" }).dataGridColumnWidthMode).toBe("fill");
    expect(normalizeEditorSettings({ dataGridColumnWidthMode: "content" }).dataGridColumnWidthMode).toBe("content");
    expect(normalizeEditorSettings({ dataGridColumnWidthMode: "invalid" as any }).dataGridColumnWidthMode).toBe("content");
  });

  it("defaults the cell detail hover button on and preserves only boolean values", () => {
    expect(normalizeEditorSettings({}).dataGridCellDetailButtonVisible).toBe(true);
    expect(normalizeEditorSettings({ dataGridCellDetailButtonVisible: true }).dataGridCellDetailButtonVisible).toBe(true);
    expect(normalizeEditorSettings({ dataGridCellDetailButtonVisible: false }).dataGridCellDetailButtonVisible).toBe(false);

    for (const invalidValue of [0, 1, "false", null]) {
      expect(normalizeEditorSettings({ dataGridCellDetailButtonVisible: invalidValue as never }).dataGridCellDetailButtonVisible).toBe(true);
    }
  });

  it("defaults cell detail dialog default off and preserves only boolean values", () => {
    expect(normalizeEditorSettings({}).dataGridCellDetailDialogDefault).toBe(false);
    expect(normalizeEditorSettings({ dataGridCellDetailDialogDefault: true }).dataGridCellDetailDialogDefault).toBe(true);
    expect(normalizeEditorSettings({ dataGridCellDetailDialogDefault: false }).dataGridCellDetailDialogDefault).toBe(false);

    for (const invalidValue of [0, 1, "true", null]) {
      expect(normalizeEditorSettings({ dataGridCellDetailDialogDefault: invalidValue as never }).dataGridCellDetailDialogDefault).toBe(false);
    }
  });

  it("defaults the crosshair highlight off and preserves only boolean values", () => {
    expect(normalizeEditorSettings({}).dataGridCrosshairHighlight).toBe(false);
    expect(normalizeEditorSettings({ dataGridCrosshairHighlight: true }).dataGridCrosshairHighlight).toBe(true);
    expect(normalizeEditorSettings({ dataGridCrosshairHighlight: false }).dataGridCrosshairHighlight).toBe(false);

    for (const invalidValue of [0, 1, "true", null]) {
      expect(normalizeEditorSettings({ dataGridCrosshairHighlight: invalidValue as never }).dataGridCrosshairHighlight).toBe(false);
    }
  });

  it("defaults crosshair row and column backgrounds empty and normalizes custom colors", () => {
    expect(normalizeEditorSettings({}).dataGridCrosshairRowBg).toBe("");
    expect(normalizeEditorSettings({}).dataGridCrosshairColBg).toBe("");
    expect(normalizeEditorSettings({ dataGridCrosshairRowBg: " #aec3e0 \n", dataGridCrosshairColBg: " #8eaad2 " }).dataGridCrosshairRowBg).toBe("#aec3e0");
    expect(normalizeEditorSettings({ dataGridCrosshairRowBg: " #aec3e0 \n", dataGridCrosshairColBg: " #8eaad2 " }).dataGridCrosshairColBg).toBe("#8eaad2");
    expect(normalizeEditorSettings({ dataGridCrosshairRowBg: null as never, dataGridCrosshairColBg: null as never }).dataGridCrosshairRowBg).toBe("");
    expect(normalizeEditorSettings({ dataGridCrosshairRowBg: null as never, dataGridCrosshairColBg: null as never }).dataGridCrosshairColBg).toBe("");
  });

  it("defaults zebra row background empty and normalizes custom color", () => {
    expect(normalizeEditorSettings({}).dataGridZebraRowBg).toBe("");
    expect(normalizeEditorSettings({ dataGridZebraRowBg: " #334455 \n" }).dataGridZebraRowBg).toBe("#334455");
    expect(normalizeEditorSettings({ dataGridZebraRowBg: null as never }).dataGridZebraRowBg).toBe("");
  });

  it("defaults the data grid font and preserves a custom font family", () => {
    expect(normalizeEditorSettings({}).tableFontFamily).toBe(DEFAULT_DATA_GRID_FONT_FAMILY);
    expect(normalizeEditorSettings({ tableFontFamily: "'IBM Plex Mono', monospace" }).tableFontFamily).toBe("'IBM Plex Mono', monospace");
    expect(normalizeEditorSettings({ tableFontFamily: "   " }).tableFontFamily).toBe(DEFAULT_DATA_GRID_FONT_FAMILY);
  });

  it("migrates persisted legacy proportional default font families", async () => {
    const legacyUiFontFamily = `"Geist Variable", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif`;
    const legacyDataGridFontFamily = `"Geist Variable Tabular", "Geist Variable", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;

    expect(normalizeEditorSettings({ uiFontFamily: legacyUiFontFamily }).uiFontFamily).toBe(DEFAULT_UI_FONT_FAMILY);
    expect(normalizeEditorSettings({ tableFontFamily: legacyDataGridFontFamily }).tableFontFamily).toBe(DEFAULT_DATA_GRID_FONT_FAMILY);
    expect(normalizeEditorSettings({ uiFontFamily: `"Aptos", ${legacyUiFontFamily}` }).uiFontFamily).toBe(`"Aptos", ${legacyUiFontFamily}`);
    expect(normalizeEditorSettings({ uiFontFamily: "constructor", tableFontFamily: "__proto__" })).toMatchObject({ uiFontFamily: "constructor", tableFontFamily: "__proto__" });

    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    settings.updateEditorSettings({ uiFontFamily: legacyUiFontFamily, tableFontFamily: legacyDataGridFontFamily });
    expect(settings.editorSettings.uiFontFamily).toBe(DEFAULT_UI_FONT_FAMILY);
    expect(settings.editorSettings.tableFontFamily).toBe(DEFAULT_DATA_GRID_FONT_FAMILY);
  });

  it("defaults the editor font with CJK fallbacks and migrates legacy default presets", () => {
    expect(normalizeEditorSettings({}).fontFamily).toBe(DEFAULT_MONO_FONT_FAMILY);
    expect(
      normalizeEditorSettings({
        fontFamily: "'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', monospace",
      }).fontFamily,
    ).toBe(DEFAULT_MONO_FONT_FAMILY);
    expect(
      normalizeEditorSettings({
        fontFamily: `'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'JetBrains Mono', "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace`,
      }).fontFamily,
    ).toBe(DEFAULT_MONO_FONT_FAMILY);
    expect(normalizeEditorSettings({ fontFamily: "'Custom Mono', monospace" }).fontFamily).toBe("'Custom Mono', monospace");
    expect(normalizeEditorSettings({ fontFamily: "   " }).fontFamily).toBe(DEFAULT_MONO_FONT_FAMILY);
  });

  it("shows cell detail metadata by default and preserves collapsed state", () => {
    expect(normalizeEditorSettings({}).cellDetailMetadataCollapsed).toBe(false);
    expect(normalizeEditorSettings({ cellDetailMetadataCollapsed: true }).cellDetailMetadataCollapsed).toBe(true);
  });

  it("normalizes the global query timeout and inherited connection ids", () => {
    expect(normalizeEditorSettings({}).globalConnectTimeoutSecs).toBe(10);
    expect(normalizeEditorSettings({ globalConnectTimeoutSecs: 0 }).globalConnectTimeoutSecs).toBe(1);
    expect(normalizeEditorSettings({}).globalQueryTimeoutSecs).toBe(60);
    expect(normalizeEditorSettings({ queryTimeoutSecs: 45 } as any).globalQueryTimeoutSecs).toBe(45);
    expect(normalizeEditorSettings({ globalQueryTimeoutSecs: -1 }).globalQueryTimeoutSecs).toBe(0);
    expect(normalizeEditorSettings({ globalQueryTimeoutSecs: 301 }).globalQueryTimeoutSecs).toBe(301);
    expect(normalizeEditorSettings({ globalQueryTimeoutSecs: 3600 }).globalQueryTimeoutSecs).toBe(3600);
    expect(normalizeEditorSettings({ globalQueryTimeoutSecs: 3601 }).globalQueryTimeoutSecs).toBe(3600);
    expect(normalizeEditorSettings({ connectTimeoutInheritConnectionIds: ["one", "one", " ", "two"] }).connectTimeoutInheritConnectionIds).toEqual(["one", "two"]);
    expect(normalizeEditorSettings({ queryTimeoutInheritConnectionIds: ["one", "one", " ", "two"] }).queryTimeoutInheritConnectionIds).toEqual(["one", "two"]);
    expect(normalizeEditorSettings({}).globalWriteTimeoutSecs).toBe(0);
    expect(normalizeEditorSettings({ globalWriteTimeoutSecs: -1 }).globalWriteTimeoutSecs).toBe(0);
    expect(normalizeEditorSettings({ globalWriteTimeoutSecs: 3601 }).globalWriteTimeoutSecs).toBe(3600);
    expect(normalizeEditorSettings({}).globalIdleDisconnectSecs).toBe(0);
    expect(normalizeEditorSettings({ globalIdleDisconnectSecs: 90_000 }).globalIdleDisconnectSecs).toBe(86400);
    expect(normalizeEditorSettings({}).globalKeepaliveIntervalSecs).toBe(30);
    expect(normalizeEditorSettings({ globalKeepaliveIntervalSecs: 0 }).globalKeepaliveIntervalSecs).toBe(0);
    expect(normalizeEditorSettings({ globalKeepaliveIntervalSecs: 9999 }).globalKeepaliveIntervalSecs).toBe(3600);
    expect(normalizeEditorSettings({ writeTimeoutInheritConnectionIds: ["one", "one", " ", "two"] }).writeTimeoutInheritConnectionIds).toEqual(["one", "two"]);
    expect(normalizeEditorSettings({ idleDisconnectInheritConnectionIds: ["one", "one", " ", "two"] }).idleDisconnectInheritConnectionIds).toEqual(["one", "two"]);
    expect(normalizeEditorSettings({ keepaliveIntervalInheritConnectionIds: ["one", "one", " ", "two"] }).keepaliveIntervalInheritConnectionIds).toEqual(["one", "two"]);
    expect(normalizeEditorSettings({}).timeoutInheritanceMigrationVersion).toBe(0);
    expect(normalizeEditorSettings({ queryTimeoutInheritanceMigrationVersion: 1 } as any).timeoutInheritanceMigrationVersion).toBe(1);
    expect(normalizeEditorSettings({ timeoutInheritanceMigrationVersion: 2 }).timeoutInheritanceMigrationVersion).toBe(2);
  });

  it("normalizes the external SQL editor size limit", () => {
    expect(normalizeEditorSettings({}).externalSqlEditorMaxMb).toBe(64);
    expect(normalizeEditorSettings({ externalSqlEditorMaxMb: 0 }).externalSqlEditorMaxMb).toBe(1);
    expect(normalizeEditorSettings({ externalSqlEditorMaxMb: 256 }).externalSqlEditorMaxMb).toBe(256);
    expect(normalizeEditorSettings({ externalSqlEditorMaxMb: 99999 }).externalSqlEditorMaxMb).toBe(4096);
    expect(normalizeEditorSettings({ externalSqlEditorMaxMb: "128" } as any).externalSqlEditorMaxMb).toBe(128);
  });

  it("normalizes toolbar item settings from older saved settings", () => {
    const settings = normalizeEditorSettings({
      toolbarItems: {
        sqlFileTree: false,
        history: false,
      } as any,
    });

    expect(settings.toolbarItems.sqlFileTree).toBe(false);
    expect(settings.toolbarItems.history).toBe(false);
    expect(settings.toolbarItems.sqlLibrary).toBe(true);
    expect(settings.toolbarItems.alwaysOnTop).toBe(false);
    expect(settings.toolbarItems.exclusiveRightSidebarPanels).toBe(true);
  });

  it("keeps the always-on-top toolbar button hidden unless it is opted into", () => {
    expect(DEFAULT_EDITOR_SETTINGS.toolbarItems.alwaysOnTop).toBe(false);
    expect(normalizeEditorSettings({}).toolbarItems.alwaysOnTop).toBe(false);
    expect(normalizeEditorSettings({ toolbarItems: { alwaysOnTop: true } }).toolbarItems.alwaysOnTop).toBe(true);
    // Anything that is not a boolean opt-in must fall back to hidden, so restored
    // drafts from before the setting existed cannot turn the button on.
    expect(normalizeEditorSettings({ toolbarItems: { alwaysOnTop: "yes" } } as any).toolbarItems.alwaysOnTop).toBe(false);
  });

  it("preserves disabled right sidebar panel exclusivity", () => {
    expect(
      normalizeEditorSettings({
        toolbarItems: {
          exclusiveRightSidebarPanels: false,
        } as any,
      }).toolbarItems.exclusiveRightSidebarPanels,
    ).toBe(false);
  });
});

describe("right sidebar panel transitions", () => {
  const state = (overrides: Partial<RightSidebarPanelState> = {}): RightSidebarPanelState => ({
    ai: false,
    history: false,
    sqlLibrary: false,
    sqlFile: false,
    ...overrides,
  });

  it("allows multiple panels when exclusivity is disabled", () => {
    expect(transitionRightSidebarPanels(state({ ai: true }), "history", true, false)).toEqual(state({ ai: true, history: true }));
  });

  it("switches panels and allows the active panel to toggle closed", () => {
    const switched = transitionRightSidebarPanels(state({ ai: true }), "sqlLibrary", true, true);
    expect(switched).toEqual(state({ sqlLibrary: true }));
    expect(transitionRightSidebarPanels(switched, "sqlLibrary", false, true)).toEqual(state());
  });

  it("collapses synchronized multi-panel state to the preferred open panel", () => {
    expect(enforceRightSidebarPanelExclusivity(state({ ai: true, history: true, sqlFile: true }), "history")).toEqual(state({ history: true }));
  });
});

describe("normalizeDesktopSettings", () => {
  it("normalizes the metadata cache memory budget", () => {
    expect(normalizeDesktopSettings({}).metadata_cache_max_memory_mb).toBe(64);
    expect(normalizeDesktopSettings({ metadata_cache_max_memory_mb: 1 }).metadata_cache_max_memory_mb).toBe(16);
    expect(normalizeDesktopSettings({ metadata_cache_max_memory_mb: 384 }).metadata_cache_max_memory_mb).toBe(384);
    expect(normalizeDesktopSettings({ metadata_cache_max_memory_mb: 513 }).metadata_cache_max_memory_mb).toBe(64);
  });

  it("falls back non-positive sidebar table page sizes to the default", () => {
    expect(normalizeDesktopSettings({}).sidebar_table_page_size).toBe(1000);
    expect(normalizeDesktopSettings({ sidebar_table_page_size: 500 }).sidebar_table_page_size).toBe(500);
    expect(normalizeDesktopSettings({ sidebar_table_page_size: 0 }).sidebar_table_page_size).toBe(1000);
    expect(normalizeDesktopSettings({ sidebar_table_page_size: -10 }).sidebar_table_page_size).toBe(1000);
  });

  it("defaults DuckDB worker process isolation to disabled for old settings", () => {
    expect(normalizeDesktopSettings({}).duckdb_worker_process_isolation).toBe(false);
  });

  it("defaults DuckDB worker max processes to 4 and clamps saved values", () => {
    expect(normalizeDesktopSettings({}).duckdb_worker_max_processes).toBe(4);
    expect(normalizeDesktopSettings({ duckdb_worker_max_processes: 1 }).duckdb_worker_max_processes).toBe(1);
    expect(normalizeDesktopSettings({ duckdb_worker_max_processes: 16 }).duckdb_worker_max_processes).toBe(16);
    expect(normalizeDesktopSettings({ duckdb_worker_max_processes: 0 }).duckdb_worker_max_processes).toBe(1);
    expect(normalizeDesktopSettings({ duckdb_worker_max_processes: 32 }).duckdb_worker_max_processes).toBe(16);
    expect(normalizeDesktopSettings({ duckdb_worker_max_processes: 3.6 }).duckdb_worker_max_processes).toBe(4);
  });

  // Req 5: the automatic skill listing costs prompt tokens on every request, so a
  // record written before the toggle existed (key absent) must normalize to off,
  // and only an explicit `true` may turn it on.
  it("defaults the automatic skill listing to off", () => {
    expect(normalizeDesktopSettings({}).custom_ai_skill_auto_enabled).toBe(false);
    expect(normalizeDesktopSettings({ custom_ai_skill_auto_enabled: null }).custom_ai_skill_auto_enabled).toBe(false);
    expect(normalizeDesktopSettings({ custom_ai_skill_auto_enabled: true }).custom_ai_skill_auto_enabled).toBe(true);
  });
});

describe("normalizeMcpGlobalPolicy", () => {
  it("defaults to all connections with writes allowed", () => {
    expect(normalizeMcpGlobalPolicy(undefined)).toEqual({
      readOnly: false,
      allowDangerousSql: false,
      promptHighRiskSql: false,
      allowedConnectionIds: null,
      allowedGroupIds: [],
      allowedToolNames: null,
      connectionPolicies: [],
      groupPolicies: [],
      configured: false,
      queryTimeoutSecs: null,
      pluginToolsMode: "flat",
    });
  });

  it.each(["auto", "flat", "lazy"] as const)("preserves the saved %s plugin tool mode", (pluginToolsMode) => {
    expect(normalizeMcpGlobalPolicy({ configured: true, pluginToolsMode }).pluginToolsMode).toBe(pluginToolsMode);
  });

  it("distinguishes a missing mode in legacy saved policies from a fresh configuration", () => {
    expect(normalizeMcpGlobalPolicy({ configured: true }).pluginToolsMode).toBe("auto");
    expect(normalizeMcpGlobalPolicy({ configured: false }).pluginToolsMode).toBe("flat");
    expect(normalizeMcpGlobalPolicy(null).pluginToolsMode).toBe("flat");
  });

  it("normalizes and deduplicates an explicit connection allowlist", () => {
    expect(
      normalizeMcpGlobalPolicy({
        readOnly: true,
        allowDangerousSql: true,
        allowedConnectionIds: [" connection-1 ", "connection-1", "", "connection-2"],
        configured: true,
      }),
    ).toEqual({
      readOnly: true,
      allowDangerousSql: true,
      promptHighRiskSql: false,
      allowedConnectionIds: ["connection-1", "connection-2"],
      allowedGroupIds: [],
      allowedToolNames: null,
      connectionPolicies: [],
      groupPolicies: [],
      configured: true,
      queryTimeoutSecs: null,
      pluginToolsMode: "auto",
    });
  });

  it("preserves an empty allowlist as deny all", () => {
    expect(normalizeMcpGlobalPolicy({ allowedConnectionIds: [] }).allowedConnectionIds).toEqual([]);
  });

  it("enables high-risk SQL prompts only when explicitly configured", () => {
    expect(normalizeMcpGlobalPolicy({ promptHighRiskSql: true, callConfirmation: "high_risk" })).toMatchObject({ promptHighRiskSql: false, callConfirmation: "high_risk" });
    expect(normalizeMcpGlobalPolicy({ promptHighRiskSql: true, callConfirmation: "off" }).promptHighRiskSql).toBe(false);
    expect(normalizeMcpGlobalPolicy({ promptHighRiskSql: false, callConfirmation: "full" }).promptHighRiskSql).toBe(true);
    expect(normalizeMcpGlobalPolicy({ promptHighRiskSql: true }).promptHighRiskSql).toBe(true);
    expect(normalizeMcpGlobalPolicy({ promptHighRiskSql: "true" } as any).promptHighRiskSql).toBe(false);
  });

  it("keeps only selected-database execution policies and normalizes their names", () => {
    const policy = normalizeMcpGlobalPolicy({
      connectionPolicies: [
        {
          connectionId: " connection-1 ",
          readOnly: false,
          allowDangerousSql: true,
          executionModeConfigured: true,
          executionModePolicyVersion: 1,
          databaseScope: "selected",
          allowedDatabases: [" reporting ", "operations"],
          databasePolicies: [
            { databaseName: " reporting ", readOnly: true, allowDangerousSql: true },
            { databaseName: "outside-scope", readOnly: true, allowDangerousSql: false },
          ],
        },
      ],
    });

    expect(policy.connectionPolicies[0]).toMatchObject({
      connectionId: "connection-1",
      executionModePolicyVersion: 1,
      allowedDatabases: ["reporting", "operations"],
      databasePolicies: [{ databaseName: "reporting", readOnly: true, allowDangerousSql: false }],
    });
  });

  it("leaves legacy connection rules unmarked until the user edits execution permissions", () => {
    const policy = normalizeMcpGlobalPolicy({
      connectionPolicies: [
        {
          connectionId: "legacy",
          readOnly: false,
          allowDangerousSql: true,
          executionModeConfigured: true,
          databaseScope: "all",
          allowedDatabases: [],
          databasePolicies: [],
        } as any,
      ],
    });

    expect(policy.connectionPolicies[0].executionModePolicyVersion).toBeNull();
  });

  it("defaults the Salesforce DML opt-in to off and revokes it under read-only", () => {
    // Policies saved before the switch existed carry no field at all.
    expect(normalizeMcpGlobalPolicy({ connectionPolicies: [{ connectionId: "sfdc", databaseScope: "all" } as any] }).connectionPolicies[0].allowSalesforceDml).toBe(false);

    expect(normalizeMcpGlobalPolicy({ connectionPolicies: [{ connectionId: "sfdc", allowSalesforceDml: true } as any] }).connectionPolicies[0].allowSalesforceDml).toBe(true);

    expect(normalizeMcpGlobalPolicy({ connectionPolicies: [{ connectionId: "sfdc", readOnly: true, allowSalesforceDml: true } as any] }).connectionPolicies[0].allowSalesforceDml).toBe(false);

    expect(normalizeMcpGlobalPolicy({ connectionPolicies: [{ connectionId: "sfdc", allowSalesforceDml: "yes" } as any] }).connectionPolicies[0].allowSalesforceDml).toBe(false);
  });

  it("round-trips queryTimeoutSecs null, undefined and positive numbers", () => {
    expect(normalizeMcpGlobalPolicy({ queryTimeoutSecs: null }).queryTimeoutSecs).toBeNull();
    expect(normalizeMcpGlobalPolicy({ queryTimeoutSecs: undefined } as any).queryTimeoutSecs).toBeNull();
    expect(normalizeMcpGlobalPolicy({ queryTimeoutSecs: 0 }).queryTimeoutSecs).toBe(0);
    expect(normalizeMcpGlobalPolicy({ queryTimeoutSecs: 300 }).queryTimeoutSecs).toBe(300);
  });
});

describe("normalizeEditorSettings - continueOnErrorOnBatch", () => {
  it("defaults continueOnErrorOnBatch to false", () => {
    expect(normalizeEditorSettings({}).continueOnErrorOnBatch).toBe(false);
  });

  it("preserves enabled continueOnErrorOnBatch", () => {
    expect(normalizeEditorSettings({ continueOnErrorOnBatch: true }).continueOnErrorOnBatch).toBe(true);
  });

  it("treats non-boolean values as false", () => {
    expect(normalizeEditorSettings({ continueOnErrorOnBatch: "yes" } as any).continueOnErrorOnBatch).toBe(false);
    expect(normalizeEditorSettings({ continueOnErrorOnBatch: 1 } as any).continueOnErrorOnBatch).toBe(false);
  });
});

describe("normalizeEditorSettings - blockDdlExecution", () => {
  it("defaults blockDdlExecution to false", () => {
    expect(normalizeEditorSettings({}).blockDdlExecution).toBe(false);
  });

  it("preserves enabled blockDdlExecution while confirmDangerousSqlExecution is enabled", () => {
    expect(normalizeEditorSettings({ blockDdlExecution: true }).blockDdlExecution).toBe(true);
    expect(normalizeEditorSettings({ confirmDangerousSqlExecution: true, blockDdlExecution: true }).blockDdlExecution).toBe(true);
  });

  it("forces blockDdlExecution to false when parent confirmDangerousSqlExecution is disabled", () => {
    expect(normalizeEditorSettings({ confirmDangerousSqlExecution: false, blockDdlExecution: true }).blockDdlExecution).toBe(false);
  });

  it("treats non-boolean values as false", () => {
    expect(normalizeEditorSettings({ blockDdlExecution: "yes" } as any).blockDdlExecution).toBe(false);
    expect(normalizeEditorSettings({ blockDdlExecution: 1 } as any).blockDdlExecution).toBe(false);
  });

  it("keeps updateEditorSettings consistent when toggling confirmDangerousSqlExecution", async () => {
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.updateEditorSettings({ confirmDangerousSqlExecution: true, blockDdlExecution: true });
    expect(store.editorSettings.blockDdlExecution).toBe(true);

    store.updateEditorSettings({ confirmDangerousSqlExecution: false });
    expect(store.editorSettings.confirmDangerousSqlExecution).toBe(false);
    expect(store.editorSettings.blockDdlExecution).toBe(false);

    store.updateEditorSettings({ blockDdlExecution: true });
    expect(store.editorSettings.blockDdlExecution).toBe(false);
  });
});

describe("normalizeEditorSettings - pinResultTabOnClick", () => {
  it("defaults pinResultTabOnClick to true", () => {
    expect(normalizeEditorSettings({}).pinResultTabOnClick).toBe(true);
  });

  it("preserves an explicitly disabled value", () => {
    expect(normalizeEditorSettings({ pinResultTabOnClick: false }).pinResultTabOnClick).toBe(false);
  });

  it("treats non-boolean values as enabled", () => {
    expect(normalizeEditorSettings({ pinResultTabOnClick: "no" } as any).pinResultTabOnClick).toBe(true);
  });
});

describe("normalizeEditorSettings - clickTableNavigationTarget", () => {
  it("defaults clickTableNavigationTarget to 'data'", () => {
    expect(normalizeEditorSettings({}).clickTableNavigationTarget).toBe("data");
  });

  it("preserves explicit 'ddl' value", () => {
    expect(normalizeEditorSettings({ clickTableNavigationTarget: "ddl" }).clickTableNavigationTarget).toBe("ddl");
  });

  it("preserves explicit 'data' value", () => {
    expect(normalizeEditorSettings({ clickTableNavigationTarget: "data" }).clickTableNavigationTarget).toBe("data");
  });

  it("falls back to 'data' for invalid values", () => {
    expect(normalizeEditorSettings({ clickTableNavigationTarget: "invalid" } as any).clickTableNavigationTarget).toBe("data");
    expect(normalizeEditorSettings({ clickTableNavigationTarget: undefined } as any).clickTableNavigationTarget).toBe("data");
    expect(normalizeEditorSettings({ clickTableNavigationTarget: null } as any).clickTableNavigationTarget).toBe("data");
    expect(normalizeEditorSettings({ clickTableNavigationTarget: 123 } as any).clickTableNavigationTarget).toBe("data");
  });
});

describe("normalizeEditorSettings - showTableDdlHoverPreview", () => {
  it("keeps table DDL hover previews enabled unless explicitly disabled", () => {
    expect(normalizeEditorSettings({}).showTableDdlHoverPreview).toBe(true);
    expect(normalizeEditorSettings({ showTableDdlHoverPreview: false }).showTableDdlHoverPreview).toBe(false);
    expect(normalizeEditorSettings({ showTableDdlHoverPreview: true }).showTableDdlHoverPreview).toBe(true);
    expect(normalizeEditorSettings({ showTableDdlHoverPreview: "true" } as any).showTableDdlHoverPreview).toBe(true);
  });
});

describe("normalizeEditorSettings - tableHoverLookupMode", () => {
  it("defaults tableHoverLookupMode to fallback", () => {
    expect(normalizeEditorSettings({}).tableHoverLookupMode).toBe("fallback");
  });

  it("preserves the three valid modes", () => {
    expect(normalizeEditorSettings({ tableHoverLookupMode: "current" }).tableHoverLookupMode).toBe("current");
    expect(normalizeEditorSettings({ tableHoverLookupMode: "fallback" }).tableHoverLookupMode).toBe("fallback");
    expect(normalizeEditorSettings({ tableHoverLookupMode: "always" }).tableHoverLookupMode).toBe("always");
  });

  it("falls back to fallback for invalid values", () => {
    expect(normalizeEditorSettings({ tableHoverLookupMode: "invalid" } as any).tableHoverLookupMode).toBe("fallback");
    expect(normalizeEditorSettings({ tableHoverLookupMode: undefined } as any).tableHoverLookupMode).toBe("fallback");
    expect(normalizeEditorSettings({ tableHoverLookupMode: null } as any).tableHoverLookupMode).toBe("fallback");
  });
});

describe("normalizeEditorSettings - completionTriggerMode", () => {
  it("defaults completionTriggerMode to positional", () => {
    expect(normalizeEditorSettings({}).completionTriggerMode).toBe("positional");
  });

  it("preserves the three valid modes", () => {
    expect(normalizeEditorSettings({ completionTriggerMode: "manual" }).completionTriggerMode).toBe("manual");
    expect(normalizeEditorSettings({ completionTriggerMode: "require-prefix" }).completionTriggerMode).toBe("require-prefix");
    expect(normalizeEditorSettings({ completionTriggerMode: "positional" }).completionTriggerMode).toBe("positional");
  });

  it("normalizes invalid values to positional", () => {
    expect(normalizeEditorSettings({ completionTriggerMode: "always" } as any).completionTriggerMode).toBe("positional");
    expect(normalizeEditorSettings({ completionTriggerMode: "" } as any).completionTriggerMode).toBe("positional");
    expect(normalizeEditorSettings({ completionTriggerMode: undefined } as any).completionTriggerMode).toBe("positional");
    expect(normalizeEditorSettings({ completionTriggerMode: null } as any).completionTriggerMode).toBe("positional");
    expect(normalizeEditorSettings({ completionTriggerMode: 123 } as any).completionTriggerMode).toBe("positional");
  });
});

describe("normalizeEditorSettings - snippetCompletionSingleLine", () => {
  it("keeps the template layout unless single-line completion is explicitly enabled", () => {
    expect(normalizeEditorSettings({}).snippetCompletionSingleLine).toBe(false);
    expect(normalizeEditorSettings({ snippetCompletionSingleLine: "yes" as unknown as boolean }).snippetCompletionSingleLine).toBe(false);
    expect(normalizeEditorSettings({ snippetCompletionSingleLine: false }).snippetCompletionSingleLine).toBe(false);
    expect(normalizeEditorSettings({ snippetCompletionSingleLine: true }).snippetCompletionSingleLine).toBe(true);
  });
});

describe("normalizeEditorSettings - tabLayout", () => {
  it("defaults tabLayout to scroll", () => {
    expect(normalizeEditorSettings({}).tabLayout).toBe("scroll");
  });

  it("preserves explicit scroll mode", () => {
    expect(normalizeEditorSettings({ tabLayout: "scroll" }).tabLayout).toBe("scroll");
  });

  it("preserves explicit wrap mode", () => {
    expect(normalizeEditorSettings({ tabLayout: "wrap" }).tabLayout).toBe("wrap");
  });

  it("falls back to scroll for invalid values", () => {
    expect(normalizeEditorSettings({ tabLayout: "invalid" } as any).tabLayout).toBe("scroll");
    expect(normalizeEditorSettings({ tabLayout: undefined } as any).tabLayout).toBe("scroll");
    expect(normalizeEditorSettings({ tabLayout: null } as any).tabLayout).toBe("scroll");
    expect(normalizeEditorSettings({ tabLayout: 123 } as any).tabLayout).toBe("scroll");
  });
});

describe("normalizeEditorSettings - colorizeConnectionTabsScope", () => {
  it("defaults colorizeConnectionTabsScope to all", () => {
    expect(normalizeEditorSettings({}).colorizeConnectionTabsScope).toBe("all");
  });

  it("preserves explicit all and active modes", () => {
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: "all" }).colorizeConnectionTabsScope).toBe("all");
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: "active" }).colorizeConnectionTabsScope).toBe("active");
  });

  it("falls back to all for invalid values", () => {
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: "invalid" } as any).colorizeConnectionTabsScope).toBe("all");
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: undefined } as any).colorizeConnectionTabsScope).toBe("all");
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: null } as any).colorizeConnectionTabsScope).toBe("all");
    expect(normalizeEditorSettings({ colorizeConnectionTabsScope: 123 } as any).colorizeConnectionTabsScope).toBe("all");
  });
});

describe("normalizeEditorSettings - crossWindowTabDragPreviewEnabled", () => {
  it("defaults to enabled and only accepts booleans", () => {
    expect(normalizeEditorSettings({}).crossWindowTabDragPreviewEnabled).toBe(true);
    expect(normalizeEditorSettings({ crossWindowTabDragPreviewEnabled: false }).crossWindowTabDragPreviewEnabled).toBe(false);
    expect(normalizeEditorSettings({ crossWindowTabDragPreviewEnabled: "false" } as any).crossWindowTabDragPreviewEnabled).toBe(true);
  });
});

describe("normalizeEditorSettings - tabMaxWidth", () => {
  it("defaults tabMaxWidth to 0", () => {
    expect(normalizeEditorSettings({}).tabMaxWidth).toBe(0);
  });

  it("preserves valid width values", () => {
    expect(normalizeEditorSettings({ tabMaxWidth: 160 }).tabMaxWidth).toBe(160);
    expect(normalizeEditorSettings({ tabMaxWidth: 240 }).tabMaxWidth).toBe(240);
    expect(normalizeEditorSettings({ tabMaxWidth: 320 }).tabMaxWidth).toBe(320);
  });

  it("falls back to 0 for invalid values", () => {
    expect(normalizeEditorSettings({ tabMaxWidth: -10 } as any).tabMaxWidth).toBe(0);
    expect(normalizeEditorSettings({ tabMaxWidth: 9999 } as any).tabMaxWidth).toBe(0);
    expect(normalizeEditorSettings({ tabMaxWidth: "240" } as any).tabMaxWidth).toBe(0);
    expect(normalizeEditorSettings({ tabMaxWidth: null } as any).tabMaxWidth).toBe(0);
    expect(normalizeEditorSettings({ tabMaxWidth: undefined } as any).tabMaxWidth).toBe(0);
  });
});

describe("normalizeEditorSettings - sidebarPinDefaultDatabase", () => {
  it("defaults sidebarPinDefaultDatabase to true", () => {
    expect(normalizeEditorSettings({}).sidebarPinDefaultDatabase).toBe(true);
  });

  it("preserves explicit boolean values", () => {
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: false }).sidebarPinDefaultDatabase).toBe(false);
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: true }).sidebarPinDefaultDatabase).toBe(true);
  });

  it("falls back to default for non-boolean values", () => {
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: "false" } as any).sidebarPinDefaultDatabase).toBe(true);
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: undefined } as any).sidebarPinDefaultDatabase).toBe(true);
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: null } as any).sidebarPinDefaultDatabase).toBe(true);
    expect(normalizeEditorSettings({ sidebarPinDefaultDatabase: 0 } as any).sidebarPinDefaultDatabase).toBe(true);
  });
});

describe("normalizeEditorSettings - preferredExportPath", () => {
  it("defaults preferredExportPath to empty string", () => {
    expect(normalizeEditorSettings({}).preferredExportPath).toBe("");
  });

  it("trims and preserves valid string paths", () => {
    expect(normalizeEditorSettings({ preferredExportPath: "  /home/user/exports  " }).preferredExportPath).toBe("/home/user/exports");
  });

  it("falls back to default for non-string values", () => {
    expect(normalizeEditorSettings({ preferredExportPath: null } as any).preferredExportPath).toBe("");
    expect(normalizeEditorSettings({ preferredExportPath: undefined } as any).preferredExportPath).toBe("");
    expect(normalizeEditorSettings({ preferredExportPath: 123 } as any).preferredExportPath).toBe("");
  });
});

describe("normalizeEditorSettings - autoOpenExportFolder", () => {
  it("defaults autoOpenExportFolder to false", () => {
    expect(normalizeEditorSettings({}).autoOpenExportFolder).toBe(false);
  });

  it("preserves boolean values", () => {
    expect(normalizeEditorSettings({ autoOpenExportFolder: true }).autoOpenExportFolder).toBe(true);
    expect(normalizeEditorSettings({ autoOpenExportFolder: false }).autoOpenExportFolder).toBe(false);
  });

  it("falls back to default for non-boolean values", () => {
    expect(normalizeEditorSettings({ autoOpenExportFolder: "true" } as any).autoOpenExportFolder).toBe(false);
    expect(normalizeEditorSettings({ autoOpenExportFolder: null } as any).autoOpenExportFolder).toBe(false);
    expect(normalizeEditorSettings({ autoOpenExportFolder: 1 } as any).autoOpenExportFolder).toBe(false);
  });
});

describe("normalizeEditorSettings - applyColumnFormattersOnExport", () => {
  it("defaults applyColumnFormattersOnExport to true", () => {
    expect(normalizeEditorSettings({}).applyColumnFormattersOnExport).toBe(true);
  });

  it("preserves boolean values", () => {
    expect(normalizeEditorSettings({ applyColumnFormattersOnExport: true }).applyColumnFormattersOnExport).toBe(true);
    expect(normalizeEditorSettings({ applyColumnFormattersOnExport: false }).applyColumnFormattersOnExport).toBe(false);
  });

  it("falls back to default for non-boolean values", () => {
    expect(normalizeEditorSettings({ applyColumnFormattersOnExport: "false" } as any).applyColumnFormattersOnExport).toBe(true);
    expect(normalizeEditorSettings({ applyColumnFormattersOnExport: null } as any).applyColumnFormattersOnExport).toBe(true);
    expect(normalizeEditorSettings({ applyColumnFormattersOnExport: 0 } as any).applyColumnFormattersOnExport).toBe(true);
  });
});

// --- Helpers for Pinia store tests ---

function makeTestConfig(overrides: Partial<AiConfigItem> & { id: string }): AiConfigItem {
  return {
    provider: "openai",
    apiKey: "",
    authMethod: "api-key",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
    apiStyle: "completions",
    name: overrides.id,
    ...overrides,
  } as AiConfigItem;
}

describe("settingsStore AI API key normalization", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("trims API keys before persisting new configurations", async () => {
    const saveAiConfigItem = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      saveAiConfigItem,
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    const config = makeTestConfig({
      id: "trimmed-key",
      apiKey: " \tsecret\r\n",
    });

    await store.createAiConfig(config);

    expect(saveAiConfigItem).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "secret" }));
    expect(store.aiConfigs[0].apiKey).toBe("secret");
  });

  it("trims API keys when normalizing loaded configurations", () => {
    expect(normalizeAiConfig({ provider: "openai", apiKey: "  secret  " }).apiKey).toBe("secret");
  });
  it("preserves and bounds a configured maximum output token budget", () => {
    expect(normalizeAiConfig({ provider: "deepseek", maxOutputTokens: 32768 }).maxOutputTokens).toBe(32768);
    expect(normalizeAiConfig({ provider: "deepseek", maxOutputTokens: 1_500_000 }).maxOutputTokens).toBe(1_000_000);
    expect(normalizeAiConfig({ provider: "deepseek", maxOutputTokens: 128 }).maxOutputTokens).toBeUndefined();
    expect(normalizeAiConfig({ provider: "deepseek", maxOutputTokens: Number.NaN }).maxOutputTokens).toBeUndefined();
  });

  it("provides Kimi defaults and recognizes legacy Kimi configurations", () => {
    expect(AI_PROVIDER_PRESETS.kimi).toMatchObject({
      provider: "kimi",
      endpoint: "https://api.moonshot.cn/v1",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
    });
    expect(normalizeAiConfig({ endpoint: "https://api.moonshot.cn/v1", model: "kimi-k2.5" }).provider).toBe("kimi");
  });

  it("provides Zhipu defaults and recognizes legacy Zhipu configurations", () => {
    expect(AI_PROVIDER_PRESETS.zhipu).toMatchObject({
      provider: "zhipu",
      endpoint: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-5.3",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
    });
    expect(normalizeAiConfig({ endpoint: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.6" }).provider).toBe("zhipu");
    expect(normalizeAiConfig({ endpoint: "https://api.z.ai/api/paas/v4", model: "glm-5.2" }).provider).toBe("zhipu");
  });

  it("provides the current partner default models", () => {
    expect(AI_PROVIDER_PARTNER_PRESETS.find((preset) => preset.id === "hualong-ai")).toMatchObject({
      model: "deepseek-v4.1-flash",
      models: [{ name: "deepseek-v4.1-flash" }],
    });
  });

  it("appends AstraFlow as a partner preset without a default model", () => {
    const preset = getAiProviderPresetOption("astraflow");

    expect(AI_PROVIDER_PARTNER_PRESETS.find((candidate) => candidate.id === "astraflow")).toBe(preset);
    expect(preset).toMatchObject({
      id: "astraflow",
      label: "AstraFlow",
      iconPath: "/icons/ai/astraflow.png",
      group: "partner",
      provider: "openai-compatible",
      endpoint: "https://api.modelverse.cn/v1",
      model: "",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
      websiteUrl: "https://www.ucloud.cn/site/active/astraflow-credit?ytag=geo_waituo_dbx",
      apiKeyUrl: "https://console.ucloud.cn/modelverse/experience/api-keys",
      descriptionKey: "ai.astraflowDescription",
      badgeKey: "ai.astraflowSponsored",
    });
    expect(preset.models ?? []).toEqual([]);
    expect(normalizeAiConfig(preset)).toMatchObject({
      provider: "openai-compatible",
      endpoint: "https://api.modelverse.cn/v1",
      model: "",
    });
  });

  it("recognizes saved AstraFlow configs without changing other compatible providers", () => {
    const preset = getAiProviderPresetOption("astraflow");

    expect(getAiProviderPreset("openai-compatible", "https://api.modelverse.cn/v1")).toBe(preset);
    expect(getAiProviderPresetId("openai-compatible", " HTTPS://API.MODELVERSE.CN/v1/ ")).toBe("astraflow");
    expect(getAiProviderPreset("openai-compatible", "https://example.com/v1")).toBe(AI_PROVIDER_PRESETS["openai-compatible"]);
    expect(getAiProviderPresetOption("hualong-ai").model).toBe("deepseek-v4.1-flash");
  });

  it("adds PackyAPI as a sponsored partner preset without a default model", () => {
    const preset = getAiProviderPresetOption("packyapi");

    expect(AI_PROVIDER_PARTNER_PRESETS.find((candidate) => candidate.id === "packyapi")).toBe(preset);
    expect(preset).toMatchObject({
      id: "packyapi",
      label: "PackyCode",
      iconPath: "/icons/ai/packyapi.png",
      group: "partner",
      provider: "openai-compatible",
      endpoint: "https://www.packyapi.ai/v1",
      model: "",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
      websiteUrl: "https://www.packyapi.ai/register?aff=wyDA",
      apiKeyUrl: "https://www.packyapi.ai/register?aff=wyDA",
      descriptionKey: "ai.packyapiDescription",
      badgeKey: "ai.packyapiSponsored",
    });
    expect(preset.models ?? []).toEqual([]);
    expect(getAiProviderPreset("openai-compatible", "https://www.packyapi.ai/v1")).toBe(preset);
    expect(getAiProviderPresetId("openai-compatible", " HTTPS://WWW.PACKYAPI.AI/v1/ ")).toBe("packyapi");
  });

  it("lists APINebula first among the sponsored partner presets", () => {
    const preset = getAiProviderPresetOption("apinebula");

    expect(AI_PROVIDER_PARTNER_PRESETS[0]).toBe(preset);
    expect(preset).toMatchObject({
      id: "apinebula",
      label: "APINebula",
      group: "partner",
      provider: "openai-compatible",
      endpoint: "https://apinebula.ai/v1",
      requiresApiKey: true,
      apiKeyUrl: "https://apinebula.ai/ref/8b5a4897ead99fda",
      descriptionKey: "ai.apinebulaDescription",
      badgeKey: "ai.apinebulaSponsored",
    });
    expect(getAiProviderPreset("openai-compatible", "https://apinebula.ai/v1")).toBe(preset);
    expect(getAiProviderPresetId("openai-compatible", " HTTPS://APINEBULA.AI/v1/ ")).toBe("apinebula");
  });

  it("adds x6.ai as a sponsored partner preset above AstraFlow", () => {
    const preset = getAiProviderPresetOption("x6ai");

    expect(AI_PROVIDER_PARTNER_PRESETS.map((candidate) => candidate.id)).toEqual(["apinebula", "hualong-ai", "x6ai", "astraflow", "packyapi", "shengsuanyun"]);
    expect(preset).toMatchObject({
      id: "x6ai",
      label: "x6.ai",
      iconPath: "/icons/ai/x6ai.png",
      group: "partner",
      provider: "openai-compatible",
      endpoint: "https://api.x6.ai/v1",
      model: "",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
      websiteUrl: "https://console.x6.ai/register?code=EKNZzDPn",
      apiKeyUrl: "https://console.x6.ai/register?code=EKNZzDPn",
      descriptionKey: "ai.x6aiDescription",
      badgeKey: "ai.x6aiSponsored",
    });
    expect(preset.models ?? []).toEqual([]);
    expect(getAiProviderPreset("openai-compatible", "https://api.x6.ai/v1")).toBe(preset);
    expect(getAiProviderPresetId("openai-compatible", " HTTPS://API.X6.AI/v1/ ")).toBe("x6ai");
  });

  it("adds Shengsuanyun as a sponsored partner preset after PackyCode", () => {
    const preset = getAiProviderPresetOption("shengsuanyun");

    expect(AI_PROVIDER_PARTNER_PRESETS.at(-1)).toBe(preset);
    expect(preset).toMatchObject({
      id: "shengsuanyun",
      label: "胜算云",
      iconPath: "/icons/ai/shengsuanyun.png",
      group: "partner",
      provider: "openai-compatible",
      endpoint: "https://router.shengsuanyun.com/api/v1",
      model: "",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
      websiteUrl: "https://www.shengsuanyun.com/?from=dbx",
      apiKeyUrl: "https://www.shengsuanyun.com/?from=dbx",
      descriptionKey: "ai.shengsuanyunDescription",
      badgeKey: "ai.shengsuanyunSponsored",
    });
    expect(preset.models ?? []).toEqual([]);
    expect(getAiProviderPreset("openai-compatible", "https://router.shengsuanyun.com/api/v1")).toBe(preset);
    expect(getAiProviderPresetId("openai-compatible", " HTTPS://ROUTER.SHENGSUANYUN.COM/API/V1/ ")).toBe("shengsuanyun");
  });

  it("uses the mainland MiniMax endpoint only for new zh-CN presets", () => {
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.minimax, "zh-CN")).toBe("https://api.minimaxi.com/v1");
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.minimax, "zh-TW")).toBe("https://api.minimax.io/v1");
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.minimax, "en")).toBe("https://api.minimax.io/v1");
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.openai, "zh-CN")).toBe(AI_PROVIDER_PRESETS.openai.endpoint);
  });

  it("uses the international Zhipu endpoint for non-zh-CN presets", () => {
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.zhipu, "zh-CN")).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.zhipu, "zh-TW")).toBe("https://api.z.ai/api/paas/v4");
    expect(getAiProviderPresetDefaultEndpoint(AI_PROVIDER_PRESETS.zhipu, "en")).toBe("https://api.z.ai/api/paas/v4");
  });

  it("offers a Zhipu Coding Plan variant that stays on the zhipu provider", () => {
    const preset = getAiProviderPresetOption("zhipu-coding-plan");

    expect(AI_PROVIDER_VARIANT_PRESETS).toContain(preset);
    expect(preset).toMatchObject({
      id: "zhipu-coding-plan",
      provider: "zhipu",
      endpoint: "https://open.bigmodel.cn/api/coding/paas/v4",
      apiStyle: "completions",
      authMethod: "bearer",
      requiresApiKey: true,
    });
    expect(getAiProviderPresetDefaultEndpoint(preset, "zh-CN")).toBe("https://open.bigmodel.cn/api/coding/paas/v4");
    expect(getAiProviderPresetDefaultEndpoint(preset, "en")).toBe("https://api.z.ai/api/coding/paas/v4");

    // Saved configs map back to the variant by endpoint, in either region, and the plain Zhipu endpoints stay on the plain preset.
    expect(getAiProviderPresetId("zhipu", "https://open.bigmodel.cn/api/coding/paas/v4/")).toBe("zhipu-coding-plan");
    expect(getAiProviderPresetId("zhipu", " HTTPS://API.Z.AI/api/coding/paas/v4 ")).toBe("zhipu-coding-plan");
    expect(getAiProviderPresetId("zhipu", "https://open.bigmodel.cn/api/paas/v4")).toBe("zhipu");
    expect(getAiProviderPreset("zhipu", "https://api.z.ai/api/paas/v4")).toBe(AI_PROVIDER_PRESETS.zhipu);
    expect(normalizeAiConfig({ endpoint: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.3" }).provider).toBe("zhipu");
  });

  it("keeps the CC-SWITCH provider entry UI-only", () => {
    const preset = getAiProviderPresetOption(CC_SWITCH_PROVIDER_ID);

    expect(preset).toBe(CC_SWITCH_PROVIDER_PRESET);
    expect(preset).toMatchObject({
      id: CC_SWITCH_PROVIDER_ID,
      label: "AI Config Importer",
      provider: "custom",
      group: "builtin",
      requiresApiKey: false,
    });
    expect(AI_PROVIDER_PRESETS).not.toHaveProperty(CC_SWITCH_PROVIDER_ID);
  });

  it("defaults new MiniMax configurations to Flash and preserves explicit models", () => {
    expect(normalizeAiConfig({ provider: "minimax" }).model).toBe("MiniMax-M3.1-Flash");
    for (const model of ["MiniMax-M3", "MiniMax-M2.7", "private-model", ""]) {
      expect(normalizeAiConfig({ provider: "minimax", model }).model).toBe(model);
    }
  });

  it("preserves saved MiniMax endpoints during normalization", () => {
    expect(normalizeAiConfig({ provider: "minimax", endpoint: "https://api.minimaxi.com/v1" }).endpoint).toBe("https://api.minimaxi.com/v1");
    expect(normalizeAiConfig({ provider: "minimax", endpoint: "https://minimax.example.com/v1" }).endpoint).toBe("https://minimax.example.com/v1");
  });

  it("normalizes OpenCode CLI path and environment settings", () => {
    expect(
      normalizeAiConfig({
        provider: "opencode-cli",
        opencodeCliPath: "  /opt/homebrew/bin/opencode  ",
        opencodeCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: null as unknown as string },
        opencodeCliVersion: "  v2  ",
      }),
    ).toMatchObject({
      provider: "opencode-cli",
      endpoint: "",
      model: "default",
      opencodeCliPath: "/opt/homebrew/bin/opencode",
      opencodeCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: "" },
      opencodeCliVersion: "v2",
    });
  });

  it("normalizes Cursor CLI path and environment settings", () => {
    expect(
      normalizeAiConfig({
        provider: "cursor-cli",
        cursorCliPath: "  ~/.local/bin/agent  ",
        cursorCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: null as unknown as string },
      }),
    ).toMatchObject({
      provider: "cursor-cli",
      endpoint: "",
      model: "default",
      cursorCliPath: "~/.local/bin/agent",
      cursorCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: "" },
    });
  });

  it("normalizes CodeBuddy CLI path and environment settings", () => {
    expect(
      normalizeAiConfig({
        provider: "codebuddy-cli",
        codebuddyCliPath: "  ~/.local/bin/codebuddy  ",
        codebuddyCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: null as unknown as string },
      }),
    ).toMatchObject({
      provider: "codebuddy-cli",
      endpoint: "",
      model: "default",
      codebuddyCliPath: "~/.local/bin/codebuddy",
      codebuddyCliEnv: { HTTPS_PROXY: "http://127.0.0.1:7890", EMPTY: "" },
    });
  });

  it("normalizes Qoder CLI path and environment settings", () => {
    expect(
      normalizeAiConfig({
        provider: "qoder-cli",
        qoderCliPath: "  ~/.local/bin/qodercli  ",
        qoderCliEnv: { QODER_PERSONAL_ACCESS_TOKEN: "token", EMPTY: null as unknown as string },
      }),
    ).toMatchObject({
      provider: "qoder-cli",
      endpoint: "",
      model: "default",
      qoderCliPath: "~/.local/bin/qodercli",
      qoderCliEnv: { QODER_PERSONAL_ACCESS_TOKEN: "token", EMPTY: "" },
    });
  });
});

describe("settingsStore MCP policy persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("rolls an optimistic policy update back when persistence fails", async () => {
    let rejectSave!: (reason?: unknown) => void;
    const saveMcpGlobalPolicy = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    vi.doMock("@/lib/backend/api", () => ({ saveMcpGlobalPolicy }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    const previous = {
      readOnly: true,
      allowDangerousSql: false,
      promptHighRiskSql: false,
      allowedConnectionIds: ["connection-1"],
      allowedGroupIds: [],
      allowedToolNames: null,
      connectionPolicies: [],
      groupPolicies: [],
      configured: true,
      queryTimeoutSecs: null,
      pluginToolsMode: "auto",
    };
    store.mcpGlobalPolicy = previous;

    const update = store.updateMcpGlobalPolicy({
      readOnly: false,
      allowedConnectionIds: [],
    });
    expect(store.mcpGlobalPolicy).toEqual({
      readOnly: false,
      allowDangerousSql: false,
      promptHighRiskSql: false,
      allowedConnectionIds: [],
      allowedGroupIds: [],
      allowedToolNames: null,
      connectionPolicies: [],
      groupPolicies: [],
      configured: true,
      queryTimeoutSecs: null,
      pluginToolsMode: "auto",
    });

    rejectSave(new Error("save failed"));
    await expect(update).rejects.toThrow("save failed");
    expect(store.mcpGlobalPolicy).toEqual(previous);
  });
});

describe("settingsStore persisted settings initialization", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("persists sidebar hover preferences across restarts and restores defaults", async () => {
    let saved: Record<string, unknown> | null = null;
    vi.doMock("@/lib/backend/api", () => ({
      loadEditorSettings: async () => saved,
      saveEditorSettings: async (settings: Record<string, unknown>) => {
        saved = JSON.parse(JSON.stringify(settings));
      },
    }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ sidebarHoverEnabled: false, sidebarHoverDelay: 750 });
    await store.persistEditorSettings();
    setActivePinia(createPinia());
    const restarted = useSettingsStore();
    await restarted.initEditorSettings();
    expect(restarted.editorSettings).toMatchObject({ sidebarHoverEnabled: false, sidebarHoverDelay: 750 });
    restarted.updateEditorSettings({ sidebarHoverDelay: 9999 });
    expect(restarted.editorSettings.sidebarHoverDelay).toBe(2000);
    restarted.updateEditorSettings({ sidebarHoverEnabled: DEFAULT_EDITOR_SETTINGS.sidebarHoverEnabled, sidebarHoverDelay: DEFAULT_EDITOR_SETTINGS.sidebarHoverDelay });
    expect(restarted.editorSettings).toMatchObject({ sidebarHoverEnabled: true, sidebarHoverDelay: 300 });
  });

  it("persists and restores the chosen selection statistic after restarting the store", async () => {
    let persistedSettings: Record<string, unknown> | null = null;
    const loadEditorSettings = vi.fn(async () => persistedSettings);
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings.dataGridSelectionSummaryMetric).toBe("sum");
    store.updateEditorSettings({ dataGridSelectionSummaryMetric: "average" });
    await store.persistEditorSettings();
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridSelectionSummaryMetric: "average" }));

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();
    expect(restartedStore.editorSettings.dataGridSelectionSummaryMetric).toBe("average");
  });

  it.each(["persisted", "legacy"])("preserves a %s global opt-out through unrelated saves until connection migration", async (source) => {
    const old = { sidebarShowUserAdmin: false, theme: "xcode-dark" };
    const data = new Map(source === "legacy" ? [["dbx-editor-settings", JSON.stringify(old)]] : []);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    });
    try {
      const loadEditorSettings = vi.fn().mockResolvedValue(source === "persisted" ? old : null);
      const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
      vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
      const { useSettingsStore } = await import("@/stores/settingsStore");
      const store = useSettingsStore();
      await store.initEditorSettings();
      expect(store.editorSettings.sidebarShowUserAdmin).toBe(false);
      expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebarShowUserAdmin: false }));
      store.updateEditorSettings({ fontSize: 16 });
      await store.persistEditorSettings();
      expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarShowUserAdmin: false, fontSize: 16 }));
      if (source === "legacy") expect(data.has("dbx-editor-settings")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not treat an editor settings read failure as an empty record", async () => {
    const loadEditorSettings = vi.fn().mockRejectedValue(new Error("storage temporarily unavailable"));
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    await expect(store.initEditorSettings()).rejects.toThrow("storage temporarily unavailable");
    expect(store.isEditorSettingsLoaded).toBe(false);
    expect(saveEditorSettings).not.toHaveBeenCalled();
  });

  it("can retry editor settings initialization without losing saved values", async () => {
    const loadEditorSettings = vi.fn().mockRejectedValueOnce(new Error("storage temporarily unavailable")).mockResolvedValueOnce({
      typographyVersion: TYPOGRAPHY_VERSION,
      fontSize: 17,
      theme: "xcode-dark",
      executeMode: "all",
      executeModeDefaultVersion: 1,
      updateNotificationsEnabled: true,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    await expect(store.initEditorSettings()).rejects.toThrow("storage temporarily unavailable");
    store.updateEditorSettings({ appLayout: "separated" });
    expect(saveEditorSettings).not.toHaveBeenCalled();
    await store.initEditorSettings();

    expect(store.isEditorSettingsLoaded).toBe(true);
    expect(store.editorSettings).toMatchObject({
      fontSize: 17,
      theme: "xcode-dark",
      executeMode: "all",
      updateNotificationsEnabled: true,
      appLayout: "separated",
    });
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ fontSize: 17, theme: "xcode-dark", appLayout: "separated" }));
  });

  it("seeds DEFAULT_CUSTOM_THEMES when updateEditorSettings receives empty customThemes", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    store.updateEditorSettings({ customThemes: [] });
    expect(store.editorSettings.customThemes).toEqual(DEFAULT_CUSTOM_THEMES);
    expect(store.editorSettings.activeCustomThemeId).toBe("default");
  });

  it("migrates the legacy filter-editor preference in incremental settings updates", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({});
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();

    store.updateEditorSettings({ dataGridAutoHideFilterBuilder: false } as any);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    expect(store.editorSettings.dataGridKeepFilterEditorExpanded).toBe(true);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridKeepFilterEditorExpanded: true }));

    await store.updateEditorSettingsAndPersist({ dataGridAutoHideFilterBuilder: true } as any);
    expect(store.editorSettings.dataGridKeepFilterEditorExpanded).toBe(false);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridKeepFilterEditorExpanded: false }));
  });

  it("resets a persisted intro welcome page from the intro-default builds and keeps later explicit choices", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValueOnce({
      welcomePageMode: "intro",
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.welcomePageMode).toBe("workspace");
    expect(store.editorSettings.welcomePageModeDefaultVersion).toBe(WELCOME_PAGE_DEFAULT_VERSION);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ welcomePageMode: "workspace", welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION }));

    store.updateEditorSettings({ welcomePageMode: "intro" });
    expect(store.editorSettings.welcomePageMode).toBe("intro");
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledTimes(2));
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ welcomePageMode: "intro", welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION }));
  });

  it("migrates a persisted off compact tab title to the new default and keeps later explicit choices", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValueOnce({
      compactTabTitle: false,
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    // The marker is absent, so `false` is the old default rather than a choice.
    expect(store.editorSettings.compactTabTitle).toBe(true);
    expect(store.editorSettings.compactTabTitleDefaultVersion).toBe(COMPACT_TAB_TITLE_DEFAULT_VERSION);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ compactTabTitle: true, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }));

    // Turning it back off must stick now that the marker is stamped.
    store.updateEditorSettings({ compactTabTitle: false });
    expect(store.editorSettings.compactTabTitle).toBe(false);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledTimes(2));
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ compactTabTitle: false, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }));
  });

  it("migrates the legacy 500ms completion delay to the 50ms default but keeps deliberate values", () => {
    const stamp = { completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION };
    expect(DEFAULT_EDITOR_SETTINGS.completionAutoActivationDelayMs).toBe(50);
    // Fresh blobs take the new default and the marker.
    expect(normalizeEditorSettings({})).toMatchObject({ completionAutoActivationDelayMs: 50, ...stamp });
    // An unstamped 500 is the old default rather than a choice.
    expect(normalizeEditorSettings({ completionAutoActivationDelayMs: 500 })).toMatchObject({ completionAutoActivationDelayMs: 50, ...stamp });
    // Any other unstamped value was set on purpose, including 0 and values near 500.
    for (const value of [0, 100, 499, 501, 2000]) {
      expect(normalizeEditorSettings({ completionAutoActivationDelayMs: value })).toMatchObject({ completionAutoActivationDelayMs: value, ...stamp });
    }
    // A stamped 500 is an explicit choice and survives.
    expect(normalizeEditorSettings({ completionAutoActivationDelayMs: 500, ...stamp }).completionAutoActivationDelayMs).toBe(500);
  });

  it("persists the migrated completion delay and keeps a later explicit 500", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValueOnce({
      completionAutoActivationDelayMs: 500,
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.completionAutoActivationDelayMs).toBe(50);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ completionAutoActivationDelayMs: 50, completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION }));

    // Choosing 500 again must stick now that the marker is stamped.
    store.updateEditorSettings({ completionAutoActivationDelayMs: 500 });
    expect(store.editorSettings.completionAutoActivationDelayMs).toBe(500);
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledTimes(2));
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ completionAutoActivationDelayMs: 500, completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION }));
  });

  it("does not re-migrate an already stamped compact tab title", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValueOnce({
      compactTabTitle: false,
      compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION,
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      dataGridExtractorOptionsMigrationVersion: DATA_GRID_EXTRACTOR_OPTIONS_MIGRATION_VERSION,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.compactTabTitle).toBe(false);
    await vi.waitFor(() => expect(store.isEditorSettingsLoaded).toBe(true));
    // Other migration flags in this stub may still trigger an eager save; the
    // point is that the compact title is never flipped on a stamped value.
    if (saveEditorSettings.mock.calls.length) {
      expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ compactTabTitle: false, compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION }));
    }
  });

  it("persists table completion schema qualification updates", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({});
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();

    await store.updateEditorSettingsAndPersist({ tableCompletionSchemaQualification: "always" });

    expect(store.editorSettings.tableCompletionSchemaQualification).toBe("always");
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ tableCompletionSchemaQualification: "always" }));
  });

  it("initializes the four typography defaults once and preserves independent changes after reload", async () => {
    const chosenFonts = {
      uiFontFamily: `'Arial', "Microsoft YaHei", sans-serif`,
      aiFontFamily: "Georgia, serif",
      fontFamily: "'Cascadia Code', Consolas, monospace",
      tableFontFamily: "'Arial', 'Noto Sans CJK SC', sans-serif",
    };
    let saved: Record<string, unknown> = { ...chosenFonts, sidebarFontSize: 20, aiFontSize: 18, fontSize: 22, tableFontSize: 15, uiScale: 1.25 };
    const loadEditorSettings = vi.fn(async () => ({ ...saved }));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject({ ...typographyDefaults(), ...chosenFonts, typographyVersion: TYPOGRAPHY_VERSION, uiScale: 1.25 });
    await store.updateEditorSettingsAndPersist({ sidebarFontSize: 19, aiFontSize: 17, fontSize: 16.5, tableFontSize: 41 });
    const saves = saveEditorSettings.mock.calls.length;
    setActivePinia(createPinia());
    const restarted = useSettingsStore();
    await restarted.initEditorSettings();
    expect(restarted.editorSettings).toMatchObject({ ...chosenFonts, sidebarFontSize: 19, aiFontSize: 17, fontSize: 16.5, tableFontSize: 41 });
    expect(saveEditorSettings).toHaveBeenCalledTimes(saves);
  });

  it("preserves the migration marker and selected sizes from a newer typography version", async () => {
    const settings = { typographyVersion: TYPOGRAPHY_VERSION + 1, sidebarFontSize: 19, aiFontSize: 21, fontSize: 14.75, tableFontSize: 45 };
    const loadEditorSettings = vi.fn().mockResolvedValue(settings);
    const saveEditorSettings = vi.fn();
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject(settings);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining(settings));
  });

  it("keeps sizes when an Appearance-only snapshot is the first settings record on disk", async () => {
    const restored = { typographyVersion: TYPOGRAPHY_VERSION, sidebarFontSize: 19, aiFontSize: 21, fontSize: 18.5, tableFontSize: 32 };
    const loadEditorSettings = vi.fn().mockResolvedValue(restored);
    const saveEditorSettings = vi.fn();
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject(restored);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining(restored));
  });

  it("persists and resets AI typography without changing editor or interface fonts", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      typographyVersion: TYPOGRAPHY_VERSION,
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();

    await store.updateEditorSettingsAndPersist({ aiFontFamily: "  Georgia, serif  ", aiFontSize: 18 });

    expect(store.editorSettings).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: "Georgia, serif",
      aiFontSize: 18,
    });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fontFamily: "SQL editor font",
        uiFontFamily: "Interface font",
        aiFontFamily: "Georgia, serif",
        aiFontSize: 18,
      }),
    );

    await store.updateEditorSettingsAndPersist({
      aiFontFamily: DEFAULT_EDITOR_SETTINGS.aiFontFamily,
      aiFontSize: DEFAULT_EDITOR_SETTINGS.aiFontSize,
    });

    expect(store.editorSettings).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: DEFAULT_EDITOR_SETTINGS.aiFontFamily,
      aiFontSize: 12,
    });
  });

  it("loads and persists the substitution switch without discarding syntax overrides", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      sqlVariableSubstitutionEnabled: false,
      sqlVariableSyntaxOverrides: { mysql: { shell: false } },
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.sqlVariableSubstitutionEnabled).toBe(false);
    expect(store.editorSettings.sqlVariableSyntaxOverrides).toEqual({ mysql: { shell: false } });

    await store.updateEditorSettingsAndPersist({ sqlVariableSubstitutionEnabled: true });

    expect(store.editorSettings.sqlVariableSubstitutionEnabled).toBe(true);
    expect(store.editorSettings.sqlVariableSyntaxOverrides).toEqual({ mysql: { shell: false } });
    expect(saveEditorSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        sqlVariableSubstitutionEnabled: true,
        sqlVariableSyntaxOverrides: { mysql: { shell: false } },
      }),
    );
  });

  it("loads and persists adjacent data-tab opening", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({ openDataTabsNextToActive: true });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.openDataTabsNextToActive).toBe(true);

    await store.updateEditorSettingsAndPersist({ openDataTabsNextToActive: false });

    expect(store.editorSettings.openDataTabsNextToActive).toBe(false);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ openDataTabsNextToActive: false }));
  });

  it("persists tab placement, grouping, sorting, and group customizations across restart", async () => {
    let persistedSettings: Record<string, unknown> = {};
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const firstStore = useSettingsStore();
    await firstStore.initEditorSettings();
    expect(firstStore.editorSettings.colorizeConnectionTabs).toBe(true);
    expect(firstStore.editorSettings.colorizeConnectionTabsScope).toBe("all");
    await firstStore.updateEditorSettingsAndPersist({
      colorizeConnectionTabs: false,
      colorizeConnectionTabsScope: "active",
      tabPlacement: "left",
      tabGroupMode: "connection",
      tabSortMode: "title-asc",
      tabGroupCustomizations: {
        "connection:local": { name: "Local services", color: "#2563eb" },
      },
    });

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();

    expect(restartedStore.editorSettings).toMatchObject({
      colorizeConnectionTabs: false,
      colorizeConnectionTabsScope: "active",
      tabPlacement: "left",
      tabGroupMode: "connection",
      tabSortMode: "title-asc",
      tabGroupCustomizations: {
        "connection:local": { name: "Local services", color: "#2563eb" },
      },
    });
  });

  it("loads, persists, and reloads the cell detail button visibility", async () => {
    let persistedSettings: Record<string, unknown> = { dataGridCellDetailButtonVisible: false };
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.dataGridCellDetailButtonVisible).toBe(false);
    await store.updateEditorSettingsAndPersist({ dataGridCellDetailButtonVisible: true });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridCellDetailButtonVisible: true }));

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();
    expect(restartedStore.editorSettings.dataGridCellDetailButtonVisible).toBe(true);
  });

  it("defaults cell detail dialog default to off, persists an opt-in, and reloads it", async () => {
    let persistedSettings: Record<string, unknown> = { dataGridCellDetailDialogDefault: true };
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.dataGridCellDetailDialogDefault).toBe(true);
    await store.updateEditorSettingsAndPersist({ dataGridCellDetailDialogDefault: false });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridCellDetailDialogDefault: false }));

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();
    expect(restartedStore.editorSettings.dataGridCellDetailDialogDefault).toBe(false);
  });

  it("defaults the crosshair highlight to off, persists an opt-in, and reloads it", async () => {
    let persistedSettings: Record<string, unknown> = {};
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.dataGridCrosshairHighlight).toBe(false);
    expect(store.editorSettings.dataGridCrosshairRowBg).toBe("");
    expect(store.editorSettings.dataGridCrosshairColBg).toBe("");

    await store.updateEditorSettingsAndPersist({
      dataGridCrosshairHighlight: true,
      dataGridCrosshairRowBg: "#112233",
      dataGridCrosshairColBg: "#445566",
    });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dataGridCrosshairHighlight: true,
        dataGridCrosshairRowBg: "#112233",
        dataGridCrosshairColBg: "#445566",
      }),
    );

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();
    expect(restartedStore.editorSettings.dataGridCrosshairHighlight).toBe(true);
    expect(restartedStore.editorSettings.dataGridCrosshairRowBg).toBe("#112233");
    expect(restartedStore.editorSettings.dataGridCrosshairColBg).toBe("#445566");
  });

  it("loads, persists, and reloads data grid striped rows preference", async () => {
    let persistedSettings: Record<string, unknown> = {};
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.dataGridStripedRows).toBe(true);

    await store.updateEditorSettingsAndPersist({ dataGridStripedRows: false });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ dataGridStripedRows: false }));

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();
    expect(restartedStore.editorSettings.dataGridStripedRows).toBe(false);
  });

  it("loads, persists, and reloads hidden query editor line numbers", async () => {
    let persistedSettings: Record<string, unknown> = { showLineNumbers: true };
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    await store.updateEditorSettingsAndPersist({ showLineNumbers: false });

    expect(store.editorSettings.showLineNumbers).toBe(false);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ showLineNumbers: false }));

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();

    expect(restartedStore.editorSettings.showLineNumbers).toBe(false);
  });

  it("shares concurrent initialization and applies startup changes after saved settings load", async () => {
    let resolveLoad!: (value: unknown) => void;
    const loadEditorSettings = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    const firstInitialization = store.initEditorSettings();
    const secondInitialization = store.initEditorSettings();

    store.updateEditorSettings({
      appLayout: "separated",
      tabLayout: "wrap",
      uiFontFamily: "pre-load default snapshot",
    });
    expect(saveEditorSettings).not.toHaveBeenCalled();
    expect(loadEditorSettings).toHaveBeenCalledOnce();

    resolveLoad({
      appLayout: "classic",
      tabLayout: "scroll",
      uiFontFamily: "persisted font",
      toolbarItems: { ...DEFAULT_EDITOR_SETTINGS.toolbarItems, history: false },
      snippets: [{ id: "persisted", label: "Persisted", prefix: "persisted", body: "SELECT 42", enabled: true }],
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
    });
    await Promise.all([firstInitialization, secondInitialization]);

    expect(store.editorSettings).toMatchObject({
      appLayout: "separated",
      tabLayout: "wrap",
      uiFontFamily: "pre-load default snapshot",
      toolbarItems: expect.objectContaining({ history: false }),
      snippets: [expect.objectContaining({ id: "persisted", body: "SELECT 42" })],
    });
    expect(saveEditorSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        appLayout: "separated",
        tabLayout: "wrap",
        uiFontFamily: "pre-load default snapshot",
        toolbarItems: expect.objectContaining({ history: false }),
        snippets: [expect.objectContaining({ id: "persisted", body: "SELECT 42" })],
      }),
    );
  });

  it("atomically updates connection note visibility and supports retry", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({ sidebarShowConnectionNotes: false });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();
    saveEditorSettings.mockRejectedValueOnce(new Error("storage unavailable")).mockResolvedValueOnce(undefined);

    await expect(store.updateEditorSettingsAndPersist({ sidebarShowConnectionNotes: true })).rejects.toThrow("storage unavailable");
    expect(store.editorSettings.sidebarShowConnectionNotes).toBe(false);

    await store.updateEditorSettingsAndPersist({ sidebarShowConnectionNotes: true });
    expect(store.editorSettings.sidebarShowConnectionNotes).toBe(true);
    expect(saveEditorSettings).toHaveBeenCalledTimes(2);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarShowConnectionNotes: true }));
  });

  it("persists sidebarShowConnectionEndpoints update", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({ sidebarShowConnectionEndpoints: false });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    await store.updateEditorSettingsAndPersist({ sidebarShowConnectionEndpoints: true });
    expect(store.editorSettings.sidebarShowConnectionEndpoints).toBe(true);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sidebarShowConnectionEndpoints: true }));
  });

  it("persists preferredExportPath update", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({ preferredExportPath: "" });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    await store.updateEditorSettingsAndPersist({ preferredExportPath: "  /custom/export/dir  " });
    expect(store.editorSettings.preferredExportPath).toBe("/custom/export/dir");
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ preferredExportPath: "/custom/export/dir" }));
  });

  it("persists autoOpenExportFolder update", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({ autoOpenExportFolder: false });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    await store.updateEditorSettingsAndPersist({ autoOpenExportFolder: true });
    expect(store.editorSettings.autoOpenExportFolder).toBe(true);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ autoOpenExportFolder: true }));
  });
});

describe("settingsStore editor settings persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("preserves a previously selected Classic SQL formatter layout when loading saved settings", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      sqlFormatter: { ...DEFAULT_EDITOR_SETTINGS.sqlFormatter, layoutStyle: "classic" },
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      shortcuts: DEFAULT_EDITOR_SETTINGS.shortcuts,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    expect(store.editorSettings.sqlFormatter.layoutStyle).toBe("classic");
  });

  it("initializes legacy settings before queueing formatter mutations", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      updateDownloadSource: "atomgit",
      customColumnFormatters: {},
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    const formatter = { id: "fmt_pre_init", name: "Pre-init", template: "legacy:${value}" };

    await store.upsertCustomColumnFormatter(formatter);

    expect(loadEditorSettings).toHaveBeenCalledOnce();
    expect(saveEditorSettings).toHaveBeenCalledTimes(2);
    expect(saveEditorSettings.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        updateDownloadSource: "cnb",
        customColumnFormatters: {},
      }),
    );
    expect(saveEditorSettings.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        updateDownloadSource: "cnb",
        customColumnFormatters: { fmt_pre_init: formatter },
      }),
    );
    expect(store.editorSettings.customColumnFormatters.fmt_pre_init).toEqual(formatter);
  });

  it("rolls back a failed atomic update and allows retry", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      typographyVersion: TYPOGRAPHY_VERSION,
      ignoredUpdateVersion: "",
      updateChannel: "stable",
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION,
      compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION,
      completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION,
    });
    const saveEditorSettings = vi.fn().mockRejectedValueOnce(new Error("save failed")).mockResolvedValueOnce(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    await expect(store.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.70" })).rejects.toThrow("save failed");
    expect(store.editorSettings.ignoredUpdateVersion).toBe("");

    await store.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.70" });

    expect(store.editorSettings.ignoredUpdateVersion).toBe("0.5.70");
    expect(saveEditorSettings).toHaveBeenCalledTimes(2);
    expect(saveEditorSettings).toHaveBeenLastCalledWith(expect.objectContaining({ ignoredUpdateVersion: "0.5.70" }));
  });

  it("loads the persisted ignored version in a new store instance", async () => {
    let persistedSettings: Record<string, unknown> = {
      ignoredUpdateVersion: "",
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
    };
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const firstStore = useSettingsStore();
    await firstStore.initEditorSettings();
    await firstStore.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.70" });

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();

    expect(restartedStore.editorSettings.ignoredUpdateVersion).toBe("0.5.70");
  });

  it("serializes overlapping saves so an older snapshot cannot finish last", async () => {
    let resolveFirstSave!: () => void;
    const loadEditorSettings = vi.fn().mockResolvedValue({
      typographyVersion: TYPOGRAPHY_VERSION,
      ignoredUpdateVersion: "",
      updateChannel: "stable",
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION,
      compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION,
      completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION,
    });
    const saveEditorSettings = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstSave = resolve;
        }),
    );
    saveEditorSettings.mockResolvedValueOnce(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    const firstSave = store.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.70" });
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    const secondSave = store.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.71" });

    expect(saveEditorSettings).toHaveBeenCalledOnce();
    expect(store.editorSettings.ignoredUpdateVersion).toBe("0.5.70");
    resolveFirstSave();
    await Promise.all([firstSave, secondSave]);

    expect(store.editorSettings.ignoredUpdateVersion).toBe("0.5.71");
    expect(saveEditorSettings).toHaveBeenCalledTimes(2);
    expect(saveEditorSettings.mock.calls[0][0]).toEqual(expect.objectContaining({ ignoredUpdateVersion: "0.5.70" }));
    expect(saveEditorSettings.mock.calls[1][0]).toEqual(expect.objectContaining({ ignoredUpdateVersion: "0.5.71" }));
  });

  it("does not carry a failed atomic value into an already queued unrelated save", async () => {
    let rejectFirstSave!: (error: Error) => void;
    const loadEditorSettings = vi.fn().mockResolvedValue({
      typographyVersion: TYPOGRAPHY_VERSION,
      ignoredUpdateVersion: "",
      updateChannel: "stable",
      theme: "system",
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
      sidebarBrowseObjectsOnDatabaseActivationMigrationVersion: SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
      welcomePageModeDefaultVersion: WELCOME_PAGE_DEFAULT_VERSION,
      compactTabTitleDefaultVersion: COMPACT_TAB_TITLE_DEFAULT_VERSION,
      completionAutoActivationDelayDefaultVersion: COMPLETION_AUTO_ACTIVATION_DELAY_DEFAULT_VERSION,
    });
    const saveEditorSettings = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirstSave = reject;
        }),
    );
    saveEditorSettings.mockResolvedValueOnce(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();

    const ignoredVersionSave = store.updateEditorSettingsAndPersist({ ignoredUpdateVersion: "0.5.70" });
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    store.updateEditorSettings({ theme: "xcode-dark" });
    rejectFirstSave(new Error("save failed"));

    await expect(ignoredVersionSave).rejects.toThrow("save failed");
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledTimes(2));

    expect(store.editorSettings).toMatchObject({ ignoredUpdateVersion: "", theme: "xcode-dark" });
    expect(saveEditorSettings.mock.calls[1][0]).toEqual(expect.objectContaining({ ignoredUpdateVersion: "", theme: "xcode-dark" }));
  });

  it("serializes queued saves before a failed formatter delete", async () => {
    let persistedSettings: Record<string, unknown> = {
      customColumnFormatters: {
        fmt_a: { id: "fmt_a", name: "A", template: "a:${value}" },
      },
      columnFormatters: {
        first: { kind: "custom-ref", formatterId: "fmt_a" },
      },
      executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
    };
    const loadEditorSettings = vi.fn(async () => JSON.parse(JSON.stringify(persistedSettings)));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();

    let resolveFirstSave!: () => void;
    let saveCall = 0;
    saveEditorSettings.mockImplementation(async (settings: Record<string, unknown>) => {
      saveCall += 1;
      if (saveCall === 1) {
        await new Promise<void>((resolve) => {
          resolveFirstSave = resolve;
        });
      }
      if (saveCall === 3) throw new Error("delete save failed");
      persistedSettings = JSON.parse(JSON.stringify(settings));
    });

    store.updateEditorSettings({ theme: "xcode-dark" });
    await vi.waitFor(() => expect(saveEditorSettings).toHaveBeenCalledOnce());
    store.updateEditorSettings({ resultRunDisplayMode: "list" });
    const deletePromise = store.deleteCustomColumnFormatter("fmt_a");
    const deleteRejected = expect(deletePromise).rejects.toThrow("delete save failed");

    await Promise.resolve();
    await Promise.resolve();
    expect(store.editorSettings.customColumnFormatters.fmt_a).toBeDefined();

    resolveFirstSave();
    await deleteRejected;

    expect(saveEditorSettings).toHaveBeenCalledTimes(3);
    expect(store.editorSettings.customColumnFormatters.fmt_a).toBeDefined();
    expect(store.editorSettings.columnFormatters.first).toEqual({ kind: "custom-ref", formatterId: "fmt_a" });

    setActivePinia(createPinia());
    const restartedStore = useSettingsStore();
    await restartedStore.initEditorSettings();

    expect(restartedStore.editorSettings.customColumnFormatters.fmt_a).toEqual({ id: "fmt_a", name: "A", template: "a:${value}" });
    expect(restartedStore.editorSettings.columnFormatters.first).toEqual({ kind: "custom-ref", formatterId: "fmt_a" });
  });
});

describe("settingsStore sidebar connection sort persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("persists the selected alphabetical sort mode", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue(null);
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ sidebarConnectionSortMode: "desc" });

    expect(store.editorSettings.sidebarConnectionSortMode).toBe("desc");
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ sidebarConnectionSortMode: "desc" }));
    expect(isProxy(saveEditorSettings.mock.calls[0][0])).toBe(false);

    await store.persistEditorSettings();
    expect(isProxy(saveEditorSettings.mock.calls[1][0])).toBe(false);
  });

  it("persists the retained result run display mode", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue(null);
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ resultRunDisplayMode: "list" });

    expect(store.editorSettings.resultRunDisplayMode).toBe("list");
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ resultRunDisplayMode: "list" }));
    expect(isProxy(saveEditorSettings.mock.calls[0][0])).toBe(false);
  });
});

describe("settingsStore regular expression match limit persistence", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("normalizes and persists the configured match limit", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue(null);
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ regexMaxMatchCount: 2500.4 });

    expect(store.editorSettings.regexMaxMatchCount).toBe(2500);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ regexMaxMatchCount: 2500 }));
  });
});

// --- activeModel lifecycle tests ---

describe("settingsStore activeModel lifecycle", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("updateActiveModel persists the model and does not change any config isDefault", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    store.aiConfigs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: true }), makeTestConfig({ id: "c2", model: "model-b", isDefault: false })];
    store.isAiConfigLoaded = true;

    store.updateActiveModel({ configId: "c1", modelId: "model-a" });
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "model-a" });

    store.updateActiveModel({ configId: "c2", modelId: "model-b" });
    expect(store.activeModel).toEqual({ configId: "c2", modelId: "model-b" });

    // 核心保障：不改变任何配置的 isDefault
    expect(store.aiConfigs[0].isDefault).toBe(true);
    expect(store.aiConfigs[1].isDefault).toBe(false);
  });

  it("updateActiveModel(null) clears the active model when the last model is deleted", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    store.aiConfigs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: true })];
    store.isAiConfigLoaded = true;

    store.updateActiveModel({ configId: "c1", modelId: "model-a" });
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "model-a" });

    store.updateActiveModel(null);
    expect(store.activeModel).toBeNull();
  });

  it("setDefaultAiConfig(id) changes the fallback config without replacing the active model", async () => {
    const setDefaultAiConfig = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
      setDefaultAiConfig,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    store.aiConfigs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: true }), makeTestConfig({ id: "c2", model: "model-b", isDefault: false })];
    store.isAiConfigLoaded = true;

    store.updateActiveModel({ configId: "c1", modelId: "model-a" });
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "model-a" });

    await store.setDefaultAiConfig("c2");

    expect(setDefaultAiConfig).toHaveBeenCalledWith("c2");
    expect(store.aiConfigs[0].isDefault).toBe(false);
    expect(store.aiConfigs[1].isDefault).toBe(true);
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "model-a" });
  });

  it("setDefaultAiConfig does not mutate state when backend call fails", async () => {
    const error = new Error("backend error");
    const setDefaultAiConfig = vi.fn().mockRejectedValue(error);

    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
      setDefaultAiConfig,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    store.aiConfigs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: true }), makeTestConfig({ id: "c2", model: "model-b", isDefault: false })];
    store.isAiConfigLoaded = true;
    store.updateActiveModel({ configId: "c1", modelId: "model-a" });

    await expect(store.setDefaultAiConfig("c2")).rejects.toThrow("backend error");

    // isDefault 不变
    expect(store.aiConfigs[0].isDefault).toBe(true);
    expect(store.aiConfigs[1].isDefault).toBe(false);
    // activeModel 不变
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "model-a" });
  });

  it("reloadAiConfigs sets activeModel to null when config list is empty", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.isAiConfigLoaded = false;
    await store.reloadAiConfigs();
    expect(store.activeModel).toBeNull();
  });

  it("reloadAiConfigs points activeModel to isDefault config, not first in list", async () => {
    const configs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: false }), makeTestConfig({ id: "c2", model: "model-b", isDefault: true }), makeTestConfig({ id: "c3", model: "model-c", isDefault: false })];

    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue(configs),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.isAiConfigLoaded = false;
    await store.reloadAiConfigs();
    expect(store.activeModel).toEqual({ configId: "c2", modelId: "model-b" });
  });

  it("restores the locally persisted model and per-model effort independently of legacy config fields", async () => {
    const configs = [makeTestConfig({ id: "c1", model: "", isDefault: true })];
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue(configs),
      loadAiChatSelection: vi.fn().mockResolvedValue({
        version: 1,
        active: { configId: "c1", modelId: "runtime-model" },
        effortPreferences: [
          {
            configId: "c1",
            modelId: "runtime-model",
            selection: { kind: "enum", value: "high" },
          },
        ],
      }),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initAiConfigs();

    expect(store.activeModel).toEqual({
      configId: "c1",
      modelId: "runtime-model",
    });
    expect(store.activeEffort).toEqual({ kind: "enum", value: "high" });
  });

  it("does not invent an active model when the first saved provider has no legacy model", async () => {
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      saveAiConfigItem: vi.fn().mockResolvedValue(undefined),
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.createAiConfig(makeTestConfig({ id: "c1", model: "", isDefault: true }));

    expect(store.activeModel).toBeNull();
    expect(saveAiChatSelection).not.toHaveBeenCalled();
  });

  it("clears the active model and effort when an existing config changes provider", async () => {
    const saveAiConfigItem = vi.fn().mockResolvedValue(undefined);
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      saveAiConfigItem,
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.aiConfigs = [makeTestConfig({ id: "c1", provider: "openai", model: "" })];
    store.updateActiveModel({ configId: "c1", modelId: "gpt-5" });
    store.updateActiveEffort({ kind: "enum", value: "high" });

    await store.updateAiConfigItem("c1", { provider: "gemini" });
    await vi.waitFor(() =>
      expect(saveAiChatSelection).toHaveBeenLastCalledWith({
        version: 1,
        active: undefined,
        effortPreferences: [],
        defaultMode: "ask",
        defaultAutoRouting: false,
        restoreLastConversation: false,
      }),
    );

    expect(saveAiConfigItem).toHaveBeenCalledWith(expect.objectContaining({ id: "c1", provider: "gemini" }));
    expect(store.activeModel).toBeNull();
    expect(store.activeEffort).toBeNull();
  });

  it("deletes the active default config and clears the active selection when it was the last config", async () => {
    const deleteAiConfig = vi.fn().mockResolvedValue(undefined);
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ deleteAiConfig, saveAiChatSelection }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.aiConfigs = [makeTestConfig({ id: "c1", model: "model-a", isDefault: true })];
    store.updateActiveModel({ configId: "c1", modelId: "model-a" });

    await store.deleteAiConfig("c1");

    expect(deleteAiConfig).toHaveBeenCalledWith("c1");
    expect(store.aiConfigs).toEqual([]);
    expect(store.activeModel).toBeNull();
    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenCalledWith(expect.objectContaining({ active: undefined })));
  });

  it("preserves the active model and effort when connection details change within the same provider", async () => {
    const saveAiConfigItem = vi.fn().mockResolvedValue(undefined);
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      saveAiConfigItem,
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.aiConfigs = [makeTestConfig({ id: "c1", provider: "openai", model: "" })];
    store.updateActiveModel({ configId: "c1", modelId: "gpt-5" });
    store.updateActiveEffort({ kind: "enum", value: "high" });

    await store.updateAiConfigItem("c1", {
      endpoint: "https://gateway.example/v1",
    });

    expect(saveAiConfigItem).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "c1",
        endpoint: "https://gateway.example/v1",
      }),
    );
    expect(store.activeModel).toEqual({ configId: "c1", modelId: "gpt-5" });
    expect(store.activeEffort).toEqual({ kind: "enum", value: "high" });
  });

  it("serializes rapid model and effort persistence without allowing an older snapshot to win", async () => {
    let releaseFirstSave!: () => void;
    const firstSave = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    const saveAiChatSelection = vi
      .fn()
      .mockImplementationOnce(() => firstSave)
      .mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.updateActiveModel({ configId: "c1", modelId: "model-a" });
    store.updateActiveEffort({ kind: "enum", value: "high" });

    expect(saveAiChatSelection).toHaveBeenCalledTimes(1);
    releaseFirstSave();
    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenCalledTimes(2));

    expect(saveAiChatSelection.mock.calls[1][0]).toEqual({
      version: 1,
      active: { configId: "c1", modelId: "model-a" },
      effortPreferences: [
        {
          configId: "c1",
          modelId: "model-a",
          selection: { kind: "enum", value: "high" },
        },
      ],
      defaultMode: "ask",
      defaultAutoRouting: false,
      restoreLastConversation: false,
    });
  });

  it("clears stale in-memory AI configs and selections when a reload returns no configs", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.aiConfigs = [makeTestConfig({ id: "stale", model: "stale-model", isDefault: true })];
    store.activeModel = { configId: "stale", modelId: "stale-model" };
    store.isAiConfigLoaded = false;

    await store.reloadAiConfigs();

    expect(store.aiConfigs).toEqual([]);
    expect(store.activeModel).toBeNull();
  });
});

// --- defaultAiMode lifecycle tests ---

describe("settingsStore defaultAiMode lifecycle", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("falls back to Ask when the saved chat selection has no defaultMode", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    await store.initAiConfigs();

    expect(store.defaultAiMode).toBe("ask");
  });

  it("restores Agent from the saved chat selection", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue({ version: 1, effortPreferences: [], defaultMode: "agent" }),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    await store.initAiConfigs();

    expect(store.defaultAiMode).toBe("agent");
  });

  it("restores and persists the last conversation preference", async () => {
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue({ version: 1, effortPreferences: [], restoreLastConversation: true }),
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initAiConfigs();

    expect(store.restoreLastConversation).toBe(true);
    store.setRestoreLastConversation(false);
    store.setRestoreLastConversation(true);

    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenLastCalledWith(expect.objectContaining({ restoreLastConversation: true })));
  });

  it("setDefaultAiMode updates state and persists the mode", async () => {
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.isAiConfigLoaded = true;

    store.setDefaultAiMode("agent");
    expect(store.defaultAiMode).toBe("agent");

    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenCalled());
    expect(saveAiChatSelection.mock.calls[0][0]).toMatchObject({ defaultMode: "agent" });
  });

  it("falls back to disabled auto routing when the saved chat selection has none", async () => {
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue(null),
      saveAiChatSelection: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();

    await store.initAiConfigs();

    expect(store.defaultAutoRouting).toBe(false);
  });

  it("restores and persists the default auto-routing preference", async () => {
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue({ version: 1, effortPreferences: [], defaultAutoRouting: true }),
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initAiConfigs();

    expect(store.defaultAutoRouting).toBe(true);
    store.setDefaultAutoRouting(false);
    store.setDefaultAutoRouting(true);

    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenLastCalledWith(expect.objectContaining({ defaultAutoRouting: true })));
  });

  it("restores and persists the include/exclude query result preference (#12757)", async () => {
    const saveAiChatSelection = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({
      loadAiConfigs: vi.fn().mockResolvedValue([]),
      loadAiConfig: vi.fn().mockResolvedValue(null),
      loadAiProviderConfigs: vi.fn().mockResolvedValue(null),
      loadAiChatSelection: vi.fn().mockResolvedValue({ version: 1, effortPreferences: [], includeQueryResult: true }),
      saveAiChatSelection,
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initAiConfigs();

    expect(store.includeQueryResult).toBe(true);
    expect(store.excludeQueryResult).toBe(false);

    store.setIncludeQueryResult(false);
    expect(store.includeQueryResult).toBe(false);
    expect(store.excludeQueryResult).toBe(true);

    store.setExcludeQueryResult(false);
    expect(store.includeQueryResult).toBe(true);
    expect(store.excludeQueryResult).toBe(false);

    await vi.waitFor(() => expect(saveAiChatSelection).toHaveBeenLastCalledWith(expect.objectContaining({ includeQueryResult: true })));
  });
});

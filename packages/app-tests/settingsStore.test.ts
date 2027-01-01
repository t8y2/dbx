import { beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPinia, setActivePinia } from "pinia";
import { DEFAULT_SQL_FORMATTER_SETTINGS } from "../../apps/desktop/src/lib/sql/sqlFormatterConfig.ts";
import { DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS } from "../../apps/desktop/src/lib/table/tableColumnTemplates.ts";
import { DEFAULT_DATA_GRID_FONT_FAMILY, DEFAULT_UI_FONT_FAMILY, SYSTEM_UI_FONT_FAMILY } from "../../apps/desktop/src/lib/app/appFonts.ts";
import { tableOpenPageLimit } from "../../apps/desktop/src/lib/table/tableOpenPageLimit.ts";
import {
  AI_PROVIDER_PARTNER_PRESETS,
  AI_PROVIDER_PRESETS,
  DEFAULT_EDITOR_SETTINGS,
  EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
  SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION,
  aiConfigRequiresApiKey,
  getAiProviderPreset,
  getAiProviderPresetId,
  normalizeAiConfig,
  normalizeEditorSettings,
  useSettingsStore,
} from "../../apps/desktop/src/stores/settingsStore.ts";
import { DEFAULT_SHORTCUT_SETTINGS, tabNavigationHistoryDefaultShortcut, type ShortcutSettings } from "../../apps/desktop/src/lib/editor/shortcutRegistry.ts";

const saveEditorSettingsMock = vi.hoisted(() => vi.fn());
vi.mock("../../apps/desktop/src/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../apps/desktop/src/lib/backend/api")>();
  // Wrap the real saveEditorSettings so existing localStorage-based tests
  // keep working, while allowing new tests to assert on the persisted payload.
  saveEditorSettingsMock.mockImplementation(async (settings: unknown) => {
    await actual.saveEditorSettings(settings);
  });
  return {
    ...actual,
    saveEditorSettings: saveEditorSettingsMock,
  };
});

const OLD_FONT_SIZE_KEY = "dbx-query-editor-font-size";

beforeEach(() => {
  saveEditorSettingsMock.mockClear();
});

function createDeferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function withMockLocalStorage(initial: Record<string, string>, run: () => void | Promise<void>) {
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map(Object.entries(initial));
  const localStorageMock = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
    clear: () => {
      values.clear();
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: localStorageMock,
  });

  try {
    await run();
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "localStorage", previousDescriptor);
    } else {
      delete (globalThis as any).localStorage;
    }
  }
}

test("normalizes saved query result page size", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.pageSize, 100);
  assert.equal(normalizeEditorSettings({ pageSize: 5000 }).pageSize, 5000);
  assert.equal(normalizeEditorSettings({ pageSize: 200000 }).pageSize, 200000);
  assert.equal(normalizeEditorSettings({ pageSize: 2000000 }).pageSize, 1000000);
  assert.equal(normalizeEditorSettings({ pageSize: 0 }).pageSize, 100);
});

test("normalizes the dedicated default row limit for table opens", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.tableOpenPageSize, 100);
  assert.equal(normalizeEditorSettings({ tableOpenPageSize: 1000 }).tableOpenPageSize, 1000);
  assert.equal(normalizeEditorSettings({ tableOpenPageSize: 200000 }).tableOpenPageSize, 200000);
  assert.equal(normalizeEditorSettings({ tableOpenPageSize: 2000000 }).tableOpenPageSize, 1000000);
  assert.equal(normalizeEditorSettings({ tableOpenPageSize: 0 }).tableOpenPageSize, 100);
  assert.equal(tableOpenPageLimit(), 100);
  assert.equal(tableOpenPageLimit(1000), 1000);
  assert.equal(tableOpenPageLimit(0), 100);
});

test("normalizes the global query result row limit", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.queryResultMaxRowsEnabled, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.queryResultMaxRows, 100000);
  assert.equal(normalizeEditorSettings({}).queryResultMaxRowsEnabled, true);
  assert.equal(normalizeEditorSettings({}).queryResultMaxRows, 100000);
  assert.equal(normalizeEditorSettings({ queryResultMaxRowsEnabled: false, queryResultMaxRows: 250000 }).queryResultMaxRowsEnabled, false);
  assert.equal(normalizeEditorSettings({ queryResultMaxRows: 250000 }).queryResultMaxRows, 250000);
  assert.equal(normalizeEditorSettings({ queryResultMaxRows: 2147483648 }).queryResultMaxRows, 2147483647);
});

test("numericColumnRightAlign defaults to true and round-trips through normalizeEditorSettings", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.numericColumnRightAlign, true);
  assert.equal(normalizeEditorSettings({}).numericColumnRightAlign, true);
  assert.equal(normalizeEditorSettings({ numericColumnRightAlign: false }).numericColumnRightAlign, false);
  assert.equal(normalizeEditorSettings({ numericColumnRightAlign: true }).numericColumnRightAlign, true);
  // Non-boolean values fall back to the default.
  assert.equal(normalizeEditorSettings({ numericColumnRightAlign: undefined }).numericColumnRightAlign, true);
  assert.equal(normalizeEditorSettings({ numericColumnRightAlign: "false" as unknown as boolean }).numericColumnRightAlign, true);
});

test("completion column sorting defaults to alphabetical and normalizes saved booleans", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.sortCompletionColumnsAlphabetically, true);
  assert.equal(normalizeEditorSettings({}).sortCompletionColumnsAlphabetically, true);
  assert.equal(normalizeEditorSettings({ sortCompletionColumnsAlphabetically: false }).sortCompletionColumnsAlphabetically, false);
  assert.equal(normalizeEditorSettings({ sortCompletionColumnsAlphabetically: true }).sortCompletionColumnsAlphabetically, true);
  assert.equal(normalizeEditorSettings({ sortCompletionColumnsAlphabetically: "false" as unknown as boolean }).sortCompletionColumnsAlphabetically, true);
});

test("table DDL wrapping defaults on and normalizes saved booleans independently", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.tableDdlWordWrap, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.wordWrap, false);
  assert.equal(normalizeEditorSettings({}).tableDdlWordWrap, true);
  assert.equal(normalizeEditorSettings({ tableDdlWordWrap: false }).tableDdlWordWrap, false);
  assert.equal(normalizeEditorSettings({ tableDdlWordWrap: true }).tableDdlWordWrap, true);
  assert.equal(normalizeEditorSettings({ tableDdlWordWrap: "false" as unknown as boolean }).tableDdlWordWrap, true);

  const settings = normalizeEditorSettings({ tableDdlWordWrap: false, wordWrap: true });
  assert.equal(settings.tableDdlWordWrap, false);
  assert.equal(settings.wordWrap, true);
});

test("compact browser width defaults safely and preserves supported saved widths", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.objectBrowserCompactWidth, 160);
  for (const width of [160, 200, 240] as const) {
    assert.equal(normalizeEditorSettings({ objectBrowserCompactWidth: width }).objectBrowserCompactWidth, width);
  }
  for (const value of [undefined, null, "200", 0, -1, 180, Infinity, NaN]) {
    assert.equal(normalizeEditorSettings({ objectBrowserCompactWidth: value as any }).objectBrowserCompactWidth, 160);
  }
});

test("compact browser width persists and reloads through editor settings", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ objectBrowserCompactWidth: 240 });
    assert.equal(store.editorSettings.objectBrowserCompactWidth, 240);
    await vi.waitFor(() => {
      assert.equal(saveEditorSettingsMock.mock.calls.at(-1)?.[0]?.objectBrowserCompactWidth, 240);
      assert.equal(JSON.parse(localStorage.getItem("dbx-app-state:editor_settings") || "{}").objectBrowserCompactWidth, 240);
    });
    setActivePinia(createPinia());
    const restored = useSettingsStore();
    await restored.initEditorSettings();
    assert.equal(restored.editorSettings.objectBrowserCompactWidth, 240);
    restored.updateEditorSettings({ objectBrowserCompactWidth: -1 as any });
    assert.equal(restored.editorSettings.objectBrowserCompactWidth, 160);
  });
});

test("data grid column width mode defaults to content and normalizes saved values", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.dataGridColumnWidthMode, "content");
  assert.equal(normalizeEditorSettings({}).dataGridColumnWidthMode, "content");
  assert.equal(normalizeEditorSettings({ dataGridColumnWidthMode: "content" }).dataGridColumnWidthMode, "content");
  assert.equal(normalizeEditorSettings({ dataGridColumnWidthMode: "invalid" as any }).dataGridColumnWidthMode, "content");
});

test("updateEditorSettings persists the data grid column width mode", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.updateEditorSettings({ dataGridColumnWidthMode: "content" });
    assert.equal(store.editorSettings.dataGridColumnWidthMode, "content");
    await vi.waitFor(() => {
      const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { dataGridColumnWidthMode?: string } | undefined;
      assert.equal(saved?.dataGridColumnWidthMode, "content");
    });
  });
});

test("updateEditorSettings persists completion column sort toggles", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.updateEditorSettings({ sortCompletionColumnsAlphabetically: false });
    assert.equal(store.editorSettings.sortCompletionColumnsAlphabetically, false);
    await vi.waitFor(() => {
      const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { sortCompletionColumnsAlphabetically?: boolean } | undefined;
      assert.equal(saved?.sortCompletionColumnsAlphabetically, false);
    });
  });
});

test("updateEditorSettings persists table DDL wrapping toggles", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.updateEditorSettings({ tableDdlWordWrap: false });
    assert.equal(store.editorSettings.tableDdlWordWrap, false);
    await vi.waitFor(() => {
      const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { tableDdlWordWrap?: boolean } | undefined;
      assert.equal(saved?.tableDdlWordWrap, false);
    });
  });
});

test("updateEditorSettings persists numericColumnRightAlign toggles", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    assert.equal(store.editorSettings.numericColumnRightAlign, true);

    store.updateEditorSettings({ numericColumnRightAlign: false });
    assert.equal(store.editorSettings.numericColumnRightAlign, false);
    // updateEditorSettings schedules a background save via api.saveEditorSettings
    // with a snapshot of the current settings.
    await vi.waitFor(() => {
      const lastCall = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { numericColumnRightAlign?: boolean } | undefined;
      assert.equal(lastCall?.numericColumnRightAlign, false);
    });

    store.updateEditorSettings({ numericColumnRightAlign: true });
    assert.equal(store.editorSettings.numericColumnRightAlign, true);
    await vi.waitFor(() => {
      const lastCall = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { numericColumnRightAlign?: boolean } | undefined;
      assert.equal(lastCall?.numericColumnRightAlign, true);
    });
  });
});

test("updateEditorSettings persists the CSV quote mode", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();

    store.updateEditorSettings({ csvQuoteMode: "necessary" });
    assert.equal(store.editorSettings.csvQuoteMode, "necessary");
    await vi.waitFor(() => {
      const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { csvQuoteMode?: string } | undefined;
      assert.equal(saved?.csvQuoteMode, "necessary");
    });
  });
});

test("migrates legacy execute-all settings to current once and preserves later explicit choices", async () => {
  await withMockLocalStorage({ "dbx-app-state:editor_settings": JSON.stringify({ executeMode: "all" }) }, async () => {
    setActivePinia(createPinia());
    const migratedStore = useSettingsStore();
    await migratedStore.initEditorSettings();

    assert.equal(migratedStore.editorSettings.executeMode, "current");
    let saved = JSON.parse(localStorage.getItem("dbx-app-state:editor_settings") || "{}");
    assert.equal(saved.executeMode, "current");
    assert.equal(saved.executeModeDefaultVersion, EXECUTE_MODE_CURRENT_DEFAULT_VERSION);

    migratedStore.updateEditorSettings({ executeMode: "all" });
    assert.equal(migratedStore.editorSettings.executeMode, "all");
    await vi.waitFor(() => {
      saved = JSON.parse(localStorage.getItem("dbx-app-state:editor_settings") || "{}");
      assert.equal(saved.executeMode, "all");
    });
    assert.equal(saved.executeModeDefaultVersion, EXECUTE_MODE_CURRENT_DEFAULT_VERSION);

    setActivePinia(createPinia());
    const reloadedStore = useSettingsStore();
    await reloadedStore.initEditorSettings();
    assert.equal(reloadedStore.editorSettings.executeMode, "all");
  });
});

test("defaults export batch size to 2000 rows", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.exportBatchSize, 2000);
  assert.equal(normalizeEditorSettings({}).exportBatchSize, 2000);
  assert.equal(normalizeEditorSettings({ exportBatchSize: 2000 }).exportBatchSize, 2000);
});

test("CSV quote mode defaults to all fields and preserves a saved necessary mode", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.csvQuoteMode, "all");
  assert.equal(normalizeEditorSettings({}).csvQuoteMode, "all");
  assert.equal(normalizeEditorSettings({ csvQuoteMode: "necessary" }).csvQuoteMode, "necessary");
  assert.equal(normalizeEditorSettings({ csvQuoteMode: "invalid" as any }).csvQuoteMode, "all");
});

test("migrates the legacy saved export batch default to 2000 once", async () => {
  await withMockLocalStorage({ "dbx-editor-settings": JSON.stringify({ exportBatchSize: 10000 }) }, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();

    assert.equal(store.editorSettings.exportBatchSize, 2000);
    assert.equal(localStorage.getItem("dbx-editor-settings"), null);
    assert.equal(JSON.parse(localStorage.getItem("dbx-app-state:editor_settings") || "{}").exportBatchSize, 2000);
  });
});

test("keeps a manually saved 10000 export batch size after migration", async () => {
  await withMockLocalStorage(
    {
      "dbx-editor-settings": JSON.stringify({ exportBatchSize: 10000 }),
      "dbx-export-batch-size-default-migrated-v1": "1",
    },
    async () => {
      setActivePinia(createPinia());
      const store = useSettingsStore();
      await store.initEditorSettings();

      assert.equal(store.editorSettings.exportBatchSize, 10000);
    },
  );
});

test("defaults query-result export row limit settings", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.exportRowLimitEnabled, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.exportRowLimit, 100000);
  assert.equal(DEFAULT_EDITOR_SETTINGS.queryExportKeysetOptimizationEnabled, true);
  assert.equal(normalizeEditorSettings({}).exportRowLimitEnabled, false);
  assert.equal(normalizeEditorSettings({}).exportRowLimit, 100000);
  assert.equal(normalizeEditorSettings({}).queryExportKeysetOptimizationEnabled, true);
  assert.equal(normalizeEditorSettings({ exportRowLimitEnabled: true }).exportRowLimitEnabled, true);
  assert.equal(normalizeEditorSettings({ exportRowLimitEnabled: "nope" as any }).exportRowLimitEnabled, false);
  assert.equal(normalizeEditorSettings({ exportRowLimit: 250000 }).exportRowLimit, 250000);
  assert.equal(normalizeEditorSettings({ exportRowLimit: 10 }).exportRowLimit, 100000);
  assert.equal(normalizeEditorSettings({ queryExportKeysetOptimizationEnabled: false }).queryExportKeysetOptimizationEnabled, false);
  assert.equal(normalizeEditorSettings({ queryExportKeysetOptimizationEnabled: "nope" as any }).queryExportKeysetOptimizationEnabled, true);
});

test("preserves an enabled row cap from upstream and a later opt-out after reload", async () => {
  const key = "dbx-app-state:editor_settings";
  await withMockLocalStorage({ [key]: JSON.stringify({ ...DEFAULT_EDITOR_SETTINGS, exportRowLimitEnabled: true, exportRowLimit: 2450 }) }, async () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    await settings.initEditorSettings();
    assert.equal(settings.editorSettings.exportRowLimitEnabled, true);
    assert.equal(settings.editorSettings.exportRowLimit, 2450);
    await settings.updateEditorSettingsAndPersist({ exportRowLimitEnabled: false });
    setActivePinia(createPinia());
    const reloaded = useSettingsStore();
    await reloaded.initEditorSettings();
    assert.equal(reloaded.editorSettings.exportRowLimitEnabled, false);
    assert.equal(reloaded.editorSettings.exportRowLimit, 2450);
  });
});

test("normalizes editor theme settings", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.theme, "app");
  assert.equal(normalizeEditorSettings({}).theme, "app");
  assert.equal(normalizeEditorSettings({ theme: "app" }).theme, "app");
  assert.equal(normalizeEditorSettings({ theme: "vscode-light" }).theme, "vscode-light");
  assert.equal(normalizeEditorSettings({ theme: "invalid" as any }).theme, DEFAULT_EDITOR_SETTINGS.theme);
});

test("defaults UI font family to the app sans stack", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.uiFontFamily, DEFAULT_UI_FONT_FAMILY);
  assert.equal(normalizeEditorSettings({}).uiFontFamily, DEFAULT_UI_FONT_FAMILY);
  assert.equal(normalizeEditorSettings({ uiFontFamily: "" as any }).uiFontFamily, DEFAULT_UI_FONT_FAMILY);
});

test("keeps saved UI font family", () => {
  const uiFontFamily = `"Aptos", system-ui, sans-serif`;
  assert.equal(normalizeEditorSettings({ uiFontFamily } as any).uiFontFamily, uiFontFamily);
  assert.equal(normalizeEditorSettings({ uiFontFamily: SYSTEM_UI_FONT_FAMILY } as any).uiFontFamily, SYSTEM_UI_FONT_FAMILY);
});

test("defaults result grid font family without changing saved custom fonts", () => {
  const tableFontFamily = `"IBM Plex Mono", monospace`;

  assert.equal(DEFAULT_EDITOR_SETTINGS.tableFontFamily, DEFAULT_DATA_GRID_FONT_FAMILY);
  assert.equal(normalizeEditorSettings({}).tableFontFamily, DEFAULT_DATA_GRID_FONT_FAMILY);
  assert.equal(normalizeEditorSettings({ tableFontFamily: "" as any }).tableFontFamily, DEFAULT_DATA_GRID_FONT_FAMILY);
  assert.equal(normalizeEditorSettings({ tableFontFamily }).tableFontFamily, tableFontFamily);
});

test("defaults dangerous SQL confirmation to enabled", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.confirmDangerousSqlExecution, true);
  assert.equal(normalizeEditorSettings({}).confirmDangerousSqlExecution, true);
  assert.equal(normalizeEditorSettings({ confirmDangerousSqlExecution: false }).confirmDangerousSqlExecution, false);
});

test("defaults statement run buttons to enabled and preserves saved booleans", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.showStatementRunButtons, true);
  assert.equal(normalizeEditorSettings({}).showStatementRunButtons, true);
  assert.equal(normalizeEditorSettings({ showStatementRunButtons: false }).showStatementRunButtons, false);
  assert.equal(normalizeEditorSettings({ showStatementRunButtons: "nope" as any }).showStatementRunButtons, true);
});

test("preserves the existing end fold markers for unset or invalid settings", () => {
  assert.equal(normalizeEditorSettings({}).showStatementEndFoldMarkers, true);
  assert.equal(normalizeEditorSettings({ showStatementEndFoldMarkers: false }).showStatementEndFoldMarkers, false);
  assert.equal(normalizeEditorSettings({ showStatementEndFoldMarkers: "false" as any }).showStatementEndFoldMarkers, true);
});

test("normalizes SQL snippet enabled state", () => {
  const settings = normalizeEditorSettings({
    snippets: [
      { id: "legacy", label: "legacy", prefix: "leg", body: "SELECT 1;" },
      { id: "disabled", label: "disabled", prefix: "dis", body: "SELECT 2;", enabled: false },
      { id: "invalid", label: "invalid", prefix: "inv", body: "SELECT 3;", enabled: "nope" },
    ],
  } as any);

  assert.deepEqual(settings.snippets, [
    { id: "legacy", label: "legacy", prefix: "leg", body: "SELECT 1;", enabled: true },
    { id: "disabled", label: "disabled", prefix: "dis", body: "SELECT 2;", enabled: false },
    { id: "invalid", label: "invalid", prefix: "inv", body: "SELECT 3;", enabled: true },
  ]);
});

test("defaults unsaved SQL close confirmation to enabled", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.confirmUnsavedSqlClose, true);
  assert.equal(normalizeEditorSettings({}).confirmUnsavedSqlClose, true);
  assert.equal(normalizeEditorSettings({ confirmUnsavedSqlClose: false }).confirmUnsavedSqlClose, false);
});

test("defaults saved SQL to its saved target and normalizes persisted target modes", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.savedSqlOpenTargetMode, "saved");
  assert.equal(normalizeEditorSettings({}).savedSqlOpenTargetMode, "saved");
  assert.equal(normalizeEditorSettings({ savedSqlOpenTargetMode: "current" }).savedSqlOpenTargetMode, "current");
  assert.equal(normalizeEditorSettings({ savedSqlOpenTargetMode: "invalid" as any }).savedSqlOpenTargetMode, "saved");
});

test("defaults Vim mode to off and preserves saved booleans", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.vimModeEnabled, false);
  assert.equal(normalizeEditorSettings({}).vimModeEnabled, false);
  assert.equal(normalizeEditorSettings({ vimModeEnabled: true }).vimModeEnabled, true);
  assert.equal(normalizeEditorSettings({ vimModeEnabled: "yes" as any }).vimModeEnabled, false);
});

test("defaults auto-close brackets to on and preserves saved booleans", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoCloseBrackets, true);
  assert.equal(normalizeEditorSettings({}).autoCloseBrackets, true);
  assert.equal(normalizeEditorSettings({ autoCloseBrackets: false }).autoCloseBrackets, false);
  assert.equal(normalizeEditorSettings({ autoCloseBrackets: "nope" as any }).autoCloseBrackets, true);
});

test("defaults update notifications to enabled", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.updateNotificationsEnabled, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoUpdateApp, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoUpdateDrivers, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoUpdateJdbc, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoUpdateMcp, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoUpdatePlugins, true);
  assert.equal(normalizeEditorSettings({}).updateNotificationsEnabled, true);
  assert.equal(normalizeEditorSettings({}).autoUpdateApp, true);
  assert.equal(normalizeEditorSettings({}).autoUpdateDrivers, true);
  assert.equal(normalizeEditorSettings({}).autoUpdateJdbc, true);
  assert.equal(normalizeEditorSettings({}).autoUpdateMcp, true);
  assert.equal(normalizeEditorSettings({}).autoUpdatePlugins, true);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).updateNotificationsEnabled, false);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).autoUpdateApp, false);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).autoUpdateDrivers, false);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).autoUpdateJdbc, false);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).autoUpdateMcp, false);
  assert.equal(normalizeEditorSettings({ updateNotificationsEnabled: false } as any).autoUpdatePlugins, false);
  assert.equal(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdateApp, false);
  assert.equal(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdateDrivers, true);
  assert.equal(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdateJdbc, true);
  assert.equal(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdateMcp, true);
  assert.equal(normalizeEditorSettings({ autoDownloadUpdates: false }).autoUpdatePlugins, true);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).updateNotificationsEnabled, false);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).autoUpdateApp, false);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).autoUpdateDrivers, true);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).autoUpdateJdbc, true);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).autoUpdateMcp, true);
  assert.equal(normalizeEditorSettings({ autoUpdateApp: false }).autoUpdatePlugins, true);
});

test("centralized automatic updates default on while explicit category opt-outs are preserved", () => {
  const migrated = normalizeEditorSettings({ updateNotificationsEnabled: false } as any);

  assert.deepEqual(
    {
      app: migrated.autoUpdateApp,
      drivers: migrated.autoUpdateDrivers,
      jdbc: migrated.autoUpdateJdbc,
      mcp: migrated.autoUpdateMcp,
      plugins: migrated.autoUpdatePlugins,
    },
    { app: false, drivers: false, jdbc: false, mcp: false, plugins: false },
  );

  const explicitlyConfigured = normalizeEditorSettings({
    updateNotificationsEnabled: false,
    autoUpdateApp: true,
    autoUpdateDrivers: false,
    autoUpdateJdbc: false,
    autoUpdateMcp: false,
    autoUpdatePlugins: true,
  } as any);
  assert.deepEqual(
    {
      app: explicitlyConfigured.autoUpdateApp,
      drivers: explicitlyConfigured.autoUpdateDrivers,
      jdbc: explicitlyConfigured.autoUpdateJdbc,
      mcp: explicitlyConfigured.autoUpdateMcp,
      plugins: explicitlyConfigured.autoUpdatePlugins,
    },
    { app: true, drivers: false, jdbc: false, mcp: false, plugins: true },
  );
});

test("defaults sidebar table search to disabled and preserves saved booleans", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarTableSearchEnabled, false);
  assert.equal(normalizeEditorSettings({}).sidebarTableSearchEnabled, false);
  assert.equal(normalizeEditorSettings({ sidebarTableSearchEnabled: true }).sidebarTableSearchEnabled, true);
  assert.equal(normalizeEditorSettings({ sidebarTableSearchEnabled: false }).sidebarTableSearchEnabled, false);
  assert.equal(normalizeEditorSettings({ sidebarTableSearchEnabled: "yes" as any }).sidebarTableSearchEnabled, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarTableSearchLocal, true);
  assert.equal(normalizeEditorSettings({}).sidebarTableSearchLocal, true);
  assert.equal(normalizeEditorSettings({ sidebarTableSearchLocal: false }).sidebarTableSearchLocal, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarGlobalSearchLocal, false);
  assert.equal(normalizeEditorSettings({ sidebarGlobalSearchLocal: true }).sidebarGlobalSearchLocal, true);
});

test("defaults shortcut settings", () => {
  const settings = normalizeEditorSettings({});

  assert.equal(settings.shortcuts.executeSql, "Mod+Enter");
  assert.equal(settings.shortcuts.saveSql, "Mod+S");
  assert.equal(settings.shortcuts.extendSelection, "Alt+W");
  assert.equal(settings.shortcuts.editTableStructure, "Mod+Shift+D");
  assert.equal(settings.shortcuts.copyCurrentRow, "Mod+D");
  assert.equal(settings.shortcuts.deleteCurrentRow, "Delete");
  assert.equal(settings.shortcuts.goToFirstPage, "");
  assert.equal(settings.shortcuts.goToPreviousPage, "");
  assert.equal(settings.shortcuts.goToNextPage, "");
  assert.equal(settings.shortcuts.goToLastPage, "");
  assert.equal(settings.shortcuts.newQuery, "Mod+T");
  assert.equal(settings.shortcuts.openSettings, "Mod+,");
  assert.equal(settings.shortcuts.focusSearch, "Mod+F");
  assert.equal(settings.shortcuts.navigateTabHistoryBack, tabNavigationHistoryDefaultShortcut("back"));
  assert.equal(settings.shortcuts.navigateTabHistoryForward, tabNavigationHistoryDefaultShortcut("forward"));
  assert.equal(settings.shortcuts.zoomInUi, "Mod+=");
  assert.equal(settings.shortcuts.zoomOutUi, "Mod+-");
  assert.equal(settings.shortcuts.resetUiZoom, "Mod+0");
  assert.equal(settings.shortcuts.refreshData, "F5");
  assert.equal(settings.shortcuts.toggleTranspose, "Tab");
  assert.equal(settings.shortcuts.copySidebarSelection, "Mod+C");
  assert.equal(settings.shortcuts.pasteSidebarSelection, "Mod+V");
  assert.equal(settings.shortcuts.editSidebarConnection, "Mod+E");
  assert.equal(settings.shortcuts.disconnectSidebarConnection, "Shift+Mod+E");
  assert.equal(settings.shortcuts.editSidebarTableStructure, "F4");
});

test("keeps saved shortcut overrides", () => {
  const settings = normalizeEditorSettings({
    shortcuts: {
      executeSql: "Shift+Mod+Enter",
      copyCurrentRow: "Alt+Shift+D",
      deleteCurrentRow: "Backspace",
      goToNextPage: "Alt+F3",
      newQuery: "Shift+Mod+N",
      openSettings: "Shift+Mod+P",
      zoomInUi: "Alt+Mod+=",
      editSidebarConnection: "Alt+E",
      disconnectSidebarConnection: "Alt+D",
    } as any,
  });

  assert.equal(settings.shortcuts.executeSql, "Shift+Mod+Enter");
  assert.equal(settings.shortcuts.copyCurrentRow, "Alt+Shift+D");
  assert.equal(settings.shortcuts.deleteCurrentRow, "Backspace");
  assert.equal(settings.shortcuts.goToNextPage, "Alt+F3");
  assert.equal(settings.shortcuts.goToFirstPage, "");
  assert.equal(settings.shortcuts.newQuery, "Shift+Mod+N");
  assert.equal(settings.shortcuts.openSettings, "Shift+Mod+P");
  assert.equal(settings.shortcuts.zoomInUi, "Alt+Mod+=");
  assert.equal(settings.shortcuts.editSidebarConnection, "Alt+E");
  assert.equal(settings.shortcuts.disconnectSidebarConnection, "Alt+D");
  assert.equal(settings.shortcuts.saveSql, "Mod+S");
});

test("preserves adjacent tab shortcuts and persists unbound history actions when upgrading legacy settings", async () => {
  const legacyShortcuts: Partial<ShortcutSettings> = { ...DEFAULT_SHORTCUT_SETTINGS };
  delete legacyShortcuts.navigateTabHistoryBack;
  delete legacyShortcuts.navigateTabHistoryForward;
  legacyShortcuts.switchToPreviousTab = tabNavigationHistoryDefaultShortcut("back");
  legacyShortcuts.switchToNextTab = tabNavigationHistoryDefaultShortcut("forward");

  await withMockLocalStorage(
    {
      "dbx-app-state:editor_settings": JSON.stringify({
        executeModeDefaultVersion: EXECUTE_MODE_CURRENT_DEFAULT_VERSION,
        shortcuts: legacyShortcuts,
      }),
    },
    async () => {
      setActivePinia(createPinia());
      const migratedStore = useSettingsStore();
      await migratedStore.initEditorSettings();

      assert.equal(migratedStore.editorSettings.shortcuts.switchToPreviousTab, tabNavigationHistoryDefaultShortcut("back"));
      assert.equal(migratedStore.editorSettings.shortcuts.switchToNextTab, tabNavigationHistoryDefaultShortcut("forward"));
      assert.equal(migratedStore.editorSettings.shortcuts.navigateTabHistoryBack, "");
      assert.equal(migratedStore.editorSettings.shortcuts.navigateTabHistoryForward, "");

      await vi.waitFor(() => {
        const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { shortcuts?: ShortcutSettings } | undefined;
        assert.equal(saved?.shortcuts?.navigateTabHistoryBack, "");
        assert.equal(saved?.shortcuts?.navigateTabHistoryForward, "");
      });

      setActivePinia(createPinia());
      const reloadedStore = useSettingsStore();
      await reloadedStore.initEditorSettings();
      assert.equal(reloadedStore.editorSettings.shortcuts.switchToPreviousTab, tabNavigationHistoryDefaultShortcut("back"));
      assert.equal(reloadedStore.editorSettings.shortcuts.switchToNextTab, tabNavigationHistoryDefaultShortcut("forward"));
      assert.equal(reloadedStore.editorSettings.shortcuts.navigateTabHistoryBack, "");
      assert.equal(reloadedStore.editorSettings.shortcuts.navigateTabHistoryForward, "");
    },
  );
});

test("defaults sidebar activation to single click", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarActivation, "single");
  assert.equal(normalizeEditorSettings({}).sidebarActivation, "single");
});

test("preserves object browsing for legacy sidebar settings", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarBrowseObjectsOnDatabaseActivation, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion, SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION);
  assert.equal(normalizeEditorSettings({}).sidebarBrowseObjectsOnDatabaseActivation, false);
  assert.equal(normalizeEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: true }).sidebarBrowseObjectsOnDatabaseActivation, true);
  assert.equal(normalizeEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: false }).sidebarBrowseObjectsOnDatabaseActivation, false);
  assert.equal(normalizeEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: "yes" as any }).sidebarBrowseObjectsOnDatabaseActivation, false);
  assert.equal(normalizeEditorSettings({ sidebarOpenDatabaseOnSingleClick: true } as any).sidebarBrowseObjectsOnDatabaseActivation, true);
  assert.equal(normalizeEditorSettings({ sidebarOpenDatabaseOnSingleClick: false } as any).sidebarBrowseObjectsOnDatabaseActivation, true);
  assert.equal(normalizeEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: false, sidebarOpenDatabaseOnSingleClick: true } as any).sidebarBrowseObjectsOnDatabaseActivation, false);
});

test("migrates existing settings once and preserves a later explicit opt-out", async () => {
  await withMockLocalStorage(
    {
      "dbx-app-state:editor_settings": JSON.stringify({ sidebarBrowseObjectsOnDatabaseActivation: false }),
    },
    async () => {
      setActivePinia(createPinia());
      const migratedStore = useSettingsStore();
      await migratedStore.initEditorSettings();

      assert.equal(migratedStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation, true);
      assert.equal(migratedStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion, SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION);
      await vi.waitFor(() => {
        const saved = JSON.parse(localStorage.getItem("dbx-app-state:editor_settings") || "{}") as Record<string, unknown>;
        assert.equal(saved.sidebarBrowseObjectsOnDatabaseActivation, true);
        assert.equal(saved.sidebarBrowseObjectsOnDatabaseActivationMigrationVersion, SIDEBAR_BROWSE_OBJECTS_MIGRATION_VERSION);
      });

      migratedStore.updateEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: false });
      await vi.waitFor(() => assert.equal(migratedStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation, false));

      setActivePinia(createPinia());
      const reloadedStore = useSettingsStore();
      await reloadedStore.initEditorSettings();
      assert.equal(reloadedStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation, false);
    },
  );
});

test("defaults active tab sidebar selection to off", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.autoSelectActiveSidebarNode, false);
  assert.equal(normalizeEditorSettings({}).autoSelectActiveSidebarNode, false);
});

test("defaults sidebar horizontal scroll to off", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.sidebarAllowHorizontalScroll, false);
  assert.equal(normalizeEditorSettings({}).sidebarAllowHorizontalScroll, false);
});

test("defaults data grid header display settings", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.dataGridTransposeMetadataInInfoColumn, false);
  assert.equal(normalizeEditorSettings({}).dataGridTransposeMetadataInInfoColumn, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.dataGridColumnCommentsInInfoArea, false);
  assert.equal(normalizeEditorSettings({}).dataGridColumnCommentsInInfoArea, false);
  assert.equal(DEFAULT_EDITOR_SETTINGS.showColumnCommentsInHeader, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.dataGridShowTransposeFieldMetadata, true);
  assert.equal(DEFAULT_EDITOR_SETTINGS.compactColumnHeaderActions, true);
  assert.equal(normalizeEditorSettings({}).showColumnCommentsInHeader, true);
  assert.equal(normalizeEditorSettings({}).dataGridShowTransposeFieldMetadata, true);
  assert.equal(normalizeEditorSettings({}).compactColumnHeaderActions, true);
});

test("keeps saved data grid header display settings", () => {
  const settings = normalizeEditorSettings({
    dataGridTransposeMetadataInInfoColumn: true,
    dataGridColumnCommentsInInfoArea: true,
    showColumnCommentsInHeader: true,
    dataGridShowTransposeFieldMetadata: false,
    compactColumnHeaderActions: false,
  } as any);

  assert.equal(settings.showColumnCommentsInHeader, true);
  assert.equal(settings.dataGridTransposeMetadataInInfoColumn, true);
  assert.equal(settings.dataGridColumnCommentsInInfoArea, true);
  assert.equal(settings.dataGridShowTransposeFieldMetadata, false);
  assert.equal(settings.compactColumnHeaderActions, false);
});

test("updates column comment placement through the store", () => {
  setActivePinia(createPinia());
  const store = useSettingsStore();
  store.updateEditorSettings({ dataGridColumnCommentsInInfoArea: true });
  assert.equal(store.editorSettings.dataGridColumnCommentsInInfoArea, true);
  store.updateEditorSettings({ dataGridColumnCommentsInInfoArea: false });
  assert.equal(store.editorSettings.dataGridColumnCommentsInInfoArea, false);
  store.updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: true });
  assert.equal(store.editorSettings.dataGridTransposeMetadataInInfoColumn, true);
  assert.equal(store.editorSettings.dataGridColumnCommentsInInfoArea, false);
  store.updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: false });
  assert.equal(store.editorSettings.dataGridTransposeMetadataInInfoColumn, false);
});

test("defaults column header hover tooltips to on", () => {
  // Existing installs have no persisted flag, so the grid must keep showing the
  // header tooltip until the user opts out.
  assert.equal(DEFAULT_EDITOR_SETTINGS.showColumnHeaderTooltips, true);
  assert.equal(normalizeEditorSettings({}).showColumnHeaderTooltips, true);
  assert.equal(normalizeEditorSettings({ showColumnHeaderTooltips: undefined } as any).showColumnHeaderTooltips, true);
});

test("keeps a disabled column header hover tooltip preference", () => {
  assert.equal(normalizeEditorSettings({ showColumnHeaderTooltips: false } as any).showColumnHeaderTooltips, false);
  assert.equal(normalizeEditorSettings({ showColumnHeaderTooltips: true } as any).showColumnHeaderTooltips, true);
});

test("updates the column header hover tooltip preference through the store", () => {
  setActivePinia(createPinia());
  const store = useSettingsStore();

  assert.equal(store.editorSettings.showColumnHeaderTooltips, true);

  store.updateEditorSettings({ showColumnHeaderTooltips: false });
  assert.equal(store.editorSettings.showColumnHeaderTooltips, false);

  store.updateEditorSettings({ showColumnTypesInHeader: false });
  assert.equal(store.editorSettings.showColumnHeaderTooltips, false);

  store.updateEditorSettings({ showColumnHeaderTooltips: true });
  assert.equal(store.editorSettings.showColumnHeaderTooltips, true);
});

test("normalizes data grid render mode", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.dataGridRenderMode, "canvas");
  assert.equal(normalizeEditorSettings({}).dataGridRenderMode, "canvas");
  assert.equal(normalizeEditorSettings({ dataGridRenderMode: "canvas" as any }).dataGridRenderMode, "canvas");
  assert.equal(normalizeEditorSettings({ dataGridRenderMode: "unknown" as any }).dataGridRenderMode, "canvas");
});

test("normalizes table font size", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.tableFontSize, 13);
  assert.equal(normalizeEditorSettings({}).tableFontSize, 13);
  assert.equal(normalizeEditorSettings({ tableFontSize: 12 }).tableFontSize, 12);
  assert.equal(normalizeEditorSettings({ tableFontSize: 14.6 }).tableFontSize, 15);
  assert.equal(normalizeEditorSettings({ tableFontSize: 8 }).tableFontSize, 8);
  assert.equal(normalizeEditorSettings({ tableFontSize: 28 }).tableFontSize, 28);
  assert.equal(normalizeEditorSettings({ tableFontSize: "large" as any }).tableFontSize, 13);
});

test("normalizes table structure editor density", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.structureEditorDensity, "compact");
  assert.equal(normalizeEditorSettings({}).structureEditorDensity, "compact");
  assert.equal(normalizeEditorSettings({ structureEditorDensity: "standard" }).structureEditorDensity, "standard");
  assert.equal(normalizeEditorSettings({ structureEditorDensity: "comfortable" }).structureEditorDensity, "comfortable");
  assert.equal(normalizeEditorSettings({ structureEditorDensity: "invalid" as any }).structureEditorDensity, "compact");
});

test("normalizes table column template fields", () => {
  assert.deepEqual(DEFAULT_EDITOR_SETTINGS.tableColumnTemplateFields, DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS);
  assert.deepEqual(DEFAULT_EDITOR_SETTINGS.tableColumnTemplateFields, []);
  assert.deepEqual(normalizeEditorSettings({}).tableColumnTemplateFields, DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS);
  const normalizedTemplateFields = normalizeEditorSettings({ tableColumnTemplateFields: [" tenant_id | mysql:bigint ", "request_id | mysql:varchar(64)", "TENANT_ID | mysql:bigint", ""] } as any).tableColumnTemplateFields;
  assert.equal(
    normalizedTemplateFields.find((field) => field.startsWith("tenant_id")),
    "tenant_id | mysql:bigint",
  );
  assert.equal(
    normalizedTemplateFields.find((field) => field.startsWith("request_id")),
    "request_id | mysql:varchar(64)",
  );
  assert.deepEqual(normalizeEditorSettings({ tableColumnTemplateFields: [] } as any).tableColumnTemplateFields, DEFAULT_TABLE_COLUMN_TEMPLATE_FIELDS);
});

test("normalizes grid drawer widths", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.tableInfoActiveTab, "ddl");
  assert.equal(DEFAULT_EDITOR_SETTINGS.tableInfoDrawerWidth, 320);
  assert.equal(DEFAULT_EDITOR_SETTINGS.cellDetailDrawerWidth, 380);
  assert.equal(DEFAULT_EDITOR_SETTINGS.cellDetailPanelLayout, "bottom");
  assert.equal(DEFAULT_EDITOR_SETTINGS.cellDetailJsonFormatted, false);
  assert.equal(normalizeEditorSettings({}).tableInfoActiveTab, "ddl");
  assert.equal(normalizeEditorSettings({}).tableInfoDrawerWidth, 320);
  assert.equal(normalizeEditorSettings({}).cellDetailDrawerWidth, 380);
  assert.equal(normalizeEditorSettings({}).cellDetailPanelLayout, "bottom");
  assert.equal(normalizeEditorSettings({}).cellDetailJsonFormatted, false);
  assert.equal(normalizeEditorSettings({ tableInfoDrawerWidth: 200 } as any).tableInfoDrawerWidth, 240);
  assert.equal(normalizeEditorSettings({ cellDetailDrawerWidth: 200 } as any).cellDetailDrawerWidth, 260);
  assert.equal(normalizeEditorSettings({ tableInfoDrawerWidth: 1000 } as any).tableInfoDrawerWidth, 900);
  assert.equal(normalizeEditorSettings({ tableInfoActiveTab: "columns" } as any).tableInfoActiveTab, "columns");
  // The Partitions tab is a first-class table-info tab, so a saved preference
  // for it must survive normalization instead of falling back to DDL.
  assert.equal(normalizeEditorSettings({ tableInfoActiveTab: "partitions" } as any).tableInfoActiveTab, "partitions");
  assert.equal(normalizeEditorSettings({ tableInfoActiveTab: "invalid" } as any).tableInfoActiveTab, "ddl");
  assert.equal(normalizeEditorSettings({ cellDetailDrawerWidth: 456.7 } as any).cellDetailDrawerWidth, 457);
  assert.equal(normalizeEditorSettings({ cellDetailPanelLayout: "right" } as any).cellDetailPanelLayout, "right");
  assert.equal(normalizeEditorSettings({ cellDetailPanelLayout: "invalid" } as any).cellDetailPanelLayout, "bottom");
  assert.equal(normalizeEditorSettings({ cellDetailJsonFormatted: true } as any).cellDetailJsonFormatted, true);
  assert.equal(normalizeEditorSettings({ cellDetailJsonFormatted: "true" } as any).cellDetailJsonFormatted, false);
});

test("keeps saved active tab sidebar selection", () => {
  assert.equal(normalizeEditorSettings({ autoSelectActiveSidebarNode: true } as any).autoSelectActiveSidebarNode, true);
});

test("keeps saved sidebar horizontal scroll preference", () => {
  assert.equal(normalizeEditorSettings({ sidebarAllowHorizontalScroll: true } as any).sidebarAllowHorizontalScroll, true);
});

test("keeps saved sidebar activation", () => {
  assert.equal(normalizeEditorSettings({ sidebarActivation: "double" } as any).sidebarActivation, "double");
  assert.equal(normalizeEditorSettings({ sidebarActivation: "invalid" } as any).sidebarActivation, "single");
});

test("normalizes saved sidebar hidden table prefixes", () => {
  assert.deepEqual(DEFAULT_EDITOR_SETTINGS.sidebarHiddenTablePrefixes, []);
  assert.deepEqual(normalizeEditorSettings({ sidebarHiddenTablePrefixes: [" app_", "app_", "", "ods."] } as any).sidebarHiddenTablePrefixes, ["app_", "ods."]);
});

test("defaults column formatters to an empty record", () => {
  assert.deepEqual(DEFAULT_EDITOR_SETTINGS.columnFormatters, {});
  assert.deepEqual(normalizeEditorSettings({}).columnFormatters, {});
});

test("normalizes global datetime display and transfer formats", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.globalDateTimeDisplayFormat, "");
  const settings = normalizeEditorSettings({
    globalDateTimeDisplayFormat: " YYYY/MM/DD HH:mm:ss ",
    globalDateTimeExportFormat: "YYYY-M-D H:m:s",
    globalDateTimeImportFormat: 123,
  } as any);

  assert.equal(settings.globalDateTimeDisplayFormat, "YYYY/MM/DD HH:mm:ss");
  assert.equal(settings.globalDateTimeExportFormat, "YYYY-M-D H:m:s");
  assert.equal(settings.globalDateTimeImportFormat, "");
});

test("keeps only valid saved column formatter configs", () => {
  const settings = normalizeEditorSettings({
    columnFormatters: {
      "conn::db::public::users::created_at": { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss" },
      "conn::db::public::users::bad_date": { kind: "datetime", unit: "bogus" },
      "conn::db::public::users::name": { kind: "mask", prefix: 2, suffix: 2 },
      "conn::db::public::users::payload": { kind: "json-path", path: "$.user.name" },
      "conn::db::public::users::invalid_json": { kind: "json-path", path: "user.name" },
      "conn::db::public::users::status": { kind: "custom-ref", formatterId: "fmt_1" },
      "conn::db::public::orders::user_id": { kind: "foreign-key-display", refSchema: "public", refTable: "users", refColumn: "id", displayColumn: "name" },
    },
    customColumnFormatters: {
      fmt_1: { id: "fmt_1", name: "Status label", template: "status:${value}" },
      fmt_empty_name: { id: "fmt_empty_name", name: "", template: "x:${value}" },
      fmt_empty_template: { id: "fmt_empty_template", name: "Broken", template: "" },
    },
  } as any);

  assert.deepEqual(settings.columnFormatters, {
    "conn::db::public::users::created_at": { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss", timezone: undefined },
    "conn::db::public::users::name": { kind: "mask", prefix: 2, suffix: 2 },
    "conn::db::public::users::payload": { kind: "json-path", path: "$.user.name" },
    "conn::db::public::users::status": { kind: "custom-ref", formatterId: "fmt_1" },
    "conn::db::public::orders::user_id": { kind: "foreign-key-display", refSchema: "public", refTable: "users", refColumn: "id", displayColumn: "name" },
  });
  assert.deepEqual(settings.customColumnFormatters, {
    fmt_1: { id: "fmt_1", name: "Status label", template: "status:${value}" },
  });
});

test("deleting a saved custom formatter clears every reference to it", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({
      customColumnFormatters: {
        fmt_remove: { id: "fmt_remove", name: "Remove me", template: "remove:${value}" },
        fmt_keep: { id: "fmt_keep", name: "Keep me", template: "keep:${value}" },
      },
      columnFormatters: {
        first: { kind: "custom-ref", formatterId: "fmt_remove" },
        second: { kind: "custom-ref", formatterId: "fmt_remove" },
        keep: { kind: "custom-ref", formatterId: "fmt_keep" },
        mask: { kind: "mask", prefix: 1, suffix: 1 },
      },
    });

    await store.deleteCustomColumnFormatter("fmt_remove");

    assert.deepEqual(store.editorSettings.customColumnFormatters, {
      fmt_keep: { id: "fmt_keep", name: "Keep me", template: "keep:${value}" },
    });
    assert.deepEqual(store.editorSettings.columnFormatters, {
      keep: { kind: "custom-ref", formatterId: "fmt_keep" },
      mask: { kind: "mask", prefix: 1, suffix: 1 },
    });
  });
});

test("serializes concurrent custom formatter deletes", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({
      customColumnFormatters: {
        fmt_a: { id: "fmt_a", name: "A", template: "a:${value}" },
        fmt_b: { id: "fmt_b", name: "B", template: "b:${value}" },
        fmt_keep: { id: "fmt_keep", name: "Keep", template: "keep:${value}" },
      },
      columnFormatters: {
        first: { kind: "custom-ref", formatterId: "fmt_a" },
        second: { kind: "custom-ref", formatterId: "fmt_b" },
        keep: { kind: "custom-ref", formatterId: "fmt_keep" },
      },
    });
    await store.persistEditorSettings();

    await Promise.all([store.deleteCustomColumnFormatter("fmt_a"), store.deleteCustomColumnFormatter("fmt_b")]);

    assert.deepEqual(store.editorSettings.customColumnFormatters, {
      fmt_keep: { id: "fmt_keep", name: "Keep", template: "keep:${value}" },
    });
    assert.deepEqual(store.editorSettings.columnFormatters, {
      keep: { kind: "custom-ref", formatterId: "fmt_keep" },
    });
    const saved = saveEditorSettingsMock.mock.calls.at(-1)?.[0] as { customColumnFormatters?: Record<string, unknown> } | undefined;
    assert.deepEqual(saved?.customColumnFormatters, {
      fmt_keep: { id: "fmt_keep", name: "Keep", template: "keep:${value}" },
    });
  });
});

test("queues formatter upserts behind a deferred delete save", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({
      customColumnFormatters: {
        fmt_a: { id: "fmt_a", name: "A", template: "a:${value}" },
        fmt_b: { id: "fmt_b", name: "B", template: "b:${value}" },
      },
      columnFormatters: {
        first: { kind: "custom-ref", formatterId: "fmt_a" },
      },
    });
    await store.persistEditorSettings();
    const deleteSave = createDeferred();
    saveEditorSettingsMock.mockImplementationOnce(() => deleteSave.promise);

    const deletePromise = store.deleteCustomColumnFormatter("fmt_a");
    await vi.waitFor(() => assert.equal(store.editorSettings.customColumnFormatters.fmt_a, undefined));
    const upsertPromise = store.upsertCustomColumnFormatter({ id: "fmt_b", name: "B updated", template: "updated:${value}" });
    await Promise.resolve();
    assert.equal(store.editorSettings.customColumnFormatters.fmt_b.name, "B");

    deleteSave.resolve();
    await deletePromise;
    await upsertPromise;

    assert.deepEqual(store.editorSettings.customColumnFormatters, {
      fmt_b: { id: "fmt_b", name: "B updated", template: "updated:${value}" },
    });
    assert.deepEqual(store.editorSettings.columnFormatters, {});
  });
});

test("rolls back a failed delete before running a queued formatter upsert", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({
      customColumnFormatters: {
        fmt_a: { id: "fmt_a", name: "A", template: "a:${value}" },
      },
      columnFormatters: {
        first: { kind: "custom-ref", formatterId: "fmt_a" },
      },
    });
    await store.persistEditorSettings();
    const deleteSave = createDeferred();
    saveEditorSettingsMock.mockImplementationOnce(() => deleteSave.promise);

    const deletePromise = store.deleteCustomColumnFormatter("fmt_a");
    const deleteRejected = assert.rejects(deletePromise, /disk full/);
    await vi.waitFor(() => assert.equal(store.editorSettings.customColumnFormatters.fmt_a, undefined));
    const upsertPromise = store.upsertCustomColumnFormatter({ id: "fmt_b", name: "B", template: "b:${value}" });
    await Promise.resolve();
    assert.equal(store.editorSettings.customColumnFormatters.fmt_b, undefined);

    deleteSave.reject(new Error("disk full"));
    await deleteRejected;
    await upsertPromise;

    assert.deepEqual(store.editorSettings.customColumnFormatters, {
      fmt_a: { id: "fmt_a", name: "A", template: "a:${value}" },
      fmt_b: { id: "fmt_b", name: "B", template: "b:${value}" },
    });
    assert.deepEqual(store.editorSettings.columnFormatters, {
      first: { kind: "custom-ref", formatterId: "fmt_a" },
    });
  });
});

test("rejects stale formatter drafts but allows deliberate same-id recreation", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({
      customColumnFormatters: {
        fmt_rebuild: { id: "fmt_rebuild", name: "Original", template: "original:${value}" },
      },
    });
    await store.persistEditorSettings();
    const capturedDeleteVersion = store.customColumnFormatterDeleteVersion("fmt_rebuild");
    const staleFormatter = store.editorSettings.customColumnFormatters.fmt_rebuild;

    await store.deleteCustomColumnFormatter("fmt_rebuild");

    assert.equal(await store.upsertCustomColumnFormatter(staleFormatter, capturedDeleteVersion), undefined);
    assert.equal(store.editorSettings.customColumnFormatters.fmt_rebuild, undefined);
    const rebuilt = { id: "fmt_rebuild", name: "Rebuilt", template: "rebuilt:${value}" };
    assert.deepEqual(await store.upsertCustomColumnFormatter(rebuilt), rebuilt);
    assert.deepEqual(store.editorSettings.customColumnFormatters.fmt_rebuild, rebuilt);
    assert.notEqual(store.customColumnFormatterDeleteVersion("fmt_rebuild"), capturedDeleteVersion);
  });
});

test("AI provider presets include common hosted and local providers", () => {
  assert.equal(AI_PROVIDER_PRESETS.gemini.endpoint, "https://generativelanguage.googleapis.com");
  assert.equal(AI_PROVIDER_PRESETS.gemini.model, "gemini-1.5-pro");
  assert.equal(AI_PROVIDER_PRESETS.deepseek.endpoint, "https://api.deepseek.com/v1");
  assert.equal(AI_PROVIDER_PRESETS.deepseek.model, "deepseek-v4-flash");
  assert.equal(AI_PROVIDER_PRESETS.minimax.endpoint, "https://api.minimax.io/v1");
  assert.equal(AI_PROVIDER_PRESETS.minimax.model, "MiniMax-M3.1-Flash");
  assert.equal(AI_PROVIDER_PRESETS.minimax.authMethod, "bearer");
  assert.equal(AI_PROVIDER_PRESETS.minimax.requiresApiKey, true);
  assert.equal(AI_PROVIDER_PRESETS.minimax.iconSlug, "minimax");
  assert.equal(AI_PROVIDER_PRESETS.qwen.endpoint, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(AI_PROVIDER_PRESETS.zhipu.endpoint, "https://open.bigmodel.cn/api/paas/v4");
  assert.equal(AI_PROVIDER_PRESETS.zhipu.model, "glm-5.3");
  assert.equal(AI_PROVIDER_PRESETS.zhipu.apiStyle, "completions");
  assert.equal(AI_PROVIDER_PRESETS.zhipu.authMethod, "bearer");
  assert.equal(AI_PROVIDER_PRESETS.zhipu.requiresApiKey, true);
  assert.equal(AI_PROVIDER_PRESETS.zhipu.iconSlug, "zhipu");
  assert.equal(AI_PROVIDER_PRESETS.ollama.endpoint, "http://localhost:11434/v1");
  assert.equal(AI_PROVIDER_PRESETS.ollama.requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS.claude.authMethod, "api-key");
  assert.equal(AI_PROVIDER_PRESETS["anthropic-compatible"].apiStyle, "anthropic-messages");
  assert.equal(AI_PROVIDER_PRESETS["anthropic-compatible"].authMethod, "bearer");
  assert.equal(AI_PROVIDER_PRESETS["anthropic-compatible"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["anthropic-compatible"].iconSlug, "anthropic");
  assert.equal(AI_PROVIDER_PRESETS.openai.authMethod, "bearer");
  assert.equal(AI_PROVIDER_PRESETS.openai.iconSlug, "openai");
  assert.equal(AI_PROVIDER_PRESETS.deepseek.iconSlug, "deepseek");
  assert.equal(AI_PROVIDER_PRESETS["claude-code-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["claude-code-cli"].iconSlug, "claudecode");
  assert.equal(AI_PROVIDER_PRESETS["claude-code-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["opencode-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["opencode-cli"].iconSlug, "opencode");
  assert.equal(AI_PROVIDER_PRESETS["opencode-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["cursor-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["cursor-cli"].iconSlug, "cursor");
  assert.equal(AI_PROVIDER_PRESETS["cursor-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["codebuddy-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["codebuddy-cli"].iconSlug, "codebuddy");
  assert.equal(AI_PROVIDER_PRESETS["codebuddy-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["qoder-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["qoder-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["grok-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["grok-cli"].iconSlug, "grok");
  assert.equal(AI_PROVIDER_PRESETS["grok-cli"].requiresApiKey, false);
  assert.equal(AI_PROVIDER_PRESETS["pi-agent-cli"].model, "default");
  assert.equal(AI_PROVIDER_PRESETS["pi-agent-cli"].iconSlug, "pi");
  assert.equal(AI_PROVIDER_PRESETS["pi-agent-cli"].requiresApiKey, false);
  assert.equal(Object.keys(AI_PROVIDER_PRESETS).indexOf("anthropic-compatible") + 1, Object.keys(AI_PROVIDER_PRESETS).indexOf("openai-compatible"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("qwen") < Object.keys(AI_PROVIDER_PRESETS).indexOf("minimax"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("minimax") < Object.keys(AI_PROVIDER_PRESETS).indexOf("ollama"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("claude-code-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("codex-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("claude-code-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("pi-agent-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("codex-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("opencode-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("opencode-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("pi-agent-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("opencode-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("cursor-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("cursor-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("pi-agent-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("cursor-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("codebuddy-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("codebuddy-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("grok-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("codebuddy-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("qoder-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("qoder-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("grok-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("codex-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("grok-cli"));
  assert.ok(Object.keys(AI_PROVIDER_PRESETS).indexOf("codex-cli") < Object.keys(AI_PROVIDER_PRESETS).indexOf("pi-agent-cli"));
});

test("AI partner presets reuse a supported runtime adapter", () => {
  assert.ok(AI_PROVIDER_PARTNER_PRESETS.length > 0);

  for (const preset of AI_PROVIDER_PARTNER_PRESETS) {
    assert.equal(preset.provider, "openai-compatible");
    assert.ok(preset.endpoint.trim());
    assert.ok(preset.websiteUrl);
    assert.ok(preset.apiKeyUrl);
    assert.equal(preset.requiresApiKey, true);
    if (preset.model) {
      assert.ok(preset.models?.some(({ name }) => name === preset.model));
    }
    assert.equal(getAiProviderPreset(preset.provider, `${preset.endpoint}/`).label, preset.label);
    assert.equal(getAiProviderPresetId(preset.provider, `${preset.endpoint}/`), preset.id);
  }

  assert.equal(getAiProviderPreset("openai-compatible", "https://api.example.com/v1").label, "OpenAI Compatible");
});

test("API AI provider settings expose and persist a default model ID", () => {
  const source = readFileSync("apps/desktop/src/components/editor/EditorSettingsDialog.vue", "utf8");
  const modelControl = source.search(/<Input\b[^>]*\sv-model="aiEditModel"/);

  assert.ok(modelControl >= 0);
  assert.match(source.slice(modelControl - 300, modelControl + 300), /v-if="!aiIsCcSwitchProvider && !aiIsCliProvider"[\s\S]*t\("ai\.defaultModel"\)[\s\S]*t\('ai\.manualModelPlaceholder'\)/);
  assert.match(source, /model:\s*aiEditModel\.value/);
});

test("AI connection test uses the model currently entered in the config form", () => {
  const source = readFileSync("apps/desktop/src/components/editor/EditorSettingsDialog.vue", "utf8");
  const testConnectionStart = source.indexOf("async function aiTestConn()");
  const testConnectionEnd = source.indexOf("async function copyAiTestError()", testConnectionStart);
  const testConnection = source.slice(testConnectionStart, testConnectionEnd);

  assert.notEqual(testConnectionStart, -1);
  assert.notEqual(testConnectionEnd, -1);
  assert.match(testConnection, /const config = currentAiEditConfig\(\);[\s\S]*aiTestConnection\(config\)/);
  assert.doesNotMatch(testConnection, /activeModel|config\.model\s*=/);
});
test("normalizes legacy AI config and fills provider defaults", () => {
  const legacy = normalizeAiConfig({
    provider: "openai",
    apiKey: "key",
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o",
  } as any);

  assert.equal(legacy.apiStyle, "completions");
  assert.equal(legacy.provider, "openai");
  assert.equal(legacy.apiKey, "key");
  assert.equal(legacy.authMethod, "bearer");

  const ollama = normalizeAiConfig({ provider: "ollama" } as any);
  assert.equal(ollama.endpoint, "http://localhost:11434/v1");
  assert.equal(ollama.model, "llama3.1");
  assert.equal(ollama.apiKey, "");
  assert.equal(ollama.authMethod, "bearer");

  const claudeToken = normalizeAiConfig({ provider: "claude", apiKey: "token", authMethod: "bearer" } as any);
  assert.equal(claudeToken.authMethod, "bearer");

  const claudeCode = normalizeAiConfig({
    provider: "claude-code-cli",
    claudeCodeCliPath: " /opt/homebrew/bin/claude ",
    claudeCodeCliEnv: { HTTPS_PROXY: "http://proxy:9800" },
    reasoningLevel: "xhigh",
    models: [
      {
        name: "claude-sonnet-4-6",
        label: "Sonnet 4.6",
        supportedEffortLevels: ["low", "high", "xhigh"],
      },
    ],
  } as any);
  assert.equal(claudeCode.claudeCodeCliPath, "/opt/homebrew/bin/claude");
  assert.deepEqual(claudeCode.claudeCodeCliEnv, { HTTPS_PROXY: "http://proxy:9800" });
  assert.equal(claudeCode.reasoningLevel, "xhigh");
  assert.deepEqual(claudeCode.models, [
    {
      name: "claude-sonnet-4-6",
      label: "Sonnet 4.6",
      supportedEffortLevels: ["low", "high", "xhigh"],
    },
  ]);
  assert.equal(normalizeAiConfig({ provider: "claude-code-cli", reasoningLevel: "max" } as any).reasoningLevel, "max");
  assert.equal(normalizeAiConfig({ provider: "claude-code-cli", reasoningLevel: "future" } as any).reasoningLevel, "default");

  const piAgent = normalizeAiConfig({
    provider: "pi-agent-cli",
    piAgentCliPath: " /opt/homebrew/bin/pi ",
    piAgentCliEnv: { HTTPS_PROXY: "http://proxy:9800" },
  } as any);
  assert.equal(piAgent.piAgentCliPath, "/opt/homebrew/bin/pi");
  assert.deepEqual(piAgent.piAgentCliEnv, { HTTPS_PROXY: "http://proxy:9800" });
  assert.equal(piAgent.model, "default");

  const openCode = normalizeAiConfig({
    provider: "opencode-cli",
    opencodeCliPath: " /opt/homebrew/bin/opencode ",
    opencodeCliEnv: { HTTPS_PROXY: "http://proxy:9800" },
    opencodeCliVersion: " v2 ",
  } as any);
  assert.equal(openCode.opencodeCliPath, "/opt/homebrew/bin/opencode");
  assert.deepEqual(openCode.opencodeCliEnv, { HTTPS_PROXY: "http://proxy:9800" });
  assert.equal(openCode.opencodeCliVersion, "v2");
  assert.equal(openCode.model, "default");
  const grokCli = normalizeAiConfig({
    provider: "grok-cli",
    grokCliPath: " /Users/me/.grok/bin/grok ",
    grokCliEnv: { HTTPS_PROXY: "http://proxy:9800" },
  });
  assert.equal(grokCli.grokCliPath, "/Users/me/.grok/bin/grok");
  assert.deepEqual(grokCli.grokCliEnv, { HTTPS_PROXY: "http://proxy:9800" });
  assert.equal(grokCli.model, "default");
  const codeBuddy = normalizeAiConfig({
    provider: "codebuddy-cli",
    codebuddyCliPath: " /opt/homebrew/bin/codebuddy ",
    codebuddyCliEnv: { HTTPS_PROXY: "http://proxy:9800" },
  });
  assert.equal(codeBuddy.codebuddyCliPath, "/opt/homebrew/bin/codebuddy");
  assert.deepEqual(codeBuddy.codebuddyCliEnv, { HTTPS_PROXY: "http://proxy:9800" });
  assert.equal(codeBuddy.model, "default");
  const qoder = normalizeAiConfig({
    provider: "qoder-cli",
    qoderCliPath: " /opt/homebrew/bin/qodercli ",
    qoderCliEnv: { QODER_PERSONAL_ACCESS_TOKEN: "token" },
  });
  assert.equal(qoder.qoderCliPath, "/opt/homebrew/bin/qodercli");
  assert.deepEqual(qoder.qoderCliEnv, { QODER_PERSONAL_ACCESS_TOKEN: "token" });
  assert.equal(qoder.model, "default");
});

test("infers legacy AI provider from saved endpoint and model", () => {
  const deepseek = normalizeAiConfig({
    apiKey: "key",
    endpoint: "https://api.deepseek.com/anthropic/v1/messages",
    model: "deepseek-v4-pro",
  } as any);

  assert.equal(deepseek.provider, "deepseek");
  assert.equal(deepseek.endpoint, "https://api.deepseek.com/anthropic/v1/messages");
  assert.equal(deepseek.model, "deepseek-v4-pro");

  const minimax = normalizeAiConfig({
    apiKey: "key",
    endpoint: "https://api.minimax.io/v1",
    model: "MiniMax-M3",
  } as any);
  assert.equal(minimax.provider, "minimax");
  assert.equal(minimax.endpoint, "https://api.minimax.io/v1");
  assert.equal(minimax.model, "MiniMax-M3");
});

test("normalizeEditorSettings falls back to the default UI scale", () => {
  const settings = normalizeEditorSettings({});

  assert.equal(settings.uiScale, DEFAULT_EDITOR_SETTINGS.uiScale);
});

test("normalizeEditorSettings clamps UI scale into the supported range", () => {
  assert.equal(normalizeEditorSettings({ uiScale: 0.2 }).uiScale, 0.7);
  assert.equal(normalizeEditorSettings({ uiScale: 2.8 }).uiScale, 2);
});

test("normalizeEditorSettings keeps valid UI scales with two-decimal precision", () => {
  assert.equal(normalizeEditorSettings({ uiScale: 1.125 }).uiScale, 1.13);
});

test("defaults SQL formatter settings", () => {
  assert.deepEqual(DEFAULT_EDITOR_SETTINGS.sqlFormatter, DEFAULT_SQL_FORMATTER_SETTINGS);
  assert.deepEqual(normalizeEditorSettings({}).sqlFormatter, DEFAULT_EDITOR_SETTINGS.sqlFormatter);
});

test("normalizes saved SQL formatter settings", () => {
  assert.deepEqual(
    normalizeEditorSettings({
      sqlFormatter: {
        keywordCase: "lower",
        functionCase: "upper",
        dataTypeCase: "upper",
        useTabs: true,
        tabWidth: 4,
        logicalOperatorNewline: "after",
        expressionWidth: 120,
        linesBetweenQueries: 2,
        denseOperators: true,
        newlineBeforeSemicolon: true,
      },
    } as any).sqlFormatter,
    {
      ...DEFAULT_SQL_FORMATTER_SETTINGS,
      keywordCase: "lower",
      functionCase: "upper",
      dataTypeCase: "upper",
      useTabs: true,
      tabWidth: 4,
      logicalOperatorNewline: "after",
      expressionWidth: 120,
      linesBetweenQueries: 2,
      denseOperators: true,
      newlineBeforeSemicolon: true,
    },
  );
});

test("keeps SQL formatter default objects distinct", () => {
  const normalized = normalizeEditorSettings({});

  assert.notEqual(DEFAULT_EDITOR_SETTINGS.sqlFormatter, DEFAULT_SQL_FORMATTER_SETTINGS);
  assert.notEqual(normalized.sqlFormatter, DEFAULT_EDITOR_SETTINGS.sqlFormatter);
  assert.notEqual(normalized.sqlFormatter, DEFAULT_SQL_FORMATTER_SETTINGS);
});

test("does not leak default-loaded SQL formatter mutations into defaults", async () => {
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    const editorDefaultKeywordCase = DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase;
    const formatterDefaultKeywordCase = DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase;

    try {
      store.editorSettings.sqlFormatter.keywordCase = "lower";

      assert.notEqual(store.editorSettings.sqlFormatter, DEFAULT_EDITOR_SETTINGS.sqlFormatter);
      assert.notEqual(store.editorSettings.sqlFormatter, DEFAULT_SQL_FORMATTER_SETTINGS);
      assert.equal(DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase, editorDefaultKeywordCase);
      assert.equal(DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase, formatterDefaultKeywordCase);
    } finally {
      DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase = editorDefaultKeywordCase;
      DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase = formatterDefaultKeywordCase;
    }
  });
});

test("does not leak migrated SQL formatter mutations into defaults", async () => {
  await withMockLocalStorage({ [OLD_FONT_SIZE_KEY]: "18" }, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    const editorDefaultKeywordCase = DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase;
    const formatterDefaultKeywordCase = DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase;

    try {
      assert.equal(store.editorSettings.fontSize, 18);
      store.editorSettings.sqlFormatter.keywordCase = "lower";

      assert.notEqual(store.editorSettings.sqlFormatter, DEFAULT_EDITOR_SETTINGS.sqlFormatter);
      assert.notEqual(store.editorSettings.sqlFormatter, DEFAULT_SQL_FORMATTER_SETTINGS);
      assert.equal(DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase, editorDefaultKeywordCase);
      assert.equal(DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase, formatterDefaultKeywordCase);
    } finally {
      DEFAULT_EDITOR_SETTINGS.sqlFormatter.keywordCase = editorDefaultKeywordCase;
      DEFAULT_SQL_FORMATTER_SETTINGS.keywordCase = formatterDefaultKeywordCase;
    }
  });
});

test("normalizes tabMenuPreferences allowing closeAll promotion and reordering while keeping close fixed", () => {
  const normalized = normalizeEditorSettings({
    tabMenuPreferences: {
      placements: {
        close: "hidden",
        closeAfter: "top",
        closeAll: "top",
      },
      order: ["close", "closeAfter", "closeAll"],
    },
  });

  assert.deepEqual(normalized.tabMenuPreferences, {
    placements: {
      closeAfter: "top",
      closeAll: "top",
    },
    order: ["close", "closeAfter", "closeAll"],
  });
});

test("defaults legacy DDL preferences to qualified names and persists an explicit opt-out (#15020)", async () => {
  const defaults = normalizeEditorSettings({});
  assert.equal(defaults.includeDdlStorage, false);
  assert.equal(defaults.compactDdlSql, true);
  assert.equal(defaults.separateDdlIndexes, false);
  assert.equal(defaults.includeDdlSchema, true);
  assert.equal(normalizeEditorSettings({ includeDdlSchema: false }).includeDdlSchema, false);
  assert.equal(normalizeEditorSettings({ includeDdlSchema: "false" as unknown as boolean }).includeDdlSchema, true);
  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ includeDdlSchema: false });
    await store.persistEditorSettings();
    setActivePinia(createPinia());
    const reloaded = useSettingsStore();
    await reloaded.initEditorSettings();
    assert.equal(reloaded.editorSettings.includeDdlSchema, false);
  });
});

test("normalizes and updates the default DDL display mode (#16751)", () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.ddlDisplayMode, "formatted");
  assert.equal(normalizeEditorSettings({}).ddlDisplayMode, "formatted");
  assert.equal(normalizeEditorSettings({ ddlDisplayMode: "original" }).ddlDisplayMode, "original");
  assert.equal(normalizeEditorSettings({ ddlDisplayMode: "invalid" as any }).ddlDisplayMode, "formatted");

  setActivePinia(createPinia());
  const store = useSettingsStore();
  store.updateEditorSettings({ ddlDisplayMode: "original" });
  assert.equal(store.editorSettings.ddlDisplayMode, "original");
  store.updateEditorSettings({ ddlDisplayMode: "formatted" });
  assert.equal(store.editorSettings.ddlDisplayMode, "formatted");
});

test("requires an API key only for official cloud and partner hosts, allowing keyless custom endpoints (#17136)", () => {
  assert.equal(aiConfigRequiresApiKey("openai", "https://api.openai.com/v1/chat/completions"), true);
  assert.equal(aiConfigRequiresApiKey("openai", "https://API.OPENAI.COM/v1"), true);
  assert.equal(aiConfigRequiresApiKey("openai", ""), true);
  assert.equal(aiConfigRequiresApiKey("openai", "http://localhost:8080/v1/chat/completions"), false);
  assert.equal(aiConfigRequiresApiKey("openai", "http://127.0.0.1:18090/v1/chat/completions"), false);
  assert.equal(aiConfigRequiresApiKey("claude", "https://api.anthropic.com/v1/messages"), true);
  assert.equal(aiConfigRequiresApiKey("claude", "http://127.0.0.1:8080/v1/messages"), false);
  assert.equal(aiConfigRequiresApiKey("kimi", "https://api.kimi.com/coding/"), true);
  assert.equal(aiConfigRequiresApiKey("zhipu", "https://api.z.ai/api/coding/paas/v4"), true);
  assert.equal(aiConfigRequiresApiKey("minimax", "https://api.minimaxi.com/v1"), true);
  assert.equal(aiConfigRequiresApiKey("openai-compatible", "https://www.packyapi.ai/v1"), true);
  assert.equal(aiConfigRequiresApiKey("openai-compatible", "http://localhost:8080/v1"), false);

  setActivePinia(createPinia());
  const store = useSettingsStore();
  store.aiConfigs = [
    {
      id: "custom-openai",
      name: "Local OpenAI",
      provider: "openai",
      apiKey: "",
      authMethod: "bearer",
      endpoint: "http://127.0.0.1:18090/v1/chat/completions",
      model: "qwen-local",
      apiStyle: "completions",
    },
    {
      id: "official-openai",
      name: "Official OpenAI",
      provider: "openai",
      apiKey: "",
      authMethod: "bearer",
      endpoint: "https://api.openai.com/v1/chat/completions",
      model: "gpt-4o-mini",
      apiStyle: "completions",
    },
  ];
  store.activeModel = { configId: "custom-openai", modelId: "qwen-local" };
  assert.equal(store.isConfigured, true);
  store.activeModel = { configId: "official-openai", modelId: "gpt-4o-mini" };
  assert.equal(store.isConfigured, false);
});

test("normalizes, updates, and persists duplicateTabTitleMode including none (#17440)", async () => {
  assert.equal(DEFAULT_EDITOR_SETTINGS.duplicateTabTitleMode, "ordinal");
  assert.equal(normalizeEditorSettings({}).duplicateTabTitleMode, "ordinal");
  assert.equal(normalizeEditorSettings({ duplicateTabTitleMode: "connection" }).duplicateTabTitleMode, "connection");
  assert.equal(normalizeEditorSettings({ duplicateTabTitleMode: "none" }).duplicateTabTitleMode, "none");
  assert.equal(normalizeEditorSettings({ duplicateTabTitleMode: "invalid" as any }).duplicateTabTitleMode, "ordinal");

  await withMockLocalStorage({}, async () => {
    setActivePinia(createPinia());
    const store = useSettingsStore();
    await store.initEditorSettings();
    store.updateEditorSettings({ duplicateTabTitleMode: "none" });
    assert.equal(store.editorSettings.duplicateTabTitleMode, "none");
    await store.persistEditorSettings();

    setActivePinia(createPinia());
    const reloaded = useSettingsStore();
    await reloaded.initEditorSettings();
    assert.equal(reloaded.editorSettings.duplicateTabTitleMode, "none");
  });
});

test("migrates a shared save key once and preserves independent grid bindings", () => {
  const { shortcuts } = normalizeEditorSettings({});
  const { saveGridChanges, ...legacy } = shortcuts;
  assert.equal(saveGridChanges, "Mod+S");
  const migrated = normalizeEditorSettings({ shortcuts: { ...legacy, saveSql: "Ctrl+Alt+S" } as typeof shortcuts });
  assert.equal(migrated.shortcuts.saveGridChanges, "Ctrl+Alt+S");
  const independent = normalizeEditorSettings({ shortcuts: { ...migrated.shortcuts, saveSql: "Mod+S" } });
  assert.equal(independent.shortcuts.saveGridChanges, "Ctrl+Alt+S");
  assert.equal(normalizeEditorSettings({ shortcuts: { ...shortcuts, saveGridChanges: "" } }).shortcuts.saveGridChanges, "");
  assert.equal(normalizeEditorSettings({ shortcuts: { ...legacy, saveSql: "F2", editCell: "F2" } as typeof shortcuts }).shortcuts.saveGridChanges, "");
});

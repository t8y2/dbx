// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { expect, it } from "vitest";
import { createApp, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import EditorToolbar from "@/components/layout/EditorToolbar.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, QueryTab } from "@/types/database";

it("toggles save labels without losing accessible names on source and SQL tabs", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  const connection = { id: "demo", name: "demo", db_type: "oracle" } as ConnectionConfig;
  useConnectionStore().connections = [connection];
  const tab = reactive({
    id: "tab",
    mode: "query",
    connectionId: connection.id,
    sql: "CREATE OR REPLACE FUNCTION demo RETURN NUMBER IS BEGIN RETURN 1; END;",
    sourceView: true,
    objectSource: { schema: "APP", name: "DEMO", objectType: "FUNCTION" },
  } as QueryTab);
  const i18n = createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false });
  const app = createApp({
    render: () => h(TooltipProvider, {}, () => h(EditorToolbar, { activeTab: tab, activeConnection: connection, hasExecutableSql: true, executableSqlMayContainDml: false, sqlKeywordCase: "preserve" })),
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.use(pinia).use(i18n).mount(host);

  async function checkLabels(names: string[]) {
    for (const showLabels of [false, true, false]) {
      settings.editorSettings.toolbarItems.showPrimaryLabels = showLabels;
      await nextTick();
      for (const name of names) {
        const button = host.querySelector(`button[aria-label="${name}"]`);
        expect(button?.querySelector("svg")).toBeTruthy();
        expect(button?.textContent?.trim()).toBe(showLabels ? name : "");
      }
    }
  }

  try {
    expect(host.querySelector('[data-test="object-source-save-db"]')?.textContent?.trim()).toBe("objects.writeToDatabase");
    await checkLabels(["objects.writeToDatabase", "savedSql.saveTo"]);
    tab.sourceView = false;
    tab.objectSource = undefined;
    await checkLabels(["toolbar.saveRoutineToDatabase"]);
  } finally {
    app.unmount();
    host.remove();
  }
});

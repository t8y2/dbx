// @vitest-environment happy-dom

import { createApp, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/button", () => ({
  Button: {
    name: "ButtonStub",
    template: `<button><slot /></button>`,
  },
}));

vi.mock("@/components/ui/searchable-select", () => ({
  SearchableSelect: {
    name: "SearchableSelectStub",
    template: `<div />`,
  },
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: { name: "TooltipStub", template: `<span><slot /></span>` },
  TooltipTrigger: { name: "TooltipTriggerStub", template: `<span><slot /></span>` },
  TooltipContent: { name: "TooltipContentStub", template: `<span><slot /></span>` },
}));

vi.mock("@/components/ui/TruncatedTextTooltip.vue", () => ({ default: { name: "TruncatedTextTooltipStub", template: `<span />` } }));
vi.mock("@/components/icons/DatabaseIcon.vue", () => ({ default: { name: "DatabaseIconStub", template: `<span />` } }));
vi.mock("@/components/connection/ConnectionTreeSelect.vue", () => ({ default: { name: "ConnectionTreeSelectStub", template: `<div />` } }));
vi.mock("@/components/ui/LightTooltip.vue", () => ({ default: { name: "LightTooltipStub", template: `<div><slot /></div>` } }));
vi.mock("@/components/common/ProductionContextBadge.vue", () => ({ default: { name: "ProductionContextBadgeStub", template: `<span />` } }));

import EditorToolbar from "../EditorToolbar.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig, DatabaseType, ObjectSourceKind } from "@/types/database";

function createHost(): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return host;
}

describe("EditorToolbar object source local/library save actions (#16586)", () => {
  let pinia: ReturnType<typeof createPinia>;
  let i18n: ReturnType<typeof createI18n>;

  beforeEach(() => {
    document.body.innerHTML = "";
    pinia = createPinia();
    setActivePinia(pinia);
    i18n = createI18n({
      legacy: false,
      locale: "en",
      messages: { en: {} },
    });
  });

  it("disables DB Save on read-only Dameng PACKAGE BODY while keeping Save Locally and Save to SQL Library enabled", async () => {
    const store = useConnectionStore();
    const connection = { id: "dm-ro", name: "DM8 Prod RO", db_type: "dameng", read_only: true, is_production: true } as ConnectionConfig;
    store.connections = [connection];
    const tab = reactive({
      id: "tab-pkg-body",
      title: "Source - PKG_ORDER",
      connectionId: connection.id,
      database: "DAMENG",
      schema: "APP",
      sql: 'CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDER" AS\n  PROCEDURE submit_order IS BEGIN NULL; END;\nEND "PKG_ORDER";',
      mode: "query",
      sourceView: true,
      objectSource: { schema: "APP", name: "PKG_ORDER", objectType: "PACKAGE_BODY" as ObjectSourceKind },
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    });
    const onSaveSql = vi.fn();
    const onSaveObjectSourceLocal = vi.fn();
    const onSaveObjectSourceToLibrary = vi.fn();

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: tab,
      activeConnection: connection,
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      sqlKeywordCase: "preserve",
      onSaveSql,
      onSaveObjectSourceLocal,
      onSaveObjectSourceToLibrary,
    });
    app.use(pinia).use(i18n).mount(host);
    await nextTick();

    const dbSaveBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-db"]');
    const localSaveBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]');
    const librarySaveBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]');

    expect(dbSaveBtn).not.toBeNull();
    expect(dbSaveBtn?.disabled).toBe(true);
    expect(localSaveBtn).not.toBeNull();
    expect(localSaveBtn?.disabled).toBe(false);
    expect(librarySaveBtn).not.toBeNull();
    expect(librarySaveBtn?.disabled).toBe(false);

    localSaveBtn!.click();
    librarySaveBtn!.click();
    expect(onSaveObjectSourceLocal).toHaveBeenCalledExactlyOnceWith("tab-pkg-body");
    expect(onSaveObjectSourceToLibrary).toHaveBeenCalledExactlyOnceWith("tab-pkg-body");
    expect(onSaveSql).not.toHaveBeenCalled();

    app.unmount();
    host.remove();
  });

  it.each([
    ["oracle", "PACKAGE", "CREATE OR REPLACE PACKAGE p AS END;"],
    ["oceanbase-oracle", "PROCEDURE", "CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;"],
    ["postgres", "FUNCTION", "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;"],
    ["mysql", "VIEW", "CREATE OR REPLACE VIEW v AS SELECT 1;"],
    ["sqlserver", "TRIGGER", "CREATE TRIGGER trg ON t AFTER INSERT AS SELECT 1;"],
  ] as Array<[DatabaseType, ObjectSourceKind, string]>)("shows enabled local & SQL library save actions for %s %s object source tabs", async (dbType, objectType, sql) => {
    const connection = { id: `conn-${dbType}`, name: dbType, db_type: dbType, is_production: true } as ConnectionConfig;
    const tab = reactive({
      id: `tab-${dbType}`,
      title: `Source - obj`,
      connectionId: connection.id,
      database: "app",
      schema: "app",
      sql,
      mode: "query",
      sourceView: true,
      objectSource: { schema: "app", name: "obj", objectType },
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    });
    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: tab,
      activeConnection: connection,
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      sqlKeywordCase: "preserve",
    });
    app.use(pinia).use(i18n).mount(host);
    await nextTick();

    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-db"]')?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]')?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')?.disabled).toBe(false);

    app.unmount();
    host.remove();
  });

  it("renders local/library save on read-only sourceView object tabs without DB Save, and hides them on regular SQL query tabs", async () => {
    const connection = { id: "pg-1", name: "PG", db_type: "postgres" } as ConnectionConfig;
    const tab = reactive<Record<string, unknown>>({
      id: "tab-ro-trigger",
      title: "Source - trg_audit",
      connectionId: connection.id,
      database: "app",
      schema: "public",
      sql: "CREATE TRIGGER trg_audit AFTER INSERT ON orders EXECUTE FUNCTION fn_audit();",
      mode: "query",
      sourceView: true,
      objectDetails: { connectionId: connection.id, database: "app", schema: "public", name: "trg_audit", objectType: "TRIGGER", section: "source" },
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
    });

    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: tab as never,
      activeConnection: connection,
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      sqlKeywordCase: "preserve",
    });
    app.use(pinia).use(i18n).mount(host);
    await nextTick();

    expect(host.querySelector('[data-test="object-source-save-db"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]')?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')?.disabled).toBe(false);

    // Loading state disables export actions until source arrives
    tab.sourceLoad = { startedAt: Date.now(), request: { name: "trg_audit", objectType: "TRIGGER" } };
    await nextTick();
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')?.disabled).toBe(true);

    // Regular SQL query tab does not render object-source save buttons
    tab.sourceLoad = undefined;
    tab.sourceView = false;
    tab.objectDetails = undefined;
    await nextTick();
    expect(host.querySelector('[data-test="object-source-save-local"]')).toBeNull();
    expect(host.querySelector('[data-test="object-source-save-library"]')).toBeNull();

    app.unmount();
    host.remove();
  });
});

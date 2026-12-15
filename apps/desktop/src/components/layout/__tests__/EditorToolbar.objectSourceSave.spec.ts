// @vitest-environment happy-dom

import { createApp, defineComponent, h, inject, nextTick, provide, reactive, ref, type Ref } from "vue";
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

vi.mock("@/components/ui/dropdown-menu", () => {
  const OPEN_KEY = Symbol("dropdown-open");
  const DropdownMenu = defineComponent({
    setup(_, { slots }) {
      const open = ref(false);
      provide(OPEN_KEY, open);
      return () => h("div", { "data-dropdown-menu": "" }, slots.default?.());
    },
  });
  const DropdownMenuTrigger = defineComponent({
    setup(_, { slots }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () => h("span", { onClick: () => (open.value = !open.value) }, slots.default?.());
    },
  });
  const DropdownMenuContent = defineComponent({
    setup(_, { slots }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () => (open.value ? h("div", { role: "menu", "data-dropdown-content": "" }, slots.default?.()) : null);
    },
  });
  const DropdownMenuItem = defineComponent({
    props: { disabled: { type: Boolean, default: false } },
    emits: ["select"],
    setup(props, { slots, emit, attrs }) {
      const open = inject<Ref<boolean>>(OPEN_KEY)!;
      return () =>
        h(
          "button",
          {
            ...attrs,
            type: "button",
            role: "menuitem",
            disabled: props.disabled,
            onClick: () => {
              if (props.disabled) return;
              open.value = false;
              emit("select");
            },
          },
          slots.default?.(),
        );
    },
  });
  const passthrough = defineComponent({
    setup(_, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuCheckboxItem: passthrough,
  };
});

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

describe("EditorToolbar consolidated object source Save to... & Write to Database actions (#16586)", () => {
  let pinia: ReturnType<typeof createPinia>;
  let i18n: ReturnType<typeof createI18n>;

  beforeEach(() => {
    document.body.innerHTML = "";
    pinia = createPinia();
    setActivePinia(pinia);
    i18n = createI18n({
      legacy: false,
      locale: "zh-CN",
      messages: {
        "zh-CN": {
          objects: { writeToDatabase: "写回数据库" },
          savedSql: { saveTo: "保存到…", localFile: "本地文件", sqlLibrary: "SQL 库" },
          connection: { readOnlyBadge: "只读" },
        },
      },
    });
  });

  it("exposes a single Save to... entry with Local File and SQL Library targets plus standalone disabled Write to Database on read-only Dameng PACKAGE BODY", async () => {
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
    const saveToButtons = host.querySelectorAll<HTMLButtonElement>('[data-test="object-source-save-to"]');

    expect(dbSaveBtn).not.toBeNull();
    expect(dbSaveBtn?.textContent?.trim()).toBe("写回数据库");
    expect(dbSaveBtn?.disabled).toBe(true);
    expect(saveToButtons).toHaveLength(1);
    expect(saveToButtons[0]?.textContent?.trim()).toBe("保存到…");
    expect(saveToButtons[0]?.disabled).toBe(false);
    // Before opening the menu, Local File and SQL Library are inside the dropdown, not separate toolbar buttons.
    expect(host.querySelector('[data-test="object-source-save-local"]')).toBeNull();
    expect(host.querySelector('[data-test="object-source-save-library"]')).toBeNull();

    // Open Save to... -> Local File
    saveToButtons[0]!.click();
    await nextTick();
    const localItem = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-local"]');
    const libraryItem = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]');
    expect(localItem?.textContent?.trim()).toBe("本地文件");
    expect(libraryItem?.textContent?.trim()).toBe("SQL 库");
    localItem!.click();
    await nextTick();
    expect(onSaveObjectSourceLocal).toHaveBeenCalledExactlyOnceWith("tab-pkg-body");

    // Reopen Save to... -> SQL Library
    saveToButtons[0]!.click();
    await nextTick();
    host.querySelector<HTMLButtonElement>('[data-test="object-source-save-library"]')!.click();
    await nextTick();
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
  ] as Array<[DatabaseType, ObjectSourceKind, string]>)("shows enabled standalone Write to Database and single Save to... menu for normal %s %s object source tabs", async (dbType, objectType, sql) => {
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
    const onSaveSql = vi.fn();
    const host = createHost();
    const app = createApp(EditorToolbar, {
      activeTab: tab,
      activeConnection: connection,
      hasExecutableSql: true,
      executableSqlMayContainDml: false,
      sqlKeywordCase: "preserve",
      onSaveSql,
    });
    app.use(pinia).use(i18n).mount(host);
    await nextTick();

    const dbSaveBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-db"]')!;
    const saveToBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-to"]')!;
    expect(dbSaveBtn.disabled).toBe(false);
    expect(dbSaveBtn.textContent?.trim()).toBe("写回数据库");
    expect(saveToBtn.disabled).toBe(false);
    expect(saveToBtn.textContent?.trim()).toBe("保存到…");

    dbSaveBtn.click();
    expect(onSaveSql).toHaveBeenCalledExactlyOnceWith(`tab-${dbType}`);

    saveToBtn.click();
    await nextTick();
    expect(host.querySelector('[data-test="object-source-save-local"]')).not.toBeNull();
    expect(host.querySelector('[data-test="object-source-save-library"]')).not.toBeNull();

    app.unmount();
    host.remove();
  });

  it("renders single Save to... menu on read-only sourceView object tabs without Write to Database, and hides both on regular SQL query tabs", async () => {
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
    const saveToBtn = host.querySelector<HTMLButtonElement>('[data-test="object-source-save-to"]')!;
    expect(saveToBtn.disabled).toBe(false);
    saveToBtn.click();
    await nextTick();
    expect(host.querySelector('[data-test="object-source-save-local"]')).not.toBeNull();
    expect(host.querySelector('[data-test="object-source-save-library"]')).not.toBeNull();

    // Loading state disables Save to... until source arrives
    tab.sourceLoad = { startedAt: Date.now(), request: { name: "trg_audit", objectType: "TRIGGER" } };
    await nextTick();
    expect(host.querySelector<HTMLButtonElement>('[data-test="object-source-save-to"]')?.disabled).toBe(true);

    // Regular SQL query tab does not render object-source save menu or Write to Database
    tab.sourceLoad = undefined;
    tab.sourceView = false;
    tab.objectDetails = undefined;
    await nextTick();
    expect(host.querySelector('[data-test="object-source-save-to"]')).toBeNull();
    expect(host.querySelector('[data-test="object-source-save-db"]')).toBeNull();

    app.unmount();
    host.remove();
  });
});

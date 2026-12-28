// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { ref } from "vue";
import { useTheme } from "@/composables/useTheme";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { useTableStructurePeek } from "@/composables/useTableStructurePeek";
import zh from "@/i18n/locales/zh-CN";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { objectBrowserStructurePeekTarget } from "@/lib/table/objectBrowserTableInfo";
import TableStructurePeekDialog from "../TableStructurePeekDialog.vue";

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => undefined }) }));
vi.mock("@/lib/backend/api", () => ({ getColumns: async () => [{ name: "id", data_type: "int", comment: "订单编号" }] }));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ loadObjectMetadataFacet: vi.fn(async (_request, _facet, load) => ({ value: await load() })) }));

it("shows the loaded table comment alongside the name while only requesting columns", async () => {
  const { target, columns, loading, open } = useTableStructurePeek();
  const node = { id: "orders", connectionId: "c", database: "shop", type: "table" as const, schema: "sales", label: "orders" };
  await open({ ...node, comment: "  客户订单\n归档前保留  " });
  const app = createApp(() => h(TableStructurePeekDialog, { tableName: target.value!.label, schema: target.value!.schema, tableComment: target.value!.comment, columns: columns.value, loading: loading.value, insertEnabled: false }));
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }));
  const host = document.createElement("div");
  document.body.append(host);
  try {
    app.mount(host);
    const panel = document.querySelector("[data-structure-peek-panel]")!;
    const header = panel.querySelector("[data-structure-peek-drag-chrome]")!;
    const title = "表结构：sales.orders — 客户订单 归档前保留";
    expect(header.textContent).toBe(title);
    expect(panel.getAttribute("aria-label")).toBe(title);
    expect(header.querySelector(`[title="${title}"]`)?.textContent).toBe(title);
    expect(panel.querySelector('[data-structure-peek-cell="comment"]')?.textContent).toBe("订单编号");

    for (const comment of [" \n ", null]) {
      await open({ ...node, comment });
      await nextTick();
      expect(header.textContent).toBe("表结构：sales.orders");
      expect(panel.getAttribute("aria-label")).toBe("表结构：sales.orders");
    }
    const request = { connectionId: "c", database: "shop", schema: "sales", tableName: "orders" };
    await open(objectBrowserStructurePeekTarget({ id: "orders", comment: null }, request, { request, comment: "已加载的订单说明" }));
    await nextTick();
    expect(header.textContent).toBe("表结构：sales.orders — 已加载的订单说明");
    expect(vi.mocked(loadObjectMetadataFacet).mock.calls.map(([, facet]) => facet)).toEqual(["columns", "columns", "columns", "columns"]);
  } finally {
    app.unmount();
    host.remove();
  }
});

it("highlights pinned DDL in the current theme without changing the selectable SQL", async () => {
  const ddl = ref("CREATE TABLE orders (\n  name TEXT DEFAULT '<i>A & B</i><br>\r\nC\rD\nE'\r\n);\n\r\n");
  const { themeMode } = useTheme();
  const originalTheme = themeMode.value;
  const app = createApp({ render: () => h(TableStructurePeekDialog, { tableName: "orders", columns: [], loading: false, ddl: ddl.value }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  try {
    themeMode.value = "light";
    app.mount(document.createElement("div"));
    const preview = document.querySelector<HTMLElement>("[data-pinned-sql-preview] pre")!;
    const colors = () => new Set(Array.from(preview.querySelectorAll<HTMLElement>("span"), (span) => span.style.color).filter(Boolean));
    await vi.waitFor(() => expect(colors().size).toBeGreaterThan(1), { timeout: 3000 });
    expect(preview.textContent).toBe(ddl.value);
    expect(preview.querySelector("i")).toBeNull();

    const lightColors = colors();
    themeMode.value = "dark";
    await nextTick();
    expect(colors().size).toBeGreaterThan(1);
    expect(colors()).not.toEqual(lightColors);
    expect(preview.textContent).toBe(ddl.value);

    ddl.value = "CREATE VIEW orders AS SELECT " + "1, ".repeat(100_000) + "'<i>literal</i>';";
    await nextTick();
    expect(preview.textContent).toBe(ddl.value);
    expect(colors().size).toBe(0);
  } finally {
    app.unmount();
    themeMode.value = originalTheme;
  }
});

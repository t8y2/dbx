// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import { useTheme } from "@/composables/useTheme";
import TableStructurePeekDialog from "../TableStructurePeekDialog.vue";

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

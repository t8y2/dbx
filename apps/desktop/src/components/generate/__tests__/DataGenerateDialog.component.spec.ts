// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DataGenerateDialog from "../DataGenerateDialog.vue";

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => ({ db_type: "sqlserver" }), ensureConnected: async () => {} }) }));
vi.mock("@/lib/backend/api", () => ({ listSchemas: async () => ["dbo"], listTables: async () => [{ name: "items" }] }));
vi.mock("@/composables/useDataGenerateSession", () => ({ getDataGenerateSession: () => null }));
vi.mock("@/lib/metadata/tableMetadataReads", () => ({
  tableReads: {
    getColumns: async () => [
      { name: "id", data_type: "int", extra: "identity(1,1)" },
      { name: "code", data_type: "int", is_primary_key: true },
    ],
    listIndexes: async () => [],
  },
}));

it("omits SQL Server IDENTITY columns from the default preview and sample INSERT but keeps ordinary keys", async () => {
  const app = createApp({ render: () => h(DataGenerateDialog, { open: true, prefillConnectionId: "sqlserver", prefillDatabase: "app", prefillTable: "items" }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());

  const button = (text: string) => Array.from(document.querySelectorAll("button")).find((el) => el.textContent?.trim() === text);
  await vi.waitFor(() => expect(button(en.dataGenerate.nextStep)?.disabled).toBe(false));
  button(en.dataGenerate.nextStep)!.click();
  await vi.waitFor(() => expect(button(en.dataGenerate.copySampleSql)).toBeDefined());
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  onTestFinished(() => copy.mockRestore());
  button(en.dataGenerate.copySampleSql)!.click();
  expect(copy).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO [dbo].[items] ([code]) VALUES"));
  expect(document.querySelector("thead")?.textContent).not.toContain("id");
});

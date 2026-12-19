import { createI18n } from "vue-i18n";
import { expect, it } from "vitest";
import en from "@/i18n/locales/en";
import id from "@/i18n/locales/id";
import itMessages from "@/i18n/locales/it";

it("interpolates Italian table import selection counts and missing key columns", () => {
  const { global } = createI18n({ legacy: false, locale: "it", fallbackLocale: "en", messages: { en, it: itMessages } });

  expect(global.t("tableImport.selectedTasks", { selected: 1, total: 2 })).toBe("1 / 2 selezionati articoli di importazione");
  expect(global.t("tableImport.updateExistingRequiresMappedPrimaryKey", { columns: "tenant_id, item_id" })).toBe("Mappa ogni colonna di chiave primaria per aggiornare i conflitti. Manca: tenant_id, item_id");
});

it("describes Indonesian row counts and confirms copying the failed rows", () => {
  const { global } = createI18n({ legacy: false, locale: "id", fallbackLocale: "en", messages: { en, id } });

  expect(global.t("tableImport.successWithFailures", { count: 11, failed: 3 })).toBe("11 baris diimpor, 3 gagal");
  expect(global.t("tableImport.failedRowsCopied")).toBe("Daftar baris yang gagal diimpor berhasil disalin");
});

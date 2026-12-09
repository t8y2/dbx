import { expect, it } from "vitest";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import id from "@/i18n/locales/id";
import ko from "@/i18n/locales/ko";

it("uses the Indonesian row limit labels alongside the existing export option counts", () => {
  const { global } = createI18n({ legacy: false, locale: "id", fallbackLocale: "en", messages: { en, id } });

  expect(global.t("databaseExport.limitRowsPerTable")).toBe("Batasi baris per tabel");
  expect(global.t("databaseExport.rowLimitSortDirection")).toBe("Arah pengurutan");
  expect(global.t("databaseExport.objectSelectionCount", { selected: 2, matched: 5 })).toBe("2 dipilih · 5 cocok");
  expect(global.t("databaseExport.batchSummary", { count: 100 })).toBe("100 baris per batch");
});

it("uses the Korean standard INSERT help alongside localized export selection counts", () => {
  const { global } = createI18n({ legacy: false, locale: "ko", fallbackLocale: "en", messages: { en, ko } });

  expect(global.t("databaseExport.standardSqlInsertDescription")).toBe("ANSI 표준에 따라 식별자를 큰따옴표로 감싸고 이식 가능한 스칼라 리터럴을 사용합니다. DDL과 기타 객체는 원본 데이터베이스의 SQL 방언을 유지합니다.");
  expect(global.t("databaseExport.objectSelectionCount", { selected: 2, matched: 5 })).toBe("선택 2개 · 일치 5개");
});

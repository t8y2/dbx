import { describe, expect, it } from "vitest";
import en from "../locales/en";
import es from "../locales/es";
import itLocale from "../locales/it";
import ja from "../locales/ja";
import ko from "../locales/ko";
import ptBR from "../locales/pt-BR";
import ru from "../locales/ru";
import th from "../locales/th";
import zhCN from "../locales/zh-CN";
import zhTW from "../locales/zh-TW";
import * as messages from "../locales/sqlServerMaintenance";

const locales = { En: en, Es: es, It: itLocale, Ja: ja, Ko: ko, PtBR: ptBR, Ru: ru, Th: th, ZhCN: zhCN, ZhTW: zhTW };

describe("SQL Server maintenance translations", () => {
  for (const suffix of Object.keys(locales) as (keyof typeof locales)[]) {
    it(`${suffix} registers every key and preserves placeholders`, () => {
      const expected = messages[`sqlServerMaintenance${suffix}`];
      expect(locales[suffix].sqlServerMaintenance).toEqual(expected);
      expect(Object.keys(expected).sort()).toEqual(Object.keys(messages.sqlServerMaintenanceEn).sort());
      for (const [key, source] of Object.entries(messages.sqlServerMaintenanceEn)) {
        const actual = expected[key as keyof typeof expected];
        expect(actual.trim(), key).not.toBe("");
        expect((actual.match(/\{\w+\}/g) ?? []).sort(), key).toEqual((source.match(/\{\w+\}/g) ?? []).sort());
      }
    });
  }
});

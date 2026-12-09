import { describe, expect, it } from "vitest";
import az from "../locales/az";
import en from "../locales/en";
import es from "../locales/es";
import fr from "../locales/fr";
import id from "../locales/id";
import it_ from "../locales/it";
import ja from "../locales/ja";
import ko from "../locales/ko";
import pl from "../locales/pl";
import ptBR from "../locales/pt-BR";
import ru from "../locales/ru";
import th from "../locales/th";
import tr from "../locales/tr";
import zhCN from "../locales/zh-CN";
import zhTW from "../locales/zh-TW";

const locales: Array<[string, Record<string, unknown>]> = [
  ["az", az],
  ["en", en],
  ["es", es],
  ["fr", fr],
  ["id", id],
  ["it", it_],
  ["ja", ja],
  ["ko", ko],
  ["pl", pl],
  ["pt-BR", ptBR],
  ["ru", ru],
  ["th", th],
  ["tr", tr],
  ["zh-CN", zhCN],
  ["zh-TW", zhTW],
];

const keys = ["valueComparison", "valueComparisonStrict", "valueComparisonNormalized", "valueComparisonHint", "representationOnlySummary", "representationOnlyBadge", "strictSyncWarning", "strictSyncConfirmAction"];

const dataCompareOf = (locale: Record<string, unknown>) => (locale.dataCompare ?? {}) as Record<string, unknown>;

// The compare dialog shows the mode picker, the "representation only" summary and
// the strict-mode sync warning, so a locale without these keys renders raw keys.
describe("data compare value comparison locale parity", () => {
  it.each(locales)("%s exposes the value comparison copy", (_name, locale) => {
    const dataCompare = dataCompareOf(locale);
    for (const key of keys) {
      expect(dataCompare[key], key).toBeTypeOf("string");
      expect((dataCompare[key] as string).trim(), key).not.toBe("");
    }
  });

  it.each(locales)("%s keeps the row-count placeholder in the representation summary", (_name, locale) => {
    expect(dataCompareOf(locale).representationOnlySummary).toContain("{count}");
  });
});

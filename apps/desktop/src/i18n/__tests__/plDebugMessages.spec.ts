import { describe, expect, it } from "vitest";
import { createI18n } from "vue-i18n";
import appI18n, { loadLocaleMessages } from "..";
import en from "../locales/en";
import zhCN from "../locales/zh-CN";

describe.each(["en", "zh-CN"])("PL debugger messages (%s)", (locale) => {
  const i18n = createI18n({ legacy: false, locale, fallbackLocale: "en", messages: { en, "zh-CN": zhCN } });

  it("resolves the shared workspace and value interaction messages", () => {
    for (const key of [
      "toolbar.resume",
      "toolbar.restart",
      "watch.add",
      "variables.emptyString",
      "variables.unread",
      "variables.noStop",
      "variables.resizeName",
      "variables.resetWidth",
      "variables.copyName",
      "variables.copyValue",
      "variables.expandValue",
      "variables.copied",
      "sql.hint",
      "outcome.empty",
    ]) {
      const path = `plDebug.${key}`;
      expect(i18n.global.t(path)).not.toBe(path);
    }
  });

  it("keeps original names and error details in localized feedback", () => {
    expect(i18n.global.t("plDebug.variables.expandName", { name: '"Mixed.Name"' })).toContain('"Mixed.Name"');
    expect(i18n.global.t("plDebug.variables.readbackFailed", { error: "GET response lost" })).toContain("GET response lost");
    expect(i18n.global.t("plDebug.variables.copyFailed", { error: "clipboard denied" })).toContain("clipboard denied");
  });
});

describe("PL debugger menu labels", () => {
  const procedureKey = "menuCustomization.debugProcedure";
  const functionKey = "menuCustomization.debugFunction";

  it.each(["az", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"] as const)("localizes both actions in %s without English fallback", async (locale) => {
    await loadLocaleMessages(locale);
    const procedure = appI18n.global.t(procedureKey, {}, { locale });
    const fn = appI18n.global.t(functionKey, {}, { locale });

    expect(procedure).not.toBe(procedureKey);
    expect(procedure).not.toBe(en.menuCustomization.debugProcedure);
    expect(fn).not.toBe(functionKey);
    expect(fn).not.toBe(en.menuCustomization.debugFunction);
    expect(procedure).not.toBe(fn);
  });

  it("falls back to readable English labels when the active catalog omits them", () => {
    const i18n = createI18n({ legacy: false, locale: "fr", fallbackLocale: "en", missingWarn: false, fallbackWarn: false, messages: { en, fr: {} } });

    expect(i18n.global.t(procedureKey)).toBe("Debug procedure");
    expect(i18n.global.t(functionKey)).toBe("Debug function");
  });
});

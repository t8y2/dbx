// @vitest-environment happy-dom

import { expect, it } from "vitest";
import i18n, { loadLocaleMessages, type Locale } from "@/i18n";

const keys = [
  "ai.aiImportAlreadyImported",
  "ai.aiImportConfirm",
  "ai.aiImportDeselectAll",
  "ai.aiImportMagpieDefaultModelNote",
  "ai.aiImportNoDefaultModel",
  "ai.aiImportNoEntries",
  "ai.aiImportNoSelection",
  "ai.aiImportReasonAlreadyImported",
  "ai.aiImportRefresh",
  "ai.aiImportRefreshed",
  "ai.aiImportSelectAll",
  "ai.aiImportSelectConfig",
  "ai.aiImportSelectDescription",
  "ai.aiImportSelectTitle",
  "ai.aiImportSelectedCount",
  "ai.aiImportSourceContentsNote",
  "ai.aiImportSourceCounts",
  "ai.aiImportSourceLoading",
  "ai.aiImportSourceNotLoaded",
  "ai.aiImportSourceReadFailed",
  "ai.aiImportUnsupported",
  "ai.aiImportReasonInvalidCodexConfig",
  "ai.aiImportReasonInvalidProviderConfig",
  "ai.aiImportReasonProviderNotConfigured",
  "ai.aiImportReasonUnsupportedProviderType",
  "ai.aiImportReasonNoCompatibleEndpoint",
  "ai.aiImportReasonProviderDisabled",
  "ai.aiImportReasonProviderHasNoModels",
  "ai.aiImportReasonProviderHidden",
  "ai.deepLinkClipboardEmpty",
  "ai.deepLinkClipboardInvalid",
  "ai.deepLinkClipboardPrompt",
  "ai.deepLinkClipboardReadFailed",
  "ai.deepLinkClipboardTitle",
];

const translatedLocales: Locale[] = ["az", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];

it.each(translatedLocales)("loads localized settings import labels and keeps their placeholders in %s", async (locale) => {
  await loadLocaleMessages("en");
  await loadLocaleMessages(locale);
  const placeholders = {
    count: "test-count",
    message: "test-message",
    name: "test-name",
    selected: "test-selected",
    source: "test-source",
    total: "test-total",
    unsupported: "test-unsupported",
  };
  for (const key of keys) {
    expect(i18n.global.te(key, locale), key).toBe(true);
    const english = i18n.global.t(key, placeholders, { locale: "en" });
    const localized = i18n.global.t(key, placeholders, { locale });
    expect(localized, key).not.toBe(english);
    for (const value of Object.values(placeholders)) {
      expect(localized.includes(value), key + " " + value).toBe(english.includes(value));
    }
  }
});

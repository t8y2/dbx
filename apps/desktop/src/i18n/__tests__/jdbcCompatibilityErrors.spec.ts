import { expect, it } from "vitest";
import { translateBackendError } from "@/i18n/backend-errors";
import { JDBC_COMPATIBILITY_PLUGIN_UPDATE_REQUIRED } from "@/lib/database/jdbcProductProfile";
import type { Locale } from "@/i18n";
import az from "@/i18n/locales/az";
import en from "@/i18n/locales/en";
import es from "@/i18n/locales/es";
import { withEnglishFallback } from "@/i18n/locales/fallback";
import fr from "@/i18n/locales/fr";
import id from "@/i18n/locales/id";
import itIT from "@/i18n/locales/it";
import ja from "@/i18n/locales/ja";
import ko from "@/i18n/locales/ko";
import pl from "@/i18n/locales/pl";
import ptBR from "@/i18n/locales/pt-BR";
import ru from "@/i18n/locales/ru";
import th from "@/i18n/locales/th";
import tr from "@/i18n/locales/tr";
import zhCN from "@/i18n/locales/zh-CN";
import zhTW from "@/i18n/locales/zh-TW";

const locales = { az, en, es, fr, id, it: itIT, ja, ko, pl, "pt-BR": ptBR, ru, th, tr, "zh-CN": zhCN, "zh-TW": zhTW } satisfies Record<Locale, unknown>;
const errors = [
  [JDBC_COMPATIBILITY_PLUGIN_UPDATE_REQUIRED, "connection.jdbcCompatibilityPluginUpdateRequired"],
  ["Could not download the compatibility runtime; its release may not be published yet: HTTP 404", "driverStore.compatibilityDownloadFailed"],
  ["Compatibility download failed: timed out", "driverStore.compatibilityDownloadFailed"],
  ["JDBC compatibility package download size mismatch", "driverStore.compatibilitySizeMismatch"],
  ["JDBC compatibility package exceeds its approved size", "driverStore.compatibilitySizeMismatch"],
  ["JDBC compatibility package size mismatch", "driverStore.compatibilitySizeMismatch"],
  ["JDBC compatibility package checksum mismatch", "driverStore.compatibilityChecksumMismatch"],
  ["Offline JDBC artifact checksum mismatch: jdbc/maven/app.dbx.compat_test_1/jars/test.jar", "driverStore.compatibilityChecksumMismatch"],
  ["Unsafe or duplicate compatibility ZIP entry: ../file", "driverStore.compatibilityInvalidZip"],
  ["Unsafe or duplicate compatibility ZIP entries", "driverStore.compatibilityInvalidZip"],
  ["Compatibility package identity does not match the approved runtime", "driverStore.compatibilityIdentityMismatch"],
  ["Unapproved compatibility artifact: driver.jar", "driverStore.compatibilityIdentityMismatch"],
] as const;

it("maps JDBC compatibility errors to localized messages in every supported locale", () => {
  for (const [message, key] of errors) {
    expect(
      translateBackendError((k) => k, message),
      message,
    ).toBe(key);
    const [section, name] = key.split(".");
    for (const [locale, messages] of Object.entries(locales)) {
      const text = (messages as Record<string, Record<string, string>>)[section]?.[name];
      expect(text, `${locale}:${key}`).toMatch(/\S/);
      expect(text).not.toMatch(/\{[A-Za-z]+\}/);
      if (locale !== "en") expect(text).not.toBe(message);
    }
  }
});

it("falls back to English for a missing JDBC upgrade prompt", () => {
  expect(withEnglishFallback({}).connection).toMatchObject({ jdbcCompatibilityPluginUpdateRequired: en.connection.jdbcCompatibilityPluginUpdateRequired });
});

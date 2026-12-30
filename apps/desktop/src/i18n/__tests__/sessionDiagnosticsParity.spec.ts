import { describe, expect, it, vi } from "vitest";

// Check each locale's own messages so English fallback cannot hide missing translations.
vi.mock("@/i18n/locales/fallback", () => ({ withEnglishFallback: (messages: Record<string, unknown>) => messages }));

const locales = ["az", "en", "es", "fr", "id", "it", "ja", "ko", "pl", "pt-BR", "ru", "th", "tr", "zh-CN", "zh-TW"];
const keys = ["oracleBindSamples", "sqlChanged", "diagnoseLatestSql", "sessionChanged"];
// Load the bundles during collection so a cold transform is not charged to one locale.
const modules = import.meta.glob<{ default: { sessionDiagnostics?: Record<string, unknown> } }>("../locales/*.ts", { eager: true });

describe("session diagnostics messages", () => {
  it.each(locales)("%s declares its own session diagnostics snapshot-change keys", (locale) => {
    const bundle = modules[`../locales/${locale}.ts`];
    expect(bundle, locale).toBeTruthy();
    const messages = bundle.default;
    expect(messages.sessionDiagnostics, `${locale}.sessionDiagnostics`).toBeTruthy();
    for (const key of keys) expect(messages.sessionDiagnostics![key], `${locale}.sessionDiagnostics.${key}`).toEqual(expect.stringMatching(/\S/));
  });

  it("keeps the English wording for every snapshot-change key", () => {
    const messages = modules["../locales/en.ts"].default;
    for (const key of keys) expect(messages.sessionDiagnostics?.[key], `en.sessionDiagnostics.${key}`).toEqual(expect.stringMatching(/\S/));
  });
});

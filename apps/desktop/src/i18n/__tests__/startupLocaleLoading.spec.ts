// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistAppLocale } from "@/lib/app/appAppearance";

vi.mock("@/lib/app/appAppearance", () => ({ persistAppLocale: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("__DBX_TEST_EN_MESSAGES__", undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.doUnmock("../locales/en");
  vi.doUnmock("../locales/fr");
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("startup locale loading without a preloaded English bundle", () => {
  it("ignores the Vitest preload in production mode", async () => {
    vi.stubEnv("MODE", "production");
    vi.stubGlobal("__DBX_TEST_EN_MESSAGES__", { toolbar: { newConnection: "Preloaded fixture" } });
    const runtime = await import("@/i18n");

    expect(runtime.default.global.te("toolbar.newConnection", "en")).toBe(false);
    await runtime.loadLocaleMessages("en");
    expect(runtime.default.global.t("toolbar.newConnection")).toBe("New Connection");
  });

  it("keeps startup messages available and retries a failed English import", async () => {
    localStorage.setItem("dbx-locale", "en");
    const attempt = vi.fn();
    vi.doMock("../locales/en", async () => {
      attempt();
      throw new Error("English bundle load failed");
    });
    const runtime = await import("@/i18n");
    const composer = runtime.default.global;

    expect(attempt).not.toHaveBeenCalled();
    expect(composer.te("toolbar.newConnection", "en")).toBe(false);
    expect(composer.t("startup.loading")).toBe("Starting DBX…");
    expect(composer.t("startup.loadFailed")).toBe("Unable to load DBX. Please try again.");
    expect(composer.t("common.retry")).toBe("Retry");
    expect(composer.t("migration.checking")).toBe("Checking local data security status…");
    expect(composer.t("migration.authFailed")).toBe("Unable to check DBX authentication.");
    expect(document.documentElement.lang).toBe("en");

    await expect(runtime.loadSavedLocale()).rejects.toThrow();
    expect(attempt).toHaveBeenCalledOnce();
    expect(composer.te("toolbar.newConnection", "en")).toBe(false);
    expect(persistAppLocale).not.toHaveBeenCalled();

    vi.doUnmock("../locales/en");
    await runtime.loadSavedLocale();
    expect(composer.t("toolbar.newConnection")).toBe("New Connection");
    expect(persistAppLocale).toHaveBeenCalledExactlyOnceWith("en");
  });

  it("loads the selected locale and English fallback together and installs each once", async () => {
    localStorage.setItem("dbx-locale", "fr");
    const english = Promise.withResolvers<void>();
    const french = Promise.withResolvers<void>();
    const englishStarted = vi.fn();
    const frenchStarted = vi.fn();
    vi.doMock("../locales/en", async (original) => {
      englishStarted();
      await english.promise;
      return original();
    });
    vi.doMock("../locales/fr", async (original) => {
      frenchStarted();
      await french.promise;
      const { default: messages } = await original<typeof import("../locales/fr")>();
      return { default: { startup: messages.startup } };
    });
    const runtime = await import("@/i18n");
    const composer = runtime.default.global;
    const installMessages = vi.spyOn(composer, "setLocaleMessage");

    const apply = runtime.loadSavedLocale();
    const concurrent = runtime.loadLocaleMessages("fr");
    try {
      await vi.waitFor(() => {
        expect(englishStarted).toHaveBeenCalledOnce();
        expect(frenchStarted).toHaveBeenCalledOnce();
      });
      french.resolve();
      await vi.waitFor(() => expect(composer.t("startup.loading")).toBe("Démarrage de DBX…"));
      expect(persistAppLocale).not.toHaveBeenCalled();
      english.resolve();
      await Promise.all([apply, concurrent]);

      expect(installMessages.mock.calls.map(([locale]) => locale)).toEqual(["fr", "en"]);
      expect(composer.t("toolbar.newConnection")).toBe("New Connection");
      expect(document.documentElement.lang).toBe("fr");
      expect(persistAppLocale).toHaveBeenCalledExactlyOnceWith("fr");
    } finally {
      french.resolve();
      english.resolve();
      await Promise.allSettled([apply, concurrent]);
    }
  });
});

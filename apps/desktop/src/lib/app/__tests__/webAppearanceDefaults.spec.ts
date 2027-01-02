// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const root = document.documentElement;
afterEach(() => {
  delete root.dataset.dbxDefaultLocale;
  delete root.dataset.dbxDefaultTheme;
  localStorage.clear();
  vi.resetModules();
});

it("uses Docker defaults without turning them into a persistent browser choice", async () => {
  root.dataset.dbxDefaultTheme = "dark";
  root.dataset.dbxDefaultLocale = "zh-TW";
  const { currentLocale, loadSavedLocale } = await import("@/i18n");
  const { useTheme } = await import("@/composables/useTheme");
  await loadSavedLocale();
  expect(currentLocale()).toBe("zh-TW");
  expect(useTheme().themeMode.value).toBe("dark");
  expect(localStorage.getItem("dbx-locale")).toBeNull();
  expect(localStorage.getItem("dbx-theme")).toBeNull();
});

it("prefers each explicit browser choice over deployment defaults", async () => {
  root.dataset.dbxDefaultTheme = "light";
  root.dataset.dbxDefaultLocale = "fr";
  localStorage.setItem("dbx-locale", "en");
  localStorage.setItem("dbx-theme", "system");
  const { currentLocale, loadSavedLocale } = await import("@/i18n");
  const { useTheme } = await import("@/composables/useTheme");
  await loadSavedLocale();
  expect(currentLocale()).toBe("en");
  expect(useTheme().themeMode.value).toBe("system");
  expect(localStorage.getItem("dbx-locale")).toBe("en");
  expect(localStorage.getItem("dbx-theme")).toBe("system");
});

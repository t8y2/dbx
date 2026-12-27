// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import { SETTINGS_SEARCH_DEFINITIONS } from "@/lib/settings/settingsSearch";
import { getPlatform } from "@/lib/backend/platform";
import WindowsFileAssociations from "./WindowsFileAssociations.vue";

const { setAssociation, openDefaults } = vi.hoisted(() => ({ setAssociation: vi.fn(), openDefaults: vi.fn() }));
vi.mock("@/lib/backend/tauri", () => ({ windowsFileAssociations: setAssociation, openWindowsDefaultApps: openDefaults }));
vi.mock("@/lib/backend/platform", () => ({ getPlatform: vi.fn() }));

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.resetAllMocks();
});

function mount() {
  const root = document.createElement("div");
  const app = createApp(WindowsFileAssociations);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(root);
  unmount = () => app.unmount();
  return root;
}

it("only lists the settings search result on Windows desktop", () => {
  const definition = SETTINGS_SEARCH_DEFINITIONS.find((entry) => entry.id === "data-windows-file-associations")!;
  for (const platform of ["linux", "macos", "windows"] as const) {
    vi.mocked(getPlatform).mockReturnValue(platform);
    for (const isWeb of [true, false]) {
      expect(definition.visible!({ isWeb, visibleCategories: new Set(["data"]) })).toBe(platform === "windows" && !isWeb);
    }
  }
});

it("reads existing associations and saves exactly the selected extension, independently of opening default apps", async () => {
  setAssociation.mockResolvedValueOnce(["sql"]).mockResolvedValueOnce(["db", "sql"]).mockResolvedValueOnce(["sql"]);
  const root = mount();
  const toggle = (name: string) => root.querySelector<HTMLButtonElement>('[role="switch"][aria-label=".' + name + '"]')!;
  await vi.waitFor(() => expect(root.querySelectorAll('[role="switch"]')).toHaveLength(5));
  expect(setAssociation).toHaveBeenCalledWith(undefined);
  expect(toggle("sql").getAttribute("aria-checked")).toBe("true");
  expect(toggle("db").getAttribute("aria-checked")).toBe("false");
  toggle("db").click();
  await vi.waitFor(() => expect(toggle("db").getAttribute("aria-checked")).toBe("true"));
  expect(setAssociation).toHaveBeenNthCalledWith(2, { extension: "db", enabled: true });
  toggle("db").click();
  await vi.waitFor(() => expect(toggle("db").getAttribute("aria-checked")).toBe("false"));
  expect(setAssociation).toHaveBeenNthCalledWith(3, { extension: "db", enabled: false });
  expect(toggle("sql").getAttribute("aria-checked")).toBe("true");
  root.querySelector<HTMLButtonElement>('button:not([role="switch"])')!.click();
  await vi.waitFor(() => expect(openDefaults).toHaveBeenCalledOnce());
  expect(setAssociation).toHaveBeenCalledTimes(3);
});

it("prevents concurrent edits, then reloads actual registrations after a failed change", async () => {
  let fail!: (reason: Error) => void;
  setAssociation
    .mockResolvedValueOnce([])
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    )
    .mockResolvedValueOnce(["sqlite3"]);
  const root = mount();
  await vi.waitFor(() => expect(root.querySelectorAll('[role="switch"]')).toHaveLength(5));
  const switches = root.querySelectorAll<HTMLButtonElement>('[role="switch"]');
  switches[0]!.click();
  switches[1]!.click();
  await nextTick();
  expect(switches[1]!.disabled).toBe(true);
  await vi.waitFor(() => expect(setAssociation).toHaveBeenCalledTimes(2));
  fail(new Error("access denied"));
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("access denied"));
  expect(root.querySelectorAll('[role="switch"]')).toHaveLength(0);
  root.querySelector<HTMLButtonElement>("button:last-child")!.click();
  await vi.waitFor(() => expect(root.querySelector('[aria-label=".sqlite3"]')?.getAttribute("aria-checked")).toBe("true"));
  expect(setAssociation).toHaveBeenLastCalledWith(undefined);
});

it("keeps the current associations visible when Windows cannot open the Default Apps page", async () => {
  setAssociation.mockResolvedValueOnce(["db"]);
  openDefaults.mockRejectedValueOnce(new Error("settings unavailable"));
  const root = mount();
  await vi.waitFor(() => expect(root.querySelectorAll('[role="switch"]')).toHaveLength(5));
  root.querySelector<HTMLButtonElement>('button:not([role="switch"])')!.click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("settings unavailable"));
  const db = root.querySelector<HTMLButtonElement>('[aria-label=".db"]')!;
  expect(db.getAttribute("aria-checked")).toBe("true");
  expect(db.disabled).toBe(false);
  expect(setAssociation).toHaveBeenCalledTimes(1);
});

it("keeps desktop-only file association commands unavailable over HTTP", async () => {
  const http = await import("@/lib/backend/http");
  await expect(http.windowsFileAssociations({ extension: "sql", enabled: true })).rejects.toThrow("DBX Desktop");
  await expect(http.openWindowsDefaultApps()).rejects.toThrow("DBX Desktop");
});

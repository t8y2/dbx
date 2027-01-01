// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { open } from "@tauri-apps/plugin-dialog";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { PluginInstallResult } from "@/types/database";
import PluginContributionsPanel from "./PluginContributionsPanel.vue";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: vi.fn() }));
vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(async () => []),
  listPluginTrustedKeys: vi.fn(async () => []),
  listPluginRepositories: vi.fn(async () => []),
  fetchPluginMarketplaceCatalogs: vi.fn(async () => []),
  installPluginPackage: vi.fn(),
}));

const installed = (id: string): PluginInstallResult => ({
  plugin: { manifest: { id, name: id, version: "1.0.0", drivers: [] }, compatibility: { compatible: true } },
  signature: { status: "trusted", key_id: "test" },
  packageSha256: "test",
});
let app: App;
const replace = vi.fn();
const confirm = vi.fn();
const install = vi.mocked(api.installPluginPackage);
const button = () => [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(en.pluginPlatform.installPackage))!;

async function mount(desktop = false) {
  vi.mocked(isTauriRuntime).mockReturnValue(desktop);
  app = createApp(PluginContributionsPanel, { focusTarget: { section: "settings" }, onPluginRuntimeReplaced: replace });
  app.use(createPinia()).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.body.appendChild(document.createElement("div")));
  await vi.waitFor(() => expect(button()).toBeTruthy());
}

function choose(...files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type=file][accept=".dbxp"]')!;
  Object.defineProperty(input, "files", { value: files, configurable: true });
  input.dispatchEvent(new Event("change"));
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
  vi.stubGlobal("confirm", confirm.mockReturnValue(true));
  install.mockResolvedValue(installed("last"));
});

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("installs only the selected packages in sequence, continues on failure and ignores another submission while busy", async () => {
  await mount();
  let finish!: (value: PluginInstallResult) => void;
  install.mockReturnValueOnce(new Promise((resolve) => (finish = resolve))).mockRejectedValueOnce(new Error("bad signature"));
  const files = ["one.dbxp", "invalid.dbxp", "two.DBXP"].map((name) => new File([], name));
  choose(...files);
  await nextTick();
  expect(install).toHaveBeenCalledExactlyOnceWith(files[0], false);
  expect(button().disabled).toBe(true);
  choose(new File([], "late.dbxp"));
  finish(installed("first"));
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expect(install.mock.calls).toEqual(files.map((file) => [file, false]));
  expect(replace.mock.calls).toEqual([["first"], ["last"]]);
  expect(document.body.textContent).toContain("invalid.dbxp: bad signature");
});

it("requests multiple desktop packages, offers only file names and cancels before the first install", async () => {
  await mount(true);
  const files = ["/demo/private/one.dbxp", "/demo/private/two.dbxp"];
  vi.mocked(open).mockResolvedValueOnce(files);
  confirm.mockReturnValueOnce(false);
  button().click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
  expect(confirm.mock.calls[0]![0]).toContain("two.dbxp");
  expect(confirm.mock.calls[0]![0]).not.toContain("private");
  expect(install).not.toHaveBeenCalled();
});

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
  localStorage.removeItem("dbx-plugin-allow-unsigned");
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

it("keeps the desktop drop boundary and only passes package paths to the installer", async () => {
  await mount(true);
  const paths = ["C:\\offline\\one.dbxp", "C:\\offline\\notes.txt", "C:\\offline\\two.DBXP"];
  const drop = (x: number) => document.dispatchEvent(new CustomEvent("dbx:tauri-file-drop", { cancelable: true, detail: { type: "drop", paths, position: { x, y: 0 } } }));
  expect(drop(-100)).toBe(true);
  expect(install).not.toHaveBeenCalled();
  expect(drop(0)).toBe(false);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expect(install.mock.calls).toEqual([
    [paths[0], false],
    [paths[2], false],
  ]);
  expect(confirm.mock.calls[0]![0]).not.toContain("offline");
  expect(replace).not.toHaveBeenCalled();
});

it("leaves an empty selection alone and keeps the single package flow", async () => {
  await mount();
  choose();
  expect(install).not.toHaveBeenCalled();
  const single = new File([], "sample.dbxp");
  choose(single);
  await vi.waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("last"));
  expect(install).toHaveBeenCalledExactlyOnceWith(single, false);
  expect(confirm).not.toHaveBeenCalled();
});

it("reports every failed package even when a list refresh fails, with no successful replacement", async () => {
  await mount();
  install.mockRejectedValueOnce(new Error("invalid archive")).mockRejectedValueOnce(new Error("unsupported version"));
  vi.mocked(api.listPlugins).mockRejectedValueOnce(new Error("list unavailable"));
  choose(new File([], "a.dbxp"), new File([], "b.dbxp"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("list unavailable"));
  expect(document.body.textContent).toContain("a.dbxp: invalid archive");
  expect(document.body.textContent).toContain("b.dbxp: unsupported version");
  expect(replace).not.toHaveBeenCalled();
});

it("discloses the explicit unsigned setting and keeps the same policy for every Web drop item", async () => {
  localStorage.setItem("dbx-plugin-allow-unsigned", "1");
  await mount();
  const files = ["one.dbxp", "notes.txt", "two.dbxp"].map((name) => new File([], name));
  const drop = Object.assign(new Event("drop", { cancelable: true }), { dataTransfer: { files } });
  expect(document.querySelector(".plugin-center-view")!.dispatchEvent(drop)).toBe(false);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
  expect(confirm.mock.calls[0]![0]).toContain(en.pluginPlatform.allowUnsignedDevelopmentPackage);
  expect(confirm.mock.calls[0]![0]).not.toContain("notes.txt");
  expect(install.mock.calls.map(([file, unsigned]) => [(file as File).name, unsigned])).toEqual([
    ["one.dbxp", true],
    ["two.dbxp", true],
  ]);
});

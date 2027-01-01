// @vitest-environment happy-dom
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { open } from "@tauri-apps/plugin-dialog";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import type { PluginInstallResult } from "@/types/database";
import PluginContributionsPanel from "./PluginContributionsPanel.vue";

const fetchMock = vi.hoisted(() => {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", mock);
  return mock;
});

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: vi.fn() }));
vi.mock("@/lib/plugins/pluginMarketplace", async (load) => ({
  ...(await load<typeof import("@/lib/plugins/pluginMarketplace")>()),
  fetchPluginInstallCounts: vi.fn(async () => ({})),
  beaconPluginInstall: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => ({
  listPlugins: vi.fn(async () => []),
  listPluginTrustedKeys: vi.fn(async () => []),
  listPluginRepositories: vi.fn(async () => []),
  fetchPluginMarketplaceCatalogs: vi.fn(async () => []),
  installPluginPackage: vi.fn(),
}));

const installed = (id: string, version = "1.0.0"): PluginInstallResult => ({
  plugin: { manifest: { id, name: id, version, drivers: [] }, compatibility: { compatible: true } },
  signature: { status: "trusted", key_id: "test" },
  packageSha256: "test",
});
let app: App;
const replace = vi.fn();
const pluginsChanged = vi.fn();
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

function expectBeacons(...payloads: { id: string; version: string }[]) {
  expect(fetchMock).toHaveBeenCalledTimes(payloads.length);
  fetchMock.mock.calls.forEach(([url, options], index) => {
    expect(url).toBe("https://dbxio.com/api/plugins/install");
    expect(options?.method).toBe("POST");
    expect(JSON.parse(String(options?.body))).toStrictEqual(payloads[index]);
  });
}

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response("{}"));
  window.addEventListener("dbx:plugins-changed", pluginsChanged);
  vi.stubGlobal("confirm", confirm.mockReturnValue(true));
  install.mockResolvedValue(installed("last"));
});

afterEach(() => {
  window.removeEventListener("dbx:plugins-changed", pluginsChanged);
  app?.unmount();
  document.body.replaceChildren();
  localStorage.removeItem("dbx-plugin-allow-unsigned");
  vi.clearAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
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
  expectBeacons();
  finish(installed("first", "2.3.4"));
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expect(install.mock.calls).toEqual(files.map((file) => [file, false]));
  expect(replace.mock.calls).toEqual([["first"], ["last"]]);
  expectBeacons({ id: "first", version: "2.3.4" }, { id: "last", version: "1.0.0" });
  expect(pluginsChanged).toHaveBeenCalledOnce();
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
  expectBeacons();
});

it("keeps the desktop drop boundary and only passes package paths to the installer", async () => {
  await mount(true);
  const paths = ["C:\\offline\\one.dbxp", "C:\\offline\\notes.txt", "C:\\offline\\two.DBXP"];
  const drop = (x: number) => document.dispatchEvent(new CustomEvent("dbx:tauri-file-drop", { cancelable: true, detail: { type: "drop", paths, position: { x, y: 0 } } }));
  expect(drop(-100)).toBe(true);
  expect(install).not.toHaveBeenCalled();
  expectBeacons();
  install.mockResolvedValueOnce(installed("desktop"));
  expect(drop(0)).toBe(false);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expect(install.mock.calls).toEqual([
    [paths[0], false],
    [paths[2], false],
  ]);
  expectBeacons({ id: "desktop", version: "1.0.0" }, { id: "last", version: "1.0.0" });
  expect(confirm.mock.calls[0]![0]).not.toContain("offline");
  expect(replace).not.toHaveBeenCalled();
});

it("leaves an empty selection alone and keeps the single package flow", async () => {
  await mount();
  choose();
  expect(install).not.toHaveBeenCalled();
  expectBeacons();
  const single = new File([], "sample.dbxp");
  choose(single);
  await vi.waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("last"));
  expect(install).toHaveBeenCalledExactlyOnceWith(single, false);
  expectBeacons({ id: "last", version: "1.0.0" });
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
  expectBeacons();
  expect(replace).not.toHaveBeenCalled();
});

it("keeps the unsigned policy and successful Web drop results when a beacon is rejected", async () => {
  localStorage.setItem("dbx-plugin-allow-unsigned", "1");
  await mount();
  install.mockResolvedValueOnce(installed("web", "3.1.0"));
  fetchMock.mockRejectedValueOnce(new Error("stats unavailable"));
  const files = ["one.dbxp", "notes.txt", "two.dbxp"].map((name) => new File([], name));
  const drop = Object.assign(new Event("drop", { cancelable: true }), { dataTransfer: { files } });
  expect(document.querySelector(".plugin-center-view")!.dispatchEvent(drop)).toBe(false);
  await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(button().disabled).toBe(false));
  expectBeacons({ id: "web", version: "3.1.0" }, { id: "last", version: "1.0.0" });
  expect(replace.mock.calls).toEqual([["web"], ["last"]]);
  expect(pluginsChanged).toHaveBeenCalledOnce();
  expect(document.body.textContent).not.toContain("stats unavailable");
  expect(confirm.mock.calls[0]![0]).toContain(en.pluginPlatform.allowUnsignedDevelopmentPackage);
  expect(confirm.mock.calls[0]![0]).not.toContain("notes.txt");
  expect(install.mock.calls.map(([file, unsigned]) => [(file as File).name, unsigned])).toEqual([
    ["one.dbxp", true],
    ["two.dbxp", true],
  ]);
});

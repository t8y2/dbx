// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, type Component } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DamengDumpDialog from "../DamengDumpDialog.vue";
import OracleDatapumpDialog from "../OracleDatapumpDialog.vue";

const { save, settings, resolveTool } = vi.hoisted(() => ({ save: vi.fn(), resolveTool: vi.fn(), settings: { editorSettings: { damengClientBinDir: "/opt/dmdbms/bin" }, requestSettingsNavigation: vi.fn(), updateEditorSettingsAndPersist: vi.fn() } }));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save, open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({ resolveDamengDumpTool: resolveTool, startDamengDump: async () => ({ status: "done", elapsedSeconds: 12 }), listOracleDatapumpDirectories: async () => [] }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => undefined, ensureConnected: async () => {} }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => settings }));

// The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") }));
afterEach(() => {
  vi.useRealTimers();
  save.mockReset();
  settings.editorSettings.damengClientBinDir = "/opt/dmdbms/bin";
  settings.requestSettingsNavigation.mockClear();
  settings.updateEditorSettingsAndPersist.mockClear();
  resolveTool.mockReset();
});

function mountDialog(dialog: Component, mode: "export" | "import") {
  const app = createApp({ render: () => h(dialog, { open: true, connectionId: "c1", database: "MONDATA", mode }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
}

it.each(["export", "import"] as const)("suggests an Oracle dump file name in local time for %s", async (mode) => {
  mountDialog(OracleDatapumpDialog, mode);
  await vi.waitFor(() => expect(Array.from(document.querySelectorAll("input"), (input) => input.value)).toContain("MONDATA-2026-12-28-02-47-09.dmp"));
});

it("suggests a Dameng dump file name in local time", async () => {
  mountDialog(DamengDumpDialog, "export");
  const choose = await vi.waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${en.damengDump.chooseFile}"]`);
    expect(button).toBeTruthy();
    return button!;
  });
  choose.click();
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "MONDATA-2026-12-28-02-47-09.dmp" })));
});

it.each(["export", "import"] as const)("checks candidates without saving and links directly to the %s tool setting", async (mode) => {
  settings.editorSettings.damengClientBinDir = "";
  resolveTool.mockResolvedValue("tool");
  mountDialog(DamengDumpDialog, mode);
  const choose = await vi.waitFor(() => {
    const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.includes("Use and save"));
    expect(button).toBeTruthy();
    return button!;
  });
  expect(resolveTool).toHaveBeenCalledWith(expect.any(String), mode);
  expect(settings.updateEditorSettingsAndPersist).not.toHaveBeenCalled();
  choose.click();
  await vi.waitFor(() => expect(settings.updateEditorSettingsAndPersist).toHaveBeenCalledOnce());
  const jump = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === en.settings.damengClientBinDir);
  jump!.click();
  expect(settings.requestSettingsNavigation).toHaveBeenCalledWith("data", "data-dameng-client-bin-dir");
});

it("does not persist a discovered tool that fails validation at selection time", async () => {
  settings.editorSettings.damengClientBinDir = "";
  resolveTool.mockResolvedValue("tool");
  mountDialog(DamengDumpDialog, "export");
  const candidate = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Use and save"));
  await vi.waitFor(() => expect(candidate()).toBeTruthy());
  resolveTool.mockRejectedValue(new Error("Client unavailable"));
  candidate()!.click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Client unavailable"));
  expect(settings.updateEditorSettingsAndPersist).not.toHaveBeenCalled();
});
it("records connection, validation and execution in order and shows completed elapsed time", async () => {
  resolveTool.mockResolvedValue("tool");
  save.mockResolvedValue("/tmp/test.dmp");
  mountDialog(DamengDumpDialog, "export");
  const chooser = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${en.damengDump.chooseFile}"]`);
  await vi.waitFor(() => expect(chooser()).toBeTruthy());
  chooser()!.click();
  const start = () => Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === en.damengDump.startExport);
  await vi.waitFor(() => expect(start()?.disabled).toBe(false));
  start()!.click();
  await vi.waitFor(() => expect(Array.from(document.querySelectorAll("li")).map((li) => li.textContent?.split(" · ").at(-1))).toEqual([en.settings.damengConnecting, en.settings.damengResolving, en.damengDump.running, en.damengDump.done]));
  expect(Array.from(document.querySelectorAll("dd")).some((dd) => dd.textContent === "12")).toBe(true);
});

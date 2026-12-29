// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, type Component } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import DamengDumpDialog from "../DamengDumpDialog.vue";
import OracleDatapumpDialog from "../OracleDatapumpDialog.vue";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save, open: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/api", () => ({ listOracleDatapumpDirectories: async () => [] }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => undefined, ensureConnected: async () => {} }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { damengClientBinDir: "/opt/dmdbms/bin" } }) }));

// The suite runs in Asia/Shanghai, where this instant is already 02:47 on the next day.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T18:47:09Z") }));
afterEach(() => {
  vi.useRealTimers();
  save.mockReset();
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

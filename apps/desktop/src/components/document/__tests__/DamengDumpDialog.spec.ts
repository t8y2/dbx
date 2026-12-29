// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import * as runtime from "@/lib/backend/tauriRuntime";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import DamengDumpDialog from "../DamengDumpDialog.vue";

it("blocks conflicting dexp options, clears them on reopen and submits only export parameters", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ damengClientBinDir: "/demo/bin" });
  vi.spyOn(runtime, "isTauriRuntime").mockReturnValue(true);
  vi.spyOn(useConnectionStore(), "ensureConnected").mockResolvedValue(undefined);
  vi.spyOn(api, "resolveDamengDumpTool").mockResolvedValue("/demo/bin/dexp");
  const start = vi.spyOn(api, "startDamengDump").mockResolvedValue({ taskId: "demo", status: "done", success: true, warnings: false, elapsedSeconds: "1", error: null });
  const mode = ref<"export" | "import">("export");
  const open = ref(true);
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DamengDumpDialog, { connectionId: "sample", database: "DEMO", mode: mode.value, open: open.value })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  const options = () => document.querySelector<HTMLTextAreaElement>("#dameng-export-options");
  const input = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  };
  await vi.waitFor(() => expect(options()).toBeTruthy());
  await input(options()!, "DROP=Y");
  mode.value = "import";
  await nextTick();
  expect(options()).toBeNull();
  open.value = false;
  await nextTick();
  mode.value = "export";
  open.value = true;
  await vi.waitFor(() => expect(options()?.value).toBe(""));
  const launch = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === i18n.global.t("damengDump.startExport"))!;
  await input(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "/samples/test.dmp");
  await input(options()!, "FILE=other");
  expect(launch.disabled).toBe(true);
  expect(start).not.toHaveBeenCalled();
  await input(options()!, "ROWS=N\nPARALLEL=4");
  expect(launch.disabled).toBe(false);
  launch.click();
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  expect(start.mock.calls[0]![0]).toMatchObject({ filePath: "/samples/test.dmp", exportOptions: "ROWS=N\nPARALLEL=4", kind: "export", schemas: ["DEMO"] });
});

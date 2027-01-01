// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { clearStallSamples, recordStallSample, setStallRecording, stallRecording, stallSamples } from "@/lib/backend/uiStallReport";
import { clearDebugLogs, isDebugLoggingEnabled } from "@/lib/backend/debugLog";
import UiStallReportPanel from "../UiStallReportPanel.vue";

const mock = vi.hoisted(() => ({ desktop: false, save: vi.fn(), invoke: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mock.desktop }));
vi.mock("@/lib/export/saveTextFile", () => ({ saveTextFile: mock.save }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));

it.each([false, true])("exports only timing data, independently of debug logging (desktop %s)", async (desktop) => {
  mock.desktop = desktop;
  mock.save.mockReset().mockResolvedValue(false);
  mock.invoke.mockReset().mockRejectedValue(new Error("private context"));
  const app = createApp(UiStallReportPanel, { appVersion: "1.2.3" }).use(i18n);
  const host = document.createElement("div");
  document.body.append(host);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    setStallRecording(false);
    clearStallSamples();
  });
  const toggle = host.querySelector<HTMLButtonElement>("#ui-stall-recording")!;
  const [clear, download] = [...host.querySelectorAll<HTMLButtonElement>("button")].slice(-2);
  expect(download.disabled).toBe(true);
  toggle.click();
  await nextTick();
  expect(stallRecording.value).toBe(true);
  expect(isDebugLoggingEnabled()).toBe(false);
  const raw = { source: "long-task" as const, durationMs: 361, startTime: performance.now(), name: "private query" };
  recordStallSample(raw);
  await nextTick();
  expect(host.textContent).toContain("361 ms");
  download.click();
  await vi.waitFor(() => expect(mock.save).toHaveBeenCalledTimes(1));
  const [content, name] = mock.save.mock.calls[0];
  expect(name).toMatch(/^dbx-ui-stalls-.*\.json$/);
  expect(JSON.parse(content)).toMatchObject({
    appVersion: "1.2.3",
    runtime: desktop ? "desktop" : "web",
    samples: [{ source: "long-task", durationMs: 361 }],
  });
  expect(content).not.toContain("private");
  expect(mock.invoke).toHaveBeenCalledTimes(desktop ? 1 : 0);
  expect(stallSamples.value).toHaveLength(1);
  await vi.waitFor(() => expect(clear.disabled).toBe(false));
  clear.click();
  await nextTick();
  expect(download.disabled).toBe(true);
  recordStallSample({ ...raw, startTime: performance.now() });
  expect(stallSamples.value).toHaveLength(1);
  clearDebugLogs();
  await nextTick();
  expect(stallSamples.value).toHaveLength(1);
  clear.click();
  expect(stallSamples.value).toHaveLength(0);
});

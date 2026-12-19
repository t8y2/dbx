// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  api: { startOracleDatapump: vi.fn(), cancelOracleDatapump: vi.fn() },
  dialogs: {
    oracleDatapumpPrefillConnectionId: { value: "" },
    oracleDatapumpPrefillDatabase: { value: "" },
    oracleDatapumpMode: { value: "" },
    showOracleDatapumpDialog: { value: false },
  },
}));
vi.mock("@/lib/backend/api", () => mocks.api);
vi.mock("@/composables/useDialogSources", () => ({ useDialogSources: () => mocks.dialogs }));
vi.mock("vue-i18n", async (original) => ({ ...(await original<typeof import("vue-i18n")>()), useI18n: () => ({ t: (key: string) => key }) }));
import { useOracleDatapumpTask, type OracleDatapumpTaskState } from "@/composables/useOracleDatapumpTask";
import OracleDatapumpTaskIndicator from "../OracleDatapumpTaskIndicator.vue";

const finishedTask: OracleDatapumpTaskState = {
  taskId: "t1",
  connectionId: "c1",
  database: "APP",
  kind: "export",
  directory: "DATA_PUMP_DIR",
  dumpfile: "app.dmp",
  progress: { taskId: "t1", status: "Done", state: "succeeded", jobState: "COMPLETED", percent: 100, errorCount: 0, elapsedMs: 1200, error: null },
  running: false,
  error: null,
};
let app: App | null;
async function flush() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await nextTick();
  }
}
async function mount() {
  app = createApp(OracleDatapumpTaskIndicator);
  app.mount(document.body);
  await flush();
}
function stackElement(): HTMLElement {
  const stack = Array.from(document.querySelectorAll("body > div")).find((element) => element.className.includes("bottom-4"));
  if (!stack) throw new Error("Missing pill stack");
  return stack;
}
function pillElement(): HTMLElement {
  const pill = document.querySelector<HTMLElement>(".dbx-floating-drag-handle");
  if (!pill) throw new Error("Missing pill row");
  return pill;
}

describe("OracleDatapumpTaskIndicator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dialogs.oracleDatapumpPrefillConnectionId.value = "";
    mocks.dialogs.oracleDatapumpPrefillDatabase.value = "";
    mocks.dialogs.oracleDatapumpMode.value = "";
    mocks.dialogs.showOracleDatapumpDialog.value = false;
    useOracleDatapumpTask().reset();
  });
  afterEach(() => {
    app?.unmount();
    app = null;
    document.body.innerHTML = "";
  });

  it("renders a pill for a background task and hides the task being viewed in the dialog", async () => {
    const dp = useOracleDatapumpTask();
    dp.tasks.value.push(finishedTask);
    await mount();
    expect(document.body.textContent).toContain("app.dmp");
    dp.dialogOpen.value = true;
    dp.focusTask("t1");
    await flush();
    expect(document.body.textContent).not.toContain("app.dmp");
  });

  it("dismisses the task through the pill close button", async () => {
    const dp = useOracleDatapumpTask();
    dp.tasks.value.push(finishedTask);
    await mount();
    const close = document.querySelector<HTMLButtonElement>('button[aria-label="common.close"]');
    if (!close) throw new Error("Missing pill close button");
    close.click();
    await flush();
    expect(dp.tasks.value).toHaveLength(0);
    expect(document.body.textContent).not.toContain("app.dmp");
  });

  it("opens the dialog prefilled with the task context when clicking the pill body", async () => {
    const dp = useOracleDatapumpTask();
    dp.tasks.value.push(finishedTask);
    await mount();
    pillElement().click();
    await flush();
    expect(mocks.dialogs.oracleDatapumpPrefillConnectionId.value).toBe("c1");
    expect(mocks.dialogs.oracleDatapumpPrefillDatabase.value).toBe("APP");
    expect(mocks.dialogs.oracleDatapumpMode.value).toBe("export");
    expect(mocks.dialogs.showOracleDatapumpDialog.value).toBe(true);
    expect(dp.activeTaskId.value).toBe("t1");
  });

  it("drags the pill stack with pointer events and stops after pointerup (#16827)", async () => {
    const dp = useOracleDatapumpTask();
    dp.tasks.value.push(finishedTask);
    await mount();
    const stack = stackElement();
    const pill = pillElement();
    Object.defineProperty(pill, "setPointerCapture", { value: vi.fn() });
    pill.dispatchEvent(new PointerEvent("pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 1, bubbles: true, cancelable: true }));
    pill.dispatchEvent(new PointerEvent("pointermove", { clientX: 240, clientY: 260, pointerId: 1, bubbles: true, cancelable: true }));
    await flush();
    expect(stack.style.transform).toBe("translate(-60px, -40px)");
    pill.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, bubbles: true, cancelable: true }));
    await flush();
    pill.dispatchEvent(new PointerEvent("pointermove", { clientX: 100, clientY: 100, pointerId: 1, bubbles: true, cancelable: true }));
    await flush();
    expect(stack.style.transform).toBe("translate(-60px, -40px)");
  });

  it("ignores drags started on the pill buttons so clicks keep working (#16827)", async () => {
    const dp = useOracleDatapumpTask();
    dp.tasks.value.push(finishedTask);
    await mount();
    const stack = stackElement();
    const pill = pillElement();
    const closeButton = document.querySelector<HTMLElement>('button[aria-label="common.close"]');
    if (!closeButton) throw new Error("Missing pill close button");
    closeButton.dispatchEvent(new PointerEvent("pointerdown", { clientX: 300, clientY: 300, button: 0, pointerId: 2, bubbles: true, cancelable: true }));
    pill.dispatchEvent(new PointerEvent("pointermove", { clientX: 100, clientY: 100, pointerId: 2, bubbles: true, cancelable: true }));
    await flush();
    expect(stack.style.transform).toBe("translate(0px, 0px)");
  });
});

// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/dialog", () => {
  const passthrough = (slotName: string) =>
    defineComponent({
      inheritAttrs: false,
      setup(_, { attrs, slots }) {
        return () => h("div", { "data-slot": slotName, ...attrs }, slots.default?.());
      },
    });
  return {
    Dialog: passthrough("dialog"),
    DialogContent: passthrough("dialog-content"),
    DialogDescription: passthrough("dialog-description"),
    DialogFooter: passthrough("dialog-footer"),
    DialogHeader: passthrough("dialog-header"),
    DialogTitle: passthrough("dialog-title"),
  };
});

import DriverUpdateBlockerDialog from "../DriverUpdateBlockerDialog.vue";
import type { AgentUpdateBlocker } from "@/lib/backend/tauri";

const blockers: AgentUpdateBlocker[] = [
  { db_type: "oracle", label: "Oracle", connections: ["生产库", "报表库"], connection_ids: ["conn-1", "conn-2"] },
  { db_type: "dameng", label: "Dameng", connections: ["达梦测试"], connection_ids: ["conn-3"] },
];

describe("DriverUpdateBlockerDialog", () => {
  let app: App | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    app?.unmount();
    host?.remove();
    app = undefined;
    host = undefined;
  });

  function mountDialog(options: { busy?: boolean } = {}) {
    const onUpdateOpen = vi.fn();
    const onConfirm = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () =>
        h(DriverUpdateBlockerDialog, {
          open: true,
          blockers,
          busy: options.busy ?? false,
          "onUpdate:open": onUpdateOpen,
          onConfirm,
        }),
    });
    app.mount(host);
    return { host, onUpdateOpen, onConfirm };
  }

  function button(testId: string): HTMLButtonElement {
    return host!.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
  }

  it("lists every blocked driver with its connection names", async () => {
    const { host: mountedHost } = mountDialog();
    await nextTick();

    const entries = [...mountedHost.querySelectorAll('[data-testid="driver-update-blocker-entry"]')].map((entry) => entry.textContent);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toContain("Oracle");
    expect(entries[0]).toContain("生产库");
    expect(entries[0]).toContain("报表库");
    expect(entries[1]).toContain("Dameng");
    expect(entries[1]).toContain("达梦测试");
    expect(mountedHost.textContent).toContain("driverStore.driverUpdateBlockedDialogWarning");
  });

  it("emits confirm and closes without disconnecting on cancel", async () => {
    const { onConfirm, onUpdateOpen } = mountDialog();
    await nextTick();

    button("driver-update-blocker-confirm").click();
    expect(onConfirm).toHaveBeenCalledTimes(1);

    button("driver-update-blocker-cancel").click();
    expect(onUpdateOpen).toHaveBeenCalledWith(false);
  });

  it("disables both actions while disconnecting", async () => {
    const { onConfirm, onUpdateOpen } = mountDialog({ busy: true });
    await nextTick();

    expect(button("driver-update-blocker-confirm").disabled).toBe(true);
    expect(button("driver-update-blocker-cancel").disabled).toBe(true);
    button("driver-update-blocker-confirm").click();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onUpdateOpen).not.toHaveBeenCalled();
  });
});

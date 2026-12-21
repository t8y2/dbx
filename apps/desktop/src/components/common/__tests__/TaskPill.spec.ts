// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import TaskPill from "@/components/common/TaskPill.vue";

let app: App | null;
async function flush() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

type Fallthrough = { class?: string; style?: Record<string, string>; onPointerdown?: (event: PointerEvent) => void };

function mount(props: Record<string, unknown> = {}, fallthrough: Fallthrough = {}) {
  app = createApp(TaskPill, { restoreLabel: "oracleDatapump.restore", closeLabel: "common.close", ...props, ...fallthrough });
  app.mount(document.body);
  return document.body.firstElementChild as HTMLElement;
}

function mountWithSlots(slots: Record<string, (slotProps: Record<string, unknown>) => ReturnType<typeof h>>, props: Record<string, unknown> = {}) {
  app = createApp(
    defineComponent({
      setup: () => () => h(TaskPill, { restoreLabel: "oracleDatapump.restore", closeLabel: "common.close", ...props }, slots),
    }),
  );
  app.mount(document.body);
  return document.body.firstElementChild as HTMLElement;
}

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

describe("TaskPill", () => {
  it("renders the state icon, label and optional detail", async () => {
    const running = mount({ state: "running", label: "导入数据 · 43%", detail: "rows.csv" });
    expect(running.querySelector(".animate-spin")).not.toBeNull();
    expect(running.textContent).toContain("导入数据 · 43%");
    expect(running.querySelector(".text-emerald-600")).toBeNull();
    expect(running.textContent).toContain("rows.csv");

    const success = mount({ state: "success", label: "导出数据 · 已完成" });
    expect(success.querySelector(".text-emerald-600")).not.toBeNull();

    const error = mount({ state: "error", label: "导出数据 · 失败" });
    expect(error.querySelector(".text-destructive")).not.toBeNull();
  });

  it("emits restore and close from the pill buttons", async () => {
    const onRestore = vi.fn();
    const onClose = vi.fn();
    const pill = mount({ state: "running", label: "L", showClose: true }, { onRestore, onClose });
    const restore = pill.querySelector<HTMLButtonElement>('button[aria-label="oracleDatapump.restore"]');
    const close = pill.querySelector<HTMLButtonElement>('button[aria-label="common.close"]');
    if (!restore || !close) throw new Error("Missing pill buttons");
    restore.click();
    close.click();
    await flush();
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides the close button when showClose is false and the restore button when showRestore is false", async () => {
    const pill = mount({ state: "running", label: "L", showClose: false });
    expect(pill.querySelector('button[aria-label="common.close"]')).toBeNull();
    expect(pill.querySelector('button[aria-label="oracleDatapump.restore"]')).not.toBeNull();

    const noRestore = mount({ state: "running", label: "L", showRestore: false, showClose: true });
    expect(noRestore.querySelector('button[aria-label="oracleDatapump.restore"]')).toBeNull();
    expect(noRestore.querySelector('button[aria-label="common.close"]')).not.toBeNull();
  });

  it("stops button clicks from bubbling but lets body clicks reach the root (click-to-open)", async () => {
    const onRestore = vi.fn();
    const onClose = vi.fn();
    const onRootClick = vi.fn();
    const pill = mount({ state: "running", label: "L", showClose: true }, { onRestore, onClose, onClick: onRootClick });
    const restore = pill.querySelector<HTMLButtonElement>('button[aria-label="oracleDatapump.restore"]');
    const close = pill.querySelector<HTMLButtonElement>('button[aria-label="common.close"]');
    if (!restore || !close) throw new Error("Missing pill buttons");
    restore.click();
    close.click();
    await flush();
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Button clicks are stopped: they must not also fire the root handler.
    expect(onRootClick).not.toHaveBeenCalled();
    // A click on the pill body itself does reach it (that is the open action).
    pill.click();
    await flush();
    expect(onRootClick).toHaveBeenCalledTimes(1);
  });

  it("lets class, style and pointerdown fall through onto the root element", async () => {
    const onPointerdown = vi.fn();
    const pill = mount({ state: "running", label: "L" }, { class: "dbx-floating-drag-handle fixed bottom-4", style: { transform: "translate(1px, 2px)" }, onPointerdown });
    expect(pill.className).toContain("dbx-floating-drag-handle");
    expect(pill.className).toContain("fixed");
    expect(pill.style.transform).toBe("translate(1px, 2px)");
    pill.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    await flush();
    expect(onPointerdown).toHaveBeenCalledTimes(1);
  });

  it("lets the content and action regions be replaced through scoped slots, but never the state icons", async () => {
    const seen: Record<string, unknown> = {};
    const pill = mountWithSlots(
      {
        label: (slotProps) => {
          seen.labelState = slotProps.state;
          return h("span", { "data-testid": "custom-label" }, "custom-label");
        },
        detail: (slotProps) => {
          seen.detail = slotProps.detail;
          return h("span", { "data-testid": "custom-detail" }, "custom-detail");
        },
        actions: () => h("button", { "data-testid": "custom-action", onClick: () => {} }, "custom-action"),
      },
      { state: "running", label: "ignored", detail: "rows.csv", showClose: true },
    );
    // Content/action slots win over the defaults...
    expect(pill.querySelector("[data-testid=custom-label]")).not.toBeNull();
    expect(pill.textContent).not.toContain("ignored");
    expect(pill.querySelector("[data-testid=custom-detail]")).not.toBeNull();
    expect(pill.textContent).not.toContain("rows.csv");
    expect(pill.querySelector("[data-testid=custom-action]")).not.toBeNull();
    expect(pill.querySelector('button[aria-label="oracleDatapump.restore"]')).toBeNull();
    expect(pill.querySelector('button[aria-label="common.close"]')).toBeNull();
    // ...while the state icon stays fixed as the global visual contract.
    expect(pill.querySelector(".animate-spin")).not.toBeNull();
    // Scoped slot props carry the state and detail.
    expect(seen.labelState).toBe("running");
    expect(seen.detail).toBe("rows.csv");
  });
});

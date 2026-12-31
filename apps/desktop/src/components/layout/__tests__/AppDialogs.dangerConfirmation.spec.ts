// @vitest-environment happy-dom

import { createPinia } from "pinia";
import { createApp, h, nextTick, ref } from "vue";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import AppDialogs from "../AppDialogs.vue";

vi.mock("@/components/ssh/SshHostKeyPromptDialog.vue", () => ({ __esModule: true, default: () => null }));

async function openDangerPrompt(mode: "confirm" | "ddl-blocked" = "confirm", kind: "sql" | "redis" = "sql") {
  const open = ref(true);
  const confirm = vi.fn();
  const app = createApp({
    render: () =>
      h(AppDialogs, {
        showConnectionDialog: false,
        showDangerDialog: open.value,
        activeDatabaseType: kind === "redis" ? "postgres" : "redis",
        dangerKind: kind,
        dangerSql: kind === "redis" ? "FLUSHDB" : mode === "confirm" ? "UPDATE orders SET status = 1 WHERE 1 = 1" : "CREATE TABLE items(id int)",
        dangerDialogMode: mode,
        suppressDangerConfirm: false,
        showSqlParameterDialog: false,
        sqlParameterSourceSql: "",
        sqlParameterNames: [],
        "onUpdate:showDangerDialog": (value: boolean) => {
          open.value = value;
        },
        onDangerConfirm: confirm,
      }),
  })
    .use(createPinia())
    .use(i18n);
  const root = document.body.appendChild(document.createElement("div"));
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await vi.waitFor(() => expect(document.querySelector('[data-testid="danger-code-preview"]')).not.toBeNull(), { timeout: 5000 });
  // Reka 等打开弹窗的指针事件冒泡结束后才监听外部按下。
  await new Promise((resolve) => window.setTimeout(resolve, 0));
  const overlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
  overlay.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", button: 0, bubbles: true, cancelable: true }));
  await nextTick();
  return { open, confirm };
}

describe("SQL editor danger confirmation", () => {
  it.each(["cancel", "confirm"] as const)("keeps the SQL pending after an outside press until %s", async (action) => {
    const { open, confirm } = await openDangerPrompt();
    expect(open.value).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    const button = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent?.trim() === i18n.global.t(`dangerDialog.${action}`));
    button!.click();
    await nextTick();
    expect(open.value).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(action === "confirm" ? 1 : 0);
  });

  it("preserves outside dismissal for Redis even with a PostgreSQL tab active", async () => {
    const { open, confirm } = await openDangerPrompt("confirm", "redis");
    expect(open.value).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("keeps the blocked DDL notice dismissible without confirming", async () => {
    const { open, confirm } = await openDangerPrompt("ddl-blocked");
    expect(open.value).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import AppDialogs from "../AppDialogs.vue";

vi.mock("@/components/ssh/SshHostKeyPromptDialog.vue", () => ({ __esModule: true, default: { render: () => null } }));

async function mountDangerDialog(mode: "oracle-manual-ddl" | "confirm") {
  const suppress = vi.fn();
  const confirm = vi.fn();
  const app = createApp({
    render: () =>
      h(AppDialogs, {
        showConnectionDialog: false,
        showSqlParameterDialog: false,
        sqlParameterSourceSql: "",
        sqlParameterNames: [],
        activeDatabaseType: "oracle",
        showDangerDialog: true,
        dangerKind: "sql",
        dangerDialogMode: mode,
        dangerSql: "DROP TABLE invoices",
        suppressDangerConfirm: false,
        "onUpdate:suppressDangerConfirm": suppress,
        onDangerConfirm: confirm,
      }),
  });
  app.use(createPinia()).use(i18n).mount(document.createElement("div"));
  onTestFinished(() => app.unmount());

  const dialog = await vi.waitUntil(() => document.querySelector('[role="dialog"]'), { timeout: 5000 });
  return { dialog, suppress, confirm };
}

it("keeps Oracle manual DDL confirmation local to the current execution", async () => {
  const { dialog, suppress, confirm } = await mountDangerDialog("oracle-manual-ddl");
  expect(dialog.textContent).toContain(i18n.global.t("dangerDialog.oracleManualDdl"));
  expect(dialog.querySelector("#danger-confirm-suppress")).toBeNull();
  const execute = [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === i18n.global.t("dangerDialog.confirm"));
  execute!.click();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(suppress).not.toHaveBeenCalled();
});

it("still allows suppressing ordinary dangerous SQL prompts on Oracle", async () => {
  const { dialog, suppress } = await mountDangerDialog("confirm");
  dialog.querySelector<HTMLButtonElement>("#danger-confirm-suppress")!.click();
  expect(suppress).toHaveBeenCalledWith(true);
});

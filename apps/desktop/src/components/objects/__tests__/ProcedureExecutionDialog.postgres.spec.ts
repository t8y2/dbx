// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { oraclePackageMemberEntries } from "@/lib/sql/oraclePackageMembers";
import { loadOraclePackageProcedureParameters, loadRoutineParameters, type OraclePackageProcedureTarget } from "@/lib/table/routineParameters";
import type { DatabaseType } from "@/types/database";
import ProcedureExecutionDialog from "../ProcedureExecutionDialog.vue";

vi.mock("@/lib/table/routineParameters", () => ({ loadRoutineParameters: vi.fn(), loadOraclePackageProcedureParameters: vi.fn() }));

const target = { connectionId: "td", database: "app", schema: "CMSCONFIG", routineName: "P_EMP02090" };

async function mountDialog(databaseType: DatabaseType, packageProcedure?: OraclePackageProcedureTarget) {
  const execute = vi.fn();
  const openSql = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(ProcedureExecutionDialog, { ...target, open: true, databaseType, packageProcedure, onExecute: execute, onOpenSql: openSql }).use(i18n);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  app.mount(root);
  const dialog = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>("[role=dialog]");
    expect(element).not.toBeNull();
    return element!;
  });
  const button = (action: string) => Array.from(dialog.querySelectorAll("button")).find((item) => item.textContent?.trim() === i18n.global.t(`contextMenu.${action}`))!;
  const openButton = button("openInSqlEditor");
  const executeButton = button("executeProcedure");
  function expectBlocked() {
    expect(dialog.querySelector("textarea")).toBeNull();
    for (const action of [openButton, executeButton]) {
      expect(action.disabled).toBe(true);
      action.click();
    }
    expect(execute).not.toHaveBeenCalled();
    expect(openSql).not.toHaveBeenCalled();
  }
  return { dialog, execute, openButton, executeButton, expectBlocked };
}

describe.each(["postgres", "gaussdb", "opengauss"] as const)("%s procedure execution", (databaseType) => {
  it.each(["Could not identify the selected procedure signature", "Procedure parameter lookup failed"])("blocks preview and execution while loading and after %s", async (detail) => {
    const pending = Promise.withResolvers<never>();
    vi.mocked(loadRoutineParameters).mockReturnValueOnce(pending.promise);
    const { dialog, expectBlocked } = await mountDialog(databaseType);
    expect(dialog.textContent).toContain(i18n.global.t("contextMenu.loadingProcedureParameters"));
    expectBlocked();
    pending.reject(new Error(detail));
    await vi.waitFor(() => expect(dialog.textContent).toContain(detail));
    expect(dialog.textContent).toContain(i18n.global.t("contextMenu.procedureExecutionBlocked"));
    expect(dialog.textContent).not.toContain(i18n.global.t("contextMenu.procedureParametersUnavailable"));
    expectBlocked();
  });

  it("allows a confirmed zero-argument call", async () => {
    const pending = Promise.withResolvers<[]>();
    vi.mocked(loadRoutineParameters).mockReturnValueOnce(pending.promise);
    const { dialog, execute, openButton, executeButton, expectBlocked } = await mountDialog(databaseType);
    expectBlocked();
    pending.resolve([]);
    const sql = 'CALL "CMSCONFIG"."P_EMP02090"();';
    await vi.waitFor(() => expect(dialog.querySelector("textarea")?.value).toBe(sql));
    expect(openButton.disabled).toBe(false);
    expect(executeButton.disabled).toBe(false);
    executeButton.click();
    expect(execute).toHaveBeenCalledExactlyOnceWith(sql);
  });
});

it("keeps manual SQL execution available after a MySQL parameter lookup failure", async () => {
  vi.mocked(loadRoutineParameters).mockRejectedValueOnce(new Error("lookup failed"));
  const { dialog, execute, executeButton } = await mountDialog("mysql");
  await vi.waitFor(() => expect(dialog.textContent).toContain(i18n.global.t("contextMenu.procedureParametersUnavailable")));
  const preview = dialog.querySelector("textarea")!;
  const sql = "CALL P_EMP02090(42);";
  preview.value = sql;
  preview.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  executeButton.click();
  expect(execute).toHaveBeenCalledExactlyOnceWith(sql);
});

it.each([
  ["overloaded", "objects.packageProcedureOverloaded"],
  ["notCallable", "objects.packageProcedureNotCallable"],
  ["failed", "objects.packageProcedureMetadataUnavailable"],
] as const)("keeps the Oracle package warning and blocks execution when %s", async (reason, message) => {
  if (reason === "failed") vi.mocked(loadOraclePackageProcedureParameters).mockRejectedValueOnce(new Error("lookup failed"));
  else vi.mocked(loadOraclePackageProcedureParameters).mockResolvedValueOnce({ unavailable: reason });
  const [member] = oraclePackageMemberEntries("CREATE PACKAGE PKG AS PROCEDURE P_EMP02090; END PKG;");
  const { dialog, expectBlocked } = await mountDialog("oracle", { ...target, packageName: "PKG", member: member! });
  await vi.waitFor(() => expect(dialog.textContent).toContain(i18n.global.t(message)));
  expectBlocked();
});

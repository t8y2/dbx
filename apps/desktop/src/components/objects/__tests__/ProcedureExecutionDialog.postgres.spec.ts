// @vitest-environment happy-dom
import { createApp } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { loadRoutineParameters } from "@/lib/table/routineParameters";
import ProcedureExecutionDialog from "../ProcedureExecutionDialog.vue";

vi.mock("@/lib/table/routineParameters", () => ({ loadRoutineParameters: vi.fn() }));

it("never generates a parameterless PostgreSQL call while loading or when the overload is ambiguous", async () => {
  const pending = Promise.withResolvers<never>();
  vi.mocked(loadRoutineParameters).mockReturnValueOnce(pending.promise);
  const execute = vi.fn();
  const openSql = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(ProcedureExecutionDialog, { open: true, connectionId: "td", database: "app", databaseType: "postgres", schema: "CMSCONFIG", routineName: "P_EMP02090", onExecute: execute, onOpenSql: openSql }).use(i18n);
  try {
    app.mount(root);
    const dialog = await vi.waitFor(() => {
      const element = document.querySelector<HTMLElement>("[role=dialog]");
      expect(element).not.toBeNull();
      return element!;
    });
    function expectBlocked() {
      expect(dialog.querySelector("textarea")).toBeNull();
      for (const action of ["openInSqlEditor", "executeProcedure"]) {
        const button = Array.from(dialog.querySelectorAll("button")).find((item) => item.textContent?.trim() === i18n.global.t(`contextMenu.${action}`))!;
        expect(button.disabled).toBe(true);
        button.click();
      }
    }
    expectBlocked();
    pending.reject(new Error("ambiguous procedure signature"));
    await vi.waitFor(() => expect(dialog.textContent).toContain("ambiguous procedure signature"));
    expectBlocked();
    expect(execute).not.toHaveBeenCalled();
    expect(openSql).not.toHaveBeenCalled();
  } finally {
    app.unmount();
    root.remove();
  }
});

// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import ProcedureExecutionDialog from "../ProcedureExecutionDialog.vue";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), getObjectSource: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

async function mountDialog(source: string | Promise<string>) {
  api.executeQuery.mockResolvedValue({ rows: [] });
  api.getObjectSource.mockImplementation(async () => ({ source: await source }));
  const onExecute = vi.fn();
  const onOpenSql = vi.fn();
  const app = createApp({ render: () => h(ProcedureExecutionDialog, { open: true, databaseType: "dameng", connectionId: "dm", database: "demo", schema: "APP", routineName: "ADJUST", onExecute, onOpenSql }) }).use(i18n);
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  const button = (key: string) => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((item) => item.textContent?.trim() === i18n.global.t("contextMenu." + key))!;
  await vi.waitFor(() => expect(button("executeProcedure")).toBeDefined());
  return { execute: button("executeProcedure"), openSql: button("openInSqlEditor"), onExecute, onOpenSql };
}

it("达梦声明加载期间和解析失败后均不允许提交无参SQL", async () => {
  let resolve!: (source: string) => void;
  const dialog = await mountDialog(new Promise<string>((done) => (resolve = done)));
  const checkBlocked = () => {
    expect(dialog.execute.disabled).toBe(true);
    expect(dialog.openSql.disabled).toBe(true);
    expect(document.querySelector("textarea")).toBeNull();
    dialog.execute.click();
    dialog.openSql.click();
    expect(dialog.onExecute).not.toHaveBeenCalled();
    expect(dialog.onOpenSql).not.toHaveBeenCalled();
  };
  checkBlocked();
  resolve("PROCEDURE ADJUST(P IN INT, UNKNOWN) AS BEGIN NULL; END;");
  await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("routineExecution.signatureUnavailable")));
  checkBlocked();
});

it("达梦无法安全声明出参时不生成调用", async () => {
  const dialog = await mountDialog("PROCEDURE ADJUST(P OUT SYS_REFCURSOR) AS BEGIN NULL; END;");
  await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("routineExecution.signatureUnavailable")));
  expect(dialog.execute.disabled).toBe(true);
  expect(dialog.openSql.disabled).toBe(true);
  expect(document.querySelector("textarea")).toBeNull();
});

it("达梦双向参数同时计入输入和输出，执行时发送预览中的同一个块", async () => {
  const dialog = await mountDialog("PROCEDURE ADJUST(P IN OUT INT, MSG OUT VARCHAR(30)) AS BEGIN NULL; END;");
  await vi.waitFor(() => expect(document.body.textContent).toContain(i18n.global.t("contextMenu.outputParameters", { count: 2 })));
  const [input, output] = document.querySelectorAll<HTMLInputElement>("[role=dialog] input:not([type=checkbox])");
  expect(output.disabled).toBe(true);
  input.value = "7";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const sql = document.querySelector("textarea")!.value;
  expect(sql).toContain("dbx_output_1 INT := 7;");
  expect(sql).toContain('SELECT dbx_output_1 AS "P", dbx_output_2 AS "MSG" FROM DUAL;');
  dialog.execute.click();
  expect(dialog.onExecute).toHaveBeenCalledExactlyOnceWith(sql);
});

it("达梦确认无参后可以打开SQL编辑器", async () => {
  const dialog = await mountDialog("PROCEDURE ADJUST AS BEGIN NULL; END;");
  await vi.waitFor(() => expect(dialog.openSql.disabled).toBe(false));
  dialog.openSql.click();
  expect(dialog.onOpenSql).toHaveBeenCalledExactlyOnceWith('BEGIN\n  "APP"."ADJUST"();\nEND;');
});

import { it, expect } from "vitest";
import { translateBackendError } from "../backend-errors";

const t = (k: string) => (k === "backendErrors.oracleObjectMissing" ? "表或视图不存在" : k);
it("keeps Oracle detail and supplies a localized explanation once", () => {
  const text = "ORA-00942: table or view does not exist";
  const rendered = translateBackendError(t, text);
  expect(rendered).toBe("表或视图不存在\n\n" + text);
  expect(translateBackendError(t, rendered)).toBe(rendered);
  expect(translateBackendError((k) => k, text)).toBe(text);
});
it("describes structured Oracle diagnostics without losing the adapter detail", () => {
  const error = { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: { stage: "execute" }, source: "jdbcAgent", operationOutcome: "unknown", detail: "table or view does not exist", diagnostics: { adapterCode: "ORA-00942" } };
  const rendered = translateBackendError((key) => (key === error.messageKey ? "执行失败" : t(key)), error);
  expect(rendered).toBe("执行失败\n\n表或视图不存在\n\n[ORA-00942] table or view does not exist");
});
it("does not translate a quoted error, unknown code or non-Oracle diagnostic", () => {
  for (const text of ["SELECT 'ORA-00942: table'", "ORA-12345: unknown", "ORA-009421: wrong", "table or view does not exist"]) expect(translateBackendError(t, text)).toBe(text);
});

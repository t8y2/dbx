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
it.each(["Agent RPC error (-32000): ORA-00942: table or view does not exist", "Statement 2 failed: Agent RPC error (-1): java.lang.RuntimeException: java.sql.SQLSyntaxErrorException: ORA-00942: table", "Statement 1 failed: ORA-00942. The manual transaction was rolled back."])(
  "keeps known wrapper details and explains once: %s",
  (detail) => {
    const translated = translateBackendError(t, detail);
    expect(translated).toBe("表或视图不存在\n\n" + detail);
    expect(translateBackendError(t, translated)).toBe(translated);
  },
);
it("recognizes JDBC payloads but never infers an Oracle error from a shared vendor number", () => {
  const error = { version: 1, code: "DBX-JDBC-4001", messageKey: "backendErrors.jdbc.sqlFailed", messageParams: { stage: "execute" }, source: "jdbcAgent", operationOutcome: "unknown", detail: "java.sql.SQLSyntaxErrorException: ORA-00942: table", diagnostics: { vendorCode: 942 } };
  const translate = (key: string) => (key === error.messageKey ? "执行失败" : t(key));
  expect(translateBackendError(translate, error)).toBe("执行失败\n\n表或视图不存在\n\n" + error.detail);
  for (const detail of ["java.sql.SQLException: unrelated", "Statement 1 failed: SELECT 'ORA-00942: missing'", "Agent RPC error (-1): ORA-009420: invalid"]) {
    expect(translateBackendError(translate, { ...error, detail })).not.toContain("表或视图不存在");
  }
});

// @vitest-environment happy-dom

import { createApp, h } from "vue";
import { expect, it, vi } from "vitest";
import i18n from "@/i18n";
import ObjectSourceCompileErrors from "@/components/objects/ObjectSourceCompileErrors.vue";
import { oracleDeclarationDiagnosticOffset } from "@/lib/table/routineSourceDiagnosticOffset";

it("carries the compiler's named token from the clicked diagnostic to its location", () => {
  const sql = "CREATE PACKAGE BODY IF NOT EXISTS OWNER.P AS\nEND;";
  const text = 'PLS-00103: Encountered the symbol "P"';
  const position = "PACKAGE BODY ".length + 1;
  const reveal = vi.fn();
  const host = document.createElement("div");
  const app = createApp({
    render: () =>
      h(ObjectSourceCompileErrors, {
        objectName: "P",
        messages: [{ attribute: "ERROR", line: 1, position, text }],
        onNavigate: ({ line, column, text }) => reveal(oracleDeclarationDiagnosticOffset(sql, { line, position: column }, text)),
      }),
  });
  app.use(i18n).mount(host);
  try {
    expect(oracleDeclarationDiagnosticOffset(sql, { line: 1, position }, "")).toBeNull();
    host.querySelector<HTMLButtonElement>("li button")!.click();
    expect(reveal).toHaveBeenCalledExactlyOnceWith(sql.indexOf(".P") + 1);
  } finally {
    app.unmount();
  }
});

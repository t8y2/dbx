import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, test, vi } from "vitest";
import { planSourcePatches } from "../../scripts/kylin/patch-web-source.mjs";

const app = "apps/desktop/src/App.vue";
const http = "apps/desktop/src/lib/backend/http.ts";
const read = (file: string) => readFileSync(file, "utf8");

function saveFunction(source: string) {
  const file = ts.createSourceFile(http, source, ts.ScriptTarget.Latest);
  const fn = file.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === "saveExternalSqlFile");
  if (!fn?.body) throw new Error("Missing saveExternalSqlFile");
  return { fn, file };
}

test("Kylin patches apply to the current desktop sources and can be reapplied safely", () => {
  const patched = planSourcePatches(read);
  expect(planSourcePatches((file: string) => patched.get(file) ?? read(file)).size).toBe(0);
  expect(patched.get(app)).toMatch(/v-if="isDesktop \|\| isEmbeddedShell \|\| saveSqlObjectSourcePayload"[^>]*data-test="save-sql-dialog-save-local"/);
  expect(patched.get(app)).toContain('v-if="isDesktop && !saveSqlObjectSourcePayload && defaultSqlSaveDirectory"');
});

test("Kylin Save As passes name, text and encoding to the picker and preserves cancellation", async () => {
  const source = planSourcePatches(read).get(http);
  const { fn, file } = saveFunction(source);
  const program = ts.transpile(fn.getText(file).replace("export ", "")) + "\nsaveExternalSqlFile";
  const shellFiles = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ path: "/tmp/a.sql", version: {} });
  const save = runInNewContext(program, { shellFiles });
  await expect(save("a.sql", "select 1", "sql", "auto", "/desktop")).resolves.toBeNull();
  expect(shellFiles).toHaveBeenCalledWith("save", { name: "a.sql", content: "select 1", encoding: "auto" });
  await expect(save("a.sql", "select 2")).resolves.toEqual({ path: "/tmp/a.sql", version: {} });
  const browserSave = runInNewContext(program, { shellFiles: undefined });
  await expect(browserSave("a.sql", "")).rejects.toThrow("only available in the desktop app");
});

test("Kylin accepts trailing desktop options but rejects a broken bridge contract", () => {
  const source = read(http);
  const { fn, file } = saveFunction(source);
  const changeApi = (edited: string) => planSourcePatches((file: string) => (file === http ? edited : read(file)));
  const end = fn.parameters.end;
  const extended = changeApi(source.slice(0, end) + ",\n  _futureSetting?: string" + source.slice(end));
  expect(extended.get(http)).toContain("_futureSetting?: string");
  expect(extended.get(http)).toContain('return shellFiles("save",');
  const first = fn.parameters[0].name;
  expect(() => changeApi(source.slice(0, first.getStart(file)) + "_renamed" + source.slice(first.end))).toThrow(/shell-save-as.*fail-closed/);
  expect(() => planSourcePatches((file: string) => (file === app ? read(file).replace("isDesktop || saveSqlObjectSourcePayload", "otherCondition") : read(file)))).toThrow(/shell-save-dialog/);
});

test("Kylin forwards file and directory copies and cuts only to the embedded file bridge", async () => {
  const source = planSourcePatches(read).get(http);
  const file = ts.createSourceFile(http, source, ts.ScriptTarget.Latest);
  const fn = file.statements.filter(ts.isFunctionDeclaration).find((fn) => fn.name?.text === "transferSqlEntryInFolder");
  if (!fn?.body) throw new Error("Missing transferSqlEntryInFolder");
  const program = ts.transpile(fn.getText(file).replace("export ", "")) + "\ntransferSqlEntryInFolder";
  const shellFiles = vi.fn().mockResolvedValue("/b/new/query");
  const transfer = runInNewContext(program, { shellFiles });
  for (const isDirectory of [true, false]) {
    for (const cut of [true, false]) {
      await expect(transfer("/a", "/a/query", "/b", "/b/new", isDirectory, cut)).resolves.toBe("/b/new/query");
      expect(shellFiles).toHaveBeenLastCalledWith("transfer", { root: "/a", path: "/a/query", targetRoot: "/b", to: "/b/new", isDirectory, cut });
    }
  }
  const browser = runInNewContext(program, { shellFiles: undefined });
  await expect(browser("/a", "/a/query", "/b", "/b/new", true, false)).rejects.toThrow("only available in the desktop app");
});

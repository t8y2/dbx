// @vitest-environment happy-dom
import { expect, it, onTestFinished } from "vitest";
import { createApp, h, nextTick } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import type { SqlExportOptions } from "@/lib/export/sqlInsertMode";
import SqlInsertModeDialog from "../SqlInsertModeDialog.vue";

function show(target?: { tableName: string; schema?: string }, targetSchema?: { name: string; included: boolean }) {
  const confirmed: SqlExportOptions[] = [];
  const app = createApp({ render: () => h(SqlInsertModeDialog, { open: true, insertTarget: target, targetSchema, onConfirm: (options: SqlExportOptions) => confirmed.push(options) }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  return confirmed;
}

async function enter(field: "table" | "schema", name: string) {
  const input = document.querySelector<HTMLInputElement>(`[data-insert-${field}]`)!;
  input.value = name;
  input.dispatchEvent(new Event("input"));
  await nextTick();
}

it("does not send an override when the user keeps the original names", async () => {
  const confirmed = show({ tableName: "Sales Orders", schema: "archive" });
  await nextTick();
  document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
  expect(confirmed).toHaveLength(1);
  expect(confirmed[0]?.insertTarget).toBeUndefined();
});

it("rejects empty or qualified table input and allows an explicitly unqualified output", async () => {
  const confirmed = show({ tableName: "items", schema: "public" });
  await nextTick();
  const submit = document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!;
  for (const invalid of [" ", "other.items", "x; y", "items--", '"items"']) {
    await enter("table", invalid);
    expect(submit.disabled).toBe(true);
  }
  await enter("table", "订单_2026");
  await enter("schema", "db.other");
  expect(submit.disabled).toBe(true);
  await enter("schema", "");
  submit.click();
  expect(confirmed[0]?.insertTarget).toEqual({ schema: undefined, tableName: "订单_2026" });
});

it.each([
  ["schema", "", undefined, "Sales Orders"],
  ["schema", "new_schema", "new_schema", "Sales Orders"],
  ["table", "new_table", "My DB", "new_table"],
] as const)("only validates the edited %s field when setting it to %s", async (field, value, schema, tableName) => {
  const confirmed = show({ tableName: "Sales Orders", schema: "My DB" });
  await nextTick();
  await enter(field, value);
  document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
  expect(confirmed[0]?.insertTarget).toEqual({ tableName, schema });
});

it.each(["Audit Team", "  "])("restores a Kingbase source schema %j verbatim when changing only the target table", async (schema) => {
  const confirmed = show({ tableName: "users" }, { name: schema, included: false });
  await nextTick();
  const checkbox = document.querySelector<HTMLInputElement>("[data-sql-include-schema]")!;
  const input = document.querySelector<HTMLInputElement>("[data-insert-schema]")!;
  expect(checkbox.checked).toBe(false);
  expect(input.value).toBe("");
  checkbox.click();
  await nextTick();
  expect(input.value).toBe(schema);
  expect(checkbox.checked).toBe(true);
  await enter("table", "copied_users");
  document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
  expect(confirmed[0]).toMatchObject({ includeSchema: true, insertTarget: { schema, tableName: "copied_users" } });
});

it("keeps the Kingbase schema checkbox and a manually edited INSERT target in sync", async () => {
  const confirmed = show({ tableName: "users", schema: "Audit" }, { name: "Audit", included: true });
  await nextTick();
  const checkbox = document.querySelector<HTMLInputElement>("[data-sql-include-schema]")!;
  expect(checkbox.checked).toBe(true);
  checkbox.click();
  await nextTick();
  expect(document.querySelector<HTMLInputElement>("[data-insert-schema]")!.value).toBe("");
  await enter("schema", "archive");
  expect(checkbox.checked).toBe(true);
  document.querySelector<HTMLButtonElement>("[data-sql-insert-mode-confirm]")!.click();
  expect(confirmed[0]).toMatchObject({ includeSchema: true, insertTarget: { schema: "archive", tableName: "users" } });
});

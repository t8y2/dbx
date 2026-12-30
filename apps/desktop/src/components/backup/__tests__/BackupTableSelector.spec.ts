// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import type { DatabaseBackupTableTarget } from "@/lib/backup/scheduledDatabaseBackup";
import BackupTableSelector from "../BackupTableSelector.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/backend/api", () => ({
  listSchemas: async () => ["public", "sys_catalog"],
  listTables: async () => [{ name: 'A."B', table_type: "TABLE" }],
}));

it.each([
  { databaseType: "dameng", schema: "Sales", label: '"Sales"."A.""B"' },
  { databaseType: "kingbase", schema: "public", label: '"Sales"."public"."A.""B"' },
] as const)("selects the exact $databaseType table identity and distinguishes embedded quotes and dots", async ({ databaseType, schema, label }) => {
  const host = document.createElement("div");
  const selected = ref<DatabaseBackupTableTarget[]>([]);
  const onStateChange = vi.fn();
  const app = createApp(() =>
    h(BackupTableSelector, {
      connectionId: "source",
      databaseType,
      databases: ["Sales"],
      modelValue: selected.value,
      "onUpdate:modelValue": (value: DatabaseBackupTableTarget[]) => (selected.value = value),
      onStateChange,
    }),
  );
  app.mount(host);
  try {
    await vi.waitFor(() => expect(host.querySelectorAll("[data-table-name]")).toHaveLength(1));
    const row = host.querySelector<HTMLButtonElement>("[data-table-name]")!;
    expect(row.textContent).toBe(label);
    row.click();
    await nextTick();
    expect(selected.value).toEqual([{ database: "Sales", schema, table: 'A."B' }]);
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ ready: true }));
  } finally {
    app.unmount();
  }
});

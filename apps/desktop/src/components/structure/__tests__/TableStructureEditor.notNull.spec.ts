// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { copyToClipboard } from "@/lib/common/clipboard";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, TableStructureEditorDraft } from "@/types/database";
import TableStructureEditor from "../TableStructureEditor.vue";

vi.mock("@/lib/sql/sqlHighlighter", async (original) => ({
  ...(await original<typeof import("@/lib/sql/sqlHighlighter")>()),
  createShikiSqlHighlighter: async () => (text: string) => text,
}));
vi.mock("@/lib/common/clipboard", async (original) => ({
  ...(await original<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn(async () => {}),
}));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listDataTypes: vi.fn(async () => []),
  buildCreateTableSql: vi.fn(async () => ({ statements: [], warnings: [] })),
}));

it("shows NOT NULL, copies its displayed values, and keeps SQL nullability in sync", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const draft: TableStructureEditorDraft = {
    activeTab: "columns",
    initialized: true,
    newTableName: "items",
    tableComment: "",
    originalTableComment: "",
    columns: ["id", "note"].map((name, index) => ({
      name,
      id: name,
      dataType: "INTEGER",
      isNullable: index === 1,
      isPrimaryKey: false,
      defaultValue: "",
      comment: "",
      extra: {},
      markedForDrop: false,
    })),
    indexes: [],
    foreignKeys: [],
    triggers: [],
  };
  const app = createApp({ render: () => h(TooltipProvider, null, () => h(TableStructureEditor, { connectionId: "conn", database: "main", tableName: "", draft })) });
  const pinia = createPinia();
  app.use(pinia).use(i18n);
  useConnectionStore(pinia).connections = [{ id: "conn", name: "Local", db_type: "sqlite", database: "main" } as ConnectionConfig];
  vi.spyOn(useConnectionStore(pinia), "ensureConnected").mockResolvedValue(undefined);
  const { t } = i18n.global;
  const boxes = (key: string) => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter((input) => input.getAttribute("aria-label") === t(key));
  try {
    app.mount(host);
    await vi.waitFor(() => expect(boxes("structureEditor.primaryKey")).toHaveLength(2));
    const header = [...host.querySelectorAll("th")].find((node) => node.textContent?.trim() === t("structureEditor.notNull"));
    expect(header).toBeDefined();
    const box = (key: string, name: string) => boxes(key).find((n) => n.closest("tr")?.dataset.columnId === name)!;
    const id = box("structureEditor.notNull", "id");
    const note = box("structureEditor.notNull", "note");
    expect([id.checked, note.checked]).toEqual([true, false]);
    header!.click();
    await nextTick();
    header!.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    expect(copyToClipboard).toHaveBeenCalledWith([t("structureEditor.notNull"), t("structureEditor.yes"), t("structureEditor.no")].join("\n"));
    id.click();
    note.click();
    await nextTick();
    expect([id.checked, note.checked]).toEqual([false, true]);
    await vi.waitFor(() => expect(vi.mocked(api.buildCreateTableSql).mock.lastCall?.[0].columns.map((col) => col.isNullable)).toEqual([true, false]));
    box("structureEditor.primaryKey", "id").click();
    await nextTick();
    expect(id.checked).toBe(true);
    expect(id.disabled).toBe(true);
  } finally {
    app.unmount();
    host.remove();
  }
});

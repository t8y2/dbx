// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiagramTable } from "@/lib/diagram/erDiagram";

const mocks = vi.hoisted(() => ({
  buildDropTableSql: vi.fn(async (options: { schema?: string; tableName: string; cascade?: boolean }) => {
    const qualifiedName = options.schema ? `"${options.schema}"."${options.tableName}"` : `"${options.tableName}"`;
    return `DROP TABLE ${qualifiedName}${options.cascade ? " CASCADE" : ""};`;
  }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = defineComponent({
    setup(_props, { slots }) {
      return () => h("div", slots.default?.());
    },
  });
  return {
    Dialog: passthrough,
    DialogContent: passthrough,
    DialogFooter: passthrough,
    DialogHeader: passthrough,
    DialogTitle: passthrough,
  };
});

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      setup(_props, { attrs, slots }) {
        return () => h("button", attrs, slots.default?.());
      },
    }),
  };
});

vi.mock("@/lib/backend/api", () => ({
  buildCreateTableSql: vi.fn(),
  buildTableStructureChangeSql: vi.fn(),
  executeBatch: vi.fn(),
}));

vi.mock("@/lib/database/dbAdminSql", () => ({
  buildDropTableSql: mocks.buildDropTableSql,
  supportsDropTableCascade: vi.fn(() => true),
}));

import DiagramSyncDialog from "../DiagramSyncDialog.vue";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  mocks.buildDropTableSql.mockClear();
});

async function flushAsyncUpdates() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe("DiagramSyncDialog", () => {
  it("previews live table deletion without silently enabling CASCADE", async () => {
    const liveTable: DiagramTable = {
      name: "orders",
      columns: [],
      foreignKeys: [],
      origin: "live",
      pendingDrop: true,
    };
    const open = ref(false);
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(
      defineComponent({
        setup() {
          return () =>
            h(DiagramSyncDialog, {
              open: open.value,
              tables: [liveTable],
              connectionId: "connection-1",
              database: "app",
              schema: "public",
              databaseType: "postgres",
              "onUpdate:open": (value: boolean) => (open.value = value),
            });
        },
      }),
    );
    app.mount(host);
    mountedApps.push({ app, host });

    open.value = true;
    await flushAsyncUpdates();

    expect(mocks.buildDropTableSql).toHaveBeenCalledWith({
      databaseType: "postgres",
      schema: "public",
      tableName: "orders",
      cascade: false,
    });
    expect(host.textContent).toContain('DROP TABLE "public"."orders";');
    expect(host.textContent).not.toContain("CASCADE");
  });

  it("forwards identifierQuote to create, alter, and drop table SQL builders for Kingbase MySQL mode", async () => {
    const api = await import("@/lib/backend/api");
    vi.mocked(api.buildCreateTableSql).mockResolvedValue({
      statements: ["CREATE TABLE `public`.`tbNew` (`id` bigint);"],
      warnings: [],
    });
    vi.mocked(api.buildTableStructureChangeSql).mockResolvedValue({
      statements: ["ALTER TABLE `public`.`tbExisting` ADD `note` varchar(50);"],
      warnings: [],
    });

    const draftTable: DiagramTable = {
      name: "tbNew",
      columns: [{ name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true }],
      foreignKeys: [],
      origin: "draft",
    };
    const liveAlterTable: DiagramTable = {
      name: "tbExisting",
      columns: [
        { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true },
        { name: "note", data_type: "varchar(50)", is_nullable: true, is_primary_key: false },
      ],
      foreignKeys: [],
      origin: "live",
      pendingColumnNames: ["note"],
    };
    const liveDropTable: DiagramTable = {
      name: "tbOld",
      columns: [],
      foreignKeys: [],
      origin: "live",
      pendingDrop: true,
    };

    const open = ref(false);
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(
      defineComponent({
        setup() {
          return () =>
            h(DiagramSyncDialog, {
              open: open.value,
              tables: [draftTable, liveAlterTable, liveDropTable],
              connectionId: "kb-mysql-1",
              database: "mysql_app",
              schema: "public",
              databaseType: "kingbase",
              identifierQuote: "`",
              "onUpdate:open": (value: boolean) => (open.value = value),
            });
        },
      }),
    );
    app.mount(host);
    mountedApps.push({ app, host });

    open.value = true;
    await flushAsyncUpdates();

    expect(api.buildCreateTableSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "kingbase", tableName: "tbNew", identifierQuote: "`" }));
    expect(api.buildTableStructureChangeSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "kingbase", tableName: "tbExisting", identifierQuote: "`" }));
    expect(mocks.buildDropTableSql).toHaveBeenCalledWith(expect.objectContaining({ databaseType: "kingbase", tableName: "tbOld", identifierQuote: "`" }));
  });
});

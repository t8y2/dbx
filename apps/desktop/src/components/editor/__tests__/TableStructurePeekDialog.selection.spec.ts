// @vitest-environment happy-dom

/**
 * The structure peek panel is a read-only table. Pointerdown must keep its
 * default action so the browser can select cell text (column name, default
 * value, comment) and copy it; inserting moved to ⌘/Ctrl+double-click so both
 * gestures coexist on the same cell.
 */

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it } from "vitest";
import TableStructurePeekDialog, { type TableStructurePeekInsertKind } from "../TableStructurePeekDialog.vue";
import type { ColumnInfo } from "@/types/database";

const columns: ColumnInfo[] = [
  {
    name: "user_name",
    data_type: "varchar",
    is_nullable: false,
    is_primary_key: true,
    column_default: "''",
    comment: "登录名",
    character_maximum_length: 32,
  },
];

const messages = {
  en: {
    editor: {
      structurePeek: {
        title: "Structure: {name}",
        hint: "Double-click selects the text so it can be copied; ⌘/Ctrl+double-click inserts it into the editor",
        doubleClickInsert: "⌘/Ctrl + double-click to insert",
        drag: "Drag to move",
        empty: "No columns",
        pinPreview: "Pin",
        minimizePreview: "Minimize",
        restorePreview: "Restore",
        searchColumns: "Search columns",
      },
    },
    structureEditor: {
      defaultValue: "Default",
      comment: "Comment",
      searchColumns: "Search columns",
    },
    grid: {
      columnName: "Name",
      columnType: "Type",
      tableInfoNullable: "Nullable",
      tableInfoNoResults: "No results",
    },
    common: { close: "Close" },
  },
};

const mountedApps: App[] = [];

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
});

async function mountPeek(options: { insertEnabled?: boolean } = {}) {
  const inserted: Array<[string, TableStructurePeekInsertKind]> = [];
  const host = defineComponent({
    setup: () => () =>
      h(TableStructurePeekDialog, {
        tableName: "users",
        columns,
        loading: false,
        databaseType: "mysql",
        insertEnabled: options.insertEnabled,
        onInsertValue: (value: string, kind: TableStructurePeekInsertKind) => inserted.push([value, kind]),
      }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(host);
  app.use(createI18n({ legacy: false, locale: "en", messages }));
  mountedApps.push(app);
  app.mount(container);
  await nextTick();
  await nextTick();

  const panel = document.querySelector("[data-structure-peek-panel]");
  if (!(panel instanceof HTMLElement)) throw new Error("structure peek panel was not rendered");
  return { panel, inserted };
}

function cell(panel: HTMLElement, field: "name" | "defaultValue" | "comment"): HTMLElement {
  const element = panel.querySelector(`[data-structure-peek-cell="${field}"]`);
  if (!(element instanceof HTMLElement)) throw new Error(`cell ${field} was not rendered`);
  return element;
}

function dispatch(target: HTMLElement, type: "pointerdown" | "dblclick", init: MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe("structure peek text selection", () => {
  it("leaves pointerdown default open so cell text can be selected", async () => {
    const { panel } = await mountPeek({ insertEnabled: true });

    for (const field of ["name", "defaultValue", "comment"] as const) {
      const event = dispatch(cell(panel, field), "pointerdown", { button: 0 });
      expect(event.defaultPrevented, `${field} pointerdown must not be cancelled`).toBe(false);
    }
  });

  it("selects instead of inserting on a plain double-click", async () => {
    const { panel, inserted } = await mountPeek({ insertEnabled: true });

    for (const field of ["name", "defaultValue", "comment"] as const) {
      dispatch(cell(panel, field), "dblclick");
    }

    expect(inserted).toEqual([]);
  });

  it("inserts on ⌘/Ctrl+double-click", async () => {
    const { panel, inserted } = await mountPeek({ insertEnabled: true });

    dispatch(cell(panel, "name"), "dblclick", { ctrlKey: true });
    dispatch(cell(panel, "comment"), "dblclick", { metaKey: true });
    dispatch(cell(panel, "defaultValue"), "dblclick", { ctrlKey: true });

    expect(inserted).toEqual([
      ["user_name", "identifier"],
      ["登录名", "raw"],
      ["''", "raw"],
    ]);
  });

  it("never inserts from a read-only peek panel", async () => {
    const { panel, inserted } = await mountPeek({ insertEnabled: false });

    dispatch(cell(panel, "name"), "dblclick", { ctrlKey: true });
    dispatch(cell(panel, "comment"), "dblclick", { metaKey: true });

    expect(inserted).toEqual([]);
  });
});

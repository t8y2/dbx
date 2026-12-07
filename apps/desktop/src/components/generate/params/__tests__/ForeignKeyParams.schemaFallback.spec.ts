// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, type App } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { GeneratorParams } from "@/lib/dataGrid/dataGenerate";
import ForeignKeyParams from "@/components/generate/params/ForeignKeyParams.vue";

// MySQL exposes no schema list: the database is the schema. listTables and
// getColumns still filter on that schema, so an empty listSchemas() must not
// make the panel fall back to SQLite's "main" (#13879).
vi.mock("@/lib/backend/api", () => ({
  listSchemas: vi.fn(async (): Promise<string[]> => []),
  listTables: vi.fn(async (_connectionId: string, _database: string, schema?: string) => (schema === "ecommerce" ? [{ name: "orders" }] : [])),
  getColumns: vi.fn(async (_connectionId: string, _database: string, schema?: string, table?: string) => (schema === "ecommerce" && table === "orders" ? [{ name: "id" }, { name: "total" }] : [])),
}));

import * as api from "@/lib/backend/api";

let app: App | null = null;
let host: HTMLElement | null = null;

function mountPanel(params: GeneratorParams) {
  params = reactive(params);
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () => h(ForeignKeyParams, { params, config: { columnName: "order_id", dataType: "int", rowCount: 10 }, connectionId: "c1", database: "ecommerce" }),
  });
  app.use(i18n);
  app.mount(host);
  return params;
}

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function openOptions(index: number): Promise<HTMLElement[]> {
  const trigger = host!.querySelectorAll<HTMLElement>('[role="combobox"]')[index];
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await flush();
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
}

async function chooseOption(option: HTMLElement) {
  option.focus();
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flush();
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
  host = null;
  vi.clearAllMocks();
});

describe("foreign key generator schema defaults (#13879)", () => {
  it("defaults the schema to the current database when the server lists none", async () => {
    const params = mountPanel({});
    await flush();
    expect(params.fkSchema).toBe("ecommerce");
    expect((await openOptions(0)).map((option) => option.textContent?.trim())).toEqual(["ecommerce"]);
  });

  it("populates the referenced columns once a parent table is chosen", async () => {
    const params = mountPanel({ fkSchema: "ecommerce" });
    await flush();
    const tableOptions = await openOptions(1);
    expect(tableOptions.map((option) => option.textContent?.trim())).toEqual(["orders"]);
    await chooseOption(tableOptions[0]);

    expect(params.fkTable).toBe("orders");
    expect(api.getColumns).toHaveBeenCalledWith("c1", "ecommerce", "ecommerce", "orders");
    const columnOptions = await openOptions(2);
    expect(columnOptions.map((option) => option.textContent?.trim())).toEqual(["id", "total"]);
    await chooseOption(columnOptions[0]);
    expect(params.fkField).toBe("id");
  });

  it.each([0, 1])("preserves the referenced table and column when reselecting option %i", async (index) => {
    const params = mountPanel({ fkSchema: "ecommerce", fkTable: "orders", fkField: "id" });
    await flush();
    vi.clearAllMocks();

    const options = await openOptions(index);
    await chooseOption(options[0]);

    expect(params.fkTable).toBe("orders");
    expect(params.fkField).toBe("id");
    expect(api.listTables).not.toHaveBeenCalled();
    expect(api.getColumns).not.toHaveBeenCalled();
  });
});

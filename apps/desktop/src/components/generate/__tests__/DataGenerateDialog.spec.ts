// @vitest-environment happy-dom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DataGenerateDialog from "../DataGenerateDialog.vue";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, args?: { count: number }) => (args ? `${key}:${args.count}` : key) }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ getConfig: () => ({ name: "Oracle", db_type: "oracle" }), ensureConnected: async () => {} }),
}));
vi.mock("@/lib/backend/api", () => ({
  listSchemas: async () => ["CSDATA"],
  listTables: async () => [{ name: "V_TT" }, { name: "ZJ_SYNC_CONFIG" }],
  getColumns: async () => [
    { name: "QTY", data_type: "NUMBER(1)" },
    { name: "NOTE", data_type: "VARCHAR2(8 BYTE)" },
  ],
  listIndexes: async () => [],
}));
vi.mock("@/composables/useDataGenerateSession", () => ({ getDataGenerateSession: () => undefined }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({}));
vi.mock("../params/GeneratorParamsPanel.vue", () => ({ default: { render: () => null } }));

function inputs(type: string) {
  return [...document.querySelectorAll<HTMLInputElement>(`input[type="${type}"]`)];
}

function clickButton(key: string) {
  const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === `dataGenerate.${key}`);
  expect(button?.disabled).toBe(false);
  button!.click();
}

describe("data generation table selection (#16989)", () => {
  let app: App;
  beforeEach(async () => {
    app = createApp(DataGenerateDialog, { open: true, prefillConnectionId: "oracle", prefillDatabase: "orcl", prefillSchema: "CSDATA", prefillTable: "V_TT" });
    app.mount(document.createElement("div"));
    await vi.waitFor(() => expect(inputs("checkbox")).toHaveLength(2));
  });

  afterEach(() => app.unmount());

  it("shows each checked table with its own editable row count and keeps the remaining table on deselection", async () => {
    const first = inputs("number")[0];
    first.value = "12";
    first.dispatchEvent(new Event("input"));
    await nextTick();
    inputs("checkbox")[1].click();
    await vi.waitFor(() => expect(inputs("number").map((el) => el.value)).toEqual(["12", "1000"]));
    expect(inputs("number")[0].closest("label")?.textContent).toContain("V_TT");
    expect(inputs("number")[1].closest("label")?.textContent).toContain("ZJ_SYNC_CONFIG");
    inputs("checkbox")[1].click();
    await nextTick();
    expect(inputs("number").map((el) => el.value)).toEqual(["12"]);
    clickButton("nextStep");
    await vi.waitFor(() => expect(document.body.textContent).toContain("dataGenerate.previewRowCount:12"));
  });

  it("includes newly selected tables in preview even after the generation order was configured", async () => {
    clickButton("generateOrder");
    await vi.waitFor(() => clickButton("ok"));
    await nextTick();
    inputs("checkbox")[1].click();
    await vi.waitFor(() => expect(inputs("number")).toHaveLength(2));
    clickButton("nextStep");
    await vi.waitFor(() => expect(document.querySelector('[role="combobox"][aria-label="dataGenerate.target"]')).not.toBeNull());
  });

  it("configures a table selected through one column without adding its unchecked columns", async () => {
    inputs("checkbox")[0].click();
    inputs("checkbox")[1].parentElement!.querySelector("button")!.click();
    await vi.waitFor(() => expect(inputs("checkbox")).toHaveLength(4));
    inputs("checkbox")[2].click();
    await vi.waitFor(() => expect(inputs("number")).toHaveLength(1));
    expect(inputs("checkbox")[1].indeterminate).toBe(true);
    clickButton("nextStep");
    await vi.waitFor(() => expect(document.querySelector("thead")?.textContent).toContain("QTY"));
    expect(document.querySelector("thead")?.textContent).not.toContain("NOTE");
  });
});

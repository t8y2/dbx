// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as provider from "@/lib/app/documentStoreProvider";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import DocumentBrowser from "../DocumentBrowser.vue";

vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: { inheritAttrs: false, methods: { visibleSourceIndexes: () => undefined }, template: "<div />" },
}));

const wideChildCount = 600_000;
const host = document.createElement("div");
let app: ReturnType<typeof createApp>;

afterEach(() => {
  app?.unmount();
  host.remove();
  vi.restoreAllMocks();
});

async function mountBrowser() {
  const pinia = createPinia();
  const settings = useSettingsStore(pinia).editorSettings;
  settings.mongoViewMode = "table";
  settings.tableOpenPageSize = 1000;
  vi.spyOn(useConnectionStore(pinia), "ensureConnected").mockResolvedValue(undefined);
  document.body.appendChild(host);
  app = createApp(DocumentBrowser, { connectionId: "test", database: "test", collection: "people", databaseType: "mongodb" });
  app.use(pinia).use(i18n);
  const browser = app.mount(host);
  await vi.waitFor(() => expect(api.documentFindDocuments).toHaveBeenCalled());
  await nextTick();
  return browser;
}

function mountWideBrowser() {
  const documents = [{ profile: { address: { city: "Paris" }, name: "Ada" }, wide: { item: 1 }, status: true }];
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents, total: 1 });
  const tree = provider.documentFieldPathTreeFromDocuments(documents);
  const wide = tree.find((node) => node.path === "wide")!;
  wide.children = Array(wideChildCount).fill(wide.children[0]);
  vi.spyOn(provider, "documentFieldPathTreeFromDocumentsAndFieldNames").mockReturnValue(tree);
  return mountBrowser();
}

function field(label: string) {
  return document.querySelector<HTMLButtonElement>(`button:has(span[title="${label}"])`);
}

async function openFieldPicker() {
  host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.filter")}"]`)!.click();
  await vi.waitFor(() => expect(field("_id")).not.toBeNull());
  const trigger = field("_id")!;
  trigger.click();
  await vi.waitFor(() => expect(document.querySelector('input[id^="document-filter-field-search-"]')).not.toBeNull());
  return trigger;
}

it("renders the field picker with a wide collapsed subtree and selects a nested field", async () => {
  await mountWideBrowser();
  const trigger = await openFieldPicker();
  await vi.waitFor(() => expect(field("profile")).not.toBeNull());
  expect(field("profile > address")).toBeNull();
  const toggle = async (label: string) => {
    (field(label)!.previousElementSibling as HTMLButtonElement).click();
    await nextTick();
  };
  await toggle("profile");
  await toggle("profile > address");
  expect(field("profile > address > city")).not.toBeNull();
  await toggle("profile");
  expect(field("profile > address > city")).toBeNull();
  await toggle("profile");
  field("profile > address > city")!.click();
  await nextTick();
  expect(trigger.textContent).toContain("profile > address > city");
});

it("updates an open field search and selects a new path when the next MongoDB chunk arrives", async () => {
  // 1. 每条文档贡献不同的字段路径，第二片返回前保持筛选器打开。
  const documents = Array.from({ length: 230 }, (_, row) => ({
    _id: String(row),
    data: Object.fromEntries(Array.from({ length: 600 }, (_, column) => [`field_${row}_${column}`, column])),
  }));
  let releaseSecondChunk!: (result: api.DocumentQueryResult) => void;
  const secondChunk = new Promise<api.DocumentQueryResult>((resolve) => {
    releaseSecondChunk = resolve;
  });
  const find = vi
    .spyOn(api, "documentFindDocuments")
    .mockResolvedValueOnce({ documents: documents.slice(0, 200), total: documents.length })
    .mockReturnValueOnce(secondChunk);
  await mountBrowser();
  await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  expect(find.mock.calls.map(([, , , skip, limit]) => [skip, limit])).toEqual([
    [0, 200],
    [200, 200],
  ]);
  const trigger = await openFieldPicker();
  expect(field("data")).not.toBeNull();

  // 2. 搜索第二片独有的字段，追加后无需重新输入即可选中。
  const search = document.querySelector<HTMLInputElement>('input[id^="document-filter-field-search-"]')!;
  const target = "data > field_229_599";
  search.value = "field_229_599";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(field("data")).toBeNull();
  expect(field(target)).toBeNull();
  releaseSecondChunk({ documents: documents.slice(200), total: documents.length });
  await vi.waitFor(() => expect(field(target)).not.toBeNull(), { timeout: 5000 });
  field(target)!.click();
  await nextTick();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain(target);
  expect(find).toHaveBeenCalledTimes(2);
});

it("expands a wide subtree without mounting its rows", async () => {
  const browser = await mountWideBrowser();
  const { setupState } = browser.$ as unknown as {
    setupState: {
      toggleDocumentFilterFieldExpanded: (path: string) => void;
      documentFilterFieldRows: (provider.DocumentFieldPathNode & { depth: number })[];
    };
  };
  const collapsedCount = setupState.documentFilterFieldRows.length;
  setupState.toggleDocumentFilterFieldExpanded("wide");
  const rows = setupState.documentFilterFieldRows;
  expect(rows).toHaveLength(collapsedCount + wideChildCount);
  expect(rows.at(-2)).toMatchObject({ path: "wide.item", depth: 1 });
  expect(rows.at(-1)).toMatchObject({ path: "status", depth: 0 });
});

it("applies the MongoDB projection bar to document loads and disables editing", async () => {
  const documents = [{ _id: "1", name: "Ada", profile: { city: "Paris" } }];
  const find = vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents, total: 1 });
  const browser = await mountBrowser();
  find.mockClear();

  const projection = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.global.t("mongo.projection")}"]`);
  expect(projection).not.toBeNull();
  projection!.value = "{ name: 1, _id: 0 }";
  projection!.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  projection!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  await vi.waitFor(() => expect(find).toHaveBeenCalled());
  expect(find.mock.calls[0]?.[6]).toBe('{"name":1,"_id":0}');
  const { setupState } = browser.$ as unknown as { setupState: { documentStoreEditable: boolean; documentStoreEditDisabledReason?: string } };
  expect(setupState.documentStoreEditable).toBe(false);
  expect(setupState.documentStoreEditDisabledReason).toBe(i18n.global.t("mongo.projectionReadOnly"));

  // Clearing the textarea without pressing Enter must not re-enable editing
  // against the projected rows still on screen.
  projection!.value = "";
  projection!.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(setupState.documentStoreEditable).toBe(false);
});

it("renders the MongoDB JSON view as a searchable tree instead of a truncated text block", async () => {
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents: [{ _id: "1", name: "Ada", profile: { city: "Paris" } }], total: 1 });
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { openPageJson: () => void } };
  setupState.openPageJson();
  await nextTick();
  expect(host.querySelector("[data-mongo-page-json] [data-json-tree-viewer]")).not.toBeNull();
  const search = host.querySelector<HTMLInputElement>(`input[aria-label="${i18n.global.t("grid.jsonTreeSearch")}"]`);
  expect(search).not.toBeNull();
  search!.value = "Paris";
  search!.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(host.querySelector("[data-json-tree-search-status]")?.textContent).toContain("1/1");
});

it("does not throw while the projection bar holds incomplete JSON", async () => {
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents: [{ _id: "1", name: "Ada" }], total: 1 });
  const errors: unknown[] = [];
  const pinia = createPinia();
  const settings = useSettingsStore(pinia).editorSettings;
  settings.mongoViewMode = "table";
  vi.spyOn(useConnectionStore(pinia), "ensureConnected").mockResolvedValue(undefined);
  document.body.appendChild(host);
  app = createApp(DocumentBrowser, { connectionId: "test", database: "test", collection: "people", databaseType: "mongodb" });
  app.config.errorHandler = (error) => errors.push(error);
  app.use(pinia).use(i18n);
  app.mount(host);
  await vi.waitFor(() => expect(api.documentFindDocuments).toHaveBeenCalled());
  await nextTick();
  const projection = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${i18n.global.t("mongo.projection")}"]`)!;
  for (const partial of ["{", '{"name":']) {
    projection.value = partial;
    projection.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  }
  expect(errors).toEqual([]);
});

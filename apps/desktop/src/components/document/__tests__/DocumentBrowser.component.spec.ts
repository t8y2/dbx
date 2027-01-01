// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import * as provider from "@/lib/app/documentStoreProvider";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { DataGridJsonDocumentEditor } from "@/lib/dataGrid/insertJsonDocument";
import { mongoDocumentGridClipboardText, mongoDocumentGridDisplayText, mongoDocumentGridEditorText, mongoDocumentGridExternalValue } from "@/lib/mongo/mongoDocumentValues";
import DocumentBrowser from "../DocumentBrowser.vue";

vi.mock("@/components/grid/DataGrid.vue", () => ({
  default: { inheritAttrs: false, template: '<div><slot name="search-bar" :local-filter-count="0" /></div>' },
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
  vi.spyOn(provider, "documentFieldPathTreeFromDocuments").mockReturnValue(tree);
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

it.each(["a", "b"])("invalidates the original JSON edit on import refresh, even if the new row has id %s", async (nextId) => {
  const find = vi
    .spyOn(api, "documentFindDocuments")
    .mockResolvedValueOnce({ documents: [{ _id: "a", value: "before" }], total: 1 })
    .mockResolvedValueOnce({ documents: [{ _id: nextId, value: "after" }], total: 1 });
  const update = vi.spyOn(api, "documentUpdateDocument");
  const insert = vi.spyOn(api, "documentInsertDocument");
  const remove = vi.spyOn(api, "documentDeleteDocument");
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { openMongoJsonDocument: DataGridJsonDocumentEditor; loading: boolean } };
  const session = setupState.openMongoJsonDocument(0)!;
  expect(session.initialText).toContain("before");
  useConnectionStore().mongoImportCompleted = { connectionId: "test", database: "test", collection: "people", at: Date.now() };
  await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(setupState.loading).toBe(false));
  await expect(session.submit('{"value":"edited"}')).rejects.toThrow(i18n.global.t("grid.jsonDocumentReopen"));
  await expect(session.submit('{"_id":"a","value":"edited"}')).rejects.toThrow();
  expect(update).not.toHaveBeenCalled();
  expect(insert).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("rejects in-place document identity changes before a grid edit writes", async () => {
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents: [{ _id: "a" }], total: 1 });
  const update = vi.spyOn(api, "documentUpdateDocument");
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { openMongoJsonDocument: DataGridJsonDocumentEditor; documents: { _id: string }[] } };
  const session = setupState.openMongoJsonDocument(0)!;
  setupState.documents[0]!._id = "b";
  await expect(session.submit('{"value":"edited"}')).rejects.toThrow(i18n.global.t("grid.jsonDocumentReopen"));
  expect(update).not.toHaveBeenCalled();
});

it("submits only the opened document and lets Add another continue across its own reload", async () => {
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents: [{ _id: "a" }], total: 1 });
  const update = vi.spyOn(api, "documentUpdateDocument").mockResolvedValue(1);
  const insert = vi.spyOn(api, "documentInsertDocument").mockResolvedValue("new");
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { openMongoJsonDocument: DataGridJsonDocumentEditor } };
  const editing = setupState.openMongoJsonDocument(0)!;
  await editing.submit('{"value":"changed"}');
  expect(update).toHaveBeenCalledOnce();
  expect(update.mock.calls[0]!.slice(0, 3)).toEqual(["test", "test", "people"]);
  const adding = setupState.openMongoJsonDocument()!;
  await adding.submit('{"value":1}');
  await adding.submit('{"value":2}');
  expect(insert).toHaveBeenCalledTimes(2);
});

it("distinguishes browser date literals from BSON strings using the matching typed document", async () => {
  const iso = "2026-09-24T02:00:00.000Z";
  const text = `ISODate("${iso}")`;
  const documents = [{ _id: "a", at: text, note: text }];
  const extended_documents = [{ _id: "a", at: { $date: { $numberLong: String(Date.parse(iso)) } }, note: text }];
  vi.spyOn(api, "documentFindDocuments").mockResolvedValue({ documents, extended_documents, total: 1 });
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { gridResult: { rows: string[][] } } };
  const [, at, note] = setupState.gridResult.rows[0]!;
  expect(mongoDocumentGridDisplayText(at)).toBe(iso);
  expect(mongoDocumentGridDisplayText(at, { kind: "datetime", unit: "auto", pattern: "YYYY-MM-DD HH:mm:ss", timezone: "Asia/Shanghai" })).toBe("2026-09-24 10:00:00");
  expect(mongoDocumentGridEditorText(at)).toBe(text);
  expect(mongoDocumentGridClipboardText(at)).toBe(text);
  expect(mongoDocumentGridExternalValue(at!)).toBe(text);
  expect(note).toBe(text);
  expect(mongoDocumentGridDisplayText(note)).toBeUndefined();
});

it("pairs appended grid rows with their own date metadata rather than the first chunk", async () => {
  const text = 'ISODate("2026-01-01T00:00:00.000Z")';
  const first = Array.from({ length: 200 }, (_, index) => ({ _id: String(index), at: text }));
  const last = { _id: "200", at: text };
  const find = vi
    .spyOn(api, "documentFindDocuments")
    .mockResolvedValueOnce({ documents: first, extended_documents: first, total: 201 })
    .mockResolvedValueOnce({ documents: [last], extended_documents: [{ ...last, at: { $date: { $numberLong: "1767225600000" } } }], total: 201 });
  const browser = await mountBrowser();
  const { setupState } = browser.$ as unknown as { setupState: { gridResult: { rows: string[][] } } };
  await vi.waitFor(() => expect(setupState.gridResult.rows).toHaveLength(201));
  expect(find.mock.calls[1]?.slice(3, 5)).toEqual([200, 200]);
  expect(setupState.gridResult.rows[0]?.[1]).toBe(text);
  expect(mongoDocumentGridDisplayText(setupState.gridResult.rows[200]?.[1])).toBe("2026-01-01T00:00:00.000Z");
});

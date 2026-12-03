// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryResult, QueryTab } from "@/types/database";

const backend = vi.hoisted(() => ({
  mongoUpdateDocument: vi.fn(),
  mongoListIndexSpecs: vi.fn(),
}));
const writeGuard = vi.hoisted(() => ({ allow: true, run: vi.fn() }));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  mongoUpdateDocument: backend.mongoUpdateDocument,
  mongoListIndexSpecs: backend.mongoListIndexSpecs,
}));
vi.mock("@/lib/database/productionExecutionGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/database/productionExecutionGuard")>()),
  executeWithProductionContextGuard: async (options: { execute: () => Promise<unknown> }) => {
    writeGuard.run(options);
    return writeGuard.allow ? options.execute() : undefined;
  },
}));
vi.mock("@/components/editor/QueryEditor.vue", () => ({ __esModule: true, default: { render: () => null } }));
vi.mock("@/composables/useToolbarOverflow", async () => {
  const { ref } = await import("vue");
  return { useToolbarOverflow: () => ({ tier: ref(0) }) };
});
vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabResultCache")>()),
  writeTabResultSnapshot: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/components/grid/DataGrid.vue", () => ({
  __esModule: true,
  // Render the toolbar slot so the result view switcher (and its Tree button) is reachable.
  default: {
    inheritAttrs: false,
    setup:
      (_props: unknown, { slots }: { slots: Record<string, ((arg: unknown) => unknown) | undefined> }) =>
      () =>
        h("div", { "data-test": "grid" }, slots["result-toolbar-leading"]?.({ compact: false }) as never),
  },
}));
import ContentArea from "../ContentArea.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";

const cleanups: Array<() => void> = [];
beforeEach(() => {
  backend.mongoUpdateDocument.mockReset().mockResolvedValue(undefined);
  backend.mongoListIndexSpecs.mockReset().mockResolvedValue([]);
  writeGuard.allow = true;
  writeGuard.run.mockReset();
});
afterEach(async () => {
  await vi.dynamicImportSettled();
  cleanups.splice(0).forEach((cleanup) => cleanup());
  document.body.replaceChildren();
  window.localStorage?.clear();
});

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

async function mountTree(sourceQualifier?: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connections = useConnectionStore();
  connections.connections = [{ id: "mongo", name: "Mongo", db_type: "mongodb" }];
  const id = { $oid: "65f0c0ffee0000000000aaaa" };
  const result: QueryResult = {
    columns: ["_id", "title"],
    rows: [['ObjectId("65f0c0ffee0000000000aaaa")', "Old"]],
    affected_rows: 0,
    execution_time_ms: 1,
    mongo_documents: [{ _id: 'ObjectId("65f0c0ffee0000000000aaaa")', title: "Old", note: 'ISODate("2026-01-01T00:00:00Z")' }],
    mongo_copy_documents: [{ _id: id, title: "Old", note: 'ISODate("2026-01-01T00:00:00Z")' }],
    sourceName: "posts",
    ...(sourceQualifier ? { sourceQualifier } : {}),
  };
  const tab = reactive<QueryTab>({
    id: "query",
    title: "Query",
    connectionId: "mongo",
    database: "demo",
    mode: "query",
    sql: 'db.getSiblingDB("other").posts.find({})',
    isExecuting: false,
    result,
    results: [result],
    mongoEditTarget: { collection: "posts", idColumn: "_id" },
  });
  useQueryStore().tabs.push(tab);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(ContentArea, {
        activeTab: tab,
        activeConnection: connections.getConfig(tab.connectionId),
        activeOutputView: "result",
        executableSql: "",
        formatSqlRequest: null,
        compressSqlRequest: null,
        selectedSql: "",
        cursorPos: 0,
        resultOnly: true,
        blockDangerousRedisCommands: false,
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => app.unmount());
  await flush();
  host.querySelector<HTMLButtonElement>("[data-mongo-result-tree]")!.click();
  await flush();
  return host;
}

async function editTitle(host: HTMLElement, text: string) {
  const row = [...host.querySelectorAll<HTMLElement>("[data-tree-row]")].find((candidate) => candidate.querySelector("span[title]")?.textContent?.trim() === "title");
  expect(row, "root rows").toBeDefined();
  row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 }));
  await flush();
  document.querySelector<HTMLButtonElement>('[data-tree-menu] [data-action="edit-value"]')!.click();
  await flush();
  const input = host.querySelector<HTMLInputElement>("[data-tree-edit-input]")!;
  input.value = text;
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await flush();
  return input;
}

async function expandFirstDocument(host: HTMLElement) {
  host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
  await flush();
}

describe("ContentArea Mongo Tree inline edit on a query result", () => {
  it("writes to the database the result was read from, not the tab database", async () => {
    const host = await mountTree("other");
    await expandFirstDocument(host);
    await editTitle(host, "New");
    expect(backend.mongoUpdateDocument).toHaveBeenCalledTimes(1);
    expect(backend.mongoUpdateDocument.mock.calls[0]!.slice(0, 3)).toEqual(["mongo", "other", "posts"]);
    expect(writeGuard.run.mock.calls[0]![0]).toMatchObject({ database: "other" });
  });

  it("goes through the write guard and writes nothing when the user declines", async () => {
    writeGuard.allow = false;
    const host = await mountTree("other");
    await expandFirstDocument(host);
    await editTitle(host, "New");
    expect(writeGuard.run).toHaveBeenCalledTimes(1);
    expect((writeGuard.run.mock.calls[0]![0] as { reviewText: string }).reviewText).toContain("updateOne");
    expect(backend.mongoUpdateDocument).not.toHaveBeenCalled();
    expect(host.querySelector("[data-tree-edit-input]")).not.toBeNull();
  });

  it("falls back to the tab database when the result has no source qualifier", async () => {
    const host = await mountTree();
    await expandFirstDocument(host);
    await editTitle(host, "New");
    expect(backend.mongoUpdateDocument.mock.calls[0]!.slice(0, 3)).toEqual(["mongo", "demo", "posts"]);
  });
});

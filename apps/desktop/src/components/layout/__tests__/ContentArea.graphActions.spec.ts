// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, onMounted, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, QueryResult, QueryTab } from "@/types/database";
import type { GraphEdge, GraphNode, GraphProperty, GraphResult } from "@/lib/graph/graphResult";

interface GraphActions {
  graph: GraphResult;
  saveProperty: (entity: GraphNode | GraphEdge, property: GraphProperty, value: string | boolean) => Promise<GraphProperty | undefined>;
  expandNode: (node: GraphNode) => Promise<GraphResult | undefined>;
  connectNodes?: (nodes: readonly GraphNode[]) => Promise<GraphEdge[] | undefined>;
}

const graphViews = vi.hoisted(() => [] as GraphActions[]);
vi.mock("@/components/editor/QueryEditor.vue", () => ({ default: { render: () => null } }));
// ContentArea also preloads the grid for graph results; keep its async imports within this test's lifetime.
vi.mock("@/components/grid/DataGrid.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/grid/DataGridColumnLayoutPopover.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/graph/GraphResultView.vue", () => ({
  __esModule: true,
  default: defineComponent({
    props: ["graph", "rows", "columns", "readOnly", "saveProperty", "expandNode", "connectNodes"],
    setup(props) {
      onMounted(() => graphViews.push(props as unknown as GraphActions));
      return () => h("div", { "data-test": "graph-view" });
    },
  }),
}));

import ContentArea from "../ContentArea.vue";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";

let databaseType: "nebula" | "neo4j" = "nebula";
function node(): GraphNode {
  return { id: "shared", vid: { type: databaseType === "nebula" ? "string" : "neo4j-element-id", value: "shared" }, labels: ["Person"], properties: [{ owner: databaseType === "nebula" ? "Person" : "", name: "age", type: "int", value: "20" }] };
}

function result(count = 1): QueryResult {
  return {
    columns: ["v"],
    rows: Array.from({ length: count }, () => ["original"]),
    affected_rows: 0,
    execution_time_ms: 0,
    graph_data: { nodes: [node()], edges: [], cells: Array.from({ length: count }, (_, row) => ({ row, column: 0, kind: "vertex", nodeIds: ["shared"], edgeIds: [] })) },
  };
}

function response(value: string): QueryResult {
  return { columns: ["dbx_value"], rows: [[value]], affected_rows: 0, execution_time_ms: 0 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const mounted: { app: App; host: HTMLDivElement }[] = [];
async function flush() {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

async function mountContentArea(production = false) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const connectionStore = useConnectionStore();
  connectionStore.connections = ["a", "b"].map((id): ConnectionConfig => ({ id, name: `Synthetic ${id}`, db_type: databaseType, driver_profile: databaseType === "nebula" ? "nebula-v3" : "neo4j", host: "localhost", port: 9669, username: "", password: "", is_production: production }));
  const queryStore = useQueryStore();
  queryStore.tabs = ["a", "b"].map((id): QueryTab => ({ id, title: id, connectionId: id, database: `space_${id}`, mode: "query", sql: "MATCH (v) RETURN v", isExecuting: false, isCancelling: false, isExplaining: false, resultViewGeneration: `generation-${id}`, result: result(id === "a" ? 1 : 2) }));
  const state = reactive({ activeTab: queryStore.tabs[0] });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup: () => () =>
        h(ContentArea, {
          activeTab: state.activeTab,
          activeConnection: connectionStore.getConfig(state.activeTab.connectionId),
          activeOutputView: "graph",
          executableSql: state.activeTab.sql,
          formatSqlRequest: null,
          compressSqlRequest: null,
          selectedSql: "",
          cursorPos: 0,
          blockDangerousRedisCommands: false,
          resultOnly: true,
        }),
    }),
  );
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mounted.push({ app, host });
  await flush();
  expect(graphViews).toHaveLength(1);
  return { state, queryStore, connectionStore, safetyStore: useProductionSafetyStore() };
}

function save(actions: GraphActions, value = "22") {
  const entity = actions.graph.nodes[0];
  return actions.saveProperty(entity, entity.properties[0], value);
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  graphViews.length = 0;
});
afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe.each(["nebula", "neo4j"] as const)("ContentArea %s graph actions", (type) => {
  beforeEach(() => {
    databaseType = type;
  });
  it("rejects a conditional update that returns a different stored value", async () => {
    const execute = vi.spyOn(api, "executeQuery").mockResolvedValue(response("21"));
    const { state } = await mountContentArea();
    await expect(save(graphViews[0])).rejects.toThrow("graph.conflict");
    expect(execute).toHaveBeenCalledWith("a", "space_a", expect.stringContaining(type === "nebula" ? "WHEN `age` == 20" : "WITH n WHERE n.`age` = 20"), undefined, undefined, { maxRows: 1 });
    expect(state.activeTab.result!.graph_data!.nodes[0].properties[0].value).toBe("20");
    expect(state.activeTab.result!.rows[0][0]).toBe("original");
  });

  it("applies a confirmed returned value to the graph and direct table cells", async () => {
    vi.spyOn(api, "executeQuery").mockResolvedValue(response("22"));
    const { state } = await mountContentArea();
    await expect(save(graphViews[0])).resolves.toEqual(expect.objectContaining({ value: "22" }));
    expect(state.activeTab.result!.graph_data!.nodes[0].properties[0].value).toBe("22");
    expect(state.activeTab.result!.rows[0][0]).toContain(type === "nebula" ? "age: 22" : '"age":22');
  });

  it("discards an expansion when switching to a tab with a superset of the same IDs", async () => {
    const pending = deferred<QueryResult>();
    const execute = vi.spyOn(api, "executeQuery").mockReturnValue(pending.promise);
    const { state, queryStore } = await mountContentArea();
    const expansion = graphViews[0].expandNode(graphViews[0].graph.nodes[0]);
    state.activeTab = queryStore.tabs[1];
    await flush();
    expect(graphViews).toHaveLength(2);
    pending.resolve(result());
    await expect(expansion).resolves.toBeUndefined();
    expect(execute.mock.calls[0].slice(0, 2)).toEqual(["a", "space_a"]);
    expect(state.activeTab.result!.graph_data!.nodes).toHaveLength(1);
  });

  it("does not dispatch a save if the tab changed during production confirmation", async () => {
    const execute = vi.spyOn(api, "executeQuery").mockResolvedValue(response("22"));
    const { state, queryStore, safetyStore } = await mountContentArea(true);
    const confirmation = deferred<boolean>();
    vi.spyOn(safetyStore, "requestConfirmation").mockReturnValue(confirmation.promise);
    const saved = save(graphViews[0]);
    state.activeTab = queryStore.tabs[1];
    await flush();
    confirmation.resolve(true);
    await expect(saved).rejects.toThrow("graph.resultChanged");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not apply a completed save to another tab or after returning to the old tab", async () => {
    const pending = deferred<QueryResult>();
    vi.spyOn(api, "executeQuery").mockReturnValue(pending.promise);
    const { state, queryStore } = await mountContentArea();
    const saved = save(graphViews[0]);
    state.activeTab = queryStore.tabs[1];
    await flush();
    pending.resolve(response("22"));
    await expect(saved).resolves.toBeUndefined();
    expect(state.activeTab.result!.graph_data!.nodes[0].properties[0].value).toBe("20");
    state.activeTab = queryStore.tabs[0];
    await flush();
    expect(state.activeTab.result!.graph_data!.nodes[0].properties[0].value).toBe("20");
  });

  it("reuses the view on append but remounts when the logical query generation changes", async () => {
    const { state } = await mountContentArea();
    state.activeTab.result = result(2);
    await flush();
    expect(graphViews).toHaveLength(1);
    state.activeTab.resultViewGeneration = "new-query-with-the-same-node-ids";
    await flush();
    expect(graphViews).toHaveLength(2);
  });

  it("applies an in-flight save to the appended result of the same query", async () => {
    const pending = deferred<QueryResult>();
    vi.spyOn(api, "executeQuery").mockReturnValue(pending.promise);
    const { state } = await mountContentArea();
    const saved = save(graphViews[0]);
    state.activeTab.result = result(2);
    await flush();
    pending.resolve(response("22"));
    await expect(saved).resolves.toEqual(expect.objectContaining({ value: "22" }));
    expect(state.activeTab.result!.rows.every((row) => String(row[0]).includes(type === "nebula" ? "age: 22" : '"age":22'))).toBe(true);
  });

  it("uses the adapter's precision when validating a saved float", async () => {
    vi.spyOn(api, "executeQuery").mockResolvedValue(response("3.1500000948905659"));
    const { state } = await mountContentArea();
    const property = state.activeTab.result!.graph_data!.nodes[0].properties[0];
    property.type = "float";
    property.value = "3.14";
    const saved = save(graphViews[0], "3.15");
    if (type === "nebula") {
      await expect(saved).resolves.toEqual(expect.objectContaining({ value: "3.1500000948905659" }));
    } else {
      await expect(saved).rejects.toThrow("graph.conflict");
      expect(property.value).toBe("3.14");
    }
  });

  it("exposes connectNodes only for Neo4j and keeps tabular query results untouched", async () => {
    const { state } = await mountContentArea();
    if (type === "nebula") {
      expect(graphViews[0].connectNodes).toBeUndefined();
      return;
    }
    expect(graphViews[0].connectNodes).toBeDefined();
    const edge: GraphEdge = {
      id: '["edge","neo4j-id","7"]',
      vid: { type: "neo4j-id", value: "7" },
      source: '["vertex","neo4j-id","1"]',
      target: '["vertex","neo4j-id","2"]',
      sourceVid: { type: "neo4j-id", value: "1" },
      targetVid: { type: "neo4j-id", value: "2" },
      type: "KNOWS",
      properties: [],
    };
    const execute = vi.spyOn(api, "executeQuery").mockResolvedValue({
      columns: ["r"],
      rows: [[{ __dbx_graph_cell: "neo4j-v1", kind: "edge", display: "[:KNOWS]", nodes: [], edges: [edge] }]] as unknown as QueryResult["rows"],
      affected_rows: 0,
      execution_time_ms: 1,
    });
    const legacyNodes: GraphNode[] = [
      { id: '["vertex","neo4j-id","1"]', vid: { type: "neo4j-id", value: "1" }, labels: ["Person"], properties: [] },
      { id: '["vertex","neo4j-id","2"]', vid: { type: "neo4j-id", value: "2" }, labels: ["Person"], properties: [] },
    ];
    const edges = await graphViews[0].connectNodes!(legacyNodes);
    expect(edges).toEqual([edge]);
    expect(execute).toHaveBeenCalledWith("a", "space_a", "WITH [1, 2] AS dbx_ids MATCH (a)-[r]->(b) WHERE id(a) IN dbx_ids AND id(b) IN dbx_ids RETURN r LIMIT 2000", undefined, undefined, { maxRows: 2000 });
    expect(state.activeTab.result!.rows).toEqual([["original"]]);
    expect(state.activeTab.result!.graph_data!.edges).toEqual([]);
  });
});

describe("ContentArea neo4j connectNodes compatibility and isolation", () => {
  beforeEach(() => {
    databaseType = "neo4j";
  });

  it("falls back from elementId() to id() on Neo4j 4.x errors and allows empty default database", async () => {
    const { state } = await mountContentArea();
    state.activeTab.database = "";
    await flush();
    const edge: GraphEdge = { id: "e1", vid: { type: "neo4j-element-id", value: "9" }, source: "n1", target: "n2", type: "LINKS", properties: [] };
    const execute = vi
      .spyOn(api, "executeQuery")
      .mockResolvedValueOnce({
        columns: [],
        rows: [],
        affected_rows: 0,
        execution_time_ms: 0,
        execution_error: true,
        error: { version: 1, code: "ERR", messageKey: "err", messageParams: {}, source: "driver", operationOutcome: "failed", origin: { subsystem: "driver", adapter: "neo4j" }, detail: "Neo.ClientError.Statement.SyntaxError: Unknown function 'elementId'" },
      })
      .mockResolvedValueOnce({
        columns: ["r"],
        rows: [[{ __dbx_graph_cell: "neo4j-v1", kind: "edge", display: "[:LINKS]", nodes: [], edges: [edge] }]] as unknown as QueryResult["rows"],
        affected_rows: 0,
        execution_time_ms: 1,
      });
    const nodes: GraphNode[] = [
      { id: "n1", vid: { type: "neo4j-element-id", value: "10" }, labels: ["Person"], properties: [] },
      { id: "n2", vid: { type: "neo4j-element-id", value: "20" }, labels: ["Person"], properties: [] },
    ];
    const edges = await graphViews[0].connectNodes!(nodes);
    expect(edges).toEqual([edge]);
    expect(execute).toHaveBeenNthCalledWith(1, "a", "", 'WITH ["10", "20"] AS dbx_ids MATCH (a)-[r]->(b) WHERE elementId(a) IN dbx_ids AND elementId(b) IN dbx_ids RETURN r LIMIT 2000', undefined, undefined, { maxRows: 2000 });
    expect(execute).toHaveBeenNthCalledWith(2, "a", "", "WITH [10, 20] AS dbx_ids MATCH (a)-[r]->(b) WHERE id(a) IN dbx_ids AND id(b) IN dbx_ids RETURN r LIMIT 2000", undefined, undefined, { maxRows: 2000 });
  });

  it("discards connectNodes responses when switching tabs mid-flight", async () => {
    const pending = deferred<QueryResult>();
    vi.spyOn(api, "executeQuery").mockReturnValue(pending.promise);
    const { state, queryStore } = await mountContentArea();
    const request = graphViews[0].connectNodes!(graphViews[0].graph.nodes);
    state.activeTab = queryStore.tabs[1];
    await flush();
    pending.resolve({ columns: ["r"], rows: [], affected_rows: 0, execution_time_ms: 0 });
    await expect(request).resolves.toBeUndefined();
  });
});

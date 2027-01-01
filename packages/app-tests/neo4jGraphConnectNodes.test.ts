import { strict as assert } from "node:assert";
import { describe, test } from "vitest";
import { graphAdapterForDatabase } from "../../apps/desktop/src/lib/graph/graphAdapters.ts";
import { buildNeo4jGraphConnectNodes, buildNeo4jGraphConnectNodesFallback, NEO4J_CONNECT_MAX_EDGES, NEO4J_CONNECT_MAX_NODES } from "../../apps/desktop/src/lib/graph/neo4jGraph.ts";
import { isProvenReadOnlyCypher } from "../../apps/desktop/src/lib/sql/cypherReadOnly.ts";
import type { GraphNode } from "../../apps/desktop/src/lib/graph/graphResult.ts";

describe("Neo4j graph connect-result-nodes contract (#16421)", () => {
  test("uses id() without elementId() for Neo4j 4.x numeric identities", () => {
    const nodes: GraphNode[] = [
      { id: '["vertex","neo4j-id","101"]', vid: { type: "neo4j-id", value: "101" }, labels: ["Person"], properties: [] },
      { id: '["vertex","neo4j-id","102"]', vid: { type: "neo4j-id", value: "102" }, labels: ["Movie"], properties: [] },
    ];
    const cypher = buildNeo4jGraphConnectNodes(nodes);
    assert.equal(cypher, `WITH [101, 102] AS dbx_ids MATCH (a)-[r]->(b) WHERE id(a) IN dbx_ids AND id(b) IN dbx_ids RETURN r LIMIT ${NEO4J_CONNECT_MAX_EDGES}`);
    assert.equal(cypher?.includes("elementId"), false);
    assert.equal(isProvenReadOnlyCypher(cypher!), true);
  });

  test("uses elementId() for Neo4j 5.x string identities and falls back on unknown function errors", () => {
    const modernNodes: GraphNode[] = [
      { id: '["vertex","neo4j-element-id","4:db:1"]', vid: { type: "neo4j-element-id", value: "4:db:1" }, labels: ["Person"], properties: [] },
      { id: '["vertex","neo4j-element-id","4:db:2"]', vid: { type: "neo4j-element-id", value: "4:db:2" }, labels: ["Person"], properties: [] },
    ];
    const cypher = buildNeo4jGraphConnectNodes(modernNodes);
    assert.equal(cypher, `WITH ["4:db:1", "4:db:2"] AS dbx_ids MATCH (a)-[r]->(b) WHERE elementId(a) IN dbx_ids AND elementId(b) IN dbx_ids RETURN r LIMIT ${NEO4J_CONNECT_MAX_EDGES}`);
    assert.equal(isProvenReadOnlyCypher(cypher!), true);

    const legacyElementNodes: GraphNode[] = [
      { id: "a", vid: { type: "neo4j-element-id", value: "7" }, labels: ["Person"], properties: [] },
      { id: "b", vid: { type: "neo4j-element-id", value: "8" }, labels: ["Person"], properties: [] },
    ];
    const fallback = buildNeo4jGraphConnectNodesFallback(legacyElementNodes, new Error("Unknown function 'elementId'"));
    assert.equal(fallback, `WITH [7, 8] AS dbx_ids MATCH (a)-[r]->(b) WHERE id(a) IN dbx_ids AND id(b) IN dbx_ids RETURN r LIMIT ${NEO4J_CONNECT_MAX_EDGES}`);
    assert.equal(isProvenReadOnlyCypher(fallback!), true);
  });

  test("bounds node batches and exposes capability only on the Neo4j graph adapter", () => {
    const manyNodes: GraphNode[] = Array.from({ length: NEO4J_CONNECT_MAX_NODES + 50 }, (_, index) => ({
      id: `n-${index}`,
      vid: { type: "neo4j-id", value: String(index + 1) },
      labels: ["Item"],
      properties: [],
    }));
    const cypher = buildNeo4jGraphConnectNodes(manyNodes);
    assert.ok(cypher);
    const ids = cypher.slice(cypher.indexOf("[") + 1, cypher.indexOf("]")).split(", ");
    assert.equal(ids.length, NEO4J_CONNECT_MAX_NODES);
    assert.equal(graphAdapterForDatabase("neo4j")?.buildConnectNodes, buildNeo4jGraphConnectNodes);
    assert.equal(graphAdapterForDatabase("nebula")?.buildConnectNodes, undefined);
  });
});

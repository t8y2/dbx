import { describe, expect, it } from "vitest";
import { buildGraphCompletionItems, getGraphCompletionContext } from "../graphCompletion";
import { getGraphFunctionSignatureHelp } from "../graphSignatureHelp";
import profile from "./neo4jQueryProfile";

describe("Neo4j Cypher completion profile", () => {
  it("covers the common Neo4j 5 function families without nGQL-only functions", () => {
    const names = profile.functions.map((fn) => fn.name);
    for (const name of ["rand", "randomUUID", "percentileCont", "stDev", "isEmpty", "point", "point.distance", "duration.between", "toStringOrNull", "elementId"]) expect(names).toContain(name);
    for (const name of ["src", "dst", "rank", "now", "uuid"]) expect(names).not.toContain(name);
    for (const word of ["DROP", "ALTER", "INDEXES", "FUNCTIONS", "PROCEDURES", "TRANSACTIONS"]) expect(profile.keywords).toContain(word);
  });

  it("prefers RELATIONSHIP after SHOW even for a lowercase prefix", () => {
    const source = "SHOW rel";
    const items = buildGraphCompletionItems(getGraphCompletionContext(source, source.length, "neo4j"), "neo4j");
    expect(items[0]).toMatchObject({ label: "RELATIONSHIP", type: "keyword" });
    expect(items[1]).toMatchObject({ label: "relationships", type: "function" });
    expect(items[0]!.boost).toBeGreaterThan(items[1]!.boost!);
  });

  it("keeps a relationship variable named relationship in scope", () => {
    const source = "MATCH ()-[relationship:KNOWS]->() RETURN relationship.";
    expect(getGraphCompletionContext(source, source.length, "neo4j").objects).toEqual(["KNOWS"]);
  });

  it.each(["IS TYPED", "IS NOT TYPED", "IS ::", "::", "IS TYPED LIST<", "IS TYPED NODE |", "IS TYPED ANY<", ":: LIST<ANY<"])("offers relationship types after %s", (predicate) => {
    const source = `MATCH (n) RETURN n ${predicate} rel`;
    const context = getGraphCompletionContext(source, source.length, "neo4j");
    expect(buildGraphCompletionItems(context, "neo4j")[0]).toMatchObject({ type: "keyword", label: "RELATIONSHIP" });
    expect(context.variables).toContain("n");
  });

  it("keeps the function callable when a variable shares its prefix", () => {
    const source = "MATCH p=()-[relationship:KNOWS]->() RETURN size(REL(p))";
    const context = getGraphCompletionContext(source, source.indexOf("REL") + 3, "neo4j");
    expect(buildGraphCompletionItems(context, "neo4j")).toEqual([expect.objectContaining({ type: "function", apply: "relationships" })]);
  });

  it("keeps both bound names ahead of the competing function regardless of function case", () => {
    const source = "MATCH (rel)-[relationship:KNOWS]->() RETURN REL";
    const context = getGraphCompletionContext(source, source.length, "neo4j");
    const items = buildGraphCompletionItems(context, "neo4j", {}, { functionCase: "upper" });
    const variables = items.filter((item) => item.type === "variable");
    expect(variables.map((item) => item.label)).toEqual(["rel", "relationship"]);
    expect(items.some((item) => item.type === "keyword")).toBe(false);
    expect(variables[0]!.boost).toEqual(variables[1]!.boost);
    expect(variables[0]!.boost).toBeGreaterThan(items.find((item) => item.type === "function")!.boost!);
  });

  it.each([
    ["SHOW r|elationship", "keyword", "RELATIONSHIP"],
    ["MATCH p=()-->() RETURN size(re|lationships(p))", "function", "relationships"],
    ["MATCH (r)-[relationship:KNOWS]->() RETURN r|elationship.since", "variable", "relationship"],
    ["MATCH (relationship)-[Relationship:KNOWS]->() RETURN Re|lationship.since", "variable", "Relationship"],
  ])("preserves the whole word when completing inside %s", (source, type, label) => {
    const context = getGraphCompletionContext(source.replace("|", ""), source.indexOf("|"), "neo4j");
    expect(buildGraphCompletionItems(context, "neo4j")[0]).toMatchObject({ type, label });
  });

  it("completes qualified functions with leaf-only replacement and signature help", () => {
    const source = "RETURN point.di";
    const items = buildGraphCompletionItems(getGraphCompletionContext(source, source.length, "neo4j"), "neo4j");
    expect(items).toEqual([expect.objectContaining({ label: "distance", apply: "distance(${from}, ${to})" })]);
    const call = "RETURN duration.between(a, ";
    expect(getGraphFunctionSignatureHelp(call, call.length, "neo4j")).toMatchObject({ name: "duration.between", activeParameter: 1 });
  });

  it("prefers bound variables over function namespaces", () => {
    const source = "MATCH (point:Person) RETURN point.na";
    expect(getGraphCompletionContext(source, source.length, "neo4j")).toMatchObject({ mode: "property", objects: ["Person"] });
  });

  it("does not misrepresent node labels as relationship types", () => {
    const source = "MATCH ()-[r:";
    expect(buildGraphCompletionItems(getGraphCompletionContext(source, source.length, "neo4j"), "neo4j", { tables: [{ name: "Person", type: "table" }] })).toEqual([]);
  });
});

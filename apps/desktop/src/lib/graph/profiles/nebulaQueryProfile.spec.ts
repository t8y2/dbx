import { describe, expect, it } from "vitest";
import { buildGraphCompletionItems, getGraphCompletionContext } from "../graphCompletion";
import { getGraphFunctionSignatureHelp } from "../graphSignatureHelp";
import profile from "./nebulaQueryProfile";

const tables = [
  { name: "player", type: "table" as const },
  { name: "follow", type: "view" as const },
  { name: "serve", type: "view" as const },
  { name: "TAG", type: "table" as const },
];
function items(source: string) {
  return buildGraphCompletionItems(getGraphCompletionContext(source, source.length, "nebula"), "nebula", { tables, databases: ["basketball"] });
}

describe("NebulaGraph nGQL completion profile", () => {
  it("covers native function families, including reduce, without Cypher-only functions", () => {
    const names = profile.functions.map((fn) => fn.name);
    for (const name of ["concat", "concat_ws", "substr", "std", "reduce", "all", "any", "isEmpty", "src", "dst", "rank", "now", "st_distance"]) expect(names).toContain(name);
    for (const name of ["vertex", "edge", "elementId", "point.distance", "uuid"]) expect(names).not.toContain(name);
    for (const word of ["ALTER", "DROP", "REBUILD", "INDEX", "GROUP", "KILL", "SUBMIT", "JOB"]) expect(profile.keywords).toContain(word);
  });

  it("offers OFFSET after a pipeline without suggesting Cypher RELATIONSHIP", () => {
    expect(items('GO FROM "1" OVER follow YIELD dst(edge) AS next | OFF')).toContainEqual(expect.objectContaining({ label: "OFFSET", type: "keyword" }));
    expect(items("SHOW REL").map((item) => item.label)).not.toContain("RELATIONSHIP");
  });

  it("keeps an edge variable named offset in scope", () => {
    const source = "MATCH ()-[offset:follow]->() RETURN offset.";
    expect(getGraphCompletionContext(source, source.length, "nebula").objects).toEqual(["follow"]);
  });

  it("distinguishes the pipeline operator from an edge or output called offset", () => {
    const source = "MATCH ()-[offset:follow]->() RETURN offset.degree";
    const context = getGraphCompletionContext(source, source.lastIndexOf("off") + 3, "nebula");
    expect(buildGraphCompletionItems(context, "nebula")[0]).toMatchObject({ type: "variable", apply: "offset" });
    const pipeline = 'GO FROM "1" OVER follow YIELD dst(edge) AS offset | ';
    expect(items(pipeline + "off")[0]).toMatchObject({ type: "keyword", label: "OFFSET" });
    expect(items(pipeline + "YIELD $-.off")[0]).toMatchObject({ type: "column", apply: "offset" });
    expect(items("RETURN reduce(x = 0, y IN [1] | off")).toEqual([]);
  });

  it("preserves pipeline columns through sorting and pagination until the next projection", () => {
    const source = 'GO FROM "1" OVER follow YIELD dst(edge) AS offset | ORDER BY $-.offset | OFFSET 1 LIMIT 2 | ';
    expect(items(source + "YIELD $-.of")[0]).toMatchObject({ type: "column", apply: "offset" });
    expect(items(source + "YIELD $-.offset AS next | YIELD $-.").map((item) => item.label)).toEqual(["next"]);
  });

  it("completes both pagination orders without replacing a clause with an output name", () => {
    const pipeline = 'GO FROM "1" OVER follow YIELD dst(edge) AS limit | ';
    expect(items(pipeline + "LIMIT 2 off")[0]).toMatchObject({ type: "keyword", label: "OFFSET" });
    expect(items(pipeline + "OFFSET 2 lim")[0]).toMatchObject({ type: "keyword", label: "LIMIT" });
    expect(items(pipeline + "LIMIT 1, 2 off")).toEqual([]);
    const context = getGraphCompletionContext(pipeline + "LIMIT 10", pipeline.length + 3, "nebula");
    expect(buildGraphCompletionItems(context, "nebula")[0]).toMatchObject({ type: "keyword", label: "LIMIT" });
  });

  it("keeps the original pipeline column when editing a shared prefix", () => {
    const source = 'GO FROM "1" OVER follow YIELD edge AS other, dst(edge) AS offset | YIELD $-.offset';
    const context = getGraphCompletionContext(source, source.lastIndexOf("offset") + 1, "nebula");
    expect(buildGraphCompletionItems(context, "nebula")[0]).toMatchObject({ type: "column", apply: "offset" });
  });

  it.each(["starts", "ends"])("distinguishes a variable called %s from the string operator before WITH", (name) => {
    const source = `MATCH ()-[${name}:follow]->() WHERE x = ${name} WITH ${name} AS r WHERE r.name ${name} WITH 'a' RETURN r.`;
    expect(getGraphCompletionContext(source, source.length, "nebula").objects).toEqual(["follow"]);
  });

  it.each(["limit", "skip"])("ends a projection after a CONTAINS operand named %s", (name) => {
    const source = `MATCH ()-[${name}:follow]->() WITH ${name} AS r, x CONTAINS ${name} LIMIT 1`;
    expect(getGraphCompletionContext(source, source.length, "nebula").variables).toEqual(["r"]);
  });

  it("keeps tags, edges, comma-separated traversals and spaces separate", () => {
    expect(items("MATCH (n:").map((item) => item.label)).toEqual(["player", "TAG"]);
    expect(items('GO FROM "1" OVER ').map((item) => item.label)).toEqual(["follow", "serve"]);
    expect(items('GO FROM "1" OVER follow, se').map((item) => item.label)).toEqual(["serve"]);
    expect(items("USE ba").map((item) => item.label)).toEqual(["basketball"]);
    expect(items("MATCH (n:TA")[0]?.apply).toBe("`TAG`");
  });

  it("resolves tag-qualified fields and pipe outputs", () => {
    const source = "MATCH (n:player)-[r:follow]->() RETURN n.player.na";
    expect(getGraphCompletionContext(source, source.length, "nebula")).toMatchObject({ mode: "property", objects: ["player"] });
    const edge = "MATCH ()-[r:follow]->() RETURN r.";
    expect(getGraphCompletionContext(edge, edge.length, "nebula")).toMatchObject({ mode: "property", objects: ["follow"] });
    expect(items('GO FROM "1" OVER follow YIELD dst(edge) AS next | YIELD $-.ne').map((item) => item.label)).toEqual(["next"]);
  });

  it("offers native multi-parameter and reduce templates", () => {
    expect(items("RETURN concat_w")[0]?.apply).toBe("concat_ws(${separator}, ${string1}, ${string2})");
    expect(items("RETURN red")[0]?.apply).toBe("reduce(${accumulator} = ${initial}, ${variable} IN ${list} | ${expression})");
    const source = "RETURN reduce(acc = 0, ";
    expect(getGraphFunctionSignatureHelp(source, source.length, "nebula")).toMatchObject({ name: "reduce", activeParameter: 1 });
  });
});

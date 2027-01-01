import type { BuildTableStructureChangeSqlOptions, MysqlTableCharsetChange } from "./tableStructureEditorSql";

export interface Target {
  connectionId: string;
  database: string;
  table: string;
  creating: boolean;
}
export type Method = "range" | "range_columns" | "list" | "list_columns" | "hash" | "key";
export interface Strategy {
  method: Method;
  linear: boolean;
  algorithm?: number | null;
  columns: string[];
  expression?: string | null;
}
export type Atom = { kind: "integer" | "text"; value: string } | { kind: "null" | "maxValue" };
export interface Child {
  name: string;
  comment: string;
}
export interface Item extends Child {
  values: Atom[][];
  children: Child[];
}
export interface Definition {
  strategy: Strategy;
  count?: number | null;
  subpartition?: Strategy | null;
  subpartitionCount?: number | null;
  items: Item[];
}
interface Leaf extends Child {
  position: number;
  estimatedRows: string | null;
}
export interface Snapshot {
  target: Target;
  revision: string;
  contract: number;
  state: "ordinary" | "new" | "partitioned" | "unsupported";
  readOnly: boolean;
  blockedReason: string | null;
  definition: Definition | null;
  layout: { method: string; expression: string | null; submethod: string | null; subexpression: string | null; entries: (Leaf & { description: string | null; children: Leaf[] })[] } | null;
  dependencies: { columns: { name: string; dataType: string; nullable: boolean; collation: string | null }[]; uniqueKeys: { name: string; columns: string[]; partial: boolean }[]; hasForeignKeys: boolean; hasFulltext: boolean };
}
export type Change =
  | { kind: "create"; options: BuildTableStructureChangeSqlOptions; charset?: MysqlTableCharsetChange; definition: Definition }
  | { kind: "enable" | "repartition"; definition: Definition }
  | { kind: "add"; items: Item[] }
  | { kind: "reorganize"; sources: string[]; items: Item[] }
  | { kind: "resize"; count: number }
  | { kind: "drop" | "truncate"; name: string }
  | { kind: "remove" };
export interface Draft {
  contract: 1;
  target: Target;
  revision: string;
  change: Change;
}
export interface Preview {
  contract: number;
  target: Target;
  planRevision: string;
  ticket: string;
  production: boolean;
  sql: string;
  impact: "create" | "local" | "redistribute" | "rebuild" | "dropDataAndDefinition" | "clearData";
  before: Definition | null;
  after: Definition | null;
}
export interface Confirmation {
  draft: Draft;
  planRevision: string;
  ticket: string;
  confirmed: true;
  productionConfirmed: boolean;
  destructiveTarget?: string;
}
export type Outcome = { status: "applied" | "unknown" } | { status: "rejected"; message: string };

// Fail closed on a partial/older transport. The action, not just the SQL string,
// determines which warning and confirmation controls must be shown.
const impacts: Record<Change["kind"], Preview["impact"]> = { create: "create", enable: "rebuild", repartition: "rebuild", remove: "rebuild", add: "local", reorganize: "redistribute", resize: "redistribute", drop: "dropDataAndDefinition", truncate: "clearData" };
export function matchesPreview(result: Preview, draft: Draft) {
  return result.contract === 1 && sameTarget(result.target, draft.target) && typeof result.production === "boolean" && result.impact === impacts[draft.change.kind] && !!result.ticket && !!result.planRevision && !!result.sql?.trim();
}
// Persist only editable fields. Never persist a ticket, confirmation, SQL or server catalog.
export interface Edit {
  target: Target;
  revision: string;
  kind: Change["kind"];
  definition: Definition;
  sources: string[];
  name: string;
  locked?: boolean;
}
export function sameTarget(a: Target, b: Target) {
  return a.connectionId === b.connectionId && a.database === b.database && a.table === b.table && a.creating === b.creating;
}
export function hashed(method: Method) {
  return method === "key" || method === "hash";
}
export function strategy(method: Method): Strategy {
  return { method, linear: false, columns: [], expression: method === "key" || method.endsWith("_columns") ? null : "" };
}
export function tuple(s: Strategy): Atom[] {
  return Array.from({ length: Math.max(1, s.columns.length) }, () => ({ kind: s.method.endsWith("_columns") ? "text" : "integer", value: "" }));
}
export function newItem(s: Strategy): Item {
  return { name: "", comment: "", children: [], values: hashed(s.method) ? [] : [tuple(s)] };
}
export function newEdit(snapshot: Snapshot, kind: Edit["kind"], sources: string[] = [], name = ""): Edit {
  const key = strategy("range_columns");
  const definition: Definition = snapshot.definition ? JSON.parse(JSON.stringify(snapshot.definition)) : { strategy: key, items: [newItem(key)] };
  if (kind === "add") {
    const item = newItem(definition.strategy);
    const last = definition.items[definition.items.length - 1];
    // A terminal MAXVALUE cannot be appended to. Split only that partition,
    // keeping its name, children and outer boundary in the editable draft.
    const bound = last?.values[0];
    if (last && definition.strategy.method.startsWith("range") && bound?.length && bound.every((atom) => atom.kind === "maxValue")) {
      item.children = last.children.map(() => ({ name: "", comment: "" }));
      definition.items = [item, last];
      return { target: { ...snapshot.target }, revision: snapshot.revision, kind: "reorganize", definition, sources: [last.name], name: "" };
    }
    definition.items = [item];
  }
  if (kind === "reorganize") definition.items = definition.items.filter((i) => sources.includes(i.name));
  return { target: { ...snapshot.target }, revision: snapshot.revision, kind, definition, sources: kind === "reorganize" ? definition.items.map((i) => i.name) : [], name };
}
export function toDraft(edit: Edit, options?: BuildTableStructureChangeSqlOptions, charset?: MysqlTableCharsetChange): Draft {
  const { kind, definition, name, sources, target, revision } = edit;
  let change: Change;
  switch (kind) {
    case "create":
      if (!options || options.tableName !== target.table) throw Error("MySQL CREATE target mismatch");
      change = { kind, definition, options, charset };
      break;
    case "enable":
    case "repartition":
      change = { kind, definition };
      break;
    case "add":
      change = { kind, items: definition.items };
      break;
    case "reorganize":
      change = { kind, sources, items: definition.items };
      break;
    case "drop":
    case "truncate":
      change = { kind, name };
      break;
    case "resize":
      change = { kind, count: definition.count ?? 0 };
      break;
    case "remove":
      change = { kind };
      break;
    default:
      throw Error("Unsupported MySQL partition draft");
  }
  return JSON.parse(JSON.stringify({ contract: 1, target, revision, change }));
}
export function formatValues(item: Item) {
  return item.values.map((row) => row.map((v) => (v.kind === "text" ? `'${v.value.replaceAll("'", "''")}'` : v.kind === "integer" ? v.value : v.kind === "null" ? "NULL" : "MAXVALUE")).join(", ")).join(" · ");
}
export function keyLabel(s: Strategy) {
  return `${s.linear ? "LINEAR " : ""}${s.method.replace("_", " ").toUpperCase()}${s.algorithm ? ` ALGORITHM = ${s.algorithm}` : ""} (${s.expression ?? s.columns.join(", ")})`;
}
export function describe(def: Definition) {
  return [keyLabel(def.strategy), def.count, def.subpartition && keyLabel(def.subpartition), def.subpartitionCount, ...def.items.map((i) => `${i.name}  ${formatValues(i)}  ${i.comment} ${i.children.map((c) => `${c.name} ${c.comment}`).join(", ")}`)].filter(Boolean).join("\n");
}

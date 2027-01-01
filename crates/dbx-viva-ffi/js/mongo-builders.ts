// What the web client makes of the rules of the builders over the documents of a
// collection, and of what is typed there. The rules are those of DocumentBrowser.vue. See
// build-mongo.mjs.
import {
  arrayObjectAncestorPathForDocumentField,
  buildDocumentFilterCondition,
  combineDocumentFilterConditions,
  currentDocumentFilterJson,
  documentFieldPathTreeFromDocuments,
  mongoFilterDateSamplesByPathFromDocuments,
  type DocumentFieldPathNode,
  type DocumentFilterRule,
  type DocumentStoreKind,
} from "@/lib/app/documentStoreProvider";
import type { DataGridStructuredSortRule } from "@/composables/useDataGridSortBuilder";
import { readDocument, type Document } from "./elastic-values";
import { buildMongoSortInput, parseMongoFilterRules, parseMongoSortInput } from "@/lib/document/documentConditionSync";

/** A document, or its text. */
type Given = Document | string;

interface Source {
  documents: Given[];
  /** The same with every BSON type, which tell dates from texts. */
  typed: Document[] | null;
}

const read = (documents: Given[]) => documents.map((document) => (typeof document === "string" ? readDocument(document) : document));

/** The nodes of a tree with how deep each is, from top to bottom. */
function rows(nodes: readonly DocumentFieldPathNode[], depth = 0): (DocumentFieldPathNode & { depth: number })[] {
  return nodes.flatMap((node) => [{ ...node, depth }, ...rows(node.children, depth + 1)]);
}

/** The fields to choose from, each after the one it is in. */
export const filterFields = ({ documents }: { documents: Given[] }) =>
  rows(documentFieldPathTreeFromDocuments(read(documents))).map(({ path, label, displayPath, kind, selectable, depth }) => ({ path, label, shown: displayPath, kind, selectable, depth }));

/** The rules that a typed filter stands for, or null when it says more than rules can. */
export function filterRules({ filter, kind = "mongodb" }: { filter: string; kind?: DocumentStoreKind }) {
  try {
    return parseMongoFilterRules(JSON.parse(currentDocumentFilterJson(filter, null, kind) ?? "{}")) ?? null;
  } catch {
    return null;
  }
}

/** The filter that rules add to what is typed. */
export function filterOf({ typed, rules, source, kind = "mongodb" }: { typed: string; rules: DocumentFilterRule[]; source: Source; kind?: DocumentStoreKind }) {
  const tree = documentFieldPathTreeFromDocuments(read(source.documents));
  const samples = new Map(rowsWithSamples(tree));
  const dates = source.typed ? mongoFilterDateSamplesByPathFromDocuments(source.typed) : new Map<string, unknown>();
  try {
    const items = rules.flatMap((rule) => {
      const condition = buildDocumentFilterCondition(rule, { kind, sampleValue: dates.get(rule.fieldName) ?? samples.get(rule.fieldName) });
      return condition ? [{ rule, condition: kind === "couchdb" ? (inline(condition) as Document) : condition }] : [];
    });
    if (!items.length) return { problem: "Complete this filter rule first" };
    const structured = combineDocumentFilterConditions(
      items.map((item) => item.condition),
      items.map((item) => item.rule),
      items.map((item) => arrayObjectAncestorPathForDocumentField(tree, item.rule.fieldName)),
    );
    return { filter: currentDocumentFilterJson(typed, structured, kind) };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

/** CouchDB has no options beside an expression, which takes them itself. */
function inline(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inline);
  if (!value || typeof value !== "object") return value;
  const { $regex, $options, ...rest } = value as Document;
  const entries = Object.entries(rest).map(([name, part]) => [name, inline(part)]);
  return Object.fromEntries($regex === undefined ? entries : [["$regex", $options ? `(?${$options})${$regex}` : $regex], ...entries]);
}

const rowsWithSamples = (tree: DocumentFieldPathNode[]): [string, unknown][] => rows(tree).map((node) => [node.path, node.sampleValue]);

/** The rules that a typed sort stands for, or null when it is none of fields alone. */
export const sortRules = ({ sort }: { sort: string }) => parseMongoSortInput(sort) ?? null;

export const sortOf = ({ rules }: { rules: DataGridStructuredSortRule[] }) => buildMongoSortInput(rules) ?? null;

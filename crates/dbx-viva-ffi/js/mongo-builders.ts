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
} from "@/lib/app/documentStoreProvider";
import type { DataGridStructuredSortRule } from "@/composables/useDataGridSortBuilder";
import { buildMongoSortInput, parseMongoFilterRules, parseMongoSortInput } from "@/lib/document/documentConditionSync";

type Document = Record<string, unknown>;

interface Source {
  documents: Document[];
  /** The same with every BSON type, which tell dates from texts. */
  typed: Document[] | null;
}

/** The nodes of a tree with how deep each is, from top to bottom. */
function rows(nodes: readonly DocumentFieldPathNode[], depth = 0): (DocumentFieldPathNode & { depth: number })[] {
  return nodes.flatMap((node) => [{ ...node, depth }, ...rows(node.children, depth + 1)]);
}

/** The fields to choose from, each after the one it is in. */
export const filterFields = ({ documents }: { documents: Document[] }) =>
  rows(documentFieldPathTreeFromDocuments(documents)).map(({ path, label, displayPath, kind, selectable, depth }) => ({ path, label, shown: displayPath, kind, selectable, depth }));

/** The rules that a typed filter stands for, or null when it says more than rules can. */
export function filterRules({ filter }: { filter: string }) {
  try {
    return parseMongoFilterRules(JSON.parse(currentDocumentFilterJson(filter, null, "mongodb") ?? "{}")) ?? null;
  } catch {
    return null;
  }
}

/** The filter that rules add to what is typed. */
export function filterOf({ typed, rules, source }: { typed: string; rules: DocumentFilterRule[]; source: Source }) {
  const tree = documentFieldPathTreeFromDocuments(source.documents);
  const samples = new Map(rowsWithSamples(tree));
  const dates = source.typed ? mongoFilterDateSamplesByPathFromDocuments(source.typed) : new Map<string, unknown>();
  try {
    const items = rules.flatMap((rule) => {
      const condition = buildDocumentFilterCondition(rule, { kind: "mongodb", sampleValue: dates.get(rule.fieldName) ?? samples.get(rule.fieldName) });
      return condition ? [{ rule, condition }] : [];
    });
    if (!items.length) return { problem: "Complete this filter rule first" };
    const structured = combineDocumentFilterConditions(
      items.map((item) => item.condition),
      items.map((item) => item.rule),
      items.map((item) => arrayObjectAncestorPathForDocumentField(tree, item.rule.fieldName)),
    );
    return { filter: currentDocumentFilterJson(typed, structured, "mongodb") };
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

const rowsWithSamples = (tree: DocumentFieldPathNode[]): [string, unknown][] => rows(tree).map((node) => [node.path, node.sampleValue]);

/** The rules that a typed sort stands for, or null when it is none of fields alone. */
export const sortRules = ({ sort }: { sort: string }) => parseMongoSortInput(sort) ?? null;

export const sortOf = ({ rules }: { rules: DataGridStructuredSortRule[] }) => buildMongoSortInput(rules) ?? null;

import type { Text } from "@codemirror/state";

// CodeMirror Text is immutable. Share the flattened value across consumers of
// the same revision without retaining a closed tab or its undo history.
const documents = new WeakMap<Text, string>();

export function sqlDocumentText(doc: Text): string {
  let sql = documents.get(doc);
  if (sql === undefined) {
    sql = doc.toString();
    documents.set(doc, sql);
  }
  return sql;
}

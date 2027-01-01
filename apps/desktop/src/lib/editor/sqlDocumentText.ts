import type { EditorSelection, Text } from "@codemirror/state";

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

export function selectedCharacterCount(sql: string, selection: EditorSelection): number {
  // CodeMirror 的偏移量按 UTF-16 计算，代理对只算一个字符，避免为大选区展开字符数组。
  const surrogatePair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;
  let count = 0;
  for (const { from, to } of selection.ranges) {
    if (from === to) continue;
    const text = sql.slice(from, to);
    count += text.length;
    while (surrogatePair.test(text)) count--;
  }
  return count;
}

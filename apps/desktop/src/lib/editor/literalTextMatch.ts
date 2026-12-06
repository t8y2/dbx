/**
 * `@codemirror/search` cursors always compare NFKD-normalized text, which also
 * folds compatibility characters together: "," with "，", ";" with "；",
 * "A" with "Ａ", "1" with "１" and "①". Literal find/replace in a SQL editor
 * must only match the characters actually typed — turning "，" into "," (or a
 * replace-all doing so) silently changes the statement. DBX therefore filters
 * every literal cursor hit down to the raw document text.
 *
 * NFC is used instead of a plain byte comparison so canonical equivalence is
 * preserved (composed "é" still matches decomposed "e" + U+0301); only the
 * compatibility folds are rejected, which is exactly the reported bug class.
 */
export function comparableText(text: string): string {
  return typeof text.normalize === "function" ? text.normalize("NFC") : text;
}

export function createLiteralTextMatcher(expected: string, caseSensitive: boolean): (text: string) => boolean {
  const normalizedExpected = comparableText(caseSensitive ? expected : expected.toLowerCase());
  return (text) => comparableText(caseSensitive ? text : text.toLowerCase()) === normalizedExpected;
}

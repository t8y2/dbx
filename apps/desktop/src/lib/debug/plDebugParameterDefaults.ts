export function parameterDefaultValue(expression: string | undefined): string | null {
  if (expression === undefined || /^NULL$/i.test(expression.trim())) return null;
  const text = expression.trim();
  const literal = text.match(/^N?'((?:''|[^'])*)'$/is);
  if (literal) return literal[1]!.replaceAll("''", "'");
  if (/^(?:N)?Q'/i.test(text)) {
    const quote = text.indexOf("'");
    const opening = text[quote + 1]!;
    const closing = ({ "[": "]", "(": ")", "{": "}", "<": ">" } as Record<string, string>)[opening] ?? opening;
    if (text.indexOf(`${closing}'`, quote + 2) === text.length - 2) return text.slice(quote + 2, -2);
  }
  return /^(TRUE|FALSE)$/i.test(text) ? text.toLowerCase() : text;
}

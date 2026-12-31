type Rules = { map?: Record<string, string>; prefix?: Record<string, string>; else?: string };
const prefix = "@rules ";
// Reuse the parsed rules across rows, bounded so settings edits don't grow
// memory indefinitely. Only the saved template is cached, never cell values.
const cache = new Map<string, Rules | null>();
function dictionary(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((label) => typeof label === "string");
}
function parse(template: string): Rules | null {
  if (template.length > 500) return null;
  template = template.trim();
  if (cache.has(template)) return cache.get(template) ?? null;
  let parsed: Rules | null = null;
  try {
    const value = JSON.parse(template.slice(prefix.length));
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => ["map", "prefix", "else"].includes(k)) &&
      (value.map === undefined || dictionary(value.map)) &&
      (value.prefix === undefined || dictionary(value.prefix)) &&
      (value.else === undefined || typeof value.else === "string") &&
      (Object.keys(value.map ?? {}).length || Object.keys(value.prefix ?? {}).some(Boolean))
    )
      parsed = value;
  } catch {
    // Cache parse failures too. A malformed imported rule may apply to every row.
    parsed = null;
  }
  if (cache.size >= 32) cache.clear();
  cache.set(template, parsed);
  return parsed;
}
export function isColumnRuleTemplate(template: string) {
  const clean = template.trim();
  return clean.startsWith(prefix) || clean === "@rules";
}
export function validColumnRuleTemplate(template: string) {
  return !isColumnRuleTemplate(template) || !!parse(template);
}
export function columnRuleTemplate(template: string, text: string) {
  const rule = parse(template);
  if (!rule) return;
  if (rule.map && Object.prototype.hasOwnProperty.call(rule.map, text)) return rule.map[text];
  let longest: string | undefined;
  for (const start of Object.keys(rule.prefix ?? {})) {
    if (start && text.startsWith(start) && start.length > (longest?.length ?? 0)) longest = start;
  }
  return longest ? rule.prefix?.[longest] : rule.else;
}

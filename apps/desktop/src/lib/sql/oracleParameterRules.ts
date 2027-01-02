export interface OracleParameterRule {
  name: string;
  template: string;
}

// Only allow a single value slot and known Oracle temporal conversions. Settings can
// come from a transfer file, so rules must never behave like arbitrary raw SQL.
const literal = /^(?:DATE|TIMESTAMP) +\{value\}$/i;
// Implicit CAST from text depends on session NLS settings. Require an explicit format for functions.
const conversion = /^(?:TO_DATE|TO_TIMESTAMP(?:_TZ)?) *\( *\{value\} *, *'[a-z0-9 _:/.,+"-]{1,128}' *\)$/i;

export function validOracleParameterRule(rule: unknown): rule is OracleParameterRule {
  if (!rule || typeof rule !== "object") return false;
  const { name, template } = rule as Partial<OracleParameterRule>;
  if (typeof name !== "string" || !name || name.trim() !== name || name.length > 48 || /[\r\n]/.test(name) || ["date", "timestamp"].includes(name.toLowerCase())) return false;
  return typeof template === "string" && template.length <= 192 && template.includes("{value}") && (literal.test(template) || conversion.test(template));
}

export function normalizeOracleParameterRules(input: unknown): OracleParameterRule[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const result: OracleParameterRule[] = [];
  for (const rule of input) {
    if (!validOracleParameterRule(rule) || seen.has(rule.name.toLowerCase())) continue;
    seen.add(rule.name.toLowerCase());
    result.push({ name: rule.name, template: rule.template });
  }
  return result;
}

export function validOracleParameterRules(input: unknown): boolean {
  return Array.isArray(input) && normalizeOracleParameterRules(input).length === input.length;
}

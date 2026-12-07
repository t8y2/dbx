export type SqlBracedParameterSyntax = "shell" | "mybatis";

export interface SqlBracedParameter {
  key: string;
  name: string;
  syntax: SqlBracedParameterSyntax;
  token: string;
  start: number;
  end: number;
}

export interface SqlBracedParameterOptions {
  enabledSyntaxes?: readonly string[];
}

export const MYBATIS_BRACED_PARAMETER_OPTIONS: Readonly<SqlBracedParameterOptions> = {
  enabledSyntaxes: ["mybatis"],
};

const BRACED_PARAMETER_PATTERN = /([#$])\{\s*([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)\s*\}/uy;

export function isMyBatisParameterSyntaxEnabled(options?: SqlBracedParameterOptions): boolean {
  return !options?.enabledSyntaxes || options.enabledSyntaxes.includes("mybatis");
}

export function readSqlBracedParameterAt(sql: string, start: number, options?: SqlBracedParameterOptions): SqlBracedParameter | null {
  const ch = sql[start];
  if ((ch !== "$" && ch !== "#") || sql[start + 1] !== "{") return null;
  const syntax: SqlBracedParameterSyntax = ch === "$" ? "shell" : "mybatis";
  if (options?.enabledSyntaxes && !options.enabledSyntaxes.includes(syntax)) return null;

  BRACED_PARAMETER_PATTERN.lastIndex = start;
  const match = BRACED_PARAMETER_PATTERN.exec(sql);
  if (!match) return null;

  const token = match[0];
  const name = match[2];
  return { key: name, name, syntax, token, start, end: start + token.length };
}

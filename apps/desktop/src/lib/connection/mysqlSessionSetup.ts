import { parameterIsSecret, parseConnectionParameters, patchConnectionParameter } from "./connectionParameterDocument";

const userVariable = /^@([a-z_][a-z0-9_]*)\s*=\s*(-?\d{1,65})$/i;
const supportedTimezone = /^(?:UTC|SYSTEM|[+-](?:0?\d|1[0-3]):[0-5]\d|\+14:00)$/i;

// 驱动在建连和连接池重置时按参数分组设置会话，不能把任意 SQL 当作初始化队列。
export function writeMysqlSessionScript(source: string, script: string): string | undefined {
  let charset: string | null = null;
  let timezone: string | null = null;
  const variables = new Map<string, string>();
  for (const input of script.split(/\r?\n/)) {
    const line = input.trim().replace(/;$/, "").trimEnd();
    if (!line) continue;
    const names = /^SET\s+NAMES\s+('?)(utf8mb4|utf8)\1$/i.exec(line);
    if (names && charset === null) {
      charset = names[2]!;
      continue;
    }
    const zone = /^SET\s+(?:SESSION\s+)?time_zone\s*=\s*'([^']+)'$/i.exec(line);
    if (zone && timezone === null && supportedTimezone.test(zone[1]!)) {
      timezone = zone[1]!.replace(/^([+-])(?=\d:)/, (sign) => sign + "0");
      continue;
    }
    const variable = /^SET\s+(.+)$/i.exec(line)?.[1]?.match(userVariable);
    if (!variable || parameterIsSecret(variable[1]!) || variables.has(variable[1]!.toLowerCase())) return;
    variables.set(variable[1]!.toLowerCase(), `@${variable[1]}=${variable[2]}`);
  }
  const options = { caseInsensitive: true };
  const withCharset = patchConnectionParameter(source, "charset", charset, options);
  const withTimezone = patchConnectionParameter(withCharset, "time_zone", timezone, options);
  return patchConnectionParameter(withTimezone, "sessionVariables", variables.size ? [...variables.values()].join(",") : null, options);
}

// 旧参数不能无损表示时只保留原来的表格和文本入口，避免切换视图时覆盖原值。
export function mysqlSessionScript(source: string): string | undefined {
  const document = parseConnectionParameters(source);
  if (document.issues.length || source.includes("#")) return;
  const values = new Map<string, string>();
  for (const entry of document.entries) {
    const key = entry.key.toLowerCase();
    if (["datacharset", "timezone", "time-zone", "forceconnectiontimezonetosession"].includes(key)) return;
    if (!["charset", "time_zone", "sessionvariables"].includes(key)) continue;
    if (values.has(key) || !entry.value) return;
    values.set(key, entry.value);
  }
  const lines: string[] = [];
  if (values.has("charset")) lines.push(`SET NAMES ${values.get("charset")};`);
  if (values.has("time_zone")) lines.push(`SET time_zone = '${values.get("time_zone")}';`);
  if (values.has("sessionvariables")) {
    for (const assignment of values.get("sessionvariables")!.split(",")) {
      const variable = userVariable.exec(assignment);
      if (!variable) return;
      lines.push(`SET @${variable[1]} = ${variable[2]};`);
    }
  }
  const script = lines.join("\n");
  return writeMysqlSessionScript(source, script) === source ? script : undefined;
}

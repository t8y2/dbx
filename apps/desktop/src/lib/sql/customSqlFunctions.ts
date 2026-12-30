import { isKnownDatabaseType } from "@/lib/database/databaseDriverManifest";
import type { DatabaseType } from "@/types/database";

export type CustomSqlFunctions = Map<DatabaseType, Map<string, string[]>>;

export function parseCustomSqlFunctions(text: string) {
  const signatures: CustomSqlFunctions = new Map();
  const invalidLines: number[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const match = /^([\w-]+)\s*:\s*([a-z_]\w*)\s*\(([^()]*)\)$/i.exec(line.trim());
    const database = match?.[1].toLowerCase() ?? "";
    const parameters = match?.[3].trim() ? match[3].split(",").map((value) => value.trim()) : [];
    // 参数会作为补全占位符插入，只允许名称，避免把模板或表达式当作参数。
    if (!match || !isKnownDatabaseType(database) || parameters.some((name) => !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name))) {
      invalidLines.push(index + 1);
      continue;
    }
    const functions = signatures.get(database) ?? new Map<string, string[]>();
    functions.set(match[2].toUpperCase(), parameters);
    signatures.set(database, functions);
  }
  return { signatures, invalidLines };
}

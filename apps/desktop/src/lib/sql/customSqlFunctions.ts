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

export function customSqlFunctionsForEditor(signatures: CustomSqlFunctions, connectionType?: DatabaseType, dialect?: DatabaseType): CustomSqlFunctions {
  if (!connectionType || !dialect || connectionType === dialect || !signatures?.size) return signatures;
  // 仅合并兼容模式和驱动映射。Doris等借用MySQL协议的独立数据库仍按自身类型匹配。
  if (connectionType !== "kingbase" && connectionType !== "gbase" && connectionType !== "gbase8s" && connectionType !== "jdbc") return signatures;
  const configured = signatures.get(connectionType);
  if (!configured) return signatures;

  // 当前连接的同名签名优先，不改写其他编辑器共享的方言配置。
  const merged = new Map(signatures.get(dialect));
  for (const [name, parameters] of configured) merged.set(name, parameters);
  return new Map([
    [dialect, merged],
    [connectionType, merged],
  ]);
}

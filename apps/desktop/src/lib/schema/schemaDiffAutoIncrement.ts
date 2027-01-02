import type { SchemaDiffSessionConfig } from "@/composables/useSchemaDiffSession";
import type { SchemaDiffPreparationOptions } from "./schemaDiff";

export function supportsSchemaCounters(type?: string, profile?: string) {
  return type === "mysql" && ["", "mysql", "mariadb"].includes(profile?.trim().toLowerCase() ?? "");
}

/** Use a fresh snapshot for each comparison, including repeated comparisons on a pooled connection. */
export function createSchemaCounters(config: SchemaDiffSessionConfig): SchemaDiffPreparationOptions["autoIncrement"] {
  const mode = config.options.autoIncrementMode;
  if (!config.options.tables || (mode !== "reset" && mode !== "sync")) return;
  if (!supportsSchemaCounters(config.sourceDbType, config.sourceDriverProfile) || !supportsSchemaCounters(config.targetDbType, config.targetDriverProfile)) return;
  // A database may legitimately have tables called "constructor" or "__proto__".
  return { mode, source: Object.create(null), target: Object.create(null) };
}

export function recordSchemaCounter(counters: Record<string, string>, table: string, value: string | null) {
  if (value === null) return;
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n) throw new Error("Invalid AUTO_INCREMENT value");
  counters[table] = value;
}

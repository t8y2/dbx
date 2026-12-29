import type { SchemaDiffCompareOptions } from "@/types/schemaDiff";
import type { DatabaseType } from "@/types/database";
import { gaussdbConnectionMode, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { schemaDiffRoutineObjectTypesIntersection } from "@/lib/database/databaseObjectCapabilities";

export type SchemaDiffProgressPhase = "loading-table-lists" | "loading-source-details" | "loading-target-details" | "loading-extra-objects" | "comparing" | "generating" | "complete";

export type SchemaDiffNextProgressStep = "nextSourceDetails" | "nextTargetDetails" | "nextExtraObjects" | "nextComparing" | "nextGenerating" | "nextComplete";

export function isSchemaDiffPostgresLike(dbType: string | null | undefined): boolean {
  const normalizedDbType = (dbType || "").toLowerCase();
  return normalizedDbType === "postgres" || normalizedDbType === "opengauss";
}

/** These compatibility modes share the product name but not the PG sequence path. */
export function usesSchemaDiffMysqlSequenceMode(connection: JdbcDialectConnection | undefined, databaseQuote?: string): boolean {
  return gaussdbConnectionMode(connection) === "m-jdbc" || ((connection?.db_type === "kingbase" || connection?.db_type === "gaussdb") && databaseQuote === "`");
}

/** An unsupported source can return an empty catalog, making every target sequence look removed. */
export function shouldLoadSchemaDiffSequences(sourceDbType: string | null | undefined, targetDbType: string | null | undefined, options: Pick<SchemaDiffCompareOptions, "sequences">): boolean {
  if (!options.sequences) return false;
  const source = sourceDbType?.toLowerCase();
  const target = targetDbType?.toLowerCase();
  const supportsSequences = (type?: string) => isSchemaDiffPostgresLike(type) || type === "gaussdb" || type === "kingbase";
  return supportsSequences(target) && (supportsSequences(source) || source === "vastbase" || source === "kwdb");
}

export function shouldLoadSchemaDiffExtraObjects(dbType: string | null | undefined, options: Pick<SchemaDiffCompareOptions, "functions" | "sequences" | "rules" | "owners">, sourceDbType: string | null | undefined = dbType): boolean {
  return shouldLoadSchemaDiffSequences(sourceDbType, dbType, options) || (isSchemaDiffPostgresLike(dbType) && (options.functions || options.rules || options.owners));
}

/** True when session will load routines via listFunctions for a supported source/target pair. */
export function shouldLoadSchemaDiffRoutines(sourceDbType: string | null | undefined, targetDbType: string | null | undefined, options: Pick<SchemaDiffCompareOptions, "functions"> & Partial<Pick<SchemaDiffCompareOptions, "routineObjectKinds">>): boolean {
  if (!options.functions) return false;
  return schemaDiffRoutineObjectTypesIntersection(sourceDbType as DatabaseType | undefined, targetDbType as DatabaseType | undefined, options.routineObjectKinds).length > 0;
}

/** Unified extra-object progress phase used by session + dialog next-step hints. */
export function shouldLoadSchemaDiffExtraObjectPhase(sourceDbType: string | null | undefined, targetDbType: string | null | undefined, options: Pick<SchemaDiffCompareOptions, "functions" | "sequences" | "rules" | "owners"> & Partial<Pick<SchemaDiffCompareOptions, "routineObjectKinds">>): boolean {
  return shouldLoadSchemaDiffExtraObjects(targetDbType, options, sourceDbType) || shouldLoadSchemaDiffRoutines(sourceDbType, targetDbType, options);
}

export function getSchemaDiffNextProgressStep(phase: SchemaDiffProgressPhase | undefined, hasExtraObjectPhase: boolean): SchemaDiffNextProgressStep | null {
  switch (phase) {
    case "loading-table-lists":
      return "nextSourceDetails";
    case "loading-source-details":
      return "nextTargetDetails";
    case "loading-target-details":
      return hasExtraObjectPhase ? "nextExtraObjects" : "nextComparing";
    case "loading-extra-objects":
      return "nextComparing";
    case "comparing":
      return "nextGenerating";
    case "generating":
      return "nextComplete";
    default:
      return null;
  }
}

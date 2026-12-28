import type { DatabaseType } from "@/types/database";
import * as api from "@/lib/backend/api";

export type BuildViewDdlInput = {
  databaseType?: DatabaseType;
  schema?: string | null;
  name: string;
  source: string;
  /** Driver-reported identifier quote (e.g. `` ` `` for Kingbase MySQL compat). */
  identifierQuote?: string;
};

export function buildViewDdl(input: BuildViewDdlInput): Promise<string> {
  return api.buildViewDdlSql(input);
}

/** Mirrors `PostgresViewColumnChangeKind` in `dbx-sql-core::object_source_sql::postgres_view_rebuild`. */
export type PostgresViewColumnChangeKind = "added" | "removed" | "renamed" | "retyped" | "reordered";

export type PostgresViewColumnChange = {
  kind: PostgresViewColumnChangeKind;
  from?: string;
  to?: string;
  fromDataType?: string;
  toDataType?: string;
};

/** Catalog facts a rebuild drops together with the view (#15981). */
export type PostgresViewRebuildImpact = {
  owner?: string;
  /** `role=PRIVILEGE` entries, `PUBLIC` for the pseudo-role. */
  grants: string[];
  /** View columns that carry a comment; the comments themselves are re-created by the user. */
  columnComments: string[];
  /** Rules other than the implicit `_RETURN`, e.g. legacy `CREATE RULE ... INSTEAD OF`. */
  rules: string[];
};

export type PostgresViewSavePlan = {
  needsRebuild: boolean;
  changes: PostgresViewColumnChange[];
  impact: PostgresViewRebuildImpact;
  /** `schema.view` entries that select from this view; they are dropped and recreated. */
  dependents: string[];
  /**
   * Materialized views that select from this view. A rebuild cannot recreate them safely, so the
   * save is refused while any is present.
   */
  blockers: string[];
  /** Statements that rebuild the view in one transaction; empty when no rebuild is needed. */
  rebuildSql: string[];
  replaceSql: string;
};

export type PlanPostgresViewSaveInput = {
  connectionId: string;
  database: string;
  schema: string;
  name: string;
  source: string;
  identifierQuote?: string | null;
};

export function planPostgresViewSave(input: PlanPostgresViewSaveInput): Promise<PostgresViewSavePlan> {
  return api.planPostgresViewSave(input);
}

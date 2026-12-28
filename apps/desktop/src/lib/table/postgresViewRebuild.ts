import type { DatabaseType, ObjectSourceKind } from "@/types/database";
import i18n from "@/i18n";
import { planPostgresViewSave, type PostgresViewColumnChange, type PostgresViewSavePlan } from "@/lib/table/viewDdl";

/** Engines where `CREATE OR REPLACE VIEW` enforces the existing column list. Mirrors the Rust side. */
const postgresViewRebuildTypes = new Set<DatabaseType>(["postgres", "opengauss", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase"]);

export function supportsPostgresViewRebuild(databaseType: DatabaseType | undefined, objectType: ObjectSourceKind): boolean {
  return objectType === "VIEW" && !!databaseType && postgresViewRebuildTypes.has(databaseType);
}

/** Typed wrapper so every call site gets a plain string instead of vue-i18n's message type. */
function translate(key: string, values: Record<string, unknown> = {}): string {
  return String(i18n.global.t(key, values));
}

/** One difference between the saved view and the edited source, in the user's language. */
export function describePostgresViewColumnChange(change: PostgresViewColumnChange): string {
  switch (change.kind) {
    case "added":
      return translate("objects.postgresViewChangeAdded", { column: change.to ?? "" });
    case "removed":
      return translate("objects.postgresViewChangeRemoved", { column: change.from ?? "" });
    case "renamed":
      return translate("objects.postgresViewChangeRenamed", { from: change.from ?? "", to: change.to ?? "" });
    case "retyped":
      return translate("objects.postgresViewChangeRetyped", { column: change.from ?? "", from: change.fromDataType ?? "", to: change.toDataType ?? "" });
    case "reordered":
      return translate("objects.postgresViewChangeReordered", { from: change.from ?? "", to: change.to ?? "" });
    default:
      return change.kind;
  }
}

/**
 * The confirmation text shown before a view rebuild (#15981).
 *
 * PostgreSQL refuses `CREATE OR REPLACE VIEW` when an existing column changes type, name or
 * position, and the only way forward is to drop and recreate the view, which silently discards
 * everything attached to it. Listing what is about to be lost is the point of this dialog.
 */
export function buildPostgresViewRebuildMessage(plan: PostgresViewSavePlan): string {
  const t = translate;
  const sections: string[] = [t("objects.postgresViewRebuildIntro")];
  sections.push(plan.changes.map((change) => `- ${describePostgresViewColumnChange(change)}`).join("\n"));

  const loss: string[] = [];
  if (plan.dependents.length) loss.push(t("objects.postgresViewRebuildDependents", { objects: plan.dependents.join(", ") }));
  if (plan.impact.owner) loss.push(t("objects.postgresViewRebuildOwner", { owner: plan.impact.owner }));
  if (plan.impact.grants.length) loss.push(t("objects.postgresViewRebuildGrants", { grants: plan.impact.grants.join(", ") }));
  if (plan.impact.columnComments.length) {
    loss.push(t("objects.postgresViewRebuildColumnComments", { columns: plan.impact.columnComments.join(", ") }));
  }
  if (plan.impact.rules.length) loss.push(t("objects.postgresViewRebuildRules", { rules: plan.impact.rules.join(", ") }));
  if (loss.length) sections.push(`${t("objects.postgresViewRebuildLoss")}\n${loss.map((line) => `- ${line}`).join("\n")}`);
  sections.push(t("objects.postgresViewRebuildOutro"));
  return sections.join("\n\n");
}

export type PostgresViewRebuildPlan = PostgresViewSavePlan;

/** Title and body for the rebuild confirmation dialog. */
export function buildPostgresViewRebuildRequest(plan: PostgresViewSavePlan, viewName: string): { title: string; message: string; confirmLabel: string } {
  const t = translate;
  return {
    title: t("objects.postgresViewRebuildTitle", { name: viewName }),
    message: buildPostgresViewRebuildMessage(plan),
    confirmLabel: t("objects.postgresViewRebuildConfirm"),
  };
}

/**
 * Asks the backend whether saving `source` keeps the existing column list.
 *
 * Returns `null` when this engine or object does not need the check, or when planning failed:
 * a planning failure must not block the save, it only means the user keeps the old behaviour
 * of seeing PostgreSQL's own error.
 */
export async function planPostgresViewRebuild(input: { connectionId: string; database: string; databaseType: DatabaseType; objectType: ObjectSourceKind; schema: string; name: string; source: string }): Promise<PostgresViewRebuildPlan | null> {
  if (!supportsPostgresViewRebuild(input.databaseType, input.objectType)) return null;
  try {
    return await planPostgresViewSave({
      connectionId: input.connectionId,
      database: input.database,
      schema: input.schema,
      name: input.name,
      source: input.source,
    });
  } catch {
    return null;
  }
}

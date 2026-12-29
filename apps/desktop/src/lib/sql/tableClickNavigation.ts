import type { ObjectSourceKind } from "@/types/database";

/** Object-level targets for the "Ctrl/Cmd+Click Table" navigation setting. */
export type TableClickNavigationSetting = "data" | "structure" | "ddl";

/**
 * What a Ctrl/Cmd+click on an object in the SQL editor should do.
 *
 * - `data`: open the object's table surface (data, structure, or DDL tab per setting).
 * - `dialog`: open the definition/source dialog for `objectType`.
 */
export type TableClickAction = { kind: "data" } | { kind: "dialog"; objectType: ObjectSourceKind };

/**
 * Views and materialized views have both a definition and a data surface, so
 * they follow the navigation setting: `ddl` and `structure` open the definition
 * dialog (views do not have an editable table structure tab), while `data`
 * opens the data view. Every other source kind (sequence, synonym, trigger, ...)
 * has no data surface and keeps opening its definition dialog, which is also
 * the historical behavior. Objects without a source kind are plain tables and
 * route to the selected table surface in the caller.
 */
export function resolveTableClickAction(sourceKind: ObjectSourceKind | undefined, setting: TableClickNavigationSetting): TableClickAction {
  if (!sourceKind) return { kind: "data" };
  if (sourceKind === "VIEW" || sourceKind === "MATERIALIZED_VIEW") {
    return setting === "ddl" || setting === "structure" ? { kind: "dialog", objectType: sourceKind } : { kind: "data" };
  }
  return { kind: "dialog", objectType: sourceKind };
}

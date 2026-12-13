import type { QueryTab } from "@/types/database";

/**
 * Which object an open source tab shows, and whether a given target is that same
 * object.
 *
 * Compiling one object has to update exactly the tabs that show it -- and only
 * those. Name plus owner is not enough: the same package can be open through a
 * test and a production connection, a package and its body share a name, and the
 * same name can live in another database or catalog. Every caller therefore
 * matches on the full identity: connection, database, catalog, owner, kind, name.
 */
export interface ObjectSourceTarget {
  connectionId: string;
  database: string;
  catalog?: string | null;
  schema?: string | null;
  /** Tree spelling (`package-body`) or tab spelling (`PACKAGE_BODY`). */
  objectType: string;
  name: string;
}

/**
 * The tree spells object kinds `package-body` where tabs and rows use
 * `PACKAGE_BODY`; compare them in one spelling so both entry points agree.
 */
export function normalizeObjectSourceKind(type: string): string {
  return type.toLowerCase().replaceAll("_", "-");
}

type MatchableTab = Pick<QueryTab, "connectionId" | "database" | "catalog" | "schema" | "objectSource">;

/** True when `tab` shows exactly the object `target` describes. */
export function objectSourceTabMatches(tab: MatchableTab, target: ObjectSourceTarget): boolean {
  const source = tab.objectSource;
  if (!source) return false;
  if (tab.connectionId !== target.connectionId) return false;
  if ((tab.database ?? "") !== (target.database ?? "")) return false;
  if ((tab.catalog ?? "") !== (target.catalog ?? "")) return false;
  const owner = source.schema || tab.schema || tab.database;
  if ((owner ?? "") !== (target.schema || target.database)) return false;
  if (normalizeObjectSourceKind(source.objectType) !== normalizeObjectSourceKind(target.objectType)) return false;
  return source.name === target.name;
}

import * as api from "@/lib/backend/api";
import { databaseObjectTreeQuerySchema } from "@/lib/database/databaseFeatureSupport";
import { normalizeSidebarObjectKind, sidebarObjectKindsForDatabase, type SidebarObjectKind } from "@/lib/database/databaseObjectCapabilities";
import { oracleTriggerReadOptions } from "@/lib/database/oracleTriggerIdentity";
import type { DatabaseType } from "@/types/database";
import { qualifiedObjectName, type DictionaryTable } from "./dataDictionary";

export type DictionaryCatalogKind = "PROCEDURE" | "FUNCTION" | "TRIGGER";

export interface DictionaryCatalogObject {
  kind: DictionaryCatalogKind;
  name: string;
  note?: string | null;
  details?: string | null;
}

export async function collectDictionaryHtmlCatalog(
  connectionId: string,
  databaseType: DatabaseType | undefined,
  tables: ReadonlyArray<DictionaryTable>,
  scopes: ReadonlyArray<{ database: string; schema: string }>,
  onReadError: (scope: string, error: unknown) => void,
): Promise<DictionaryCatalogObject[]> {
  const results: DictionaryCatalogObject[] = [];
  const routineKinds = sidebarObjectKindsForDatabase(databaseType).filter((kind): kind is Extract<SidebarObjectKind, "PROCEDURE" | "FUNCTION" | "FUNCTION_INTERNAL" | "FUNCTION_UDF"> => kind === "PROCEDURE" || kind === "FUNCTION" || kind === "FUNCTION_INTERNAL" || kind === "FUNCTION_UDF");
  if (routineKinds.length) {
    for (const { database, schema } of scopes) {
      try {
        const objects = await api.listObjects(connectionId, database, databaseObjectTreeQuerySchema(databaseType, database, schema), routineKinds);
        for (const object of objects) {
          const kind = normalizeSidebarObjectKind(object.object_type);
          if (kind !== "PROCEDURE" && kind !== "FUNCTION" && kind !== "FUNCTION_INTERNAL" && kind !== "FUNCTION_UDF") continue;
          const qualified = qualifiedObjectName({ database, schema: object.schema || schema, name: object.name });
          results.push({ kind: kind === "PROCEDURE" ? kind : "FUNCTION", name: object.signature ? `${qualified}(${object.signature})` : qualified, note: object.comment });
        }
      } catch (error) {
        onReadError([database, schema].filter(Boolean).join("."), error);
      }
    }
  }
  // Triggers are documented against the exported relation, even for engines that
  // do not show a schema-level trigger group in the sidebar.
  const exactTriggerOptions = oracleTriggerReadOptions(databaseType);
  for (const table of tables) {
    if (table.kind === "MATERIALIZED_VIEW") continue;
    const scope = qualifiedObjectName(table);
    try {
      const schema = table.schema || (databaseType === "spanner" ? "" : table.database);
      const triggers = exactTriggerOptions ? await api.listTriggers(connectionId, table.database, schema, table.name, undefined, exactTriggerOptions) : await api.listTriggers(connectionId, table.database, schema, table.name);
      for (const trigger of triggers) {
        results.push({ kind: "TRIGGER", name: `${scope} / ${trigger.name}`, note: trigger.comment, details: [trigger.timing, trigger.event, trigger.level].filter(Boolean).join(" ") });
      }
    } catch (error) {
      onReadError(scope, error);
    }
  }
  return results;
}

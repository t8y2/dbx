import * as api from "@/lib/backend/api";
import { isSchemaAware } from "@/lib/database/databaseFeatureSupport";
import { normalizeSidebarObjectKind, sidebarObjectKindsForDatabase } from "@/lib/database/databaseObjectCapabilities";
import { connectionDatabaseMetadataSchema, connectionObjectTreeQuerySchema, effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { oracleTriggerObjectReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { mapWithConcurrency } from "@/lib/schema/schemaDiffMetadataLoad";
import { dictionaryCatalogDatabaseType, qualifiedObjectName, type DictionaryTable } from "./dataDictionary";

export type DictionaryCatalogKind = "PROCEDURE" | "FUNCTION" | "TRIGGER";

export interface DictionaryCatalogObject {
  kind: DictionaryCatalogKind;
  name: string;
  note?: string | null;
  details?: string | null;
}

export async function collectDictionaryHtmlCatalog(
  connectionId: string,
  connection: JdbcDialectConnection | undefined,
  tables: ReadonlyArray<DictionaryTable>,
  scopes: ReadonlyArray<{ database: string; schema: string }>,
  onReadError: (scope: string, error: unknown) => void,
): Promise<DictionaryCatalogObject[]> {
  const databaseType = effectiveDatabaseTypeForConnection(connection);
  const schemaAware = isSchemaAware(dictionaryCatalogDatabaseType(connection));
  const routineKinds = sidebarObjectKindsForDatabase(databaseType).filter((kind) => kind === "PROCEDURE" || kind === "FUNCTION" || kind === "FUNCTION_INTERNAL" || kind === "FUNCTION_UDF");
  // Match the snapshot's small metadata fan-out; SQL Server shares a serialized session.
  const concurrency = databaseType === "sqlserver" ? 1 : 2;
  async function read(scope: string, load: () => Promise<DictionaryCatalogObject[]>): Promise<DictionaryCatalogObject[]> {
    try {
      return await load();
    } catch (error) {
      onReadError(scope, error);
      return [];
    }
  }

  const routines = await mapWithConcurrency(routineKinds.length ? scopes : [], concurrency, ({ database, schema }) =>
    read([database, schema].filter(Boolean).join("."), async () => {
      const querySchema = schemaAware && schema ? schema : connectionObjectTreeQuerySchema(connection, database, schema);
      const objects = await api.listObjects(connectionId, database, querySchema, routineKinds);
      return objects.flatMap((object): DictionaryCatalogObject[] => {
        const kind = normalizeSidebarObjectKind(object.object_type);
        if (kind !== "PROCEDURE" && kind !== "FUNCTION" && kind !== "FUNCTION_INTERNAL" && kind !== "FUNCTION_UDF") return [];
        // Flat engines can return their database name as the object's schema.
        const qualified = qualifiedObjectName({ database, schema: schemaAware ? object.schema || schema : "", name: object.name });
        return [{ kind: kind === "PROCEDURE" ? kind : "FUNCTION", name: object.signature ? `${qualified}(${object.signature})` : qualified, note: object.comment }];
      });
    }),
  );

  // Triggers are documented against the exported relation, even for engines that
  // do not show a schema-level trigger group in the sidebar.
  const exactTriggerOptions = oracleTriggerObjectReadOptions(connection, ["TRIGGER"]);
  const triggers = await mapWithConcurrency(
    tables.filter((table) => table.kind !== "MATERIALIZED_VIEW"),
    concurrency,
    (table) => {
      const scope = qualifiedObjectName(table);
      return read(scope, async () => {
        const schema = connectionDatabaseMetadataSchema(connection, table.database, table.schema ?? undefined);
        const entries = exactTriggerOptions ? await api.listTriggers(connectionId, table.database, schema, table.name, undefined, exactTriggerOptions) : await api.listTriggers(connectionId, table.database, schema, table.name);
        return entries.map((trigger) => ({ kind: "TRIGGER", name: `${scope} / ${trigger.name}`, note: trigger.comment, details: [trigger.timing, trigger.event, trigger.level].filter(Boolean).join(" ") }));
      });
    },
  );
  return [...routines.flat(), ...triggers.flat()];
}

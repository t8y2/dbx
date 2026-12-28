import * as api from "@/lib/backend/api";
import { SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY } from "@/lib/connection/sqlServerLegacyCompatibility";
import { isSchemaAware } from "@/lib/database/databaseFeatureSupport";
import { normalizeSidebarObjectKind, sidebarObjectKindsForDatabase } from "@/lib/database/databaseObjectCapabilities";
import { connectionDatabaseMetadataSchema, connectionObjectTreeQuerySchema, effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { oracleTriggerObjectReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { mapWithConcurrency } from "@/lib/schema/schemaDiffMetadataLoad";
import type { DatabaseType, TriggerInfo } from "@/types/database";
import { dictionaryCatalogDatabaseType, qualifiedObjectName, type DictionaryTable } from "./dataDictionary";

export type DictionaryCatalogKind = "PROCEDURE" | "FUNCTION" | "TRIGGER";

export interface DictionaryCatalogObject {
  kind: DictionaryCatalogKind;
  name: string;
  note?: string | null;
  details?: string | null;
}

// StandardJdbcMetadata and unsupported providers return [] without querying triggers.
// Only trust an empty result on known native readers, never an inferred JDBC dialect.
const nativeTriggerReaders = new Set<DatabaseType>(["mysql", "postgres", "sqlite", "rqlite", "turso", "cloudflare-d1", "sqlserver"]);

export async function collectDictionaryHtmlCatalog(
  connectionId: string,
  connection: JdbcDialectConnection | undefined,
  tables: ReadonlyArray<DictionaryTable>,
  scopes: ReadonlyArray<{ database: string; schema: string }>,
  onReadError: (scope: string, error: unknown, source: "routines" | "triggers") => void,
): Promise<{ catalog: DictionaryCatalogObject[]; showTriggerCount: boolean; showRoutineCount: boolean }> {
  const databaseType = effectiveDatabaseTypeForConnection(connection);
  const schemaAware = isSchemaAware(dictionaryCatalogDatabaseType(connection));
  const routineKinds = sidebarObjectKindsForDatabase(databaseType).filter((kind) => kind === "PROCEDURE" || kind === "FUNCTION" || kind === "FUNCTION_INTERNAL" || kind === "FUNCTION_UDF");
  // Match the snapshot's small metadata fan-out; SQL Server shares a serialized session.
  const concurrency = databaseType === "sqlserver" ? 1 : 2;
  async function read(source: "routines" | "triggers", scope: string, load: () => Promise<DictionaryCatalogObject[]>): Promise<DictionaryCatalogObject[] | null> {
    try {
      return await load();
    } catch (error) {
      onReadError(scope, error, source);
      return null;
    }
  }

  const routines = await mapWithConcurrency(routineKinds.length ? scopes : [], concurrency, ({ database, schema }) =>
    read("routines", [database, schema].filter(Boolean).join("."), async () => {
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
      return read("triggers", scope, async () => {
        const schema = connectionDatabaseMetadataSchema(connection, table.database, table.schema ?? undefined);
        const entries = exactTriggerOptions ? await api.listTriggers(connectionId, table.database, schema, table.name, undefined, exactTriggerOptions) : await api.listTriggers(connectionId, table.database, schema, table.name);
        // PostgreSQL returns one row per event. Trigger names are unique only within a relation.
        const byName = new Map<string, { trigger: TriggerInfo; events: Set<string> }>();
        for (const trigger of entries) {
          const group = byName.get(trigger.name) ?? { trigger, events: new Set<string>() };
          if (trigger.event) group.events.add(trigger.event);
          byName.set(trigger.name, group);
        }
        return Array.from(byName.values(), ({ trigger, events }) => ({
          kind: "TRIGGER",
          name: `${scope} / ${trigger.name}`,
          note: trigger.comment,
          details: [trigger.timing, [...events].join(" OR "), trigger.level].filter(Boolean).join(" "),
        }));
      });
    },
  );
  const entries = triggers.flatMap((items) => items ?? []);
  const reliableEmpty = !!connection?.db_type && nativeTriggerReaders.has(connection.db_type) && connection.driver_profile?.trim().toLowerCase() !== SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY;
  const showTriggerCount = triggers.length > 0 && triggers.every((items) => items !== null) && (entries.length > 0 || reliableEmpty);
  const showRoutineCount = routines.every((items) => items !== null);
  return { catalog: [...routines.flatMap((items) => items ?? []), ...entries], showTriggerCount, showRoutineCount };
}

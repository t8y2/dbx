import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";
import type { ConnectionConfig } from "@/types/database";
import type { TableMetadataBatchEntry, TableMetadataBatchRequest } from "@/lib/backend/tauri";
import { diagramIdentityKey, diagramIndexes, type DiagramTableIdentity } from "./diagramMetadataLoader";
import type { DiagramTable } from "./erDiagram";

const POSTGRES_BATCH_SIZE = 64;

export function supportsDiagramMetadataBatch(config: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined, catalog?: string): boolean {
  return !catalog && isNativePostgresProfile(config?.db_type, config?.driver_profile);
}

type Candidate = DiagramTableIdentity & { comment?: string | null };
type Facets = Omit<TableMetadataBatchEntry, "table">;
interface Options {
  connectionId: string;
  database: string;
  active: () => boolean;
  concurrency: number;
  readBatch?: (request: TableMetadataBatchRequest) => Promise<TableMetadataBatchEntry[]>;
  readOne: (table: Candidate) => Promise<Facets>;
  readComment?: (table: Candidate) => Promise<string | null>;
  onProgress?: (loaded: number) => void;
  onError: (table: Candidate, error: unknown) => void;
  keepFailed: boolean;
}

// The bulk endpoint returns only complete relations, potentially out of order.
// Retry omissions and unsupported servers using the same bounded per-table path.
export async function loadDiagramTableBatches(tables: Candidate[], options: Options): Promise<DiagramTable[]> {
  const result: DiagramTable[] = [];
  let bulk = options.readBatch;
  const parallel = Math.max(1, Math.floor(options.concurrency));
  for (let start = 0; start < tables.length && options.active();) {
    const group = tables.slice(start, start + (bulk ? POSTGRES_BATCH_SIZE : parallel));
    start += group.length;
    const available = new Map<string, Facets>();
    if (bulk && group.length > 1) {
      try {
        const entries = await bulk({ connectionId: options.connectionId, database: options.database, tables: group.map(({ schema, name }) => ({ schema, name })) });
        for (const { table, ...facets } of entries) available.set(diagramIdentityKey(table), facets);
        if (!entries.length) bulk = undefined;
      } catch {
        // Older web/desktop servers have no batch endpoint.
        bulk = undefined;
      }
    }
    for (let i = 0; i < group.length && options.active(); i += parallel) {
      const chunk = group.slice(i, i + parallel);
      const outcomes = await Promise.allSettled(
        chunk.map(async (table) => {
          const [facets, comment] = await Promise.all([available.get(diagramIdentityKey(table)) ?? options.readOne(table), table.comment === undefined && options.readComment ? options.readComment(table).catch(() => null) : (table.comment ?? null)]);
          return { ...table, comment, columns: facets.columns, foreignKeys: facets.foreignKeys, indexes: diagramIndexes(facets.indexes) };
        }),
      );
      if (!options.active()) return result;
      outcomes.forEach((outcome, index) => {
        if (outcome.status === "fulfilled") result.push(outcome.value);
        else {
          const table = chunk[index];
          options.onError(table, outcome.reason);
          if (options.keepFailed) result.push({ ...table, comment: table.comment ?? null, columns: [], indexes: [], foreignKeys: [] });
        }
      });
      options.onProgress?.(result.length);
    }
  }
  return result;
}

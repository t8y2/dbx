import type { TableInfo } from "@/types/database";

export type SchemaDiffTableSide = "source" | "target";

export interface SchemaDiffTableIdentity {
  connectionId: string;
  database: string;
  schema: string;
  /** Set when the side is a schema-only SQL file instead of a live connection. */
  sqlFilePath?: string;
}

export interface SchemaDiffTableListLoadOptions {
  /** Bypass the in-memory list and load the current structure again. */
  refresh?: boolean;
}

export interface SchemaDiffTableListLoader {
  load(identity: SchemaDiffTableIdentity, options?: SchemaDiffTableListLoadOptions): Promise<TableInfo[]>;
}

interface SchemaDiffTableListLoaderDependencies {
  ensureConnected(connectionId: string): Promise<unknown>;
  listTables(connectionId: string, database: string, schema: string): Promise<TableInfo[]>;
  loadSqlFileTables?(identity: SchemaDiffTableIdentity, options?: SchemaDiffTableListLoadOptions): Promise<TableInfo[]>;
}

interface SchemaDiffTableListCoordinatorOptions {
  loader: SchemaDiffTableListLoader;
  getIdentity(side: SchemaDiffTableSide): SchemaDiffTableIdentity;
  setTables(side: SchemaDiffTableSide, tables: TableInfo[]): void;
  onSourceTablesLoaded?(tables: TableInfo[]): void;
  onTargetTablesLoaded?(tables: TableInfo[]): void;
}

function identityKey(identity: SchemaDiffTableIdentity): string {
  return JSON.stringify([identity.connectionId, identity.database, identity.schema, identity.sqlFilePath ?? ""]);
}

export function sameSchemaDiffTableIdentity(left: SchemaDiffTableIdentity, right: SchemaDiffTableIdentity): boolean {
  return left.connectionId === right.connectionId && left.database === right.database && left.schema === right.schema && (left.sqlFilePath ?? "") === (right.sqlFilePath ?? "");
}

export function shouldLoadSchemaDiffTableList(side: SchemaDiffTableSide, restricted: boolean, selectedTableCount: number, identityReady: boolean): boolean {
  return identityReady && restricted && (side === "source" || selectedTableCount > 0);
}

export function reconcileSchemaDiffSelectedTables(selectedTables: string[], availableTables: string[]): string[] {
  const available = new Set(availableTables);
  return selectedTables.filter((table) => available.has(table));
}

function loadTables(dependencies: SchemaDiffTableListLoaderDependencies, identity: SchemaDiffTableIdentity, options?: SchemaDiffTableListLoadOptions): Promise<TableInfo[]> {
  if (identity.sqlFilePath) {
    const loader = dependencies.loadSqlFileTables;
    if (!loader) return Promise.reject(new Error("SQL file sources are not configured for table lists"));
    return loader(identity, options);
  }
  return dependencies.ensureConnected(identity.connectionId).then(() => dependencies.listTables(identity.connectionId, identity.database, identity.schema));
}

export function createSchemaDiffTableListLoader(dependencies: SchemaDiffTableListLoaderDependencies): SchemaDiffTableListLoader {
  const successful = new Map<string, TableInfo[]>();
  const pending = new Map<string, Promise<TableInfo[]>>();

  return {
    async load(identity, options) {
      const key = identityKey(identity);
      // A schema file has no cheap change signal, so it is never served from the
      // in-memory cache; its contents and parsed snapshot invalidate themselves.
      const cacheable = !identity.sqlFilePath;
      const inFlight = pending.get(key);
      if (inFlight && !options?.refresh) return inFlight;

      const cached = cacheable && !options?.refresh ? successful.get(key) : undefined;
      if (cached) {
        await dependencies.ensureConnected(identity.connectionId);
        return cached;
      }

      const request = loadTables(dependencies, identity, options ?? {})
        .then((tables) => {
          const normalized = Array.isArray(tables) ? tables : [];
          if (cacheable) successful.set(key, normalized);
          return normalized;
        })
        .finally(() => {
          if (pending.get(key) === request) pending.delete(key);
        });

      pending.set(key, request);
      return request;
    },
  };
}

export function createSchemaDiffTableListCoordinator(options: SchemaDiffTableListCoordinatorOptions) {
  const generations: Record<SchemaDiffTableSide, number> = { source: 0, target: 0 };

  return {
    async refresh(side: SchemaDiffTableSide, enabled: boolean, loadOptions?: SchemaDiffTableListLoadOptions): Promise<boolean> {
      const generation = ++generations[side];
      const identity = options.getIdentity(side);
      options.setTables(side, []);
      if (!enabled) return false;

      try {
        const tables = await options.loader.load(identity, loadOptions);
        if (generation !== generations[side] || !sameSchemaDiffTableIdentity(identity, options.getIdentity(side))) return false;

        options.setTables(side, tables);
        if (side === "source") options.onSourceTablesLoaded?.(tables);
        else options.onTargetTablesLoaded?.(tables);
        return true;
      } catch {
        if (generation === generations[side] && sameSchemaDiffTableIdentity(identity, options.getIdentity(side))) {
          options.setTables(side, []);
        }
        return false;
      }
    },
  };
}

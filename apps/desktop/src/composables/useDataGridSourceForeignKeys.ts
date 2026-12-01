import { computed, ref, type ComputedRef, type Ref } from "vue";
import * as api from "@/lib/backend/api";
import { buildColumnForeignKeyAssociationsMap, foreignKeySourceIdentities, type ForeignKeyAssociation, type ForeignKeyIdentifierMatchOptions, type ForeignKeySourceIdentity } from "@/lib/dataGrid/dataGridForeignKeyNavigation";
import { virtualForeignKeysForTable, type VirtualForeignKeyRule } from "@/lib/dataGrid/virtualForeignKeys";
import type { ForeignKeyInfo, QueryResultSourceColumnRef, QueryTab } from "@/types/database";

/**
 * Per-source foreign-key maps for SQL query results (including multi-source JOINs
 * and non-editable results).
 *
 * Single-table `table-data` grids resolve FKs through `useDataGridTableMetadataLoaders`
 * against the one `tableMeta`; query results (especially JOINs) may span multiple
 * physical tables or carry no single `tableMeta`, so this composable fetches
 * `listForeignKeys` per physical source table derived from `queryDisplaySourceColumns`
 * and merges each source table's physical FKs with its matching client-side virtual FKs.
 *
 * Lookup stays strict per source identity and column (see `foreignKeyAssociationsForRef`)
 * so same-named columns across joined tables never bleed into one another.
 */
export function useDataGridSourceForeignKeys(options: {
  props: {
    connectionId?: string;
    database?: string;
    schema?: string;
    queryDisplaySourceColumns?: Array<QueryResultSourceColumnRef | undefined>;
    joinedWriteTargets?: QueryTab["queryWriteTargets"];
  };
  physicalForeignKeysEnabled?: () => boolean;
  virtualForeignKeys?: () => readonly VirtualForeignKeyRule[];
  databaseTreeHierarchy?: () => boolean;
  identifierOptions?: () => ForeignKeyIdentifierMatchOptions | undefined;
  fallbackTableIdentity?: () => string | undefined;
  fallbackPhysicalForeignKeys?: () => readonly ForeignKeyInfo[];
}): {
  sourcePhysicalForeignKeys: ComputedRef<ReadonlyMap<string, readonly ForeignKeyInfo[]>>;
  sourceForeignKeyAssociationsMaps: ComputedRef<ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation[]>>>;
  sourceForeignKeyMaps: ComputedRef<ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation>>>;
  sourceForeignKeysLoading: Ref<boolean>;
  ensureSourceForeignKeys: () => Promise<void>;
} {
  const requestGeneration = ref(0);
  const loading = ref(false);
  // identity -> physical ForeignKeyInfo[]; replaced immutably per load
  const physicalEntries = ref<ReadonlyMap<string, readonly ForeignKeyInfo[]>>(new Map());
  let loadedConnectionId: string | undefined;

  const currentIdentities = () => foreignKeySourceIdentities({ connectionId: options.props.connectionId, refs: options.props.queryDisplaySourceColumns ?? [] });

  // Source refs carry no catalog; recover it from the write targets when the
  // JOIN is editable, else the backend scopes to the default catalog.
  function sourceCatalog(identity: ForeignKeySourceIdentity): string | undefined {
    return options.props.joinedWriteTargets?.find((target) => (target.tableMeta.database ?? "") === (identity.database ?? "") && (target.tableMeta.schema ?? "") === (identity.schema ?? "") && target.tableMeta.tableName === identity.tableName)?.tableMeta.catalog;
  }

  async function ensureSourceForeignKeys() {
    const connectionId = options.props.connectionId;
    if (connectionId !== loadedConnectionId) {
      loadedConnectionId = connectionId;
      physicalEntries.value = new Map();
    }
    if (!connectionId) return;
    if (options.physicalForeignKeysEnabled && !options.physicalForeignKeysEnabled()) return;
    const identities = currentIdentities();
    if (identities.length === 0) return;

    const generation = ++requestGeneration.value;
    loading.value = true;
    try {
      await Promise.all(
        identities.map(async (identity) => {
          if (physicalEntries.value.has(identity.identity)) return;
          try {
            // Keep unqualified schemas empty so PostgreSQL resolves via search_path (aligned with #15696).
            const foreignKeys = await api.listForeignKeys(connectionId, identity.database ?? options.props.database ?? "", identity.schema ?? "", identity.tableName, sourceCatalog(identity));
            // Discard when a newer ensure superseded this round, or the refs no
            // longer mention this source (result replaced mid-flight).
            if (generation !== requestGeneration.value) return;
            if (!currentIdentities().some((current) => current.identity === identity.identity)) return;
            const next = new Map(physicalEntries.value);
            next.set(identity.identity, foreignKeys);
            physicalEntries.value = next;
          } catch {
            // FK metadata is best-effort per source: one failing source must
            // not block physical FKs on sibling joined tables or virtual FKs.
          }
        }),
      );
    } finally {
      if (generation === requestGeneration.value) loading.value = false;
    }
  }

  const sourceForeignKeyAssociationsMaps = computed<ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation[]>>>(() => {
    const connectionId = options.props.connectionId;
    const identities = currentIdentities();
    if (!connectionId || identities.length === 0) return new Map();

    const identifierOptions = options.identifierOptions?.();
    const virtualRules = options.virtualForeignKeys?.() ?? [];
    const databaseTreeHierarchy = options.databaseTreeHierarchy?.() ?? false;
    const fallbackIdentity = options.fallbackTableIdentity?.();
    const fallbackPhysical = options.fallbackPhysicalForeignKeys?.() ?? [];

    const result = new Map<string, ReadonlyMap<string, ForeignKeyAssociation[]>>();
    for (const identity of identities) {
      const physical = physicalEntries.value.get(identity.identity) ?? (fallbackIdentity === identity.identity ? fallbackPhysical : []);
      const virtual =
        virtualRules.length > 0
          ? virtualForeignKeysForTable(virtualRules, {
              connectionId,
              database: identity.database || options.props.database || "",
              schema: identity.schema || options.props.schema || "",
              tableName: identity.tableName,
              databaseTreeHierarchy,
              databaseType: identifierOptions?.databaseType,
              databaseInfo: identifierOptions?.databaseInfo,
            })
          : [];
      result.set(identity.identity, buildColumnForeignKeyAssociationsMap(physical, virtual, identifierOptions));
    }
    return result;
  });

  const sourceForeignKeyMaps = computed<ReadonlyMap<string, ReadonlyMap<string, ForeignKeyAssociation>>>(() => {
    const result = new Map<string, ReadonlyMap<string, ForeignKeyAssociation>>();
    for (const [identity, associationsByColumn] of sourceForeignKeyAssociationsMaps.value) {
      const firstByColumn = new Map<string, ForeignKeyAssociation>();
      for (const [columnKey, associations] of associationsByColumn) {
        if (associations[0]) firstByColumn.set(columnKey, associations[0]);
      }
      result.set(identity, firstByColumn);
    }
    return result;
  });

  return {
    sourcePhysicalForeignKeys: computed(() => physicalEntries.value),
    sourceForeignKeyAssociationsMaps,
    sourceForeignKeyMaps,
    sourceForeignKeysLoading: loading,
    ensureSourceForeignKeys,
  };
}

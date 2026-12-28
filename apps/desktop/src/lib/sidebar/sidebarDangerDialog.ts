import type { SidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import type { TreeNode } from "@/types/database";

export interface SidebarDangerDialogOption {
  checked: boolean;
  label: string;
  hint: string;
  compact?: boolean;
  danger?: boolean;
  onChange?: (checked: boolean) => void | Promise<void>;
}

export interface SidebarDangerDialogProgress {
  completed: number;
  total: number;
  phase?: "preparing" | "executing";
}

export interface SidebarDangerDialogTextInput {
  value: string;
  label: string;
  placeholder?: string;
  inputMode?: "text" | "numeric";
  onInput?: (value: string) => void | Promise<void>;
}

/** A single-choice option (e.g. Navicat's "Foreign Key Checks: Default / Enable / Disable"). */
export interface SidebarDangerDialogSelect {
  value: string;
  label: string;
  hint?: string;
  choices: Array<{ value: string; label: string }>;
  onChange?: (value: string) => void | Promise<void>;
}

export interface SidebarDangerDialogRequest {
  target: SidebarActionTarget;
  /** Additional targets affected by batch operations (e.g. batch drop/empty/truncate). */
  targets?: readonly SidebarActionTarget[];
  title: string;
  message: string;
  confirmLabel: string;
  sql?: string;
  copySql?: string | (() => string);
  details?: string;
  detailsText?: string;
  loading?: boolean;
  /** Keeps the confirm button held back until the request's own precondition is met (e.g. a typed target name). */
  confirmDisabled?: boolean;
  closeOnConfirm?: boolean;
  progress?: SidebarDangerDialogProgress;
  option?: SidebarDangerDialogOption;
  options?: SidebarDangerDialogOption[];
  textInput?: SidebarDangerDialogTextInput;
  select?: SidebarDangerDialogSelect;
  cancelRunning?: () => void | Promise<void>;
  confirm: () => void | boolean | Promise<void | boolean>;
}

function sameOptionalScope(left?: string, right?: string): boolean {
  return (left || "") === (right || "");
}

function sameTableSchema(pending: SidebarActionTarget, candidate: SidebarActionTarget): boolean {
  if (sameOptionalScope(pending.schema, candidate.schema)) return true;
  // Engines such as MySQL may omit schema on one surface and populate it with the database name on another.
  return (!pending.schema && candidate.schema === candidate.database) || (!candidate.schema && pending.schema === pending.database);
}

function tableScopeKey(target: Pick<SidebarActionTarget, "connectionId" | "database" | "catalog" | "linkedServer" | "linkedCatalog" | "linkedSchema">): string | null {
  if (!target.connectionId || target.database == null) return null;
  return JSON.stringify([target.connectionId, target.database, target.catalog || "", target.linkedServer || "", target.linkedCatalog || "", target.linkedSchema || ""]);
}

function tableExactKey(target: Pick<SidebarActionTarget, "connectionId" | "database" | "catalog" | "schema" | "linkedServer" | "linkedCatalog" | "linkedSchema" | "type" | "label" | "tableName">): string | null {
  const scope = tableScopeKey(target);
  if (!scope) return null;
  const tableName = target.type === "table" ? target.tableName || target.label : target.tableName;
  if (!tableName) return null;
  return JSON.stringify([scope, target.schema || "", tableName]);
}

function tableFoldedKey(scope: string, schema: string | undefined, tableName: string): string {
  return JSON.stringify([scope, (schema || "").toLowerCase(), tableName.toLowerCase()]);
}

function synthesizePartitionParent(target: SidebarActionTarget): SidebarActionTarget | null {
  if (!target.partitionParentName || !target.connectionId || target.database == null) return null;
  const parentSchema = target.partitionParentSchema || target.schema;
  return {
    id: `${target.connectionId}:${target.database}:${target.catalog || ""}:${parentSchema || ""}:${target.partitionParentName}`,
    type: "table",
    label: target.partitionParentName,
    tableName: target.partitionParentName,
    connectionId: target.connectionId,
    database: target.database,
    catalog: target.catalog,
    schema: parentSchema,
    linkedServer: target.linkedServer,
    linkedCatalog: target.linkedCatalog,
    linkedSchema: target.linkedSchema,
  };
}

function synthesizeParentSchemaTarget(target: SidebarActionTarget, schema: string): SidebarActionTarget | null {
  if (!schema || !target.connectionId || target.database == null) return null;
  return {
    id: `${target.connectionId}:${target.database}:${target.catalog || ""}:schema:${schema}`,
    type: "schema",
    label: schema,
    connectionId: target.connectionId,
    database: target.database,
    catalog: target.catalog,
    schema,
    linkedServer: target.linkedServer,
    linkedCatalog: target.linkedCatalog,
    linkedSchema: target.linkedSchema,
  };
}

interface PartitionGraph {
  /** Only real tables from the live tree or captured non-synthetic targets. */
  byExactKey: Map<string, SidebarActionTarget>;
  /** All real tables sharing a folded (scope, schema, name) key. */
  byFoldedKey: Map<string, SidebarActionTarget[]>;
  parentKeyByChildKey: Map<string, string>;
  childrenByParentKey: Map<string, Map<string, SidebarActionTarget>>;
}

function buildPartitionGraph(treeNodes: readonly TreeNode[] | undefined, extraTargets: Iterable<SidebarActionTarget> = []): PartitionGraph {
  const byExactKey = new Map<string, SidebarActionTarget>();
  const byFoldedKey = new Map<string, SidebarActionTarget[]>();
  const parentKeyByChildKey = new Map<string, string>();
  const childrenByParentKey = new Map<string, Map<string, SidebarActionTarget>>();
  const structuralParentByChildKey = new Map<string, string>();

  const registerTable = (node: SidebarActionTarget): string | null => {
    if (node.type !== "table") return null;
    const scope = tableScopeKey(node);
    const key = tableExactKey(node);
    if (!scope || !key) return null;
    const existing = byExactKey.get(key);
    // Prefer an entry carrying partitionParentName if multiple snapshots exist for the same table.
    const stored = existing && (existing.partitionParentName || !node.partitionParentName) ? existing : node;
    byExactKey.set(key, stored);
    const folded = tableFoldedKey(scope, stored.schema, stored.tableName || stored.label);
    const group = byFoldedKey.get(folded);
    if (!group) {
      byFoldedKey.set(folded, [stored]);
    } else {
      const existingIndex = group.findIndex((item) => tableExactKey(item) === key);
      if (existingIndex === -1) group.push(stored);
      else group[existingIndex] = stored;
    }
    return key;
  };

  if (treeNodes?.length) {
    const visited = new WeakSet<TreeNode>();
    const walk = (items: readonly TreeNode[], enclosingPartitionParentKey?: string) => {
      for (const node of items) {
        if (visited.has(node)) continue;
        visited.add(node);
        let nextParentKey = enclosingPartitionParentKey;
        if (node.type === "table") {
          const key = registerTable(node);
          if (key && enclosingPartitionParentKey && enclosingPartitionParentKey !== key && !structuralParentByChildKey.has(key)) {
            structuralParentByChildKey.set(key, enclosingPartitionParentKey);
          }
          // Only children under a `group-partitions` container inherit this table as their partition parent.
          nextParentKey = undefined;
          const childGroups = [...(node.children ?? []), ...(node.hiddenChildren ?? [])];
          for (const child of childGroups) {
            if (visited.has(child)) continue;
            if (child.type === "group-partitions") {
              visited.add(child);
              if (child.children?.length) walk(child.children, key ?? undefined);
              if (child.hiddenChildren?.length) walk(child.hiddenChildren, key ?? undefined);
            } else {
              walk([child], undefined);
            }
          }
          continue;
        }
        if (node.children?.length) walk(node.children, nextParentKey);
        if (node.hiddenChildren?.length) walk(node.hiddenChildren, nextParentKey);
      }
    };
    walk(treeNodes);
  }

  for (const target of extraTargets) {
    registerTable(target);
  }

  const linkParentChild = (childKey: string, child: SidebarActionTarget, parentKey: string) => {
    if (childKey === parentKey) return;
    if (!parentKeyByChildKey.has(childKey)) parentKeyByChildKey.set(childKey, parentKey);
    let children = childrenByParentKey.get(parentKey);
    if (!children) {
      children = new Map<string, SidebarActionTarget>();
      childrenByParentKey.set(parentKey, children);
    }
    if (!children.has(childKey)) children.set(childKey, byExactKey.get(childKey) ?? child);
  };

  // Resolve exact and unique folded parent identities across all loaded schemas
  // before falling back to locally inferred tree structure, so per-schema
  // grouping (e.g. `"Public".orders` vs `public.orders`) cannot shadow exact
  // cross-schema metadata, and synthetic placeholders never enter `byExactKey`.
  for (const [childKey, node] of byExactKey) {
    if (node.partitionParentName) {
      const scope = tableScopeKey(node);
      if (!scope) continue;
      const parentSchema = node.partitionParentSchema || node.schema;
      const exactParentKey = JSON.stringify([scope, parentSchema || "", node.partitionParentName]);
      const exactParent = byExactKey.get(exactParentKey);
      if (exactParent) {
        linkParentChild(childKey, node, exactParentKey);
        continue;
      }
      const foldedMatches = byFoldedKey.get(tableFoldedKey(scope, parentSchema, node.partitionParentName));
      if (foldedMatches?.length === 1) {
        const resolvedKey = tableExactKey(foldedMatches[0]!);
        if (resolvedKey) linkParentChild(childKey, node, resolvedKey);
      }
      continue;
    }
    const structuralParentKey = structuralParentByChildKey.get(childKey);
    if (structuralParentKey) linkParentChild(childKey, node, structuralParentKey);
  }

  return { byExactKey, byFoldedKey, parentKeyByChildKey, childrenByParentKey };
}

function collectGraphAncestors(seeds: readonly SidebarActionTarget[], graph: PartitionGraph, options?: { includeUnresolved?: boolean }): { resolved: SidebarActionTarget[]; unresolved: SidebarActionTarget[] } {
  const resolved: SidebarActionTarget[] = [];
  const unresolved: SidebarActionTarget[] = [];
  const visitedKeys = new Set<string>();
  const queue: SidebarActionTarget[] = [];

  for (const seed of seeds) {
    const key = tableExactKey(seed);
    if (key) visitedKeys.add(key);
    queue.push(seed);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentKey = tableExactKey(current);
    const parentKey = currentKey ? graph.parentKeyByChildKey.get(currentKey) : undefined;
    let parent = parentKey ? graph.byExactKey.get(parentKey) : undefined;
    if (!parent && current.partitionParentName) {
      const scope = tableScopeKey(current);
      if (scope) {
        const parentSchema = current.partitionParentSchema || current.schema;
        const exactParentKey = JSON.stringify([scope, parentSchema || "", current.partitionParentName]);
        const foldedMatches = graph.byFoldedKey.get(tableFoldedKey(scope, parentSchema, current.partitionParentName)) ?? [];
        parent = graph.byExactKey.get(exactParentKey) ?? (foldedMatches.length === 1 ? foldedMatches[0] : undefined);
        if (!parent && options?.includeUnresolved) {
          if (foldedMatches.length === 0) {
            const syntheticParent = synthesizePartitionParent(current);
            if (syntheticParent) unresolved.push(syntheticParent);
          } else {
            // Parent table name is ambiguous among multiple loaded tables, so do not
            // match individual tables, but preserve the known parent schema(s) for DROP SCHEMA.
            const candidateSchemas = new Set<string>();
            if (parentSchema) candidateSchemas.add(parentSchema);
            const matchedSchemas = new Set(foldedMatches.map((match) => match.schema || "").filter(Boolean));
            if (matchedSchemas.size === 1) candidateSchemas.add([...matchedSchemas][0]!);
            for (const schemaName of candidateSchemas) {
              const schemaTarget = synthesizeParentSchemaTarget(current, schemaName);
              if (schemaTarget) unresolved.push(schemaTarget);
            }
          }
        }
      }
    }
    if (!parent) continue;
    const resolvedKey = tableExactKey(parent);
    if (resolvedKey && visitedKeys.has(resolvedKey)) continue;
    if (resolvedKey) visitedKeys.add(resolvedKey);
    resolved.push(parent);
    queue.push(parent);
  }

  return { resolved, unresolved };
}

function collectGraphDescendants(seeds: readonly SidebarActionTarget[], graph: PartitionGraph): SidebarActionTarget[] {
  const result: SidebarActionTarget[] = [];
  const visitedKeys = new Set<string>();
  const queue: string[] = [];

  for (const seed of seeds) {
    const key = tableExactKey(seed);
    if (!key || visitedKeys.has(key)) continue;
    visitedKeys.add(key);
    queue.push(key);
  }

  while (queue.length > 0) {
    const parentKey = queue.shift()!;
    const children = graph.childrenByParentKey.get(parentKey);
    if (!children) continue;
    for (const [childKey, child] of children) {
      if (visitedKeys.has(childKey)) continue;
      visitedKeys.add(childKey);
      result.push(child);
      queue.push(childKey);
    }
  }

  return result;
}

export function collectSidebarTablePartitionScope(target: SidebarActionTarget, treeNodes?: readonly TreeNode[]): { ancestors: readonly SidebarActionTarget[]; descendants: readonly SidebarActionTarget[] } {
  const graph = buildPartitionGraph(treeNodes, [target]);
  return {
    // Only persist resolved real-table ancestors; unloaded parents remain on each
    // target's partitionParentSchema/partitionParentName and resolve live once loaded.
    ancestors: collectGraphAncestors([target], graph).resolved,
    descendants: collectGraphDescendants([target], graph),
  };
}

function directTargetsConflict(pending: SidebarActionTarget, candidate: SidebarActionTarget): boolean {
  if (!pending.connectionId || pending.database == null) {
    return pending.id === candidate.id;
  }
  const candidateDatabase = candidate.type === "database" ? (candidate.database ?? candidate.label) : candidate.database;
  if (candidate.connectionId !== pending.connectionId || candidateDatabase !== pending.database) return false;
  if (!sameOptionalScope(pending.catalog, candidate.catalog)) return false;
  if (!sameOptionalScope(pending.linkedServer, candidate.linkedServer)) return false;
  if (!sameOptionalScope(pending.linkedCatalog, candidate.linkedCatalog)) return false;
  if (!sameOptionalScope(pending.linkedSchema, candidate.linkedSchema)) return false;

  if (candidate.type === "database") return true;
  if (candidate.type === "schema") {
    const candidateSchema = candidate.schema || candidate.label || "";
    return (pending.schema || "") === candidateSchema || (!pending.schema && candidateSchema === pending.database);
  }

  const pendingTableName = pending.type === "table" ? pending.tableName || pending.label : pending.tableName;
  const candidateTableName = candidate.type === "table" ? candidate.tableName || candidate.label : candidate.tableName;
  if (!pendingTableName || !candidateTableName) return false;
  return sameTableSchema(pending, candidate) && candidateTableName === pendingTableName;
}

interface PendingTargetWithScope {
  target: SidebarActionTarget;
  ancestors?: readonly SidebarActionTarget[];
  descendants?: readonly SidebarActionTarget[];
}

function entryConflictsWithCandidate(entry: PendingTargetWithScope, candidate: SidebarActionTarget, graph: PartitionGraph): boolean {
  const pendingTarget = entry.target;
  if (directTargetsConflict(pendingTarget, candidate)) return true;

  const preservedAncestors = entry.ancestors ?? [];
  const graphAncestors = collectGraphAncestors([pendingTarget, ...preservedAncestors], graph, { includeUnresolved: true });
  const allAncestors = [...preservedAncestors, ...graphAncestors.resolved, ...graphAncestors.unresolved];
  if (allAncestors.some((ancestor) => directTargetsConflict(ancestor, candidate))) return true;

  const preservedDescendants = entry.descendants ?? [];
  const allDescendants = [...preservedDescendants, ...collectGraphDescendants([pendingTarget, ...preservedDescendants], graph)];
  if (allDescendants.some((descendant) => directTargetsConflict(descendant, candidate))) return true;

  const candidateAncestors = collectGraphAncestors([candidate], graph, { includeUnresolved: true });
  return [...candidateAncestors.resolved, ...candidateAncestors.unresolved].some((ancestor) => directTargetsConflict(pendingTarget, ancestor));
}

export function sidebarDangerTargetsConflict(pending: SidebarActionTarget, candidate: SidebarActionTarget, treeNodes?: readonly TreeNode[]): boolean {
  const graph = buildPartitionGraph(treeNodes, [pending, candidate]);
  return entryConflictsWithCandidate({ target: pending }, candidate, graph);
}

export function findConflictingPendingSidebarEntries<T extends PendingTargetWithScope>(request: Pick<SidebarDangerDialogRequest, "target" | "targets">, entries: Iterable<[string, T]>, treeNodes?: readonly TreeNode[]): Array<[string, T]> {
  const list = [...entries];
  if (list.length === 0) return [];
  const candidates = request.targets?.length ? [request.target, ...request.targets] : [request.target];
  const extraTargets: SidebarActionTarget[] = [...candidates];
  for (const [, entry] of list) {
    extraTargets.push(entry.target);
    if (entry.ancestors) extraTargets.push(...entry.ancestors);
    if (entry.descendants) extraTargets.push(...entry.descendants);
  }
  const graph = buildPartitionGraph(treeNodes, extraTargets);
  return list.filter(([, entry]) => candidates.some((candidate) => entryConflictsWithCandidate(entry, candidate, graph)));
}

export function findConflictingPendingSidebarTarget(request: Pick<SidebarDangerDialogRequest, "target" | "targets">, pendingTargets: Iterable<SidebarActionTarget>, treeNodes?: readonly TreeNode[]): SidebarActionTarget | null {
  const pendingList = [...pendingTargets];
  if (pendingList.length === 0) return null;
  const candidates = request.targets?.length ? [request.target, ...request.targets] : [request.target];
  const graph = buildPartitionGraph(treeNodes, [...pendingList, ...candidates]);
  for (const pending of pendingList) {
    if (candidates.some((candidate) => entryConflictsWithCandidate({ target: pending }, candidate, graph))) {
      return pending;
    }
  }
  return null;
}

// One application-level host keeps requests alive when their originating tab closes.
type DangerTargets = Pick<SidebarDangerDialogRequest, "target" | "targets">;
interface DangerDialogHost {
  show: (request: SidebarDangerDialogRequest) => void;
  canPrepare: (request: DangerTargets) => boolean;
}

let dialogHost: DangerDialogHost | undefined;

export function registerSidebarDangerDialogHost(host: DangerDialogHost): () => void {
  dialogHost = host;
  return () => {
    if (dialogHost === host) dialogHost = undefined;
  };
}

// A second menu callback may run while the first dialog owns the shared
// SQL/option refs. Reject it before it can replace that dialog's payload.
export function canPrepareSidebarTableMutation(target: SidebarActionTarget, targets?: readonly SidebarActionTarget[]): boolean {
  return dialogHost?.canPrepare({ target, targets }) ?? true;
}

export function openSidebarDangerDialog(request: SidebarDangerDialogRequest): void {
  dialogHost?.show(request);
}

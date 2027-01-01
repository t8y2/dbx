import { StateEffect, StateField } from "@codemirror/state";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { getSqlCompletionContext } from "@/lib/sql/sqlCompletion";
import { resolveSqlDialectId, sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { effectiveDatabaseTypeForConnection, objectListSchemaForConnection } from "@/lib/database/jdbcDialect";
import { findCteColumnResolution, findCteReferenceAt } from "@/lib/sql/semantic/cteNavigation";
import { findDerivedTableColumnNavigation } from "@/lib/sql/semantic/model";
import { resolveOraclePackageMemberNavigation } from "@/lib/sql/oraclePackageMemberNavigation";
import { MAX_ALIAS_HIGHLIGHT_SQL_LENGTH, sqlAliasHighlightGroups } from "@/lib/sql/semantic/aliasHighlights";
import { resolveSqlStatementWindow } from "@/lib/sql/sqlStatementWindow";
import { isSqlStringOrCommentAt } from "@/lib/sql/sqlSyntaxTreeWindow";
import { extractQualifiedIdentifierAt, isSqlKeyword, matchSqlObject, matchTable, resolveSqlObjectNavigationIdentity, sqlObjectNavigationTarget, sqlObjectNavigationTargetFromIdentity, sqlObjectNavigationTypeFromCompletionObjectType, type SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import { hoverTableMatchesScope, scopeHoverTables } from "@/lib/editor/hoverTableSql";
import { matchHoverTableCandidates, pickHoverObjectMatch, resolveHoverTableLookupTarget } from "@/lib/editor/hoverTableLookup";
import { stabilizeUnfocusedQueryEditorPointerDown } from "@/lib/editor/queryEditorUnfocusedPointer";
import { usesQueryEditorObjectNavigationModifier } from "@/lib/editor/queryEditorPointerSelection";
import { queryTableCandidateAtSqlPosition, queryTableNavigationTargetAtSqlPosition } from "@/lib/sql/queryCursorTableTarget";
import type { SqlCompletionObject, SqlCompletionReferencedTable, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { ShallowRef } from "vue";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { useConnectionStore } from "@/stores/connectionStore";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useQueryEditorCompletionMetadata } from "./useQueryEditorCompletionMetadata";
import type { QueryEditorCodeMirrorRuntime } from "./queryEditorCodeMirrorRuntime";

interface QueryEditorObjectNavigationOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectionStore: ReturnType<typeof useConnectionStore>;
  metadata: ReturnType<typeof useQueryEditorCompletionMetadata>;
  runtime: QueryEditorCodeMirrorRuntime;
  semanticCompletionEnabled: boolean;
  maxCompletionTables: number;
  dismissHoverTooltip: () => void;
  startEditorSelectionDrag: (view: EditorViewType, event: MouseEvent, onClick?: (event: MouseEvent) => boolean) => boolean;
  endNativeSelectionDrag: () => void;
  emit: {
    (event: "closeColumnPanel"): void;
    (event: "clickTable", target: SqlObjectNavigationTarget): void;
    (event: "viewTableDdl", target: SqlObjectNavigationTarget): void;
    (event: "openObjectSource", target: SqlObjectNavigationTarget, initialEditing: boolean): void;
    (event: "clickColumn", columns: Array<{ name: string; table: string; schema?: string }>, error?: string): void;
  };
}

type NavigationHoverRange = { from: number; to: number };
const setNavigationHover = StateEffect.define<NavigationHoverRange | null>();
const navigationHoverRange = StateField.define<NavigationHoverRange | null>({
  create: () => null,
  update(range, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setNavigationHover)) return effect.value;
    }
    return transaction.docChanged ? null : range;
  },
});

export function useQueryEditorObjectNavigation(options: QueryEditorObjectNavigationOptions) {
  const { props, view, settingsStore, connectionStore, metadata: completionMetadata, runtime: codeMirrorRuntime, dismissHoverTooltip, startEditorSelectionDrag, endNativeSelectionDrag, emit } = options;
  const { getEditorSemanticModel, mergeCompletionTables, usesLocalOnlyCompletionMetadata, usesOracleSessionCompletionColumns, completionCacheKey, completionMetadataTarget, listCompletionColumnsForEditor } = completionMetadata;
  const SEMANTIC_SQL_COMPLETION_ENABLED = options.semanticCompletionEnabled;
  const MAX_COMPLETION_TABLES = options.maxCompletionTables;

  function buildNavigationHoverExtension() {
    const { Decoration, EditorView } = codeMirrorRuntime.editorViewModule!;
    const mark = Decoration.mark({ class: "cm-db-object-navigation-hover" });
    return [
      navigationHoverRange,
      EditorView.decorations.compute([navigationHoverRange], (state) => {
        const range = state.field(navigationHoverRange);
        return range ? Decoration.set(mark.range(range.from, range.to)) : Decoration.none;
      }),
    ];
  }

  function jumpToSqlRange(target: { from: number; to: number }, highlight: { from: number; to: number }) {
    const currentView = view.value;
    if (!currentView || !codeMirrorRuntime.editorViewModule || !codeMirrorRuntime.setResultSourceRangeEffect) return;
    const docLength = currentView.state.doc.length;
    const targetFrom = Math.max(0, Math.min(target.from, docLength));
    const targetTo = Math.max(targetFrom, Math.min(target.to, docLength));
    const highlightFrom = Math.max(0, Math.min(highlight.from, docLength));
    const highlightTo = Math.max(highlightFrom, Math.min(highlight.to, docLength));
    if (targetFrom >= targetTo) return;
    currentView.dispatch({
      selection: { anchor: targetFrom, head: targetTo },
      effects: [codeMirrorRuntime.setResultSourceRangeEffect.of({ from: highlightFrom, to: highlightTo }), codeMirrorRuntime.editorViewModule.EditorView.scrollIntoView(targetFrom, { y: "center" })],
    });
    currentView.focus();
  }

  function clearTableNavigationHover() {
    const currentView = view.value;
    if (currentView?.state.field(navigationHoverRange, false)) currentView.dispatch({ effects: setNavigationHover.of(null) });
  }

  function tableNavigationRangeAt(currentView: EditorViewType, event: MouseEvent, excludeCommentsAndStrings = false): NavigationHoverRange | null {
    if (!props.connectionId || props.database == null) return null;
    const pos = currentView.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) return null;
    if (excludeCommentsAndStrings && isSqlStringOrCommentAt(currentView.state, pos)) return null;
    // Identifier extraction only looks around `pos`; slice a small window so
    // modifier-held mouse moves never materialize the whole document string.
    const windowFrom = Math.max(0, pos - 1024);
    const doc = currentView.state.doc;
    const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
    const extracted = extractQualifiedIdentifierAt(doc.sliceString(windowFrom, Math.min(doc.length, pos + 1024)), pos - windowFrom, dialectId);
    if (!extracted) return null;
    const [part] = extracted.parts;
    if (extracted.parts.length === 1 && part && !part.quoted && isSqlKeyword(part.value)) return null;
    return { from: windowFrom + extracted.start, to: windowFrom + extracted.end };
  }

  function updateTableNavigationHover(currentView: EditorViewType, event: MouseEvent) {
    const range = usesQueryEditorObjectNavigationModifier(event) ? tableNavigationRangeAt(currentView, event, true) : null;
    const previous = currentView.state.field(navigationHoverRange);
    if (previous?.from === range?.from && previous?.to === range?.to) return;
    currentView.dispatch({ effects: setNavigationHover.of(range) });
  }

  function isObjectNavigationContextMenu(event: MouseEvent): boolean {
    // On macOS, a Ctrl+primary click can also emit a contextmenu event.
    return event.button === 0 && usesQueryEditorObjectNavigationModifier(event) && !!view.value && !!tableNavigationRangeAt(view.value, event);
  }

  function clearTableNavigationHoverOnModifierRelease(event: KeyboardEvent) {
    if (!usesQueryEditorObjectNavigationModifier(event)) clearTableNavigationHover();
  }

  function onEditorMouseDown(event: MouseEvent) {
    clearTableNavigationHover();
    dismissHoverTooltip();
    const currentView = view.value;
    const navigateOnClick = usesQueryEditorObjectNavigationModifier(event) ? navigateObjectAtPointer : undefined;
    if (currentView && startEditorSelectionDrag(currentView, event, navigateOnClick)) {
      return true;
    }
    return navigateObjectAtPointer(event);
  }

  function navigateObjectAtPointer(event: MouseEvent) {
    const currentView = view.value;
    if (currentView) stabilizeUnfocusedQueryEditorPointerDown(currentView, event);
    // Alt belongs to CodeMirror's rectangular and multi-cursor gestures,
    // even when Cmd/Ctrl is held at the same time.
    if (!usesQueryEditorObjectNavigationModifier(event)) {
      // Click without modifier -> close column panel
      if (!event.metaKey && !event.ctrlKey && event.button === 0) {
        emit("closeColumnPanel");
      }
      return false;
    }
    if (event.button !== 0) return false;

    if (!currentView || !props.connectionId || props.database == null) {
      return false;
    }

    // Use posAtCoords for accurate click position
    const coords = { x: event.clientX, y: event.clientY };
    const pos = currentView.posAtCoords(coords);
    if (pos == null || !navigateObjectAt(currentView, pos, false)) return false;

    // Object navigation owns this press and may set the selection before mouseup.
    endNativeSelectionDrag();
    event.preventDefault();
    return true;
  }

  function goToObjectDefinition(currentView: EditorViewType) {
    if (!props.connectionId || props.database == null || currentView.composing || currentView.state.selection.ranges.length !== 1) return false;
    const { main } = currentView.state.selection;
    return navigateObjectAt(currentView, main.empty ? main.head : main.to - 1, true);
  }

  function navigateObjectAt(currentView: EditorViewType, pos: number, definitionOnly: boolean) {
    const clickedDocument = currentView.state.doc;
    const doc = clickedDocument.toString();
    const dialectId = resolveSqlDialectId({ databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect });
    const extracted = extractQualifiedIdentifierAt(doc, pos, dialectId);
    if (!extracted) return false;
    const identifier = extracted.parts.map((part) => part.value).join(".");
    if (!extracted.parts.some((part) => part.quoted) && isSqlKeyword(identifier)) return false;

    const { main } = currentView.state.selection;
    if (definitionOnly && !main.empty && (main.from < extracted.start || main.to > extracted.end)) return false;

    const generation = completionMetadata.generation;
    setTimeout(async () => {
      if (generation !== completionMetadata.generation) return;
      try {
        // A click on the qualifier jumps to its declaration. A click on the
        // field continues through the existing CTE/column navigation.
        const completionOptions = completionMetadata.sqlCompletionDialectOptions?.();
        const statement = resolveSqlStatementWindow(doc, pos, currentView.state, dialectId, completionOptions?.parameterOptions);
        if (statement.to - statement.from <= MAX_ALIAS_HIGHLIGHT_SQL_LENGTH) {
          const groups = sqlAliasHighlightGroups(doc.slice(statement.from, statement.to), { databaseType: props.databaseType, dialect: props.databaseType ? undefined : props.dialect, parameterOptions: completionOptions?.parameterOptions });
          const offset = pos - statement.from;
          const alias = groups.find((group) => group.qualifiers.some((qualifier) => qualifier.start <= offset && offset <= qualifier.end));
          if (alias) {
            if (view.value === currentView && currentView.state.doc === clickedDocument) {
              const range = { from: statement.from + alias.declaration.start, to: statement.from + alias.declaration.end };
              jumpToSqlRange(range, range);
            }
            return;
          }
        }

        // Single identity model: quote flags + role (relation column list vs routine call vs unknown).
        const identity = resolveSqlObjectNavigationIdentity(doc, pos, dialectId);
        if (!identity) return;

        const identifierParts = identity.parts.map((part) => part.value);
        const tableLookupFilter = identity.name;
        const objectNameFilter = identity.name;
        // 3-part schema.package.member; 2-part stays ambiguous until metadata resolves it.
        const objectParentHint = identity.parts.length >= 3 ? identity.qualifier : undefined;
        const objectSchemaHint = identity.parts.length >= 3 ? identity.schema : identity.parts.length === 1 ? props.schema : undefined;
        const isRoutineCall = identity.role === "routine_call";
        const isRelationColumnList = identity.role === "relation_column_list";
        const connectionConfig = connectionStore.getConfig(props.connectionId!);
        const effectiveDatabaseType = (props.databaseType && props.databaseType !== "jdbc" ? props.databaseType : effectiveDatabaseTypeForConnection(connectionConfig)) ?? props.databaseType;
        const damengLoginSchema = objectListSchemaForConnection(connectionConfig) || undefined;
        const preferredTableSchema = props.schema ?? damengLoginSchema;
        const tableLookup = resolveHoverTableLookupTarget({
          database: props.database!,
          schema: props.schema,
          catalog: props.catalog,
          databaseType: effectiveDatabaseType,
          tableName: tableLookupFilter,
          identifierParts,
          mode: settingsStore.editorSettings.tableHoverLookupMode,
        });
        const tableLookupSchema = tableLookup.preferGlobalFirst ? undefined : tableLookup.schema;
        const scopedTablesForLookup = (tables: SqlCompletionTable[]) => scopeHoverTables(tables, { database: tableLookup.database, catalog: tableLookup.catalog });
        const matchNavigationTable = (tables: typeof completionMetadata.cachedTables) =>
          matchHoverTableCandidates(tables, {
            lookups: [identifier],
            tableName: tableLookupFilter,
            preferredSchema: preferredTableSchema,
          });
        const relationNavigationTarget = (target: SqlObjectNavigationTarget) =>
          queryTableNavigationTargetAtSqlPosition(
            {
              connectionId: props.connectionId!,
              database: props.database!,
              schema: props.schema,
              databaseType: effectiveDatabaseType,
              sql: doc,
              position: pos,
            },
            target,
          );
        const openRelation = (target: SqlObjectNavigationTarget) => {
          if (definitionOnly) emit("viewTableDdl", target);
          else emit("clickTable", target);
        };

        // 0. Definitions inside this statement take precedence over database metadata.
        if (SEMANTIC_SQL_COMPLETION_ENABLED) {
          try {
            const semanticModel = getEditorSemanticModel(doc, pos, currentView.state);
            if (semanticModel) {
              const referenceHit = findCteReferenceAt(semanticModel, pos);
              if (referenceHit?.definition.nameSpan) {
                jumpToSqlRange({ from: referenceHit.definition.nameSpan.start, to: referenceHit.definition.nameSpan.end }, { from: referenceHit.definition.sourceSpan.start, to: referenceHit.definition.sourceSpan.end });
                return;
              }
              const clickQualifier = identity.parts.length >= 2 ? identity.parts[identity.parts.length - 2]?.value : undefined;
              const columnHit = findCteColumnResolution(semanticModel, identity.name, clickQualifier);
              const columnTargetSpan = columnHit?.output?.jumpSpan ?? columnHit?.stars?.[0]?.starSpan;
              if (columnHit && columnTargetSpan) {
                jumpToSqlRange({ from: columnTargetSpan.start, to: columnTargetSpan.end }, { from: columnHit.definition.sourceSpan.start, to: columnHit.definition.sourceSpan.end });
                return;
              }
              if (!isRoutineCall && !isRelationColumnList) {
                const derivedHit = findDerivedTableColumnNavigation(semanticModel, identity.name, identity.nameQuoted);
                if (derivedHit) {
                  jumpToSqlRange({ from: derivedHit.target.start, to: derivedHit.target.end }, { from: derivedHit.source.start, to: derivedHit.source.end });
                  return;
                }
              }
            }
          } catch (error) {
            console.warn("[DBX] SQL projection ctrl+click resolution failed:", error);
          }
        }

        // 0b. Oracle 包源码：包里的名字先问这个包自己。包头的 `PROCEDURE X(...);` 是声明、
        //     包体的 `PROCEDURE X(...) IS` 是实现，都不是一个叫 X 的独立过程；拿裸名去查
        //     数据字典只会落空，然后乐观地开出一个空的 `PROCEDURE X` 源码 tab。
        if (props.packageSource) {
          const packageNavigation = resolveOraclePackageMemberNavigation({ source: doc, position: pos, identity, context: props.packageSource });
          if (packageNavigation?.kind === "document") {
            const { nameStart, nameEnd, offset } = packageNavigation.entry;
            if (view.value === currentView && currentView.state.doc === clickedDocument) jumpToSqlRange({ from: nameStart, to: nameEnd }, { from: offset, to: nameEnd });
            return;
          }
          if (packageNavigation?.kind === "packageBody") {
            emit("openObjectSource", packageNavigation.target, false);
            return;
          }
        }

        // 1. Local table lookup with the resolved scope (do not trust stale editor cache alone —
        // completion/hover may have filled cachedTables with the current schema only).
        const localScopedTables = scopedTablesForLookup(connectionStore.lookupLocalCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, MAX_COMPLETION_TABLES, tableLookupSchema, tableLookup.catalog));
        completionMetadata.cachedTables = mergeCompletionTables(localScopedTables, completionMetadata.cachedTables);
        let matchedTable = matchNavigationTable(localScopedTables);
        if (matchedTable) {
          openRelation(relationNavigationTarget(matchedTable));
          return;
        }

        if (!matchedTable && tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
          const localGlobalTables = scopedTablesForLookup(connectionStore.lookupLocalCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, MAX_COMPLETION_TABLES, undefined, tableLookup.catalog));
          completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, localGlobalTables);
          matchedTable = matchNavigationTable(localGlobalTables);
          if (matchedTable) {
            openRelation(relationNavigationTarget(matchedTable));
            return;
          }
        }

        const preserveOracleStoreCase = (value?: string) => !!value && value !== value.toUpperCase();
        const openMatchedObject = (matchedObject: { name: string; schema?: string; type: string; signature?: string; parentName?: string; parentSchema?: string }) => {
          const navigationType = sqlObjectNavigationTypeFromCompletionObjectType(matchedObject.type);
          if (!navigationType) return false;
          // Metadata names are store-correct; mark mixed-case (or click-quoted) so Oracle normalize won't force UPPER.
          emit(
            "openObjectSource",
            sqlObjectNavigationTarget({
              name: matchedObject.name,
              schema: matchedObject.schema,
              type: navigationType,
              signature: matchedObject.signature,
              parentName: matchedObject.parentName,
              parentSchema: matchedObject.parentSchema,
              nameQuoted: identity.nameQuoted || preserveOracleStoreCase(matchedObject.name),
              schemaQuoted: matchedObject.schema ? identity.schemaQuoted || identity.qualifierQuoted || preserveOracleStoreCase(matchedObject.schema) : undefined,
              parentNameQuoted: matchedObject.parentName ? identity.qualifierQuoted || preserveOracleStoreCase(matchedObject.parentName) : undefined,
              parentSchemaQuoted: matchedObject.parentSchema ? identity.schemaQuoted || preserveOracleStoreCase(matchedObject.parentSchema) : undefined,
            }),
            false,
          );
          return true;
        };

        const tryOpenMatchingRoutine = async (): Promise<boolean> => {
          const matchNavigationObject = (objects: readonly SqlCompletionObject[]) => (identity.parts.length === 1 ? pickHoverObjectMatch(objectNameFilter, objects, preferredTableSchema) : matchSqlObject(identifier, objects));
          const unqualifiedObjectSchema = tableLookup.preferGlobalFirst ? undefined : (tableLookup.schema ?? props.schema);

          if (identity.parts.length === 2 && identity.qualifier) {
            const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, props.schema);
            let matchedObject = matchNavigationObject(localObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;

            if (!usesLocalOnlyCompletionMetadata()) {
              try {
                // Prefer package.member under session schema (Oracle common: PKG.MEMBER()).
                const packageObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, props.schema, identity.qualifier, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, packageObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;

                // Then schema.routine with qualifier as owner.
                const schemaObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, identity.qualifier, undefined, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, schemaObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              } catch (error) {
                console.warn("[DBX] Routine ctrl+click lookup failed:", error);
              }
            }
            return false;
          }

          if (identity.parts.length >= 3) {
            const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, objectSchemaHint);
            let matchedObject = matchNavigationObject(localObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;

            if (!usesLocalOnlyCompletionMetadata()) {
              try {
                const scopedObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, objectSchemaHint, objectParentHint, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchSqlObject(identifier, scopedObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              } catch (error) {
                console.warn("[DBX] Routine ctrl+click lookup failed:", error);
              }
            }
            return false;
          }

          const localObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, unqualifiedObjectSchema);
          let matchedObject = matchNavigationObject(localObjects);
          if (matchedObject && openMatchedObject(matchedObject)) return true;

          if (!matchedObject && tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
            const localGlobalObjects = connectionStore.lookupLocalCompletionObjects(props.connectionId!, props.database!, objectNameFilter, MAX_COMPLETION_TABLES, undefined);
            matchedObject = matchNavigationObject(localGlobalObjects);
            if (matchedObject && openMatchedObject(matchedObject)) return true;
          }

          if (!usesLocalOnlyCompletionMetadata()) {
            try {
              if (!tableLookup.preferGlobalFirst) {
                const scopedObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, unqualifiedObjectSchema, objectParentHint, false, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchNavigationObject(scopedObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;

                if (tableLookup.allowGlobalFallback) {
                  const globalObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, undefined, objectParentHint, true, props.schema, ["routine"]);
                  if (generation !== completionMetadata.generation) return true;
                  matchedObject = matchNavigationObject(globalObjects);
                  if (matchedObject && openMatchedObject(matchedObject)) return true;
                }
              } else {
                const globalObjects = await connectionStore.listCompletionObjects(props.connectionId!, props.database!, objectNameFilter, 20, undefined, objectParentHint, true, props.schema, ["routine"]);
                if (generation !== completionMetadata.generation) return true;
                matchedObject = matchNavigationObject(globalObjects);
                if (matchedObject && openMatchedObject(matchedObject)) return true;
              }
            } catch (error) {
              console.warn("[DBX] Routine ctrl+click lookup failed:", error);
            }
          }
          return false;
        };

        const tryOpenRemoteTable = async (limit: number): Promise<boolean> => {
          if (usesLocalOnlyCompletionMetadata()) return false;
          try {
            const scopedTables = scopedTablesForLookup(await connectionStore.listCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, limit, tableLookupSchema, tableLookup.preferGlobalFirst, props.schema, tableLookup.catalog));
            if (generation !== completionMetadata.generation) return true;
            completionMetadata.cachedTables = mergeCompletionTables(scopedTables, completionMetadata.cachedTables);
            matchedTable = matchNavigationTable(scopedTables);
            if (matchedTable) {
              openRelation(relationNavigationTarget(matchedTable));
              return true;
            }
            if (tableLookup.allowGlobalFallback && !tableLookup.preferGlobalFirst) {
              const globalTables = scopedTablesForLookup(await connectionStore.listCompletionTables(props.connectionId!, tableLookup.database, tableLookupFilter, limit, undefined, true, props.schema, tableLookup.catalog));
              if (generation !== completionMetadata.generation) return true;
              completionMetadata.cachedTables = mergeCompletionTables(completionMetadata.cachedTables, globalTables);
              matchedTable = matchNavigationTable(globalTables);
              if (matchedTable) {
                openRelation(relationNavigationTarget(matchedTable));
                return true;
              }
            }
          } catch (error) {
            console.warn("[DBX] Table ctrl+click lookup failed:", error);
          }
          return false;
        };

        // 1b/1c. Resolve remote tables before routines for non-call sites so plain table clicks
        // (especially on schema-scoped engines like Dameng without an active toolbar schema) do not
        // stall or abort behind routine metadata scans.
        if (isRoutineCall) {
          if (await tryOpenMatchingRoutine()) return;
          if (await tryOpenRemoteTable(20)) return;
        } else {
          if (await tryOpenRemoteTable(MAX_COMPLETION_TABLES)) return;
          if (!isRelationColumnList && (await tryOpenMatchingRoutine())) return;
        }

        // 1d. Optimistic routine open only for confirmed call sites after metadata + table checks.
        if (isRoutineCall) {
          const optimistic = sqlObjectNavigationTargetFromIdentity(identity, {
            fallbackSchema: preferredTableSchema,
            preferType: "procedure",
            // 2-part: package.member under session schema (not schema.routine).
            asPackageMember: identity.twoPartAmbiguous,
          });
          if (optimistic) {
            emit("openObjectSource", optimistic, false);
            return;
          }
        }

        // 2. Parse SQL at click position to get referenced tables
        const context = getSqlCompletionContext(doc, pos, completionMetadata.sqlCompletionDialectOptions?.());
        let referencedTables: Array<SqlCompletionReferencedTable & Pick<SqlCompletionTable, "type"> & { metadataMatched?: boolean }> = context.referencedTables;
        // Enrich referenced tables with schema from cachedTables
        referencedTables = referencedTables.map((rt) => {
          if (usesOracleSessionCompletionColumns(rt.schema)) return rt;
          const scope = completionMetadata.supportsCatalogDatabaseQualifierCompletion() ? completionMetadataTarget(rt) : null;
          const cached = completionMetadata.cachedTables.find((ct) => {
            if (ct.name.toLowerCase() !== rt.name.toLowerCase()) return false;
            if (scope) return hoverTableMatchesScope(ct, scope);
            return (ct.database == null || ct.database === (rt.database ?? props.database)) && (!rt.schema || !ct.schema || ct.schema.toLowerCase() === rt.schema.toLowerCase());
          });
          if (!cached) return rt;
          return {
            ...rt,
            name: cached.name,
            ...(!rt.schema && cached.schema ? { schema: cached.schema } : {}),
            ...(cached.type ? { type: cached.type } : {}),
            metadataMatched: true,
          };
        });

        // Check if identifier has a qualifier (e.g., c.card_name or schema.table)
        const qualifier = identifierParts.length >= 2 ? identifierParts[identifierParts.length - 2] : null;

        const matchedRef = matchTable(identifier, referencedTables);
        if (matchedRef) {
          if (matchedRef.metadataMatched) {
            openRelation(relationNavigationTarget(matchedRef));
          } else {
            const fallbackSchema = matchedRef.schema ? sqlSemanticDialectFor({ databaseType: effectiveDatabaseType }).normalizeIdentifier(matchedRef.schema, matchedRef.schemaQuoted) : preferredTableSchema;
            const fallbackCandidate = queryTableCandidateAtSqlPosition({
              connectionId: props.connectionId!,
              database: props.database!,
              schema: fallbackSchema,
              databaseType: effectiveDatabaseType,
              sql: doc,
              position: pos,
            });
            openRelation(
              fallbackCandidate
                ? sqlObjectNavigationTarget({
                    name: fallbackCandidate.tableName,
                    database: fallbackCandidate.database,
                    ...(fallbackCandidate.catalogFromQualifier ? { catalog: fallbackCandidate.catalog, catalogFromQualifier: true } : {}),
                    schema: fallbackCandidate.schema,
                    ...(matchedRef.type ? { type: matchedRef.type } : {}),
                  })
                : relationNavigationTarget(matchedRef),
            );
          }
          return;
        }
        if (definitionOnly) return;

        const colName = identifierParts[identifierParts.length - 1] ?? identifier;
        const colLower = colName.toLowerCase();

        if (referencedTables.length === 0) {
          return;
        }
        // 3. Fetch columns — if qualifier, only check matching table; otherwise check all
        const tablesToCheck = qualifier ? referencedTables.filter((rt) => rt.alias?.toLowerCase() === qualifier.toLowerCase() || rt.name.toLowerCase() === qualifier.toLowerCase()) : referencedTables;

        if (tablesToCheck.length === 0 && qualifier) {
          return;
        }

        const matchedCols: Array<{
          name: string;
          table: string;
          schema?: string;
        }> = [];

        for (const refTable of tablesToCheck) {
          const cacheKey = completionCacheKey(refTable);

          // Use persistent column cache; fetch only if missing
          let cols = completionMetadata.cachedColumnsByTable.get(cacheKey);
          if (!cols) {
            try {
              const target = completionMetadataTarget(refTable);
              if (!target) continue;
              cols = await listCompletionColumnsForEditor(props.connectionId!, target.database, refTable.name, target.schema, target.catalog ?? null, refTable);
              if (generation !== completionMetadata.generation) return;
              if (cols.length) completionMetadata.cachedColumnsByTable.set(cacheKey, cols);
            } catch {
              continue;
            }
          }
          for (const col of cols) {
            if (col.name.toLowerCase() === colLower) {
              matchedCols.push({
                name: col.name,
                table: refTable.name,
                schema: col.schema || refTable.schema,
              });
            }
          }
        }

        if (matchedCols.length > 0) {
          emit("clickColumn", matchedCols);
        }
      } catch (e) {
        console.error("[DBX] Editor object navigation error:", e);
      }
    }, 0);
    return true;
  }

  function attach() {
    window.addEventListener("keyup", clearTableNavigationHoverOnModifierRelease);
    window.addEventListener("blur", clearTableNavigationHover);
  }

  function dispose() {
    window.removeEventListener("keyup", clearTableNavigationHoverOnModifierRelease);
    window.removeEventListener("blur", clearTableNavigationHover);
  }

  return { buildNavigationHoverExtension, clearTableNavigationHover, updateTableNavigationHover, isObjectNavigationContextMenu, onEditorMouseDown, goToObjectDefinition, attach, dispose };
}

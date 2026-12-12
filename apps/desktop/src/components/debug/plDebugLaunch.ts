import { ref } from "vue";
import i18n from "@/i18n";
import { useToast } from "@/composables/useToast";
import { usePlDebugStore } from "@/stores/plDebugStore";
import { useQueryStore } from "@/stores/queryStore";
import { resolvePlDebugAnonymousBlockText } from "@/lib/debug/plDebugAnonymousBlock";
import { resolvePlDebugEditorTarget, type PlDebugEditorInput } from "@/lib/debug/plDebugEditorTarget";
import type { PlDebugProbeResult } from "@/lib/backend/pl-debug-tauri";
import type { DatabaseType, ObjectSourceKind } from "@/types/database";
import { supportsPlDebugRoutine } from "@/lib/database/databaseFeatureSupport";
import { buildEditableObjectSource, getObjectSource } from "@/lib/backend/api";

/**
 * A routine the user asked to debug, before its parameters are loaded.
 *
 * `packageName` is set for package members: the agent then debugs
 * `<owner>.<package>.<routine>` and the parameter query has to narrow down to
 * that member instead of returning every routine of the package.
 */
export interface PlDebugLaunchTarget {
  connectionId: string;
  database: string;
  databaseType?: DatabaseType;
  schema?: string;
  /** PROCEDURE | FUNCTION */
  objectType: string;
  objectName: string;
  packageName?: string;
  /**
   * Object validity as the sidebar / object browser already know it.
   * `false` means the dictionary reports the routine as INVALID (Oracle
   * `USER_OBJECTS.STATUS`), which no debugger can attach to.
   */
  valid?: boolean | null;
  source?: string;
  sourceTabId?: string;
  editorSource?: string;
  editorPackageSourceKind?: "PACKAGE" | "PACKAGE_BODY";
}

export const plDebugRecoveryConnectionId = ref<string | null>(null);

export function openPlDebugRecovery(connectionId: string) {
  plDebugRecoveryConnectionId.value = connectionId;
}

export async function resolvePlDebugProbe(connectionId: string, database = ""): Promise<PlDebugProbeResult> {
  return usePlDebugStore().runProbe(connectionId, database);
}

function canOpenPlDebug(target: { connectionId: string; database: string; databaseType?: DatabaseType }): boolean {
  if (!supportsPlDebugRoutine(target.databaseType)) {
    useToast().toast(i18n.global.t("plDebug.launch.unsupported"), 5000);
    return false;
  }
  return !!target.connectionId && !!target.database;
}

/** Observe both the editor we came from and other open edits of the same database object. */
export function plDebugSourceDraftState(target: PlDebugLaunchTarget): { dirty: boolean; verifySavedSource: boolean; revision: string } {
  if (target.objectType === "ANONYMOUS") return { dirty: false, verifySavedSource: false, revision: "" };
  const query = useQueryStore();
  const original = target.sourceTabId ? query.tabs.find((tab) => tab.id === target.sourceTabId) : undefined;
  const matches = query.tabs.filter((tab) => {
    const source = tab.objectSource;
    return (
      source &&
      tab.connectionId === target.connectionId &&
      tab.database === target.database &&
      source.schema === target.schema &&
      source.name === (target.packageName ?? target.objectName) &&
      (target.packageName ? ["PACKAGE", "PACKAGE BODY", "PACKAGE_BODY"].includes(source.objectType) : source.objectType === target.objectType)
    );
  });
  const originalChanged =
    (target.sourceTabId !== undefined || target.editorSource !== undefined) &&
    (!original || (original.objectSource ? !matches.includes(original) : target.editorSource === undefined || query.isTabDirty(original)) || (target.editorSource !== undefined && original.sql.replaceAll("\r\n", "\n") !== target.editorSource));
  const dirty = matches.some((tab) => tab.originalSql === undefined || tab.sql !== tab.originalSql || query.isTabDirty(tab));
  const verifySavedSource = Boolean(original && !original.objectSource && target.editorSource !== undefined && !originalChanged && !dirty);
  return { dirty: originalChanged || dirty, verifySavedSource, revision: JSON.stringify([original?.id, original?.sql, original?.originalSql, matches.map((tab) => [tab.id, tab.sql, tab.originalSql, tab.objectSource])]) };
}

/** A saved SQL document can only launch the matching executable database unit. */
async function matchesSavedPlDebugEditorSource(target: PlDebugLaunchTarget): Promise<boolean> {
  const { databaseType, schema, editorSource } = target;
  const objectType: ObjectSourceKind | undefined = target.packageName ? target.editorPackageSourceKind : target.objectType === "PROCEDURE" || target.objectType === "FUNCTION" ? target.objectType : undefined;
  if (!databaseType || !schema || !objectType || !editorSource?.trim()) return false;
  const name = target.packageName ?? target.objectName;
  const result = await getObjectSource(target.connectionId, target.database, schema, name, objectType, undefined, undefined, { identityMode: "exact" });
  if (result.schema !== schema || result.name !== name || result.object_type !== objectType || !result.source?.trim()) return false;
  const normalize = (source: string) =>
    source
      .replace(/\r\n?/g, "\n")
      .trim()
      .replace(/\n[ \t]*\/$/, "")
      .trimEnd();
  const expected = normalize(editorSource);
  if (expected === normalize(result.source)) return true;
  const editableSource = await buildEditableObjectSource({ databaseType, objectType, schema, name, source: result.source });
  return normalize(editableSource) === expected;
}

export function bindPlDebugSourceDraft(target: PlDebugLaunchTarget, changedMessage: () => string) {
  const initial = plDebugSourceDraftState(target);
  return {
    isCurrent: () => {
      const current = plDebugSourceDraftState(target);
      return !current.dirty && current.verifySavedSource === initial.verifySavedSource && current.revision === initial.revision;
    },
    verifySource: initial.verifySavedSource
      ? async () => {
          if (!(await matchesSavedPlDebugEditorSource(target))) throw new Error(changedMessage());
        }
      : undefined,
  };
}

/** Opens a workspace for inspection without dispatching the routine. */
export async function launchPlDebug(target: PlDebugLaunchTarget): Promise<boolean> {
  if (!canOpenPlDebug(target)) return false;
  const store = usePlDebugStore();
  if (store.workspaceSourceDirty && !store.workspaceProtected && JSON.stringify(store.workspaceTarget) !== JSON.stringify(target) && !window.confirm(i18n.global.t("oracleTrigger.discardSourceConfirm"))) return false;
  const prepared = store.prepareWorkspace(target);
  const original = store.workspaceTarget;
  if (original || store.publicSnapshot || store.pendingStart) {
    const shown = original ?? target;
    useQueryStore().openPlDebugTab({
      connectionId: shown.connectionId,
      database: shown.database,
      schema: shown.schema,
      title: shown.objectType === "ANONYMOUS" ? i18n.global.t("plDebug.launch.anonymousTitle") : `${shown.packageName ? `${shown.packageName}.` : ""}${shown.objectName}`,
    });
  }
  if (!prepared) useToast().toast(i18n.global.t("plDebug.launch.finishCurrent"), 5000);
  return prepared;
}

/** An anonymous block handed to the debugger straight from the SQL editor. */
export interface PlDebugAnonymousLaunchTarget {
  connectionId: string;
  database: string;
  databaseType?: DatabaseType;
  schema?: string;
  /** Editor selection; wins over `documentText` when it is not blank. */
  selectedText: string;
  /** Full editor text, used when nothing is selected. */
  documentText: string;
}

/** Opens a workspace for the validated source and line numbers. */
export async function launchPlDebugAnonymous(target: PlDebugAnonymousLaunchTarget): Promise<boolean> {
  const resolved = resolvePlDebugAnonymousBlockText(target.selectedText, target.documentText);
  if (!resolved.ok) {
    useToast().toast(i18n.global.t(resolved.reason === "empty" ? "plDebug.launch.anonymousEmpty" : "plDebug.launch.anonymousInvalid"), 5000);
    return false;
  }
  return launchPlDebug({ connectionId: target.connectionId, database: target.database, databaseType: target.databaseType, schema: target.schema, objectType: "ANONYMOUS", objectName: "", source: resolved.source });
}

export async function launchPlDebugFromEditor(target: Omit<PlDebugAnonymousLaunchTarget, "selectedText"> & { selection: PlDebugEditorInput["selection"]; tabId?: string }): Promise<boolean> {
  const tab = target.tabId ? useQueryStore().tabs.find((candidate) => candidate.id === target.tabId) : undefined;
  if (target.tabId && (!tab || tab.connectionId !== target.connectionId || tab.database !== target.database)) {
    useToast().toast(i18n.global.t("plDebug.launch.editorContextChanged"), 5000);
    return false;
  }
  const resolved = resolvePlDebugEditorTarget({ documentText: target.documentText, selection: target.selection, schema: target.schema, objectSource: tab?.objectSource });
  if (!resolved.ok) {
    useToast().toast(i18n.global.t(resolved.reason === "empty" ? "plDebug.launch.anonymousEmpty" : resolved.reason === "context" ? "plDebug.launch.editorContextChanged" : "plDebug.launch.editorDeclaration"), 5000);
    return false;
  }
  const named = resolved.target.objectType !== "ANONYMOUS";
  return launchPlDebug({
    connectionId: target.connectionId,
    database: target.database,
    databaseType: target.databaseType,
    ...resolved.target,
    sourceTabId: tab?.id,
    ...(named ? { editorSource: target.documentText.replaceAll("\r\n", "\n"), editorPackageSourceKind: resolved.packageSourceKind } : {}),
  });
}

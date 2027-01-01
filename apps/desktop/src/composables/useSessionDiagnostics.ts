import { onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import type { ConnectionConfig } from "@/types/database";
import type { ProcessRow } from "@/lib/database/processListDrivers";
import { captureOceanbaseDiagnosticTarget, collectOceanbaseSessionDiagnostics, type OceanbaseDiagnosticTarget } from "@/lib/database/oceanbaseSessionDiagnostics";
import { captureOracleDiagnosticTarget, collectOracleSessionDiagnostics, invalidatedOracleSessionDiagnostics, readOracleBindSamples, OracleDiagnosticSessionChangedError, type OracleDiagnosticTarget } from "@/lib/database/oracleSessionDiagnostics";
import { createSessionDiagnosticReader, DiagnosticReadStopped, type SessionDiagnosticReader } from "@/lib/database/sessionDiagnosticReader";
import { DIAGNOSTIC_SECTIONS, diagnosticFailure, emptySessionDiagnostics, mergeSessionDiagnostics, type DiagnosticEngine, type DiagnosticSelection, type SessionDiagnosticsSnapshot } from "@/lib/database/sessionDiagnostics";

export interface SessionDiagnosticsContext {
  connection: ConnectionConfig;
  engine: DiagnosticEngine;
  row: ProcessRow;
  database: string;
  versionMajor?: number;
}

export function useSessionDiagnostics(context: Readonly<Ref<SessionDiagnosticsContext>>) {
  const snapshot = shallowRef(emptySessionDiagnostics(context.value.engine));
  const busy = ref(false);
  const bindSamples = shallowRef<Awaited<ReturnType<typeof readOracleBindSamples>>>();
  const error = ref("");
  const cleanupFailed = ref(false);
  const selection = shallowRef<DiagnosticSelection>({});
  let target: OracleDiagnosticTarget | OceanbaseDiagnosticTarget | undefined;
  let activeSample: { reader: SessionDiagnosticReader; bindRead?: boolean; previousSnapshot?: SessionDiagnosticsSnapshot } | undefined;
  let generation = 0;
  let disposed = false;

  function stop() {
    const sample = activeSample;
    if (!sample) return;
    generation++;
    activeSample = undefined;
    sample.reader.stop();
    busy.value = false;
    if (sample.bindRead) {
      if (!disposed) bindSamples.value = { state: "cancelled", source: "GV$SQL_BIND_CAPTURE", sampledAt: new Date().toISOString() };
      return;
    }
    if (sample.previousSnapshot) {
      snapshot.value = mergeSessionDiagnostics(sample.previousSnapshot, { interrupted: "cancelled" });
      return;
    }
    const patch: Partial<SessionDiagnosticsSnapshot> = { finishedAt: new Date().toISOString(), interrupted: "cancelled" };
    for (const section of DIAGNOSTIC_SECTIONS) {
      if (snapshot.value[section].state === "loading") Object.assign(patch, { [section]: { ...snapshot.value[section], state: "cancelled" } });
    }
    snapshot.value = mergeSessionDiagnostics(snapshot.value, patch);
  }

  async function run(options: { latest?: boolean; nextSelection?: DiagnosticSelection } = {}) {
    if (disposed || busy.value) return;
    bindSamples.value = undefined;
    const frozen = context.value;
    if (options.latest && frozen.engine !== "oracle") return;
    const contextKey = JSON.stringify(frozen);
    const attempt = ++generation;
    const current = () => !disposed && generation === attempt && JSON.stringify(context.value) === contextKey;
    if (!options.latest && options.nextSelection && JSON.stringify(options.nextSelection) !== JSON.stringify(selection.value)) {
      selection.value = { ...options.nextSelection };
      snapshot.value = emptySessionDiagnostics(frozen.engine);
    }
    const loading: Partial<SessionDiagnosticsSnapshot> = { startedAt: new Date().toISOString(), finishedAt: undefined, interrupted: undefined };
    for (const section of DIAGNOSTIC_SECTIONS) {
      // A latest-SQL recapture starts a new generation; it must not inherit metadata from the old snapshot.
      Object.assign(loading, { [section]: options.latest ? { state: "loading" as const, source: "", sampledAt: "" } : { ...snapshot.value[section], state: "loading" as const } });
    }
    const previousSnapshot = options.latest ? snapshot.value : undefined;
    let preserveSnapshotTime = false;
    busy.value = true;
    error.value = "";
    if (!options.latest) snapshot.value = mergeSessionDiagnostics(snapshot.value, loading);
    const reader = createSessionDiagnosticReader({ connectionId: frozen.connection.id, database: frozen.database });
    const sample = { reader, previousSnapshot };
    activeSample = sample;
    const publish = (patch: Partial<SessionDiagnosticsSnapshot>) => {
      if (current()) snapshot.value = mergeSessionDiagnostics(snapshot.value, patch);
    };
    try {
      if (options.latest) {
        // Capture into a candidate first: a failed or cancelled recapture must keep the previous
        // confirmed target and displayed snapshot intact.
        const captured = await captureOracleDiagnosticTarget({ ...frozen.row }, frozen.versionMajor, reader, "latest");
        if (!current()) return;
        target = captured;
        sample.previousSnapshot = undefined;
        selection.value = {};
        cleanupFailed.value = false;
        snapshot.value = mergeSessionDiagnostics(emptySessionDiagnostics(frozen.engine), loading);
      } else {
        if (!target) {
          const captured = frozen.engine === "oracle" ? await captureOracleDiagnosticTarget({ ...frozen.row }, frozen.versionMajor, reader, "snapshot") : await captureOceanbaseDiagnosticTarget({ ...frozen.row }, reader);
          if (!current()) return;
          target = captured;
        }
      }
      if (!current()) return;
      if (target?.engine === "oracle") await collectOracleSessionDiagnostics(target, reader, publish);
      else if (target) await collectOceanbaseSessionDiagnostics(target, reader, publish, selection.value);
    } catch (cause) {
      if (!current()) return;
      if (cause instanceof OracleDiagnosticSessionChangedError) {
        // Both initial capture and recapture can confirm that the selected session is gone.
        snapshot.value = mergeSessionDiagnostics(emptySessionDiagnostics(frozen.engine), { startedAt: loading.startedAt, ...invalidatedOracleSessionDiagnostics() });
      } else if (sample.previousSnapshot) {
        // Preserve the previously confirmed diagnostics when an explicit latest-SQL recapture fails.
        snapshot.value = cause instanceof DiagnosticReadStopped ? mergeSessionDiagnostics(sample.previousSnapshot, { interrupted: cause.reason }) : sample.previousSnapshot;
        preserveSnapshotTime = true;
      } else {
        const patch: Partial<SessionDiagnosticsSnapshot> = {};
        if (cause instanceof DiagnosticReadStopped) {
          patch.interrupted = cause.reason;
          for (const section of DIAGNOSTIC_SECTIONS) if (snapshot.value[section].state === "loading") Object.assign(patch, { [section]: { ...snapshot.value[section], state: cause.reason } });
        } else {
          for (const section of DIAGNOSTIC_SECTIONS) if (snapshot.value[section].state === "loading") Object.assign(patch, { [section]: diagnosticFailure(snapshot.value[section].source, cause) });
        }
        publish(patch);
      }
      if (!(cause instanceof DiagnosticReadStopped)) error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      reader.close();
      void reader.closed.catch(() => {
        if (!disposed && JSON.stringify(context.value) === contextKey) cleanupFailed.value = true;
      });
      if (current()) {
        busy.value = false;
        activeSample = undefined;
        if (!preserveSnapshotTime) publish({ finishedAt: new Date().toISOString() });
      }
    }
  }

  async function loadBindSamples() {
    if (disposed || busy.value || target?.engine !== "oracle" || snapshot.value.stale || snapshot.value.sql.state !== "ready") return;
    const attempt = ++generation;
    const contextKey = JSON.stringify(context.value);
    const current = () => !disposed && generation === attempt && JSON.stringify(context.value) === contextKey;
    const reader = createSessionDiagnosticReader({ connectionId: context.value.connection.id, database: context.value.database });
    activeSample = { reader, bindRead: true };
    busy.value = true;
    bindSamples.value = undefined;
    try {
      const section = await readOracleBindSamples(target, reader);
      if (current()) bindSamples.value = section;
    } catch (cause) {
      if (!current()) return;
      const source = "GV$SQL_BIND_CAPTURE";
      if (cause instanceof DiagnosticReadStopped) {
        bindSamples.value = { state: cause.reason, source, sampledAt: new Date().toISOString() };
      } else {
        bindSamples.value = diagnosticFailure(source, cause);
      }
    } finally {
      reader.close();
      void reader.closed.catch(() => {
        if (!disposed && JSON.stringify(context.value) === contextKey) cleanupFailed.value = true;
      });
      if (current()) {
        activeSample = undefined;
        busy.value = false;
      }
    }
  }

  async function refresh(nextSelection?: DiagnosticSelection) {
    await run({ nextSelection });
  }

  async function diagnoseLatestSql() {
    if (context.value.engine !== "oracle") return;
    await run({ latest: true });
  }

  watch(
    () => JSON.stringify(context.value),
    (_key, previousKey) => {
      stop();
      target = undefined;
      bindSamples.value = undefined;
      selection.value = {};
      snapshot.value = emptySessionDiagnostics(context.value.engine);
      cleanupFailed.value = false;
      error.value = "";
      if (previousKey === undefined) void refresh();
    },
    { immediate: true, flush: "sync" },
  );

  onScopeDispose(() => {
    disposed = true;
    bindSamples.value = undefined;
    stop();
  });
  return { snapshot, bindSamples, loadBindSamples, busy, error, cleanupFailed, selection, refresh, diagnoseLatestSql, stop };
}

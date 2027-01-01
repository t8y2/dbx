import type { DatabaseBackupRun } from "./scheduledDatabaseBackup";

export const BACKUP_COMPLETION_NOTICES = "dbx-backup-completion-notices";

export type BackupCompletion = Readonly<
  Pick<DatabaseBackupRun, "id" | "scheduleName" | "trigger"> & {
    status: Exclude<DatabaseBackupRun["status"], "running">;
    fileCount: number;
  }
>;

// Snapshot polling is shared by scheduled and manual jobs. The first successful
// poll establishes history. Even a short job may finish between two polls.
export function createBackupCompletionObserver(notify: (events: readonly BackupCompletion[]) => void, onError: (reason: unknown) => void) {
  let previous: Set<string> | undefined;
  return (runs: readonly DatabaseBackupRun[]) => {
    const current = new Set<string>();
    const events: BackupCompletion[] = [];
    for (const run of runs) {
      if (run.source === "imported" || run.status === "running" || current.has(run.id)) continue;
      current.add(run.id);
      if (previous && !previous.has(run.id)) {
        events.push({ id: run.id, scheduleName: run.scheduleName, trigger: run.trigger, status: run.status, fileCount: run.files.length });
      }
    }
    previous = current;
    if (!events.length) return;
    try {
      notify(events);
    } catch (error) {
      onError(error);
    }
  };
}

export function scheduledBackupNotices(events: readonly BackupCompletion[], windowKind: string, preference: string | null | undefined) {
  if (windowKind !== "main" || preference !== "true") return [];
  return events.filter((event) => event.trigger === "scheduled");
}

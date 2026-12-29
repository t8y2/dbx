export async function runBatchTableTruncate<T>(targets: readonly T[], execute: (target: T) => Promise<boolean | void>, refreshSucceeded: (targets: readonly T[]) => Promise<void>, options?: { continueOnError: boolean; label: (target: T) => string }): Promise<boolean> {
  const succeeded: T[] = [];
  const failures: string[] = [];
  let completed = true;
  try {
    for (const target of targets) {
      try {
        // Declining a production confirmation is not a retryable statement error.
        if ((await execute(target)) === false) {
          completed = false;
          break;
        }
        succeeded.push(target);
      } catch (error) {
        if (!options?.continueOnError) throw error;
        failures.push(`${options.label(target)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return completed;
  } finally {
    // A later failure must not leave tabs for already truncated tables showing stale rows.
    if (succeeded.length > 0) await refreshSucceeded(succeeded);
  }
}

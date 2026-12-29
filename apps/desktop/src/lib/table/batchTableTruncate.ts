export async function runBatchTableTruncate<T>(
  targets: readonly T[],
  execute: (target: T) => Promise<boolean | void>,
  refreshSucceeded: (targets: readonly T[]) => Promise<void>,
  options?: { continueOnError: boolean; label: (target: T) => string; stopped?: (success: number, skipped: number) => string },
): Promise<boolean> {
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
        if (!options?.continueOnError) {
          const skipped = targets.length - succeeded.length - 1;
          if (!options?.stopped || skipped === 0) throw error;
          throw new Error([options.label(target) + ": " + (error instanceof Error ? error.message : String(error)), options.stopped(succeeded.length, skipped)].join("\n"), { cause: error });
        }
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

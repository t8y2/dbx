const columns = new Map<string, string>([
  ["OWNER", "nativeJobs.owner"],
  ["JOB_NAME", "damengJobAdmin.jobName"],
  ["JOB", "nativeJobs.jobId"],
  ["JOB_ID", "nativeJobs.jobId"],
  ["JOBID", "nativeJobs.jobId"],
  ["STEP_NAME", "damengJobAdmin.stepName"],
  ["COMMAND", "damengJobAdmin.sqlCommand"],
  ["ENABLE", "damengJobAdmin.enabled"],
  ["ENABLED", "damengJobAdmin.enabled"],
  ["STATE", "executionSummary.status"],
  ["STATUS", "executionSummary.status"],
  ["NEXT_RUN_DATE", "nativeJobs.definitionFields.NEXT_DATE"],
  ["LAST_DATE", "nativeJobs.lastRunDate"],
  ["LAST_RUN_DATE", "nativeJobs.lastRunDate"],
  ["LAST_START_DATE", "nativeJobs.lastRunDate"],
  ["LAST_RUN_DURATION", "nativeJobs.lastRunDuration"],
  ["ACTUAL_START_DATE", "damengJobAdmin.startTime"],
  ["RUN_DURATION", "executionSummary.time"],
  ["RUN_COUNT", "nativeJobs.runCount"],
  ["FAILURES", "nativeJobs.failureCount"],
  ["FAILURE_COUNT", "nativeJobs.failureCount"],
  ["LOG_DATE", "nativeJobs.logDate"],
  ["LOG_ID", "nativeJobs.logId"],
  ["ADDITIONAL_INFO", "nativeJobs.additionalInfo"],
  ["SESSION_ID", "processList.transactionSession"],
]);

/** Translate known metadata headings only. Database-specific names and values are left intact. */
export function nativeJobColumnLabel(column: string, t: (key: string) => string, te: (key: string) => boolean): string {
  const name = column.toUpperCase();
  if (!/^[A-Z][A-Z_0-9]*$/.test(name)) return column;
  const key = columns.get(name);
  if (key && te(key)) return t(key);
  for (const prefix of ["nativeJobs.metadataFields", "nativeJobs.definitionFields", "nativeJobs.fields"]) {
    const field = `${prefix}.${name}`;
    if (te(field)) return t(field);
  }
  return column;
}

import { createSqlServerAgentBatch, sqlServerAgentScheduleTiming, wrapSqlServerAgentBatch, type SqlServerAgentCallParameters } from "./sqlServerAgentBatch";
import {
  createSqlServerAgentJobDraft,
  createSqlServerAgentScheduleDraft,
  createSqlServerAgentStepDraft,
  encodeSqlServerAgentSchedule,
  encodeSqlServerAgentStepAction,
  SQLSERVER_AGENT_DEFAULT_CATEGORY,
  sqlServerAgentStartStepIndex,
  validateSqlServerAgentJob,
  type SqlServerAgentJobDraft,
  type SqlServerAgentJobIssue,
  type SqlServerAgentScheduleDraft,
  type SqlServerAgentStepAction,
  type SqlServerAgentStepDraft,
} from "./sqlServerAgentJobCreate";
import type { SqlServerAgentJobDetail, SqlServerAgentJobSchedule, SqlServerAgentJobStep } from "./sqlServerAgentJobs";
import type { SqlServerCreateScript } from "./sqlServerCreateScript";

/** An existing job as it was read, and the same job as form input. */
export interface SqlServerAgentJobSource {
  detail: SqlServerAgentJobDetail;
  draft: SqlServerAgentJobDraft;
}

const JOB_CHANGED_MESSAGE = "DBX: the job was changed after it was opened.";
const SCHEDULE_CHANGED_MESSAGE = "DBX: a schedule was changed after the job was opened.";
/** The result of sp_help_jobschedule, which logins without access to the msdb tables have to use. */
const SCHEDULE_ROW = [
  "schedule_id int, schedule_name nvarchar(128), enabled int, freq_type int, freq_interval int, freq_subday_type int, freq_subday_interval int",
  "freq_relative_interval int, freq_recurrence_factor int, active_start_date int, active_end_date int, active_start_time int, active_end_time int",
  "date_created datetime, schedule_description nvarchar(4000), next_run_date int, next_run_time int, schedule_uid uniqueidentifier, job_count int",
].join(", ");
const MONTHLY_RELATIVE_WEEKS = [1, 2, 4, 8, 16];
const SUBDAY_UNITS = { 2: "seconds", 4: "minutes", 8: "hours" } as const;

export function isSqlServerAgentJobChangedError(message: string): boolean {
  return message.includes(JOB_CHANGED_MESSAGE);
}

export function isSqlServerAgentScheduleChangedError(message: string): boolean {
  return message.includes(SCHEDULE_CHANGED_MESSAGE);
}

/** False for combinations that the form cannot show; such a schedule can only be kept or removed. */
export function canEditSqlServerAgentSchedule(schedule: SqlServerAgentJobSchedule): boolean {
  const { freq_type: type, freq_interval: interval, freq_subday_type: subday } = schedule;
  if ([1, 64, 128].includes(type)) return true;
  if (![0, 1, 2, 4, 8].includes(subday)) return false;
  if (type === 4) return interval >= 1;
  if (type === 8) return interval >= 1 && interval <= 127;
  if (type === 16) return interval >= 1 && interval <= 31;
  return type === 32 && interval >= 1 && interval <= 10 && MONTHLY_RELATIVE_WEEKS.includes(schedule.freq_relative_interval);
}

/** The inverse of `encodeSqlServerAgentSchedule`. */
export function sqlServerAgentScheduleToDraft(schedule: SqlServerAgentJobSchedule, today: string): SqlServerAgentScheduleDraft {
  const { freq_type: type, freq_interval: interval } = schedule;
  const draft = createSqlServerAgentScheduleDraft(today, {
    scheduleId: schedule.schedule_id,
    name: schedule.name,
    enabled: schedule.enabled,
    startDate: schedule.active_start_date ?? today,
    startTime: schedule.active_start_time ?? "00:00:00",
    endTime: schedule.active_end_time ?? "23:59:59",
    hasEndDate: !!schedule.active_end_date,
    endDate: schedule.active_end_date ?? schedule.active_start_date ?? today,
  });
  if (type === 1) return { ...draft, type: "once" };
  if (type === 64) return { ...draft, type: "agentStart" };
  if (type === 128) return { ...draft, type: "cpuIdle" };
  const subday = SUBDAY_UNITS[schedule.freq_subday_type as keyof typeof SUBDAY_UNITS];
  if (subday) Object.assign(draft, { subday, subdayInterval: schedule.freq_subday_interval });
  if (type === 4) return { ...draft, frequency: "daily", interval };
  draft.interval = Math.max(1, schedule.freq_recurrence_factor);
  if (type === 8) return { ...draft, frequency: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6].filter((day) => interval & (1 << day)) };
  if (type === 16) return { ...draft, frequency: "monthly", monthlyMode: "day", monthDay: interval };
  return { ...draft, frequency: "monthly", monthlyMode: "relative", relativeWeek: schedule.freq_relative_interval, relativeDay: interval };
}

export function sqlServerAgentJobToDraft(detail: SqlServerAgentJobDetail, today: string): SqlServerAgentJobDraft {
  const { job } = detail;
  const steps = detail.steps.map((step) =>
    createSqlServerAgentStepDraft({
      stepId: step.step_id,
      name: step.name,
      subsystem: step.subsystem,
      database: step.database_name ?? "",
      command: step.command ?? "",
      retryAttempts: step.retry_attempts,
      retryInterval: step.retry_interval_minutes,
    }),
  );
  const action = (code: number | null, target: number | null, fallback: SqlServerAgentStepAction): SqlServerAgentStepAction => {
    if (code === 4) return `goto:${steps.find((step) => step.stepId === target)?.key ?? "missing"}`;
    return code === 1 ? "quitSuccess" : code === 2 ? "quitFailure" : code === 3 ? "next" : fallback;
  };
  detail.steps.forEach((step, index) => {
    steps[index]!.onSuccess = action(step.on_success_action, step.on_success_step_id, "quitSuccess");
    steps[index]!.onFailure = action(step.on_fail_action, step.on_fail_step_id, "quitFailure");
  });
  return {
    ...createSqlServerAgentJobDraft(),
    name: job.name,
    owner: job.owner ?? "",
    category: job.category === SQLSERVER_AGENT_DEFAULT_CATEGORY ? "" : (job.category ?? ""),
    description: job.description ?? "",
    enabled: job.enabled,
    steps,
    startStepKey: steps.find((step) => step.stepId === job.start_step_id)?.key ?? "",
    schedules: detail.schedules.map((schedule) => sqlServerAgentScheduleToDraft(schedule, today)),
  };
}

/** Text fields of a form return `\n` only, which would silently change every line of a command. */
function withLineBreaksOf(original: string | null | undefined, value: string): string {
  return original?.includes("\r\n") ? value.replace(/\r?\n/g, "\r\n") : value;
}

const comparable = (value: string) => value.replace(/\r\n/g, "\n");

function stepChanges(draft: SqlServerAgentStepDraft, base: SqlServerAgentStepDraft) {
  return {
    name: draft.name !== base.name,
    command: comparable(draft.command) !== comparable(base.command),
    database: draft.database !== base.database,
    retryAttempts: Number(draft.retryAttempts) !== Number(base.retryAttempts),
    retryInterval: Number(draft.retryInterval) !== Number(base.retryInterval),
  };
}

function isStepChanged(draft: SqlServerAgentStepDraft, base: SqlServerAgentStepDraft): boolean {
  return draft.onSuccess !== base.onSuccess || draft.onFailure !== base.onFailure || Object.values(stepChanges(draft, base)).some(Boolean);
}

const timingText = (draft: SqlServerAgentScheduleDraft) => JSON.stringify(sqlServerAgentScheduleTiming(encodeSqlServerAgentSchedule(draft)));

function isScheduleChanged(draft: SqlServerAgentScheduleDraft, base: SqlServerAgentScheduleDraft): boolean {
  return draft.name !== base.name || draft.enabled !== base.enabled || timingText(draft) !== timingText(base);
}

/** Existing steps in their original order, as many as possible; the others have to be created again. */
function longestIncreasing(ids: readonly number[]): Set<number> {
  const best: number[][] = [];
  ids.forEach((id, index) => {
    const previous = best.slice(0, index).reduce<number[]>((longest, chain) => (chain[chain.length - 1]! < id && chain.length > longest.length ? chain : longest), []);
    best.push([...previous, id]);
  });
  return new Set(best.reduce<number[]>((longest, chain) => (chain.length > longest.length ? chain : longest), []));
}

function unmovedStepIds(draft: Pick<SqlServerAgentJobDraft, "steps">): Set<number> {
  return longestIncreasing(draft.steps.flatMap((step) => (step.stepId === undefined ? [] : [step.stepId])));
}

/** SQL Server cannot move a step, so a moved one loses its last run state and its log table. */
export function hasMovedSqlServerAgentSteps(draft: SqlServerAgentJobDraft): boolean {
  return draft.steps.filter((step) => step.stepId !== undefined).length > unmovedStepIds(draft).size;
}

/** Problems that were already there and that the user did not touch must not prevent other changes. */
export function validateSqlServerAgentJobEdit(source: SqlServerAgentJobSource, draft: SqlServerAgentJobDraft, caseSensitiveNames = false): SqlServerAgentJobIssue[] {
  const existing = validateSqlServerAgentJob(source.draft, caseSensitiveNames);
  const known = (issue: SqlServerAgentJobIssue) => {
    if (issue.position === undefined) return false;
    const list = issue.page === "steps" ? "steps" : "schedules";
    const item = draft[list][issue.position - 1]!;
    const index = source.draft[list].findIndex((other) => other.key === item.key);
    if (index < 0 || !existing.some((other) => other.page === issue.page && other.code === issue.code && other.position === index + 1)) return false;
    return list === "steps" ? !isStepChanged(item as SqlServerAgentStepDraft, source.draft.steps[index]!) : !isScheduleChanged(item as SqlServerAgentScheduleDraft, source.draft.schedules[index]!);
  };
  const issues = validateSqlServerAgentJob(draft, caseSensitiveNames).filter((issue) => !known(issue));
  if (source.draft.owner && !draft.owner.trim()) issues.unshift({ page: "general", code: "ownerRequired" });
  return issues;
}

/** Names of the changed schedules that other jobs use as well. */
export function changedSharedSqlServerAgentSchedules(source: SqlServerAgentJobSource, draft: SqlServerAgentJobDraft): string[] {
  return changedSchedules(source, draft).flatMap((schedule) => (schedule.job_count > 1 ? [schedule.name] : []));
}

function changedSchedules(source: SqlServerAgentJobSource, draft: SqlServerAgentJobDraft): SqlServerAgentJobSchedule[] {
  return draft.schedules.flatMap((schedule) => {
    const original = source.detail.schedules.find((item) => item.schedule_id === schedule.scheduleId);
    const base = source.draft.schedules.find((item) => item.scheduleId === schedule.scheduleId);
    return original && base && isScheduleChanged(schedule, base) ? [original] : [];
  });
}

/**
 * A schedule has a version of its own and can get other jobs without a change of this one. The user
 * has confirmed a shared change for the jobs that were read, so both have to be the same on saving.
 */
function scheduleChecks({ detail }: SqlServerAgentJobSource, changed: readonly SqlServerAgentJobSchedule[]): string[] {
  const fail = `RAISERROR(N'${SCHEDULE_CHANGED_MESSAGE}', 16, 1);`;
  const byProcedure = detail.info.access === "procedures";
  const checks = changed.flatMap(({ schedule_id: id, version, job_count: count }) => {
    // HOLDLOCK keeps the answer valid until the transaction ends.
    const statements = version === null ? [] : [`IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysschedules_localserver_view WITH (HOLDLOCK) WHERE schedule_id = ${id} AND version_number = ${version}) ${fail}`];
    if (byProcedure) {
      statements.push(`IF NOT EXISTS (SELECT 1 FROM @schedules WHERE schedule_id = ${id} AND job_count = ${count}) ${fail}`);
    } else {
      const jobs = `FROM msdb.dbo.sysjobschedules WITH (HOLDLOCK) WHERE schedule_id = ${id}`;
      statements.push(`IF (SELECT COUNT(*) ${jobs}) <> ${count} OR NOT EXISTS (SELECT 1 ${jobs} AND job_id = @job_id) ${fail}`);
    }
    return statements;
  });
  return byProcedure && checks.length ? [`DECLARE @schedules TABLE (${SCHEDULE_ROW});`, "INSERT @schedules EXEC msdb.dbo.sp_help_jobschedule @job_id = @job_id;", ...checks] : checks;
}

/**
 * Only the differences between the job that was read and the form, in one transaction. Undefined when
 * there are none. Everything the form does not show is either not mentioned, which leaves it as it is,
 * or written back with the value that was read.
 */
export function buildSqlServerAgentJobEditScript(source: SqlServerAgentJobSource, draft: SqlServerAgentJobDraft): SqlServerCreateScript | undefined {
  const { detail, draft: base } = source;
  const { statements, text, call } = createSqlServerAgentBatch(detail.job.job_id);
  if (detail.job.version !== null) {
    // Steps are addressed by position, so a change made in the meantime could hit the wrong one.
    statements.push(`IF NOT EXISTS (SELECT 1 FROM msdb.dbo.sysjobs_view WHERE job_id = @job_id AND version_number = ${detail.job.version}) RAISERROR(N'${JOB_CHANGED_MESSAGE}', 16, 1);`);
  }
  statements.push(...scheduleChecks(source, changedSchedules(source, draft)));
  const unchangedLength = statements.length;

  const description = draft.description.trim() ? withLineBreaksOf(detail.job.description, draft.description) : "";
  const general: SqlServerAgentCallParameters = {
    new_name: draft.name !== base.name ? text(draft.name.trim()) : undefined,
    enabled: draft.enabled !== base.enabled ? Number(draft.enabled) : undefined,
    description: comparable(draft.description) !== comparable(base.description) ? text(description) : undefined,
    category_name: draft.category !== base.category ? text(draft.category || SQLSERVER_AGENT_DEFAULT_CATEGORY) : undefined,
    owner_login_name: draft.owner.trim() !== base.owner ? text(draft.owner.trim()) : undefined,
  };
  if (Object.values(general).some((value) => value !== undefined)) call("sp_update_job", { job_id: "@job_id", ...general });

  writeSteps(source, draft, text, call);

  const detached = base.schedules.filter((item) => !draft.schedules.some((other) => other.scheduleId === item.scheduleId));
  if (detached.length) statements.push("DECLARE @delete_schedule bit;");
  for (const { scheduleId } of detached) {
    // The procedure deletes a schedule only when no other job uses it. The owner of a job may detach the
    // schedule of another login, but asking to delete it as well would fail, so it is kept then.
    statements.push(`SET @delete_schedule = CASE WHEN IS_SRVROLEMEMBER(N'sysadmin') = 1 OR EXISTS (SELECT 1 FROM msdb.dbo.sysschedules_localserver_view WHERE schedule_id = ${scheduleId} AND owner_sid = SUSER_SID()) THEN 1 ELSE 0 END;`);
    call("sp_detach_schedule", { job_id: "@job_id", schedule_id: scheduleId, delete_unused_schedule: "@delete_schedule" });
  }
  for (const item of draft.schedules) {
    const original = base.schedules.find((other) => other.scheduleId === item.scheduleId);
    const timing = sqlServerAgentScheduleTiming(encodeSqlServerAgentSchedule(item));
    if (item.scheduleId === undefined || !original) call("sp_add_jobschedule", { job_id: "@job_id", name: text(item.name.trim()), enabled: Number(item.enabled), ...timing });
    else if (isScheduleChanged(item, original)) {
      call("sp_update_schedule", {
        schedule_id: item.scheduleId,
        new_name: item.name !== original.name ? text(item.name.trim()) : undefined,
        enabled: item.enabled !== original.enabled ? Number(item.enabled) : undefined,
        // A value that is left out would stay as it is, so an end that was removed is written.
        ...(timingText(item) !== timingText(original) ? { ...timing, active_end_date: timing.active_end_date ?? 99991231, active_end_time: timing.active_end_time ?? 235959 } : {}),
      });
    }
  }
  return statements.length === unchangedLength ? undefined : wrapSqlServerAgentBatch(statements);
}

function writeSteps({ detail, draft: base }: SqlServerAgentJobSource, draft: SqlServerAgentJobDraft, text: (value: string) => string, call: (procedure: string, parameters: SqlServerAgentCallParameters) => void) {
  const unmoved = unmovedStepIds(draft);
  const original = (step: SqlServerAgentStepDraft): { step: SqlServerAgentJobStep; draft: SqlServerAgentStepDraft; index: number } | undefined => {
    const index = base.steps.findIndex((other) => other.stepId === step.stepId);
    return step.stepId === undefined || index < 0 ? undefined : { step: detail.steps[index]!, draft: base.steps[index]!, index };
  };
  const isKept = (step: SqlServerAgentStepDraft) => step.stepId !== undefined && unmoved.has(step.stepId);
  const kept = draft.steps.filter(isKept);
  const deleted = base.steps.filter((step) => !unmoved.has(step.stepId!));
  const restructured = deleted.length > 0 || kept.length < draft.steps.length;

  // From the end, so the numbers of the remaining ones still are the ones that were read.
  for (const step of [...deleted].reverse()) call("sp_delete_jobstep", { job_id: "@job_id", step_id: step.stepId });

  // Names are unique within a job, so two steps cannot simply swap theirs.
  const wanted = (name: string, except: SqlServerAgentStepDraft) => draft.steps.some((step) => step !== except && step.name.trim().toLowerCase() === name.trim().toLowerCase());
  kept.forEach((step, index) => {
    const before = original(step)!.draft.name;
    if (step.name !== before && wanted(before, step)) call("sp_update_jobstep", { job_id: "@job_id", step_id: index + 1, step_name: text(`dbx_rename_${index + 1}`) });
  });

  const value = (step: SqlServerAgentStepDraft) => {
    const source = original(step);
    const changed = source && stepChanges(step, source.draft);
    return {
      step_name: () => text(changed && !changed.name ? source.step.name : step.name.trim()),
      command: () => {
        const command = changed && !changed.command ? source.step.command : withLineBreaksOf(source?.step.command, step.command);
        return command ? text(command) : undefined;
      },
      database_name: () => {
        // Other types can use this field for something else, such as the script language.
        const database = step.subsystem === "TSQL" ? step.database || (source ? "" : "master") : source?.step.database_name;
        return database ? text(database) : undefined;
      },
    };
  };
  draft.steps.forEach((step, index) => {
    if (isKept(step)) return;
    const source = original(step)?.step;
    const { step_name, command, database_name } = value(step);
    const success = encodeSqlServerAgentStepAction(draft.steps, index, "onSuccess");
    const failure = encodeSqlServerAgentStepAction(draft.steps, index, "onFailure");
    const optional = (content: string | null | undefined) => (content ? text(content) : undefined);
    call("sp_add_jobstep", {
      job_id: "@job_id",
      step_id: index + 1,
      step_name: step_name(),
      subsystem: text(step.subsystem),
      command: command(),
      additional_parameters: optional(source?.additional_parameters),
      cmdexec_success_code: source?.cmdexec_success_code || undefined,
      server: optional(source?.server),
      database_name: database_name(),
      database_user_name: optional(source?.database_user_name),
      // Jumps are written below, when all steps have their final number.
      on_success_action: success.action === 4 ? undefined : success.action,
      on_fail_action: failure.action === 4 ? undefined : failure.action,
      retry_attempts: Number(step.retryAttempts),
      retry_interval: Number(step.retryInterval),
      os_run_priority: source?.os_run_priority || undefined,
      output_file_name: optional(source?.output_file_name),
      flags: source?.flags || undefined,
      proxy_id: source?.proxy_id ?? undefined,
    });
  });

  draft.steps.forEach((step, index) => {
    const source = original(step);
    const parameters: SqlServerAgentCallParameters = {};
    if (isKept(step)) {
      const changed = stepChanges(step, source!.draft);
      const current = value(step);
      if (changed.name) parameters.step_name = current.step_name();
      if (changed.command) parameters.command = current.command();
      if (changed.database) parameters.database_name = current.database_name();
      if (changed.retryAttempts) parameters.retry_attempts = Number(step.retryAttempts);
      if (changed.retryInterval) parameters.retry_interval = Number(step.retryInterval);
    }
    for (const [outcome, name] of [
      ["onSuccess", "success"],
      ["onFailure", "fail"],
    ] as const) {
      const next = encodeSqlServerAgentStepAction(draft.steps, index, outcome);
      const jumps = next.action === 4;
      if (jumps && !next.stepId) continue;
      if (isKept(step)) {
        const previous = encodeSqlServerAgentStepAction(base.steps, source!.index, outcome);
        // The server renumbers the jumps itself while steps are deleted and added; the final value is certain.
        const renumbered = restructured && (jumps || previous.action === 4);
        if (!renumbered && next.action === previous.action && next.stepId === previous.stepId) continue;
      } else if (!jumps) continue;
      parameters[`on_${name}_action`] = next.action;
      parameters[`on_${name}_step_id`] = next.stepId;
    }
    if (Object.keys(parameters).length) call("sp_update_jobstep", { job_id: "@job_id", step_id: index + 1, ...parameters });
  });

  const startIndex = sqlServerAgentStartStepIndex(draft);
  if (draft.steps.length && (restructured || startIndex !== sqlServerAgentStartStepIndex(base))) call("sp_update_job", { job_id: "@job_id", start_step_id: startIndex + 1 });
}

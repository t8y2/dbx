import type { SqlServerAgentJobSchedule } from "./sqlServerAgentJobs";
import { buildSqlServerCreateBatch, sqlServerStringLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";

export type SqlServerAgentStepSubsystem = "TSQL" | "CmdExec" | "PowerShell";
/** Jumps refer to the key of a step, so they survive reordering. */
export type SqlServerAgentStepAction = "next" | "quitSuccess" | "quitFailure" | `goto:${string}`;

/** Numeric fields hold whatever the input contains; `validateSqlServerAgentJob` checks them. */
export interface SqlServerAgentStepDraft {
  key: string;
  name: string;
  subsystem: SqlServerAgentStepSubsystem;
  /** Only used by T-SQL steps. */
  database: string;
  command: string;
  onSuccess: SqlServerAgentStepAction;
  onFailure: SqlServerAgentStepAction;
  retryAttempts: number | string;
  retryInterval: number | string;
}

export interface SqlServerAgentScheduleDraft {
  key: string;
  name: string;
  enabled: boolean;
  type: "recurring" | "once" | "agentStart" | "cpuIdle";
  frequency: "daily" | "weekly" | "monthly";
  /** Days, weeks or months, depending on `frequency`. */
  interval: number | string;
  /** 0 = Sunday. */
  weekdays: number[];
  monthlyMode: "day" | "relative";
  monthDay: number | string;
  /** `freq_relative_interval`: 1, 2, 4, 8 or 16 (last). */
  relativeWeek: number;
  /** `freq_interval` of a relative month: 1 = Sunday ... 7, 8 day, 9 weekday, 10 weekend day. */
  relativeDay: number;
  subday: "once" | "hours" | "minutes" | "seconds";
  subdayInterval: number | string;
  startTime: string;
  endTime: string;
  startDate: string;
  hasEndDate: boolean;
  endDate: string;
}

export interface SqlServerAgentJobDraft {
  name: string;
  /** Empty keeps the login that creates the job. */
  owner: string;
  /** Empty keeps the server's default category. */
  category: string;
  description: string;
  enabled: boolean;
  steps: SqlServerAgentStepDraft[];
  /** Falls back to the first step. */
  startStepKey: string;
  schedules: SqlServerAgentScheduleDraft[];
}

export interface SqlServerAgentJobIssue {
  page: "general" | "steps" | "schedules";
  /** Below `sqlServerAgent.create.issues`. */
  code: "nameRequired" | "commandRequired" | "targetMissing" | "duplicateName" | "invalidNumber" | "invalidDate" | "endBeforeStart" | "sameTimes" | "noWeekday";
  /** 1-based number of the step or schedule. */
  position?: number;
}

const MAX_RETRY = 9999;
const MAX_INTERVAL = 9999;
const SUBDAY = {
  once: { type: 1, min: 0, max: 0 },
  seconds: { type: 2, min: 10, max: 86_400 },
  minutes: { type: 4, min: 1, max: 1440 },
  hours: { type: 8, min: 1, max: 24 },
} as const;

let nextKey = 0;
const createKey = () => String(++nextKey);

export function createSqlServerAgentJobDraft(): SqlServerAgentJobDraft {
  return { name: "", owner: "", category: "", description: "", enabled: true, steps: [], startStepKey: "", schedules: [] };
}

export function createSqlServerAgentStepDraft(patch: Partial<SqlServerAgentStepDraft> = {}): SqlServerAgentStepDraft {
  return { key: createKey(), name: "", subsystem: "TSQL", database: "master", command: "", onSuccess: "next", onFailure: "quitFailure", retryAttempts: 0, retryInterval: 0, ...patch };
}

export function createSqlServerAgentScheduleDraft(today: string, patch: Partial<SqlServerAgentScheduleDraft> = {}): SqlServerAgentScheduleDraft {
  return {
    key: createKey(),
    name: "",
    enabled: true,
    type: "recurring",
    frequency: "weekly",
    interval: 1,
    weekdays: [0],
    monthlyMode: "day",
    monthDay: 1,
    relativeWeek: 1,
    relativeDay: 2,
    subday: "once",
    subdayInterval: 1,
    startTime: "00:00:00",
    endTime: "23:59:59",
    startDate: today,
    hasEndDate: false,
    endDate: today,
    ...patch,
  };
}

export function moveSqlServerAgentStep(steps: readonly SqlServerAgentStepDraft[], index: number, offset: -1 | 1): SqlServerAgentStepDraft[] {
  const next = [...steps];
  const target = index + offset;
  if (!next[index] || !next[target]) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function sqlServerAgentStartStepIndex(draft: Pick<SqlServerAgentJobDraft, "steps" | "startStepKey">): number {
  return Math.max(
    0,
    draft.steps.findIndex((step) => step.key === draft.startStepKey),
  );
}

function gotoIndex(steps: readonly SqlServerAgentStepDraft[], action: SqlServerAgentStepAction): number {
  return steps.findIndex((step) => action === `goto:${step.key}`);
}

/**
 * The inverse of `describeSqlServerAgentStepAction`. There is no step after the last one, so "next"
 * ends the job there with the outcome of that step, as SSMS does when the job is saved.
 */
export function encodeSqlServerAgentStepAction(steps: readonly SqlServerAgentStepDraft[], index: number, outcome: "onSuccess" | "onFailure"): { action: number; stepId: number } {
  const action = steps[index]![outcome];
  if (action === "quitSuccess") return { action: 1, stepId: 0 };
  if (action === "quitFailure") return { action: 2, stepId: 0 };
  if (action === "next") return { action: index < steps.length - 1 ? 3 : outcome === "onSuccess" ? 1 : 2, stepId: 0 };
  return { action: 4, stepId: gotoIndex(steps, action) + 1 };
}

/** Time inputs leave out the seconds when they are zero. */
function normalizeTime(value: string): string | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}:${match[3] ?? "00"}` : undefined;
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function isInteger(value: number | string, min: number, max: number): boolean {
  if (typeof value === "string" && !value.trim()) return false;
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max;
}

/** Produces the row that the job page later reads back, so both show the same description. */
export function encodeSqlServerAgentSchedule(draft: SqlServerAgentScheduleDraft): SqlServerAgentJobSchedule {
  const schedule: SqlServerAgentJobSchedule = {
    schedule_id: 0,
    name: draft.name.trim(),
    enabled: draft.enabled,
    freq_type: 64,
    freq_interval: 0,
    freq_subday_type: 0,
    freq_subday_interval: 0,
    freq_relative_interval: 0,
    freq_recurrence_factor: 0,
    active_start_date: null,
    active_end_date: null,
    active_start_time: null,
    active_end_time: null,
    next_run_at: null,
  };
  if (draft.type === "agentStart") return schedule;
  if (draft.type === "cpuIdle") return { ...schedule, freq_type: 128 };

  const start = { active_start_date: draft.startDate, active_start_time: normalizeTime(draft.startTime) ?? null };
  if (draft.type === "once") return { ...schedule, ...start, freq_type: 1 };

  const repeats = draft.subday !== "once";
  Object.assign(schedule, start, {
    active_end_date: draft.hasEndDate ? draft.endDate : null,
    active_end_time: repeats ? (normalizeTime(draft.endTime) ?? null) : "23:59:59",
    freq_subday_type: SUBDAY[draft.subday].type,
    freq_subday_interval: repeats ? Number(draft.subdayInterval) : 0,
  });
  const interval = Number(draft.interval);
  if (draft.frequency === "daily") return { ...schedule, freq_type: 4, freq_interval: interval };
  schedule.freq_recurrence_factor = interval;
  if (draft.frequency === "weekly") return { ...schedule, freq_type: 8, freq_interval: draft.weekdays.reduce((mask, day) => mask | (1 << day), 0) };
  if (draft.monthlyMode === "day") return { ...schedule, freq_type: 16, freq_interval: Number(draft.monthDay) };
  return { ...schedule, freq_type: 32, freq_interval: draft.relativeDay, freq_relative_interval: draft.relativeWeek };
}

export function validateSqlServerAgentSchedule(draft: SqlServerAgentScheduleDraft): SqlServerAgentJobIssue["code"][] {
  const codes: SqlServerAgentJobIssue["code"][] = [];
  if (!draft.name.trim()) codes.push("nameRequired");
  if (draft.type === "agentStart" || draft.type === "cpuIdle") return codes;

  const startTime = normalizeTime(draft.startTime);
  let datesValid = isDate(draft.startDate) && !!startTime;
  if (draft.type === "recurring") {
    const numbers = [isInteger(draft.interval, 1, MAX_INTERVAL)];
    if (draft.frequency === "monthly" && draft.monthlyMode === "day") numbers.push(isInteger(draft.monthDay, 1, 31));
    if (draft.frequency === "weekly" && !draft.weekdays.length) codes.push("noWeekday");
    if (draft.subday !== "once") {
      const endTime = normalizeTime(draft.endTime);
      numbers.push(isInteger(draft.subdayInterval, SUBDAY[draft.subday].min, SUBDAY[draft.subday].max));
      if (!endTime) datesValid = false;
      // An end before the start is allowed: the window then crosses midnight.
      else if (endTime === startTime) codes.push("sameTimes");
    }
    if (numbers.includes(false)) codes.push("invalidNumber");
    if (draft.hasEndDate) {
      if (!isDate(draft.endDate)) datesValid = false;
      else if (datesValid && draft.endDate < draft.startDate) codes.push("endBeforeStart");
    }
  }
  if (!datesValid) codes.push("invalidDate");
  return codes;
}

export function validateSqlServerAgentJob(draft: SqlServerAgentJobDraft): SqlServerAgentJobIssue[] {
  const issues: SqlServerAgentJobIssue[] = [];
  if (!draft.name.trim()) issues.push({ page: "general", code: "nameRequired" });
  draft.steps.forEach((step, index) => {
    const add = (code: SqlServerAgentJobIssue["code"]) => issues.push({ page: "steps", code, position: index + 1 });
    const name = step.name.trim();
    if (!name) add("nameRequired");
    else if (draft.steps.findIndex((other) => other.name.trim() === name) < index) add("duplicateName");
    if (!step.command.trim()) add("commandRequired");
    // The target was deleted, or the step would jump to itself, which the server rejects.
    const targetMissing = [step.onSuccess, step.onFailure].some((action) => action.startsWith("goto:") && [-1, index].includes(gotoIndex(draft.steps, action)));
    if (targetMissing) add("targetMissing");
    if (!isInteger(step.retryAttempts, 0, MAX_RETRY) || !isInteger(step.retryInterval, 0, MAX_RETRY)) add("invalidNumber");
  });
  draft.schedules.forEach((schedule, index) => {
    for (const code of validateSqlServerAgentSchedule(schedule)) issues.push({ page: "schedules", code, position: index + 1 });
  });
  return issues;
}

const agentDate = (value: string) => Number(value.replaceAll("-", ""));
const agentTime = (value: string) => Number(value.replaceAll(":", ""));

/**
 * One self-contained batch with its own transaction: `@job_id` must reach every call, and neither a
 * separate statement nor the GO in the readable script would keep the variable.
 */
export function buildSqlServerAgentJobScript(draft: SqlServerAgentJobDraft, currentLogin: string): SqlServerCreateScript {
  const statements = ["DECLARE @job_id uniqueidentifier, @result int;"];
  let variables = 0;

  /** T-SQL drops a backslash together with the line break after it, so such text is put together in a variable. */
  const text = (value: string): string => {
    const literal = sqlServerStringLiteral(value);
    if (!/\\\r?\n/.test(value)) return literal;
    const variable = `@text${++variables}`;
    statements.push(`DECLARE ${variable} nvarchar(max) = CAST(N'' AS nvarchar(max)) + ${literal.replace(/\\(?=\r?\n)/g, "\\' + N'")};`);
    return variable;
  };
  const call = (procedure: string, parameters: Record<string, string | number | undefined>) => {
    const list = Object.entries(parameters).flatMap(([name, value]) => (value === undefined ? [] : [`@${name} = ${value}`]));
    statements.push(`EXEC @result = msdb.dbo.${procedure}\n    ${list.join(",\n    ")};`, `IF @result <> 0 RAISERROR(N'msdb.dbo.${procedure} returned %d.', 16, 1, @result);`);
  };

  const owner = draft.owner.trim();
  call("sp_add_job", {
    job_name: text(draft.name.trim()),
    enabled: draft.enabled ? 1 : 0,
    description: draft.description.trim() ? text(draft.description) : undefined,
    category_name: draft.category ? text(draft.category) : undefined,
    // Only a sysadmin may pass an owner, even if it is the current login.
    owner_login_name: owner && owner !== currentLogin ? text(owner) : undefined,
    job_id: "@job_id OUTPUT",
  });
  draft.steps.forEach((step, index) => {
    const success = encodeSqlServerAgentStepAction(draft.steps, index, "onSuccess");
    const failure = encodeSqlServerAgentStepAction(draft.steps, index, "onFailure");
    call("sp_add_jobstep", {
      job_id: "@job_id",
      step_id: index + 1,
      step_name: text(step.name.trim()),
      subsystem: text(step.subsystem),
      command: text(step.command),
      database_name: step.subsystem === "TSQL" ? text(step.database || "master") : undefined,
      on_success_action: success.action,
      on_success_step_id: success.stepId,
      on_fail_action: failure.action,
      on_fail_step_id: failure.stepId,
      retry_attempts: Number(step.retryAttempts),
      retry_interval: Number(step.retryInterval),
    });
  });
  if (draft.steps.length) call("sp_update_job", { job_id: "@job_id", start_step_id: sqlServerAgentStartStepIndex(draft) + 1 });
  for (const item of draft.schedules) {
    const schedule = encodeSqlServerAgentSchedule(item);
    call("sp_add_jobschedule", {
      job_id: "@job_id",
      name: text(schedule.name),
      enabled: schedule.enabled ? 1 : 0,
      freq_type: schedule.freq_type,
      freq_interval: schedule.freq_interval,
      freq_subday_type: schedule.freq_subday_type,
      freq_subday_interval: schedule.freq_subday_interval,
      freq_relative_interval: schedule.freq_relative_interval,
      freq_recurrence_factor: schedule.freq_recurrence_factor,
      active_start_date: schedule.active_start_date ? agentDate(schedule.active_start_date) : undefined,
      active_end_date: schedule.active_end_date ? agentDate(schedule.active_end_date) : undefined,
      active_start_time: schedule.active_start_time ? agentTime(schedule.active_start_time) : undefined,
      active_end_time: schedule.active_end_time ? agentTime(schedule.active_end_time) : undefined,
    });
  }
  call("sp_add_jobserver", { job_id: "@job_id", server_name: "N'(local)'" });
  return { statements: [buildSqlServerCreateBatch({ statements })] };
}

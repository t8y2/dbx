import type { SqlServerAgentJobSchedule } from "./sqlServerAgentJobs";
import { sqlServerStringLiteral } from "./sqlServerCreateScript";

export type SqlServerAgentCallParameters = Record<string, string | number | undefined>;

/** Collects calls of the msdb procedures that share the variables `@job_id` and `@result`. */
export function createSqlServerAgentBatch(jobId?: string) {
  const statements = [`DECLARE @job_id uniqueidentifier${jobId ? ` = ${sqlServerStringLiteral(jobId)}` : ""}, @result int;`];
  let variables = 0;

  /** T-SQL drops a backslash together with the line break after it, so such text is put together in a variable. */
  const text = (value: string): string => {
    const literal = sqlServerStringLiteral(value);
    if (!/\\\r?\n/.test(value)) return literal;
    const variable = `@text${++variables}`;
    statements.push(`DECLARE ${variable} nvarchar(max) = CAST(N'' AS nvarchar(max)) + ${literal.replace(/\\(?=\r?\n)/g, "\\' + N'")};`);
    return variable;
  };
  /** Parameters without a value are left out, so the procedure keeps its default or the current value. */
  const call = (procedure: string, parameters: SqlServerAgentCallParameters) => {
    const list = Object.entries(parameters).flatMap(([name, value]) => (value === undefined ? [] : [`@${name} = ${value}`]));
    statements.push(`EXEC @result = msdb.dbo.${procedure}\n    ${list.join(",\n    ")};`, `IF @result <> 0 RAISERROR(N'msdb.dbo.${procedure} returned %d.', 16, 1, @result);`);
  };
  return { statements, text, call };
}

const agentDate = (value: string) => Number(value.replaceAll("-", ""));
const agentTime = (value: string) => Number(value.replaceAll(":", ""));

/** The parameters that sp_add_jobschedule and sp_update_schedule have in common. */
export function sqlServerAgentScheduleTiming(schedule: SqlServerAgentJobSchedule): SqlServerAgentCallParameters {
  return {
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
  };
}

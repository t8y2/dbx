import { expect, it } from "vitest";
import { buildSqlServerAgentJobActionScript, sqlServerAgentJobActionBlocker, sqlServerAgentNodeJobState, type SqlServerAgentJobState } from "../sqlServerAgentJobActions";

const job = (patch: Partial<SqlServerAgentJobState> = {}): SqlServerAgentJobState => ({ enabled: true, running: false, can_edit: true, can_operate: true, from_master_server: false, ...patch });
const sql = (...args: Parameters<typeof buildSqlServerAgentJobActionScript>) => buildSqlServerAgentJobActionScript(...args).statements;

it("writes one statement for each action", () => {
  expect(sql("A", "start")).toEqual(["EXEC msdb.dbo.sp_start_job @job_id = N'A';"]);
  expect(sql("A", "start", { stepName: "it's" })).toEqual(["EXEC msdb.dbo.sp_start_job @job_id = N'A', @step_name = N'it''s';"]);
  expect(sql("A", "stop")).toEqual(["EXEC msdb.dbo.sp_stop_job @job_id = N'A';"]);
  // Operators may change nothing but this value of jobs that belong to others.
  expect(sql("A", "enable")).toEqual(["EXEC msdb.dbo.sp_update_job @job_id = N'A', @enabled = 1;"]);
  expect(sql("A", "disable")).toEqual(["EXEC msdb.dbo.sp_update_job @job_id = N'A', @enabled = 0;"]);
});

it("deletes the history and, unless declined, schedules nobody else uses", () => {
  expect(sql("A", "delete")).toEqual(["EXEC msdb.dbo.sp_delete_job @job_id = N'A', @delete_history = 1, @delete_unused_schedule = 1;"]);
  expect(sql("A", "delete", { deleteUnusedSchedules: false })[0]).toContain("@delete_unused_schedule = 0");
});

it("explains why an action is not possible", () => {
  const blocker = (action: Parameters<typeof sqlServerAgentJobActionBlocker>[1], patch: Partial<SqlServerAgentJobState> = {}, service: Parameters<typeof sqlServerAgentJobActionBlocker>[2] = "running") => sqlServerAgentJobActionBlocker(job(patch), action, service)?.split(".").pop();
  expect(blocker("start")).toBeUndefined();
  expect(blocker("start", {}, "stopped")).toBe("agentStopped");
  expect(blocker("start", {}, "unknown")).toBeUndefined();
  expect(blocker("start", { running: true })).toBe("alreadyRunning");
  expect(blocker("stop")).toBe("notRunning");
  expect(blocker("stop", { running: true })).toBeUndefined();
  for (const action of ["disable", "delete"] as const) expect(blocker(action, {}, "stopped")).toBeUndefined();
  // An operator who does not own the job.
  expect(blocker("disable", { can_edit: false })).toBeUndefined();
  expect(blocker("delete", { can_edit: false })).toBe("noPermission");
  expect(blocker("start", { can_edit: false, can_operate: false })).toBe("noPermission");
  expect(blocker("enable", { can_edit: false, can_operate: false, from_master_server: true })).toBe("fromMaster");
});

it("does not trust the sidebar about whether a job is running", () => {
  const state = sqlServerAgentNodeJobState({ sqlServerAgent: { jobId: "A", enabled: false, running: false, canEdit: true, canOperate: true } });
  expect(state.enabled).toBe(false);
  expect(sqlServerAgentJobActionBlocker(state, "stop", "running")).toBeUndefined();
  expect(sqlServerAgentJobActionBlocker(sqlServerAgentNodeJobState({ sqlServerAgent: { canOperate: false } }), "stop", "running")).toBe("sqlServerAgent.manage.noPermission");
});

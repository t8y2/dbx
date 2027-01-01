import type { TreeNode } from "@/types/database";
import type { SqlServerAgentJob, SqlServerAgentServiceStatus } from "./sqlServerAgentJobs";
import { sqlServerStringLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";

export type SqlServerAgentJobAction = "start" | "stop" | "enable" | "disable" | "delete";
export interface SqlServerAgentJobCommand {
  job: { id: string; name: string };
  command: SqlServerAgentJobAction | "properties";
}
export type SqlServerAgentJobState = Pick<SqlServerAgentJob, "enabled" | "can_edit" | "can_operate" | "from_master_server"> & { /** Left out when it may be outdated. */ running?: boolean };

/** One statement each, so they need no transaction and also run on servers without THROW. */
function single(procedure: string, jobId: string, parameters: Record<string, string | number> = {}): SqlServerCreateScript {
  const list = Object.entries({ job_id: sqlServerStringLiteral(jobId), ...parameters }).map(([name, value]) => `@${name} = ${value}`);
  return { statements: [`EXEC msdb.dbo.${procedure} ${list.join(", ")};`] };
}

export interface SqlServerAgentJobActionOptions {
  /** Start only: another step than the start step of the job. */
  stepName?: string;
  /** Delete only. A schedule that another job uses is never deleted. */
  deleteUnusedSchedules?: boolean;
}

export function buildSqlServerAgentJobActionScript(jobId: string, action: SqlServerAgentJobAction, options: SqlServerAgentJobActionOptions = {}): SqlServerCreateScript {
  switch (action) {
    case "start":
      return single("sp_start_job", jobId, options.stepName === undefined ? {} : { step_name: sqlServerStringLiteral(options.stepName) });
    case "stop":
      return single("sp_stop_job", jobId);
    case "enable":
    case "disable":
      return single("sp_update_job", jobId, { enabled: action === "enable" ? 1 : 0 });
    case "delete":
      return single("sp_delete_job", jobId, { delete_history: 1, delete_unused_schedule: (options.deleteUnusedSchedules ?? true) ? 1 : 0 });
  }
}

/** The message key that explains why the action is not possible now, or undefined when it is. */
export function sqlServerAgentJobActionBlocker(job: SqlServerAgentJobState, action: SqlServerAgentJobAction, service: SqlServerAgentServiceStatus | undefined): string | undefined {
  if (job.from_master_server) return "sqlServerAgent.manage.fromMaster";
  if (!(action === "delete" ? job.can_edit : job.can_operate)) return "sqlServerAgent.manage.noPermission";
  if (action === "start") {
    // An unknown status only means that this login may not read it.
    if (service && service !== "running" && service !== "unknown") return "sqlServerAgent.manage.agentStopped";
    if (job.running) return "sqlServerAgent.manage.alreadyRunning";
  }
  return action === "stop" && job.running === false ? "sqlServerAgent.manage.notRunning" : undefined;
}

/**
 * The sidebar can be older than the job. What it does not know for certain is not held against an
 * action, because the dialog reads the job again and the server checks the permissions.
 */
export function sqlServerAgentNodeJobState(node: Pick<TreeNode, "sqlServerAgent">): SqlServerAgentJobState {
  const state = node.sqlServerAgent;
  return { enabled: state?.enabled !== false, can_edit: state?.canEdit !== false, can_operate: state?.canOperate !== false, from_master_server: !!state?.fromMasterServer };
}

import * as api from "@/lib/backend/api";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { buildSqlServerAgentJobNodes, buildSqlServerAgentRootNode, sqlServerAgentJobsFolderId, sqlServerAgentRootId, sqlServerAgentTreeAvailable, type SqlServerAgentInfo, type SqlServerAgentJob } from "@/lib/sqlserver/sqlServerAgentJobs";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { reactive } from "vue";

/** Counts the changes made to the jobs of a connection, so that an open job page can reload. */
export const sqlServerAgentJobsRevision = reactive<Record<string, number>>({});

const STARTED_JOB_MAX_AGE_MS = 60_000;
const startedJobs = new Map<string, { at: number; lastRunAt: string | null }>();

/** Tells the job page about a start, which the sidebar may have made before the page is open. */
export function noteSqlServerAgentJobStarted(connectionId: string, jobId: string, lastRunAt: string | null) {
  startedJobs.set(`${connectionId}:${jobId}`, { at: Date.now(), lastRunAt });
}

export function takeSqlServerAgentJobStarted(connectionId: string, jobId: string): { lastRunAt: string | null } | undefined {
  const key = `${connectionId}:${jobId}`;
  const started = startedJobs.get(key);
  startedJobs.delete(key);
  return started && Date.now() - started.at < STARTED_JOB_MAX_AGE_MS ? { lastRunAt: started.lastRunAt } : undefined;
}

interface SqlServerAgentTreeOptions<Load> {
  getConfig: (connectionId: string) => ConnectionConfig | undefined;
  objectDisplay: () => "grouped" | "simple";
  isConnected: (connectionId: string) => boolean;
  findNode: (id: string) => TreeNode | null | undefined;
  /** Rebuilds the utility nodes of a connection, which calls `buildNode` again. */
  rebuildUtilityNodes: (connectionId: string) => void;
  runLoad: (connectionId: string, node: TreeNode, work: (load: Load) => Promise<void>) => Promise<void>;
  useCachedChildren: (node: TreeNode, options: { force?: boolean } | undefined, load: Load) => boolean;
  loadTarget: (load: Load) => TreeNode | null | undefined;
  setChildren: (node: TreeNode, children: TreeNode[]) => void;
}

/** SQL Server Agent > Jobs below a SQL Server connection. */
export function createSqlServerAgentTree<Load>(options: SqlServerAgentTreeOptions<Load>) {
  // The node stays hidden until the server has confirmed that its edition has an Agent.
  const infos = new Map<string, { fingerprint: string; info: SqlServerAgentInfo }>();

  function available(connectionId: string): boolean {
    return sqlServerAgentTreeAvailable(options.getConfig(connectionId), options.objectDisplay());
  }

  function fingerprint(connectionId: string): string {
    const config = options.getConfig(connectionId);
    return config ? connectionConfigFingerprint(config) : "";
  }

  function buildNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const known = infos.get(connectionId);
    if (!known?.info.supported || known.fingerprint !== fingerprint(connectionId) || !available(connectionId)) return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "sqlserver-agent");
    return buildSqlServerAgentRootNode(connectionId, known.info, existing);
  }

  function applyInfo(connectionId: string, requestedFingerprint: string, info: SqlServerAgentInfo) {
    // The connection may have been edited, closed or deleted while the request was running.
    if (requestedFingerprint !== fingerprint(connectionId) || !options.isConnected(connectionId)) return;
    infos.set(connectionId, { fingerprint: requestedFingerprint, info });
    const root = options.findNode(sqlServerAgentRootId(connectionId));
    if (!info.supported || !root) {
      options.rebuildUtilityNodes(connectionId);
      return;
    }
    // Update in place: these nodes may be the target of a load or refresh that is still running.
    root.sqlServerAgent = { serviceStatus: info.service_status };
    const folder = ensureJobsFolder(connectionId, root, info);
    if (folder) folder.sqlServerAgent = { accessDenied: info.access === "none" };
  }

  /** A refresh clears the children first, so the static Jobs folder has to be put back. */
  function ensureJobsFolder(connectionId: string, root: TreeNode, info: SqlServerAgentInfo): TreeNode | undefined {
    if (!root.children?.length) root.children = buildSqlServerAgentRootNode(connectionId, info).children;
    return root.children?.find((child) => child.type === "sqlserver-agent-jobs");
  }

  /** Never rejects: a failed probe only means that the node keeps its previous state. */
  async function probe(connectionId: string): Promise<void> {
    if (!available(connectionId)) return;
    try {
      const requestedFingerprint = fingerprint(connectionId);
      applyInfo(connectionId, requestedFingerprint, await api.getSqlServerAgentInfo(connectionId));
    } catch (error) {
      console.debug("[DBX][sqlserver-agent:probe-failed]", { connectionId, error });
    }
  }

  async function loadJobs(connectionId: string, loadOptions?: { force?: boolean }): Promise<void> {
    const folder = options.findNode(sqlServerAgentJobsFolderId(connectionId));
    if (!folder) return;
    await options.runLoad(connectionId, folder, async (load) => {
      if (options.useCachedChildren(folder, loadOptions, load)) return;
      const requestedFingerprint = fingerprint(connectionId);
      const { info, jobs } = await api.listSqlServerAgentJobs(connectionId);
      const target = options.loadTarget(load);
      if (!target) return;
      options.setChildren(target, buildSqlServerAgentJobNodes(connectionId, jobs));
      target.isExpanded = true;
      applyInfo(connectionId, requestedFingerprint, info);
    });
  }

  /** The open job page follows a run; the node shows the same state without reading the whole list again. */
  function updateJob(connectionId: string, job: SqlServerAgentJob) {
    const [next] = buildSqlServerAgentJobNodes(connectionId, [job]);
    const node = next && options.findNode(next.id);
    if (node) node.sqlServerAgent = next.sqlServerAgent;
  }

  /** After a job was changed. Never rejects: the change itself has already succeeded. */
  async function refreshJobs(connectionId: string): Promise<void> {
    sqlServerAgentJobsRevision[connectionId] = (sqlServerAgentJobsRevision[connectionId] ?? 0) + 1;
    const folderId = sqlServerAgentJobsFolderId(connectionId);
    const wasExpanded = options.findNode(folderId)?.isExpanded ?? false;
    try {
      await loadJobs(connectionId, { force: true });
    } catch (error) {
      console.debug("[DBX][sqlserver-agent:refresh-failed]", { connectionId, error });
    }
    const folder = options.findNode(folderId);
    if (folder && !wasExpanded) folder.isExpanded = false;
  }

  /** Handles both folders; returns false for any other node. */
  async function loadChildren(node: TreeNode, loadOptions?: { force?: boolean }): Promise<boolean> {
    if (!node.connectionId) return false;
    if (node.type === "sqlserver-agent-jobs") {
      await loadJobs(node.connectionId, loadOptions);
      return true;
    }
    if (node.type !== "sqlserver-agent") return false;
    if (loadOptions?.force) await probe(node.connectionId);
    const root = options.findNode(sqlServerAgentRootId(node.connectionId));
    const known = infos.get(node.connectionId);
    if (root && known) ensureJobsFolder(node.connectionId, root, known.info);
    if (root) root.isExpanded = true;
    return true;
  }

  return { buildNode, probe, loadChildren, updateJob, refreshJobs };
}

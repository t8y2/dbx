import { onScopeDispose } from "vue";
import * as api from "@/lib/backend/api";
import type { SqlServerAgentJobDetail } from "@/lib/sqlserver/sqlServerAgentJobs";

/** The Agent starts a job on its own, so for a moment the job is neither running nor finished. */
const START_GRACE_MS = 20_000;
const MAX_FAILURES = 3;

interface Followed {
  since: number;
  /** Known only when the job was started here: a different value means that the run is already over. */
  lastRunAt?: string | null;
  running: boolean;
  failures: number;
}

/** Quick at first, then slower, because a job can run for hours. */
function pollDelay(elapsed: number): number {
  if (elapsed < 60_000) return 2_000;
  return elapsed < 600_000 ? 5_000 : 15_000;
}

/** Reads the state of running jobs until they end or the page is closed. */
export function useSqlServerAgentRunFollow(options: {
  connectionId: () => string;
  /** How much of the history to read with the state; 1 when nobody looks at it. */
  historyRows: (jobId: string) => number;
  onDetail: (detail: SqlServerAgentJobDetail) => void;
  onFinished: () => void;
  onError: (error: unknown) => void;
}) {
  const followed = new Map<string, Followed>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let disposed = false;

  function follow(jobId: string, started?: { lastRunAt: string | null }) {
    if (disposed || (followed.has(jobId) && !started)) return;
    followed.set(jobId, { since: Date.now(), lastRunAt: started?.lastRunAt, running: !started, failures: 0 });
    if (!polling) schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (disposed || !followed.size) return;
    const newest = Math.max(...[...followed.values()].map((item) => item.since));
    timer = setTimeout(() => void poll(), pollDelay(Date.now() - newest));
  }

  async function poll() {
    polling = true;
    let finished = false;
    for (const [jobId, item] of followed) {
      try {
        const detail = await api.getSqlServerAgentJob(options.connectionId(), jobId, options.historyRows(jobId));
        const { job } = detail;
        if (disposed) return;
        // Started again while this request was running.
        if (followed.get(jobId) !== item) continue;
        item.failures = 0;
        options.onDetail(detail);
        if (job.running) item.running = true;
        else if (item.running || job.last_run_at !== item.lastRunAt || Date.now() - item.since > START_GRACE_MS) {
          followed.delete(jobId);
          finished = true;
        }
      } catch (error) {
        if (disposed) return;
        if (followed.get(jobId) !== item || ++item.failures < MAX_FAILURES) continue;
        followed.delete(jobId);
        options.onError(error);
      }
    }
    polling = false;
    if (finished) options.onFinished();
    schedule();
  }

  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    followed.clear();
  });
  return { follow };
}

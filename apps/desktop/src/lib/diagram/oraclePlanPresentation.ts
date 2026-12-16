import type { ExplainPlanNode } from "./explainPlan";
import { categorizePlanNode } from "./planCanvas";

const ORACLE_ACCESS_STYLES = {
  tscan: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  lookup: "bg-teal-500/15 text-teal-800 dark:text-teal-300",
  iscan: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300",
} as const;

export function oraclePlanAccessStyle(node: ExplainPlanNode): string | undefined {
  const category = categorizePlanNode(node.nodeType, "oracle");
  return category === "tscan" || category === "lookup" || category === "iscan" ? ORACLE_ACCESS_STYLES[category] : undefined;
}

export function oraclePlanEstimatedTime(node: ExplainPlanNode): { label: string; seconds: number } | undefined {
  for (const detail of node.details) {
    const match = /^Time:\s*((\d+):([0-5]\d):([0-5]\d(?:\.\d+)?))$/.exec(detail);
    if (!match) continue;
    const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]);
    if (Number.isFinite(seconds)) return { label: match[1], seconds };
  }
  return undefined;
}

export function oraclePlanLongTimeThreshold(nodes: readonly ExplainPlanNode[]): number {
  let maxSeconds = 0;
  for (const node of nodes) maxSeconds = Math.max(maxSeconds, oraclePlanEstimatedTime(node)?.seconds ?? 0);
  // Oracle estimates are inclusive; highlight the largest estimates without adding parent and child times.
  return Math.max(2, maxSeconds / 2);
}

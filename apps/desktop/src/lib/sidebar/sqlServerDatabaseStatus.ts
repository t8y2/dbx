import type { TreeNode } from "@/types/database";

const stateLabels = new Map([
  [1, "sidebar.sqlServerDatabaseStatus.restoring"],
  [2, "sidebar.sqlServerDatabaseStatus.recovering"],
  [3, "sidebar.sqlServerDatabaseStatus.recoveryPending"],
  [4, "sidebar.sqlServerDatabaseStatus.suspect"],
  [5, "sidebar.sqlServerDatabaseStatus.emergency"],
  [6, "sidebar.sqlServerDatabaseStatus.offline"],
  [7, "sidebar.sqlServerDatabaseStatus.copying"],
  [10, "sidebar.sqlServerDatabaseStatus.offline"],
]);

export function isUnavailableSqlServerDatabase(node: TreeNode): boolean {
  const state = node.sqlServerStatus?.state;
  return state != null && state !== 5 && stateLabels.has(state);
}

export function sqlServerDatabaseStatusText(node: TreeNode, t: (key: string) => string): string {
  const status = node.sqlServerStatus;
  if (!status) return "";
  const labels: string[] = [];
  const stateLabel = status.state == null ? undefined : stateLabels.get(status.state);
  if (stateLabel) labels.push(t(stateLabel));
  if (status.user_access === 1) labels.push(t("sidebar.sqlServerDatabaseStatus.singleUser"));
  if (status.user_access === 2) labels.push(t("sidebar.sqlServerDatabaseStatus.restrictedUser"));
  if (status.is_read_only) labels.push(t("sidebar.sqlServerDatabaseStatus.readOnly"));
  return labels.join(" · ");
}

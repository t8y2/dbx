import { formatError, normalizeBackendError } from "@/lib/backend/errorUtils";
import type { TreeNode } from "@/types/database";
import { sidebarTreeObjectCountText } from "./sidebarTreeLabel";

export function directoryNavigationError(error: unknown): NonNullable<TreeNode["oracleNavigationStatus"]> {
  const reason = formatError(error);
  const backend = normalizeBackendError(error);
  const vendorCode = String(backend?.diagnostics?.vendorCode ?? "");
  const sqlState = backend?.diagnostics?.sqlState;
  const denied = sqlState === "42501" || ["1031", "1142", "1227", "229"].includes(vendorCode) || /\bORA-01031\b|\b(?:ERROR|Error)\s+(?:1142|1227|229)\b|\bpermission denied\b/i.test(reason);
  return { kind: denied ? "denied" : "error", reason };
}

export function oracleNavigationAuxiliaryText(node: TreeNode, t: (key: string) => string): string | undefined {
  if (node.type !== "oracle-db-links" && node.type !== "group-extensions" && node.type !== "group-event-triggers" && !(node.relationalNavigationSources && node.type.startsWith("group-"))) return undefined;
  if (node.isLoading || node.oracleNavigationStatus?.kind === "unknown" || node.oracleNavigationStatus?.kind === "truncated") return "";
  if (node.oracleNavigationStatus) return t(`tree.navigationStatus.${node.oracleNavigationStatus.kind}`);
  return sidebarTreeObjectCountText(node);
}

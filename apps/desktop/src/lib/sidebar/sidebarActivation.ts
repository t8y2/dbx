import type { TreeNodeType } from "@/types/database";
import type { SidebarActivation } from "./treeNodeClick";

export const SIDEBAR_ACTIVATION_SCOPES = ["connection", "database", "table"] as const;
export type SidebarActivationScope = (typeof SIDEBAR_ACTIVATION_SCOPES)[number];
export type SidebarActivationOverrides = Partial<Record<SidebarActivationScope, SidebarActivation>>;

export function normalizeSidebarActivationOverrides(value: unknown): SidebarActivationOverrides {
  const overrides: SidebarActivationOverrides = {};
  if (!value || typeof value !== "object") return overrides;
  const input = value as Record<string, unknown>;
  for (const scope of SIDEBAR_ACTIVATION_SCOPES) {
    const activation = input[scope];
    if (activation === "single" || activation === "double") overrides[scope] = activation;
  }
  return overrides;
}

export function activationForSidebarNode(type: TreeNodeType, defaultActivation: SidebarActivation, overrides?: SidebarActivationOverrides): SidebarActivation {
  switch (type) {
    case "connection":
      return overrides?.connection ?? defaultActivation;
    case "database":
    case "schema":
    case "mongo-db":
      return overrides?.database ?? defaultActivation;
    case "table":
      return overrides?.table ?? defaultActivation;
    default:
      return defaultActivation;
  }
}

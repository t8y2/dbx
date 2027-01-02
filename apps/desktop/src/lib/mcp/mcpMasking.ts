import type { ConnectionConfig, SidebarLayout } from "@/types/database";
import type { McpConnectionPolicy, McpGlobalPolicy } from "@/lib/backend/tauri";
import { buildMcpAccessTreeRows } from "./mcpAccessTree";

export type McpMaskingDatabaseMode = "all" | "selected";
export type McpMaskingRuleScopeMode = "all" | "selected";
export type McpMaskingMatchMode = "column_wildcard" | "column_regex" | "value_regex";

export interface McpMaskingScopeTarget {
  connectionId: string;
  databaseMode: McpMaskingDatabaseMode;
  databases: string[];
}

export type McpBuiltinRuleId = "credentials" | "phone" | "email" | "id_card" | "bank_card" | "full_name" | "address";

export const MCP_BUILTIN_RULE_IDS: readonly McpBuiltinRuleId[] = ["credentials", "phone", "email", "id_card", "bank_card", "full_name", "address"] as const;

export type McpMaskingAction = { type: "partial_mask"; prefixKeep: number; suffixKeep: number; maskChar?: string } | { type: "email_mask" } | { type: "fixed_replace"; replacement: string } | { type: "stable_hash" } | { type: "remove_column" } | { type: "block_query" } | { type: "allow" };

export interface McpBuiltinMaskingRule {
  id: McpBuiltinRuleId;
  enabled: boolean;
  scopeMode: McpMaskingRuleScopeMode;
  scopes: McpMaskingScopeTarget[];
  skipScopes?: McpMaskingScopeTarget[];
  action: McpMaskingAction;
}

export interface McpCustomMaskingRule {
  id: string;
  name?: string;
  enabled: boolean;
  scopeMode: McpMaskingRuleScopeMode;
  scopes: McpMaskingScopeTarget[];
  skipScopes?: McpMaskingScopeTarget[];
  tablePattern?: string;
  matchMode: McpMaskingMatchMode;
  pattern: string;
  action: McpMaskingAction;
}

export type DataMaskingChannel = "mcp" | "ai_chat";
export type DataMaskingChannelMode = "unified" | "per_channel";

export interface DataMaskingChannelProfile {
  enabled: boolean;
  resolveSqlSourceColumns: boolean;
  maskStructuredJson: boolean;
  strictMode: boolean;
  exemptScopes: McpMaskingScopeTarget[];
  builtinRules: McpBuiltinMaskingRule[];
  customRules: McpCustomMaskingRule[];
}

export interface McpMaskingPolicy extends DataMaskingChannelProfile {
  channelMode: DataMaskingChannelMode;
  applyToMcp: boolean;
  applyToAiChat: boolean;
  mcpProfile?: DataMaskingChannelProfile;
  aiChatProfile?: DataMaskingChannelProfile;
}

export type DataMaskingPolicy = McpMaskingPolicy;

export interface McpMaskingSqlPreviewRequest {
  connectionId: string;
  database: string;
  sql: string;
}

export interface SqlColumnLineage {
  resultName: string;
  sourceDatabase?: string | null;
  sourceTable?: string | null;
  sourceColumn?: string | null;
  referencedColumns?: Array<[string | null, string]>;
  referencedColumnScopes?: Array<[string | null, string | null, string]>;
  isDirect: boolean;
  isPureCount: boolean;
  isConstant: boolean;
  disableValueScanFallback?: boolean;
}

export interface McpMaskingSqlPreviewSnapshot {
  columns: string[];
  columnTypes: string[];
  rows: unknown[][];
  columnLineages: SqlColumnLineage[];
  strictViolation?: string | null;
  failClosedReason?: string | null;
  stableHashes?: Record<string, string>;
  executionTimeMs: number;
}

export interface McpBuiltinPresetMeta {
  id: McpBuiltinRuleId;
  defaultEnabled: boolean;
  defaultAction: McpMaskingAction;
  sampleColumn: string;
  sampleValue: string;
}

export const MCP_BUILTIN_PRESETS: readonly McpBuiltinPresetMeta[] = [
  {
    id: "credentials",
    defaultEnabled: true,
    defaultAction: { type: "fixed_replace", replacement: "******" },
    sampleColumn: "api_key",
    sampleValue: "sk-live-98a7bcdef1234567",
  },
  {
    id: "phone",
    defaultEnabled: true,
    defaultAction: { type: "partial_mask", prefixKeep: 3, suffixKeep: 4, maskChar: "*" },
    sampleColumn: "phone",
    sampleValue: "13800138000",
  },
  {
    id: "email",
    defaultEnabled: true,
    defaultAction: { type: "email_mask" },
    sampleColumn: "email",
    sampleValue: "zhangsan@example.com",
  },
  {
    id: "id_card",
    defaultEnabled: true,
    defaultAction: { type: "partial_mask", prefixKeep: 3, suffixKeep: 4, maskChar: "*" },
    sampleColumn: "id_card",
    sampleValue: "110101199003071234",
  },
  {
    id: "bank_card",
    defaultEnabled: true,
    defaultAction: { type: "partial_mask", prefixKeep: 4, suffixKeep: 4, maskChar: "*" },
    sampleColumn: "bank_card",
    sampleValue: "6222021234567890888",
  },
  {
    id: "full_name",
    defaultEnabled: false,
    defaultAction: { type: "partial_mask", prefixKeep: 1, suffixKeep: 0, maskChar: "*" },
    sampleColumn: "real_name",
    sampleValue: "Alex Morgan",
  },
  {
    id: "address",
    defaultEnabled: false,
    defaultAction: { type: "partial_mask", prefixKeep: 6, suffixKeep: 0, maskChar: "*" },
    sampleColumn: "shipping_address",
    sampleValue: "199 Wensan Rd, Xihu District, Hangzhou",
  },
] as const;

export interface MaskingSampleStrings {
  fullName?: string;
  address?: string;
  memo?: string;
  memoShort?: string;
  generic?: string;
}

export function builtinPresetSampleValue(id: McpBuiltinRuleId, samples?: MaskingSampleStrings): string {
  if (id === "full_name" && samples?.fullName) return samples.fullName;
  if (id === "address" && samples?.address) return samples.address;
  return MCP_BUILTIN_PRESETS.find((preset) => preset.id === id)?.sampleValue ?? "13800138000";
}

export function createDefaultBuiltinMaskingRules(): McpBuiltinMaskingRule[] {
  return MCP_BUILTIN_PRESETS.map((preset) => ({
    id: preset.id,
    enabled: preset.defaultEnabled,
    scopeMode: "all",
    scopes: [],
    skipScopes: [],
    action: { ...preset.defaultAction },
  }));
}

export const DEFAULT_DATA_MASKING_CHANNEL_PROFILE: DataMaskingChannelProfile = {
  enabled: false,
  resolveSqlSourceColumns: true,
  maskStructuredJson: true,
  strictMode: false,
  exemptScopes: [],
  builtinRules: createDefaultBuiltinMaskingRules(),
  customRules: [],
};

export const DEFAULT_MCP_MASKING_POLICY: McpMaskingPolicy = {
  channelMode: "unified",
  enabled: false,
  applyToMcp: true,
  applyToAiChat: true,
  resolveSqlSourceColumns: true,
  maskStructuredJson: true,
  strictMode: false,
  exemptScopes: [],
  builtinRules: createDefaultBuiltinMaskingRules(),
  customRules: [],
};

export const DEFAULT_DATA_MASKING_POLICY: DataMaskingPolicy = DEFAULT_MCP_MASKING_POLICY;

function clampInt(value: unknown, fallback: number, max = 64): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(max, Math.round(value)));
}

export function normalizeMaskingAction(action: Partial<McpMaskingAction> | null | undefined, allowExemption: boolean, fallback: McpMaskingAction = { type: "fixed_replace", replacement: "******" }): McpMaskingAction {
  if (!action || typeof action.type !== "string") return { ...fallback };
  switch (action.type) {
    case "partial_mask": {
      const maskCharRaw = typeof action.maskChar === "string" && action.maskChar.length > 0 ? [...action.maskChar][0] : "*";
      return {
        type: "partial_mask",
        prefixKeep: clampInt(action.prefixKeep, 3),
        suffixKeep: clampInt(action.suffixKeep, 4),
        maskChar: maskCharRaw || "*",
      };
    }
    case "email_mask":
      return { type: "email_mask" };
    case "fixed_replace": {
      const replacement = typeof action.replacement === "string" && action.replacement.length > 0 ? [...action.replacement].slice(0, 128).join("") : "******";
      return { type: "fixed_replace", replacement };
    }
    case "stable_hash":
      return { type: "stable_hash" };
    case "remove_column":
      return { type: "remove_column" };
    case "block_query":
      return { type: "block_query" };
    case "allow":
      return allowExemption ? { type: "allow" } : { type: "fixed_replace", replacement: "******" };
    default:
      return { ...fallback };
  }
}

export function normalizeMaskingScopeTargets(targets: readonly Partial<McpMaskingScopeTarget>[] | null | undefined): McpMaskingScopeTarget[] {
  if (!Array.isArray(targets)) return [];
  const byConn = new Map<string, McpMaskingScopeTarget>();
  for (const raw of targets) {
    if (!raw || typeof raw.connectionId !== "string") continue;
    const connectionId = raw.connectionId.trim();
    if (!connectionId) continue;
    const databaseMode: McpMaskingDatabaseMode = raw.databaseMode === "selected" ? "selected" : "all";
    const rawDbs: unknown[] = Array.isArray(raw.databases) ? raw.databases : [];
    const databases: string[] = databaseMode === "selected" ? [...new Set(rawDbs.filter((db: unknown): db is string => typeof db === "string" && db.trim().length > 0).map((db) => db.trim()))].sort((a, b) => a.localeCompare(b)) : [];
    if (databaseMode === "selected" && databases.length === 0) continue;
    const existing = byConn.get(connectionId);
    if (!existing) {
      byConn.set(connectionId, { connectionId, databaseMode, databases });
    } else if (existing.databaseMode === "all" || databaseMode === "all") {
      existing.databaseMode = "all";
      existing.databases = [];
    } else {
      existing.databases = [...new Set([...existing.databases, ...databases])].sort((a, b) => a.localeCompare(b));
    }
  }
  return [...byConn.values()].sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

export function normalizeDataMaskingChannelProfile(raw: Partial<DataMaskingChannelProfile> | null | undefined): DataMaskingChannelProfile {
  const builtinMap = new Map<McpBuiltinRuleId, McpBuiltinMaskingRule>();
  if (Array.isArray(raw?.builtinRules)) {
    for (const item of raw.builtinRules) {
      if (!item || !MCP_BUILTIN_RULE_IDS.includes(item.id)) continue;
      const preset = MCP_BUILTIN_PRESETS.find((entry) => entry.id === item.id)!;
      const scopeMode: McpMaskingRuleScopeMode = item.scopeMode === "selected" ? "selected" : "all";
      const scopes = scopeMode === "selected" ? normalizeMaskingScopeTargets(item.scopes) : [];
      const skipScopes = normalizeMaskingScopeTargets(item.skipScopes);
      builtinMap.set(item.id, {
        id: item.id,
        enabled: typeof item.enabled === "boolean" ? item.enabled : preset.defaultEnabled,
        scopeMode,
        scopes,
        ...(skipScopes.length > 0 ? { skipScopes } : {}),
        action: normalizeMaskingAction(item.action, false, preset.defaultAction),
      });
    }
  }
  const builtinRules = MCP_BUILTIN_PRESETS.map((preset) => {
    const saved = builtinMap.get(preset.id);
    if (saved) return saved;
    return {
      id: preset.id,
      enabled: preset.defaultEnabled,
      scopeMode: "all" as const,
      scopes: [],
      action: { ...preset.defaultAction },
    };
  });

  const seenIds = new Set<string>();
  const customRules: McpCustomMaskingRule[] = [];
  if (Array.isArray(raw?.customRules)) {
    raw.customRules.forEach((rule, index) => {
      if (!rule || typeof rule.pattern !== "string") return;
      const pattern = rule.pattern.trim();
      if (!pattern) return;
      let id = typeof rule.id === "string" && rule.id.trim().length > 0 ? rule.id.trim() : `custom-rule-${index + 1}`;
      if (seenIds.has(id)) id = `${id}-${index + 1}`;
      seenIds.add(id);
      const name = typeof rule.name === "string" && rule.name.trim().length > 0 ? rule.name.trim() : undefined;
      const tablePattern = typeof rule.tablePattern === "string" && rule.tablePattern.trim().length > 0 ? rule.tablePattern.trim() : undefined;
      const matchMode: McpMaskingMatchMode = rule.matchMode === "column_regex" || rule.matchMode === "value_regex" ? rule.matchMode : "column_wildcard";
      const scopeMode: McpMaskingRuleScopeMode = rule.scopeMode === "selected" ? "selected" : "all";
      const scopes = scopeMode === "selected" ? normalizeMaskingScopeTargets(rule.scopes) : [];
      const skipScopes = normalizeMaskingScopeTargets(rule.skipScopes);
      customRules.push({
        id,
        ...(name ? { name } : {}),
        enabled: rule.enabled !== false,
        scopeMode,
        scopes,
        ...(skipScopes.length > 0 ? { skipScopes } : {}),
        ...(tablePattern ? { tablePattern } : {}),
        matchMode,
        pattern,
        action: normalizeMaskingAction(rule.action, true),
      });
    });
  }

  return {
    enabled: raw?.enabled === true,
    resolveSqlSourceColumns: raw?.resolveSqlSourceColumns !== false,
    maskStructuredJson: raw?.maskStructuredJson !== false,
    strictMode: raw?.strictMode === true,
    exemptScopes: normalizeMaskingScopeTargets(raw?.exemptScopes),
    builtinRules,
    customRules,
  };
}

export function normalizeMcpMaskingPolicy(raw: Partial<McpMaskingPolicy> | null | undefined): McpMaskingPolicy {
  const channelMode: DataMaskingChannelMode = raw?.channelMode === "per_channel" ? "per_channel" : "unified";
  const applyToMcp = raw?.applyToMcp !== false;
  const applyToAiChat = raw?.applyToAiChat !== false;
  const baseProfile = normalizeDataMaskingChannelProfile(raw);

  const mcpProfile = raw?.mcpProfile ? normalizeDataMaskingChannelProfile(raw.mcpProfile) : channelMode === "per_channel" ? normalizeDataMaskingChannelProfile({ ...baseProfile, enabled: baseProfile.enabled && applyToMcp }) : undefined;

  const aiChatProfile = raw?.aiChatProfile ? normalizeDataMaskingChannelProfile(raw.aiChatProfile) : channelMode === "per_channel" ? normalizeDataMaskingChannelProfile({ ...baseProfile, enabled: baseProfile.enabled && applyToAiChat }) : undefined;

  return {
    channelMode,
    ...baseProfile,
    applyToMcp,
    applyToAiChat,
    ...(mcpProfile ? { mcpProfile } : {}),
    ...(aiChatProfile ? { aiChatProfile } : {}),
  };
}

export const normalizeDataMaskingPolicy = normalizeMcpMaskingPolicy;

export function resolveChannelMaskingProfile(policy: Partial<McpMaskingPolicy> | null | undefined, channel: DataMaskingChannel): DataMaskingChannelProfile {
  const normalized = normalizeDataMaskingPolicy(policy);
  if (normalized.channelMode === "per_channel") {
    const channelProfile = channel === "mcp" ? normalized.mcpProfile : normalized.aiChatProfile;
    if (channelProfile) {
      return normalizeDataMaskingChannelProfile(channelProfile);
    }
  }
  const channelApplied = channel === "mcp" ? normalized.applyToMcp : normalized.applyToAiChat;
  return normalizeDataMaskingChannelProfile({
    ...normalized,
    enabled: normalized.enabled && channelApplied,
  });
}

export function isMaskingEnabledForChannel(policy: Partial<McpMaskingPolicy> | null | undefined, channel: DataMaskingChannel): boolean {
  if (!policy) return false;
  return resolveChannelMaskingProfile(policy, channel).enabled;
}

export function profileUsesStableHash(profile: Partial<DataMaskingChannelProfile> | null | undefined): boolean {
  if (!profile?.enabled) return false;
  return (profile.builtinRules ?? []).some((rule) => rule.enabled && rule.action?.type === "stable_hash") || (profile.customRules ?? []).some((rule) => rule.enabled && rule.action?.type === "stable_hash");
}

export function doesChannelUseStableHash(policy: Partial<McpMaskingPolicy> | null | undefined, channel: DataMaskingChannel): boolean {
  if (!policy) return false;
  return profileUsesStableHash(resolveChannelMaskingProfile(policy, channel));
}

export function forkUnifiedPolicyToPerChannel(policy: Partial<McpMaskingPolicy> | null | undefined): DataMaskingPolicy {
  const normalized = normalizeDataMaskingPolicy(policy);
  return normalizeDataMaskingPolicy({
    ...normalized,
    channelMode: "per_channel",
    mcpProfile: normalizeDataMaskingChannelProfile({
      ...normalized,
      enabled: normalized.enabled && normalized.applyToMcp,
    }),
    aiChatProfile: normalizeDataMaskingChannelProfile({
      ...normalized,
      enabled: normalized.enabled && normalized.applyToAiChat,
    }),
  });
}

export function mergePerChannelPolicyToUnified(policy: Partial<McpMaskingPolicy> | null | undefined, baselineChannel: DataMaskingChannel): DataMaskingPolicy {
  const normalized = normalizeDataMaskingPolicy(policy);
  const baseline = resolveChannelMaskingProfile(normalized, baselineChannel);
  const mcpEnabled = resolveChannelMaskingProfile(normalized, "mcp").enabled;
  const aiEnabled = resolveChannelMaskingProfile(normalized, "ai_chat").enabled;
  const applyToMcp = mcpEnabled;
  const applyToAiChat = aiEnabled;
  const enabled = applyToMcp || applyToAiChat;

  return normalizeDataMaskingPolicy({
    channelMode: "unified",
    enabled,
    applyToMcp,
    applyToAiChat,
    resolveSqlSourceColumns: baseline.resolveSqlSourceColumns,
    maskStructuredJson: baseline.maskStructuredJson,
    strictMode: baseline.strictMode,
    exemptScopes: baseline.exemptScopes,
    builtinRules: baseline.builtinRules,
    customRules: baseline.customRules,
    mcpProfile: undefined,
    aiChatProfile: undefined,
  });
}

export function syncChannelMaskingProfile(policy: Partial<McpMaskingPolicy> | null | undefined, targetChannel: DataMaskingChannel): DataMaskingPolicy {
  const normalized = normalizeDataMaskingPolicy(policy);
  const sourceChannel: DataMaskingChannel = targetChannel === "mcp" ? "ai_chat" : "mcp";
  const source = resolveChannelMaskingProfile(normalized, sourceChannel);
  const currentTarget = resolveChannelMaskingProfile(normalized, targetChannel);
  const synced = normalizeDataMaskingChannelProfile({
    ...source,
    enabled: currentTarget.enabled,
  });
  return normalizeDataMaskingPolicy({
    ...normalized,
    channelMode: "per_channel",
    mcpProfile: targetChannel === "mcp" ? synced : resolveChannelMaskingProfile(normalized, "mcp"),
    aiChatProfile: targetChannel === "ai_chat" ? synced : resolveChannelMaskingProfile(normalized, "ai_chat"),
  });
}

export function updateEditingMaskingProfile(policy: Partial<McpMaskingPolicy> | null | undefined, editingTarget: "unified" | DataMaskingChannel, patch: Partial<DataMaskingChannelProfile>): DataMaskingPolicy {
  const normalized = normalizeDataMaskingPolicy(policy);
  if (editingTarget === "unified" || normalized.channelMode !== "per_channel") {
    return normalizeDataMaskingPolicy({
      ...normalized,
      ...patch,
    });
  }
  const currentMcp = resolveChannelMaskingProfile(normalized, "mcp");
  const currentAi = resolveChannelMaskingProfile(normalized, "ai_chat");
  return normalizeDataMaskingPolicy({
    ...normalized,
    mcpProfile: editingTarget === "mcp" ? normalizeDataMaskingChannelProfile({ ...currentMcp, ...patch }) : currentMcp,
    aiChatProfile: editingTarget === "ai_chat" ? normalizeDataMaskingChannelProfile({ ...currentAi, ...patch }) : currentAi,
  });
}

// ---------------------------------------------------------------------------
// Linkage with Saved Connections & Optional MCP Access Metadata
// ---------------------------------------------------------------------------

export interface MaskingVisibleConnectionItem {
  connection: ConnectionConfig;
  groupPath: string;
  mcpVisible?: boolean;
  databaseScope: McpConnectionPolicy["databaseScope"];
  allowedDatabases: string[];
}

export function resolveAllConnectionsForMasking(policy: Pick<McpGlobalPolicy, "readOnly" | "allowDangerousSql" | "allowedConnectionIds" | "allowedGroupIds" | "connectionPolicies" | "groupPolicies">, layout: SidebarLayout, connections: readonly ConnectionConfig[]): MaskingVisibleConnectionItem[] {
  const savedOnly = connections.filter((conn) => !conn.one_time);
  const expandedGroupIds = new Set(layout.groups.map((g) => g.id));
  const rows = buildMcpAccessTreeRows(policy, layout, savedOnly, {
    expandedGroupIds,
    expandedConnectionIds: new Set(),
  });
  const groupStack: Array<{ depth: number; name: string }> = [];
  const items: MaskingVisibleConnectionItem[] = [];
  const seenIds = new Set<string>();

  for (const row of rows) {
    while (groupStack.length > 0 && groupStack[groupStack.length - 1].depth >= row.depth) {
      groupStack.pop();
    }
    if (row.type === "group") {
      groupStack.push({ depth: row.depth, name: row.name });
      continue;
    }
    if (row.type === "connection") {
      seenIds.add(row.id);
      const connRule = policy.connectionPolicies.find((entry) => entry.connectionId === row.id);
      const databaseScope = connRule?.databaseScope ?? "all";
      const allowedDatabases = databaseScope === "selected" ? [...connRule!.allowedDatabases] : [];
      const mcpVisible = row.visible && databaseScope !== "none" && (databaseScope !== "selected" || allowedDatabases.length > 0);
      items.push({
        connection: row.connection,
        groupPath: groupStack.map((g) => g.name).join(" / "),
        mcpVisible,
        databaseScope,
        allowedDatabases,
      });
    }
  }

  for (const conn of savedOnly) {
    if (seenIds.has(conn.id)) continue;
    const connRule = policy.connectionPolicies.find((entry) => entry.connectionId === conn.id);
    const databaseScope = connRule?.databaseScope ?? "all";
    const allowedDatabases = databaseScope === "selected" ? [...connRule!.allowedDatabases] : [];
    items.push({
      connection: conn,
      groupPath: "",
      mcpVisible: false,
      databaseScope,
      allowedDatabases,
    });
  }

  return items;
}

export function resolveVisibleMcpConnectionsForMasking(
  policy: Pick<McpGlobalPolicy, "readOnly" | "allowDangerousSql" | "allowedConnectionIds" | "allowedGroupIds" | "connectionPolicies" | "groupPolicies">,
  layout: SidebarLayout,
  connections: readonly ConnectionConfig[],
): MaskingVisibleConnectionItem[] {
  return resolveAllConnectionsForMasking(policy, layout, connections).filter((item) => item.mcpVisible === true);
}

export function isScopeTargetCoveredByMcp(target: McpMaskingScopeTarget, connItem: MaskingVisibleConnectionItem | undefined): boolean {
  if (!connItem || connItem.mcpVisible === false) return false;
  if (target.databaseMode === "all") return isConnectionAllModeAllowedByScope(connItem);
  return target.databases.every((db) => isDatabasePatternAllowedByConnectionScope(db, connItem));
}

function countDeletedBindingsInProfile(profile: DataMaskingChannelProfile, existingIds: ReadonlySet<string>): number {
  let deletedCount = 0;
  const checkTargets = (targets?: readonly McpMaskingScopeTarget[]) => {
    for (const target of targets ?? []) {
      if (!existingIds.has(target.connectionId)) {
        deletedCount += 1;
      }
    }
  };
  checkTargets(profile.exemptScopes);
  for (const rule of profile.builtinRules) {
    if (rule.scopeMode === "selected") checkTargets(rule.scopes);
    checkTargets(rule.skipScopes);
  }
  for (const rule of profile.customRules) {
    if (rule.scopeMode === "selected") checkTargets(rule.scopes);
    checkTargets(rule.skipScopes);
  }
  return deletedCount;
}

function cleanDeletedBindingsInProfile(profile: DataMaskingChannelProfile, existingIds: ReadonlySet<string>): DataMaskingChannelProfile {
  const keepExisting = (targets?: readonly McpMaskingScopeTarget[]): McpMaskingScopeTarget[] => (targets ?? []).filter((target) => existingIds.has(target.connectionId));
  return normalizeDataMaskingChannelProfile({
    ...profile,
    exemptScopes: keepExisting(profile.exemptScopes),
    builtinRules: profile.builtinRules.map((rule) => {
      const nextScopes = rule.scopeMode === "selected" ? keepExisting(rule.scopes) : [];
      const becameEmpty = rule.scopeMode === "selected" && nextScopes.length === 0;
      return {
        ...rule,
        enabled: becameEmpty ? false : rule.enabled,
        scopeMode: becameEmpty ? "all" : rule.scopeMode,
        scopes: nextScopes,
        skipScopes: keepExisting(rule.skipScopes),
      };
    }),
    customRules: profile.customRules.map((rule) => {
      const nextScopes = rule.scopeMode === "selected" ? keepExisting(rule.scopes) : [];
      const becameEmpty = rule.scopeMode === "selected" && nextScopes.length === 0;
      return {
        ...rule,
        enabled: becameEmpty ? false : rule.enabled,
        scopeMode: becameEmpty ? "all" : rule.scopeMode,
        scopes: nextScopes,
        skipScopes: keepExisting(rule.skipScopes),
      };
    }),
  });
}

export function countDeletedConnectionMaskingBindings(masking: McpMaskingPolicy, allItems: readonly MaskingVisibleConnectionItem[]): number {
  const existingIds = new Set(allItems.map((item) => item.connection.id));
  if (masking.channelMode === "per_channel") {
    return countDeletedBindingsInProfile(resolveChannelMaskingProfile(masking, "mcp"), existingIds) + countDeletedBindingsInProfile(resolveChannelMaskingProfile(masking, "ai_chat"), existingIds);
  }
  return countDeletedBindingsInProfile(masking, existingIds);
}

export function removeDeletedConnectionMaskingBindings(masking: McpMaskingPolicy, allItems: readonly MaskingVisibleConnectionItem[]): McpMaskingPolicy {
  const existingIds = new Set(allItems.map((item) => item.connection.id));
  const cleanedUnified = cleanDeletedBindingsInProfile(masking, existingIds);
  const cleanedMcp = masking.channelMode === "per_channel" || masking.mcpProfile ? cleanDeletedBindingsInProfile(resolveChannelMaskingProfile(masking, "mcp"), existingIds) : undefined;
  const cleanedAi = masking.channelMode === "per_channel" || masking.aiChatProfile ? cleanDeletedBindingsInProfile(resolveChannelMaskingProfile(masking, "ai_chat"), existingIds) : undefined;

  return normalizeMcpMaskingPolicy({
    ...masking,
    ...cleanedUnified,
    ...(cleanedMcp ? { mcpProfile: cleanedMcp } : {}),
    ...(cleanedAi ? { aiChatProfile: cleanedAi } : {}),
  });
}

export function isConnectionAllModeAllowedByScope(connItem: MaskingVisibleConnectionItem | undefined): boolean {
  if (!connItem) return false;
  if (connItem.databaseScope === "none") return false;
  if (connItem.databaseScope === "selected") return connItem.allowedDatabases.length > 0;
  return true;
}

export function isDatabasePatternAllowedByConnectionScope(pattern: string, connItem: MaskingVisibleConnectionItem | undefined): boolean {
  if (!connItem) return false;
  if (connItem.databaseScope === "none") return false;
  if (connItem.databaseScope === "all") return true;
  const trimmed = pattern.trim();
  if (!trimmed || connItem.allowedDatabases.length === 0) return false;
  if (trimmed.includes("*")) {
    return connItem.allowedDatabases.some((allowed) => wildcardMatchCaseInsensitive(trimmed, allowed));
  }
  const lower = trimmed.toLowerCase();
  return connItem.allowedDatabases.some((allowed) => allowed.trim().toLowerCase() === lower);
}

export function countStaleMaskingBindings(masking: McpMaskingPolicy, visibleItems: readonly MaskingVisibleConnectionItem[]): number {
  const visibleMap = new Map(visibleItems.map((item) => [item.connection.id, item]));
  let staleCount = 0;
  const checkTargets = (targets?: readonly McpMaskingScopeTarget[]) => {
    for (const target of targets ?? []) {
      const connItem = visibleMap.get(target.connectionId);
      if (!connItem) {
        staleCount += target.databaseMode === "selected" ? Math.max(1, target.databases.length) : 1;
        continue;
      }
      if (target.databaseMode === "all") {
        if (!isConnectionAllModeAllowedByScope(connItem)) staleCount += 1;
      } else {
        for (const db of target.databases) {
          if (!isDatabasePatternAllowedByConnectionScope(db, connItem)) staleCount += 1;
        }
      }
    }
  };
  checkTargets(masking.exemptScopes);
  for (const rule of masking.builtinRules) {
    if (rule.scopeMode === "selected") checkTargets(rule.scopes);
    checkTargets(rule.skipScopes);
  }
  for (const rule of masking.customRules) {
    if (rule.scopeMode === "selected") checkTargets(rule.scopes);
    checkTargets(rule.skipScopes);
  }
  return staleCount;
}

export function removeStaleMaskingBindings(masking: McpMaskingPolicy, visibleItems: readonly MaskingVisibleConnectionItem[]): McpMaskingPolicy {
  const visibleMap = new Map(visibleItems.map((item) => [item.connection.id, item]));
  const keepValidTargets = (targets?: readonly McpMaskingScopeTarget[]): McpMaskingScopeTarget[] => {
    const out: McpMaskingScopeTarget[] = [];
    for (const target of targets ?? []) {
      const connItem = visibleMap.get(target.connectionId);
      if (!connItem) continue;
      if (target.databaseMode === "all") {
        if (isConnectionAllModeAllowedByScope(connItem)) {
          out.push({ connectionId: target.connectionId, databaseMode: "all", databases: [] });
        }
      } else {
        const validDbs = target.databases.filter((db) => isDatabasePatternAllowedByConnectionScope(db, connItem));
        if (validDbs.length > 0) {
          out.push({ connectionId: target.connectionId, databaseMode: "selected", databases: validDbs });
        }
      }
    }
    return out;
  };

  return normalizeMcpMaskingPolicy({
    ...masking,
    exemptScopes: keepValidTargets(masking.exemptScopes),
    builtinRules: masking.builtinRules.map((rule) => {
      const nextScopes = rule.scopeMode === "selected" ? keepValidTargets(rule.scopes) : [];
      const becameEmpty = rule.scopeMode === "selected" && nextScopes.length === 0;
      return {
        ...rule,
        enabled: becameEmpty ? false : rule.enabled,
        scopeMode: becameEmpty ? "all" : rule.scopeMode,
        scopes: nextScopes,
        skipScopes: keepValidTargets(rule.skipScopes),
      };
    }),
    customRules: masking.customRules.map((rule) => {
      const nextScopes = rule.scopeMode === "selected" ? keepValidTargets(rule.scopes) : [];
      const becameEmpty = rule.scopeMode === "selected" && nextScopes.length === 0;
      return {
        ...rule,
        enabled: becameEmpty ? false : rule.enabled,
        scopeMode: becameEmpty ? "all" : rule.scopeMode,
        scopes: nextScopes,
        skipScopes: keepValidTargets(rule.skipScopes),
      };
    }),
  });
}

// ---------------------------------------------------------------------------
// Isomorphic Wildcard, Scope & 0ms Client-Side Masking Evaluation Engine
// ---------------------------------------------------------------------------

export function wildcardMatchCaseInsensitive(pattern: string, candidate: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (p === "*") return true;
  const c = candidate.trim().toLowerCase();
  if (!p.includes("*")) return p === c;
  let pi = 0;
  let ci = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ci < c.length) {
    if (pi < p.length && p[pi] === c[ci]) {
      pi += 1;
      ci += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = ci;
      pi += 1;
    } else if (starIdx >= 0) {
      pi = starIdx + 1;
      matchIdx += 1;
      ci = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

export function multiWildcardMatch(csvPattern: string, candidate: string): boolean {
  return csvPattern
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((token) => wildcardMatchCaseInsensitive(token, candidate));
}

export function scopeTargetMatches(target: McpMaskingScopeTarget, connectionId: string, database?: string): boolean {
  if (target.connectionId !== connectionId) return false;
  if (target.databaseMode === "all") return true;
  const db = (database ?? "").trim();
  if (!db) return false;
  return target.databases.some((pat) => wildcardMatchCaseInsensitive(pat, db));
}

export function isTargetExempt(masking: Pick<DataMaskingChannelProfile, "exemptScopes">, connectionId: string, database?: string): boolean {
  if (!connectionId) return false;
  return masking.exemptScopes.some((target) => scopeTargetMatches(target, connectionId, database));
}

export function isRuleSkippedOnTarget(rule: { skipScopes?: readonly McpMaskingScopeTarget[] }, connectionId: string, database?: string): boolean {
  if (!connectionId) return false;
  return (rule.skipScopes ?? []).some((target) => scopeTargetMatches(target, connectionId, database));
}

export function doesRuleCoverTarget(rule: { scopeMode: McpMaskingRuleScopeMode; scopes: readonly McpMaskingScopeTarget[]; skipScopes?: readonly McpMaskingScopeTarget[] }, connectionId: string, database?: string): boolean {
  if (!connectionId) return rule.scopeMode === "all";
  if (isRuleSkippedOnTarget(rule, connectionId, database)) return false;
  if (rule.scopeMode === "all") return true;
  return rule.scopes.some((target) => scopeTargetMatches(target, connectionId, database));
}

export function isBuiltinFalsePositiveColumn(columnName: string, dataType?: string): boolean {
  const dtype = (dataType ?? "").trim().toLowerCase();
  if (dtype) {
    if (dtype === "bool" || dtype === "boolean" || dtype === "bit" || dtype === "bit(1)" || dtype === "tinyint(1)" || dtype === "date" || dtype === "time" || dtype.startsWith("datetime") || dtype.startsWith("timestamp") || dtype === "year") {
      return true;
    }
  }
  const lower = columnName.trim().toLowerCase();
  if (!lower) return true;
  const exactSafe = new Set([
    "total_tokens",
    "prompt_tokens",
    "completion_tokens",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "reasoning_tokens",
    "max_tokens",
    "token_count",
    "token_num",
    "token_limit",
    "token_usage",
    "tokens_used",
    "ip_address",
    "mac_address",
    "server_address",
    "remote_address",
    "bind_address",
    "listen_address",
    "contract_address",
    "wallet_address",
  ]);
  if (exactSafe.has(lower)) return true;
  if (["is_", "has_", "can_", "count_", "total_", "num_"].some((p) => lower.startsWith(p))) return true;
  return ["_count", "_cnt", "_total", "_verified", "_enabled", "_disabled", "_status", "_state", "_type", "_kind", "_flag", "_at", "_time", "_date", "_timestamp", "_tokens"].some((s) => lower.endsWith(s));
}

export function builtinRuleMatchesColumn(id: McpBuiltinRuleId, columnName: string, dataType?: string): boolean {
  if (isBuiltinFalsePositiveColumn(columnName, dataType)) return false;
  const lower = columnName.trim().toLowerCase();
  const dt = (dataType ?? "").trim().toLowerCase();
  const isNumeric = ["int", "float", "double", "numeric", "decimal"].some((k) => dt.includes(k)) || dt === "real";
  if (isNumeric && (id === "credentials" || id === "email" || id === "full_name" || id === "address")) return false;

  switch (id) {
    case "credentials":
      return (
        [
          "password",
          "passwd",
          "pwd",
          "user_password",
          "password_hash",
          "encrypted_password",
          "secret",
          "secret_value",
          "app_secret",
          "client_secret",
          "api_secret",
          "webhook_secret",
          "signing_secret",
          "secret_key",
          "access_key",
          "access_key_secret",
          "private_key",
          "encryption_key",
          "master_key",
          "api_key",
          "apikey",
          "token",
          "token_value",
          "auth_token",
          "access_token",
          "refresh_token",
          "bearer_token",
          "session_token",
          "id_token",
          "jwt",
          "jwt_token",
          "credential",
          "credentials",
          "credential_value",
          "connection_string",
          "conn_str",
          "dsn",
          "jdbc_url",
          "database_url",
          "db_url",
        ].includes(lower) ||
        ["secret_", "password_", "passwd_", "pwd_", "api_key_", "apikey_", "private_key_"].some((p) => lower.startsWith(p)) ||
        [
          "_password",
          "_passwd",
          "_pwd",
          "_secret",
          "_secret_value",
          "_secret_key",
          "_access_key",
          "_api_key",
          "_apikey",
          "_private_key",
          "_encryption_key",
          "_master_key",
          "_access_token",
          "_refresh_token",
          "_auth_token",
          "_bearer_token",
          "_session_token",
          "_id_token",
          "_client_secret",
          "_credential",
          "_credentials",
        ].some((s) => lower.endsWith(s))
      );
    case "phone":
      return ["phone", "mobile", "tel", "telephone", "cellphone", "phone_no", "phone_number", "mobile_no", "mobile_phone"].includes(lower) || ["_phone", "_mobile", "_tel"].some((s) => lower.endsWith(s));
    case "email":
      return ["email", "mail", "e_mail", "email_address", "user_email"].includes(lower) || ["_email", "_mail"].some((s) => lower.endsWith(s));
    case "id_card":
      return ["id_card", "idcard", "id_no", "id_number", "identity_card", "identity_no", "cert_no", "certificate_no", "citizen_id", "national_id", "passport", "passport_no", "ssn"].includes(lower) || ["_id_card", "_idcard", "_cert_no", "_ssn"].some((s) => lower.endsWith(s));
    case "bank_card":
      return ["bank_card", "bankcard", "bank_card_no", "card_no", "card_number", "bank_account", "bank_account_no", "iban", "credit_card"].includes(lower) || ["_bank_card", "_card_no", "_iban"].some((s) => lower.endsWith(s));
    case "full_name":
      return ["real_name", "realname", "full_name", "fullname", "true_name", "chinese_name", "contact_name", "customer_name", "buyer_name", "receiver_name", "recipient_name", "consignee", "consignee_name", "legal_person", "holder_name", "patient_name"].includes(lower);
    case "address":
      return (
        ["address", "addr", "detail_addr", "detail_address", "full_address", "home_address", "shipping_address", "delivery_address", "receiver_address", "residential_address", "contact_address", "street_address"].includes(lower) ||
        (lower.endsWith("_address") && !lower.endsWith("email_address")) ||
        lower.endsWith("_addr")
      );
  }
}

export function partialMaskStr(raw: string, prefixKeep: number, suffixKeep: number, maskChar = "*"): string {
  const chars = [...raw];
  const len = chars.length;
  if (len === 0) return "";
  const unit = maskChar[0] || "*";
  if (len === 1) return unit.repeat(2);
  if (prefixKeep === 0 && suffixKeep === 0) return unit.repeat(Math.min(8, Math.max(4, len)));
  if (prefixKeep + suffixKeep >= len) {
    const keepHead = prefixKeep > 0 ? 1 : 0;
    const head = chars.slice(0, keepHead).join("");
    return `${head}${unit.repeat(Math.max(1, len - keepHead))}`;
  }
  const head = chars.slice(0, prefixKeep).join("");
  const tail = suffixKeep > 0 ? chars.slice(len - suffixKeep).join("") : "";
  const middleLen = Math.min(12, Math.max(1, len - prefixKeep - suffixKeep));
  return `${head}${unit.repeat(middleLen)}${tail}`;
}

export function maskEmailStr(raw: string): string {
  const trimmed = raw.trim();
  const atIdx = trimmed.indexOf("@");
  if (atIdx >= 0) {
    const local = trimmed.slice(0, atIdx);
    const domain = trimmed.slice(atIdx + 1);
    if (domain) {
      const first = [...local][0];
      return first ? `${first}***@${domain}` : `***@${domain}`;
    }
  }
  return partialMaskStr(raw, 1, 0, "*");
}

function deterministicPreviewHash(raw: string): string {
  // Fast FNV-1a 64-bit split preview hash matching `masked_<8hex>` format for 0ms client-side feedback.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex = ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")).slice(0, 8);
  return `masked_${hex}`;
}

export function applyMaskingActionToString(raw: string, action: McpMaskingAction, stableHashes?: Readonly<Record<string, string>>): string {
  switch (action.type) {
    case "allow":
      return raw;
    case "fixed_replace":
      return action.replacement || "******";
    case "remove_column":
    case "block_query":
      return "******";
    case "email_mask":
      return maskEmailStr(raw);
    case "partial_mask":
      return partialMaskStr(raw, action.prefixKeep, action.suffixKeep, action.maskChar || "*");
    case "stable_hash":
      return stableHashes?.[raw] ?? deterministicPreviewHash(raw);
  }
}

export function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const CREDENTIAL_TOKEN_REGEX =
  /(?:sk-(?:live|test|proj|ant|or)-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|Bearer\s+[A-Za-z0-9._-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)/g;
const CREDENTIAL_URI_REGEX = /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s?#:'",;)]*:)([^/\s?#'",;)]+)(@[A-Za-z0-9.\-[\]:]+)/g;
const CREDENTIAL_KV_REGEX = /\b(password|passwd|pwd|secret|secret_key|api_key|apikey|token|auth_token|access_token|refresh_token|client_secret)\s*([:=])\s*(['"]?)([^\s'",;&}{]{4,})/gi;

const BUILTIN_VALUE_REGEXES: Partial<Record<McpBuiltinRuleId, RegExp>> = {
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  id_card: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?!\d)/g,
  bank_card: /(?<!\d)(?:62|4\d|5[1-5])\d{14,17}(?!\d)/g,
  phone: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g,
};

const EXACT_CHINESE_ID_CARD_REGEX = /^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]$/;

function isChineseIdCardAt(text: string, start: number, end: number): boolean {
  const len = end - start;
  if (len === 18) {
    return EXACT_CHINESE_ID_CARD_REGEX.test(text.slice(start, end));
  }
  if (len === 17 && end < text.length && (text[end] === "X" || text[end] === "x") && (end + 1 === text.length || !/[A-Za-z0-9]/.test(text[end + 1]))) {
    return EXACT_CHINESE_ID_CARD_REGEX.test(text.slice(start, end + 1));
  }
  return false;
}

function canFallbackValueScanComputedRef(ruleKey: string, action: McpMaskingAction): boolean {
  return (ruleKey === "builtin:phone" || ruleKey === "builtin:email" || ruleKey === "builtin:id_card" || ruleKey === "builtin:bank_card") && (action.type === "partial_mask" || action.type === "email_mask");
}

function isInsideUriAuthorityOrPseudonym(text: string, matchStart: number, matched: string): boolean {
  const atIdx = matched.indexOf("@");
  if (atIdx >= 0) {
    const local = matched.slice(0, atIdx);
    if (/^masked_[0-9a-fA-F]{8}$/.test(local)) return true;
  }
  const prefix = text.slice(0, matchStart);
  let tokenStart = 0;
  for (let i = prefix.length - 1; i >= 0; i--) {
    const ch = prefix[i];
    if (/\s/.test(ch) || ["'", '"', ",", ";", "(", "<", "[", "{"].includes(ch)) {
      tokenStart = i + 1;
      break;
    }
  }
  const tokenPrefix = prefix.slice(tokenStart);
  const schemePos = tokenPrefix.indexOf("://");
  if (schemePos >= 0) {
    const afterScheme = tokenPrefix.slice(schemePos + 3);
    if (!afterScheme.includes("/") && !afterScheme.includes("?") && !afterScheme.includes("#")) {
      return true;
    }
  }
  return false;
}

export interface EvaluatedColumnOutcome {
  columnIndex: number;
  resultName: string;
  sourceTable: string | null;
  sourceColumn: string | null;
  matchedRuleKey: string | null;
  matchedRuleKind: "custom" | "builtin" | "value" | null;
  matchedRuleLabel: string | null;
  action: McpMaskingAction | null;
  removed: boolean;
  blocked: boolean;
  whitelisted: boolean;
}

export interface EvaluatedTabularPreview {
  exempt: boolean;
  disabled: boolean;
  blockedReason: string | null;
  strictBlockedReason: string | null;
  columns: EvaluatedColumnOutcome[];
  visibleColumns: EvaluatedColumnOutcome[];
  originalRows: unknown[][];
  maskedRows: unknown[][];
  hitColumnCount: number;
}

export function evaluateTabularPreview(
  masking: DataMaskingChannelProfile,
  connectionId: string,
  database: string,
  snapshot: McpMaskingSqlPreviewSnapshot,
  ruleNameLookup?: (kind: "builtin" | "custom", id: string) => string,
  stableHashOverrides?: Readonly<Record<string, string>>,
): EvaluatedTabularPreview {
  const hashLookup: Record<string, string> = {
    ...snapshot.stableHashes,
    ...stableHashOverrides,
  };
  const labelFor = (kind: "builtin" | "custom", id: string, fallback: string) => (ruleNameLookup ? ruleNameLookup(kind, id) : fallback);
  const defaultExempt = isTargetExempt(masking, connectionId, database);
  const findFirstNonExemptLineageDb = (): string | null => {
    for (const lin of snapshot.columnLineages) {
      if (lin?.sourceDatabase && !isTargetExempt(masking, connectionId, lin.sourceDatabase)) {
        return lin.sourceDatabase;
      }
      if (lin?.referencedColumnScopes) {
        for (const [refDb] of lin.referencedColumnScopes) {
          if (refDb && !isTargetExempt(masking, connectionId, refDb)) {
            return refDb;
          }
        }
      }
    }
    return null;
  };
  const firstCrossDbNonExempt = findFirstNonExemptLineageDb();
  const hasCrossDbNonExemptCol = Boolean(firstCrossDbNonExempt);
  const exempt = defaultExempt && !hasCrossDbNonExemptCol;
  const disabled = !masking.enabled;

  if (disabled || exempt) {
    const passthroughCols: EvaluatedColumnOutcome[] = snapshot.columns.map((name, idx) => {
      const lin = snapshot.columnLineages[idx];
      return {
        columnIndex: idx,
        resultName: name,
        sourceTable: lin?.sourceTable ?? null,
        sourceColumn: lin?.sourceColumn ?? null,
        matchedRuleKey: null,
        matchedRuleKind: null,
        matchedRuleLabel: null,
        action: null,
        removed: false,
        blocked: false,
        whitelisted: false,
      };
    });
    return {
      exempt,
      disabled,
      blockedReason: null,
      strictBlockedReason: null,
      columns: passthroughCols,
      visibleColumns: passthroughCols,
      originalRows: snapshot.rows,
      maskedRows: snapshot.rows,
      hitColumnCount: 0,
    };
  }

  const unconditionalBlock = snapshot.failClosedReason || (masking.strictMode ? snapshot.strictViolation : null);
  if (unconditionalBlock) {
    return {
      exempt: false,
      disabled: false,
      blockedReason: null,
      strictBlockedReason: unconditionalBlock,
      columns: [],
      visibleColumns: [],
      originalRows: snapshot.rows,
      maskedRows: [],
      hitColumnCount: 0,
    };
  }

  const buildScopeRules = (targetDb: string) => {
    if (isTargetExempt(masking, connectionId, targetDb)) {
      return { tableScopedCustom: [] as McpCustomMaskingRule[], globalCustom: [] as McpCustomMaskingRule[], valueCustom: [] as McpCustomMaskingRule[], activeBuiltin: [] as McpBuiltinMaskingRule[] };
    }
    const activeCustom = masking.customRules.filter((r) => r.enabled && doesRuleCoverTarget(r, connectionId, targetDb));
    return {
      tableScopedCustom: activeCustom.filter((r) => r.matchMode !== "value_regex" && Boolean(r.tablePattern)),
      globalCustom: activeCustom.filter((r) => r.matchMode !== "value_regex" && !r.tablePattern),
      valueCustom: activeCustom.filter((r) => r.matchMode === "value_regex"),
      activeBuiltin: masking.builtinRules.filter((r) => r.enabled && doesRuleCoverTarget(r, connectionId, targetDb)),
    };
  };

  const scopeCache = new Map<string, ReturnType<typeof buildScopeRules>>();
  const getScopeRules = (targetDb: string) => {
    const key = targetDb.trim().toLowerCase();
    let cached = scopeCache.get(key);
    if (!cached) {
      cached = buildScopeRules(targetDb);
      scopeCache.set(key, cached);
    }
    return cached;
  };
  const fallbackTargetDb = defaultExempt && firstCrossDbNonExempt ? firstCrossDbNonExempt : database;
  const resolveColumnEffectiveDb = (lin: SqlColumnLineage | undefined): string => {
    if (lin?.sourceDatabase) return lin.sourceDatabase;
    if (lin?.referencedColumnScopes?.length) {
      const nonExemptRef = lin.referencedColumnScopes.find(([refDb]) => Boolean(refDb) && !isTargetExempt(masking, connectionId, refDb!))?.[0];
      if (nonExemptRef) return nonExemptRef;
      const firstRefDb = lin.referencedColumnScopes.find(([refDb]) => Boolean(refDb))?.[0];
      if (firstRefDb) return firstRefDb;
    }
    return fallbackTargetDb;
  };

  const matchCol = (targetDb: string, sourceTable: string | null, sourceCol: string | null, resultCol: string, dataType?: string) => {
    const { tableScopedCustom, globalCustom, activeBuiltin } = getScopeRules(targetDb);
    const candidates: string[] = [];
    if (masking.resolveSqlSourceColumns && sourceCol) candidates.push(sourceCol);
    if (resultCol && !candidates.some((c) => c.toLowerCase() === resultCol.toLowerCase())) candidates.push(resultCol);

    if (masking.resolveSqlSourceColumns && sourceTable) {
      for (const rule of tableScopedCustom) {
        if (rule.tablePattern && !multiWildcardMatch(rule.tablePattern, sourceTable)) continue;
        if (candidates.some((col) => customColumnMatches(rule, col))) {
          return {
            key: `custom:${rule.id}`,
            kind: "custom" as const,
            label: labelFor("custom", rule.id, rule.name || formatCustomRuleCompactTarget(rule)),
            action: rule.action,
          };
        }
      }
    }

    for (const rule of globalCustom) {
      if (candidates.some((col) => customColumnMatches(rule, col))) {
        return {
          key: `custom:${rule.id}`,
          kind: "custom" as const,
          label: labelFor("custom", rule.id, rule.name || formatCustomRuleCompactTarget(rule)),
          action: rule.action,
        };
      }
    }

    const primary = masking.resolveSqlSourceColumns && sourceCol ? sourceCol : resultCol;
    for (const rule of activeBuiltin) {
      if (builtinRuleMatchesColumn(rule.id, primary, dataType) || (primary !== resultCol && !isBuiltinFalsePositiveColumn(primary, dataType) && builtinRuleMatchesColumn(rule.id, resultCol, dataType))) {
        return {
          key: `builtin:${rule.id}`,
          kind: "builtin" as const,
          label: labelFor("builtin", rule.id, rule.id),
          action: rule.action,
        };
      }
    }
    return null;
  };

  let blockedReason: string | null = null;
  const colTargetDbs: string[] = [];
  const colFallbackValueScan: boolean[] = [];
  const colOutcomes: EvaluatedColumnOutcome[] = snapshot.columns.map((colName, idx) => {
    const colType = snapshot.columnTypes[idx];
    const lin = snapshot.columnLineages[idx];
    let colDb = resolveColumnEffectiveDb(lin);
    const sourceTable = lin?.sourceTable ?? null;
    const sourceCol = lin?.sourceColumn ?? null;
    let fallbackValueScan = false;

    let hit: ReturnType<typeof matchCol> = null;
    if (masking.resolveSqlSourceColumns && lin && !lin.isDirect) {
      type RefMatch = { targetDb: string; hit: NonNullable<ReturnType<typeof matchCol>> };
      const seenRefs = new Set<string>();
      const matchedRefs: RefMatch[] = [];
      if (lin.referencedColumnScopes?.length) {
        for (const [refDb, refTable, refCol] of lin.referencedColumnScopes) {
          const dedupKey = `${(refDb ?? "").toLowerCase()}\0${(refTable ?? "").toLowerCase()}\0${refCol.toLowerCase()}`;
          if (seenRefs.has(dedupKey)) continue;
          seenRefs.add(dedupKey);
          const effectiveRefDb = refDb || colDb;
          const refHit = matchCol(effectiveRefDb, refTable, refCol, refCol, undefined);
          if (refHit && refHit.action.type !== "allow") {
            matchedRefs.push({ targetDb: effectiveRefDb, hit: refHit });
          }
        }
      } else if (lin.referencedColumns?.length) {
        for (const [refTable, refCol] of lin.referencedColumns) {
          const dedupKey = `\0${(refTable ?? "").toLowerCase()}\0${refCol.toLowerCase()}`;
          if (seenRefs.has(dedupKey)) continue;
          seenRefs.add(dedupKey);
          const refHit = matchCol(colDb, refTable, refCol, refCol, undefined);
          if (refHit && refHit.action.type !== "allow") {
            matchedRefs.push({ targetDb: colDb, hit: refHit });
          }
        }
      }

      if (matchedRefs.length > 0) {
        const blockMatch = matchedRefs.find((entry) => entry.hit.action.type === "block_query");
        if (blockMatch) {
          colDb = blockMatch.targetDb;
          hit = blockMatch.hit;
        } else if (!lin.isPureCount) {
          const aliasHit = matchCol(colDb, sourceTable, sourceCol, colName, colType);
          if (aliasHit && (aliasHit.action.type === "block_query" || aliasHit.action.type === "remove_column" || aliasHit.action.type === "fixed_replace" || aliasHit.action.type === "stable_hash")) {
            matchedRefs.push({ targetDb: colDb, hit: aliasHit });
          }
          const aliasBlockMatch = matchedRefs.find((entry) => entry.hit.action.type === "block_query");
          const removeMatch = matchedRefs.find((entry) => entry.hit.action.type === "remove_column");
          if (aliasBlockMatch) {
            colDb = aliasBlockMatch.targetDb;
            hit = aliasBlockMatch.hit;
          } else if (removeMatch) {
            colDb = removeMatch.targetDb;
            hit = removeMatch.hit;
          } else if (matchedRefs.length === 1 && !lin.disableValueScanFallback && canFallbackValueScanComputedRef(matchedRefs[0].hit.key, matchedRefs[0].hit.action)) {
            colDb = matchedRefs[0].targetDb;
            fallbackValueScan = true;
            hit = { ...matchedRefs[0].hit, action: { type: "fixed_replace", replacement: "******" } };
          } else {
            let bestRank = 0;
            let chosen = matchedRefs[0];
            let chosenAction: McpMaskingAction = { type: "fixed_replace", replacement: "******" };
            for (const entry of matchedRefs) {
              const rank = entry.hit.action.type === "fixed_replace" ? 3 : entry.hit.action.type === "stable_hash" ? 2 : 1;
              if (rank > bestRank) {
                bestRank = rank;
                chosen = entry;
                chosenAction = rank >= 2 ? entry.hit.action : { type: "fixed_replace", replacement: "******" };
              }
            }
            colDb = chosen.targetDb;
            hit = { ...chosen.hit, action: chosenAction };
          }
        }
      }
    }
    if (!hit && !(lin && !lin.isDirect && lin.isPureCount)) {
      hit = matchCol(colDb, sourceTable, sourceCol, colName, colType);
    }

    colTargetDbs.push(colDb);
    colFallbackValueScan.push(fallbackValueScan);

    if (hit?.action.type === "block_query" && !blockedReason) {
      blockedReason = `MCP_MASKING_RULE_BLOCKED: ${colName} (${hit.label})`;
    }

    return {
      columnIndex: idx,
      resultName: colName,
      sourceTable,
      sourceColumn: sourceCol,
      matchedRuleKey: hit?.key ?? null,
      matchedRuleKind: hit?.kind ?? null,
      matchedRuleLabel: hit?.label ?? null,
      action: hit?.action ?? null,
      removed: hit?.action.type === "remove_column",
      blocked: hit?.action.type === "block_query",
      whitelisted: hit?.action.type === "allow",
    };
  });

  if (blockedReason) {
    return {
      exempt: false,
      disabled: false,
      blockedReason,
      strictBlockedReason: null,
      columns: colOutcomes,
      visibleColumns: [],
      originalRows: snapshot.rows,
      maskedRows: [],
      hitColumnCount: colOutcomes.filter((c) => c.matchedRuleKey && !c.whitelisted).length,
    };
  }

  const scrubValueText = (targetDb: string, input: string): { text: string; hitLabel: string | null; hitKey: string | null } => {
    const { valueCustom, activeBuiltin } = getScopeRules(targetDb);
    let text = input;
    let hitLabel: string | null = null;
    let hitKey: string | null = null;

    for (const rule of valueCustom) {
      try {
        const rx = new RegExp(rule.pattern, "g");
        if (!rx.test(text)) continue;
        if (rule.action.type === "allow") return { text: input, hitLabel: null, hitKey: null };
        if (rule.action.type === "remove_column") {
          text = "";
        } else {
          text = text.replace(new RegExp(rule.pattern, "g"), (m) => applyMaskingActionToString(m, rule.action, hashLookup));
        }
        hitLabel ??= labelFor("custom", rule.id, rule.name || formatCustomRuleCompactTarget(rule));
        hitKey ??= `custom:${rule.id}`;
      } catch {
        // invalid regex ignored in preview helper
      }
    }

    for (const rule of activeBuiltin) {
      if (rule.id === "credentials") {
        let credHit = false;
        const tokenRx = new RegExp(CREDENTIAL_TOKEN_REGEX.source, CREDENTIAL_TOKEN_REGEX.flags);
        if (tokenRx.test(text)) {
          credHit = true;
          text = text.replace(new RegExp(CREDENTIAL_TOKEN_REGEX.source, CREDENTIAL_TOKEN_REGEX.flags), (m) => applyMaskingActionToString(m, rule.action, hashLookup));
        }
        const uriRx = new RegExp(CREDENTIAL_URI_REGEX.source, CREDENTIAL_URI_REGEX.flags);
        if (uriRx.test(text)) {
          credHit = true;
          text = text.replace(new RegExp(CREDENTIAL_URI_REGEX.source, CREDENTIAL_URI_REGEX.flags), (_m, p1: string, secret: string, p3: string) => `${p1}${applyMaskingActionToString(secret, rule.action, hashLookup)}${p3}`);
        }
        const kvRx = new RegExp(CREDENTIAL_KV_REGEX.source, CREDENTIAL_KV_REGEX.flags);
        if (kvRx.test(text)) {
          credHit = true;
          text = text.replace(new RegExp(CREDENTIAL_KV_REGEX.source, CREDENTIAL_KV_REGEX.flags), (_m, k: string, sep: string, quote: string, secret: string) => `${k}${sep}${quote}${applyMaskingActionToString(secret, rule.action, hashLookup)}`);
        }
        if (credHit) {
          hitLabel ??= labelFor("builtin", rule.id, rule.id);
          hitKey ??= `builtin:${rule.id}`;
        }
        continue;
      }

      if (rule.id === "email") {
        const emailRx = BUILTIN_VALUE_REGEXES.email!;
        let emailHit = false;
        const current = text;
        text = current.replace(new RegExp(emailRx.source, emailRx.flags), (m, offset: number) => {
          if (isInsideUriAuthorityOrPseudonym(current, offset, m)) return m;
          emailHit = true;
          return applyMaskingActionToString(m, rule.action, hashLookup);
        });
        if (emailHit) {
          hitLabel ??= labelFor("builtin", rule.id, rule.id);
          hitKey ??= `builtin:${rule.id}`;
        }
        continue;
      }

      if (rule.id === "bank_card") {
        const bankRx = BUILTIN_VALUE_REGEXES.bank_card!;
        let bankHit = false;
        const current = text;
        text = current.replace(new RegExp(bankRx.source, bankRx.flags), (m, offset: number) => {
          if (isChineseIdCardAt(current, offset, offset + m.length)) return m;
          bankHit = true;
          return applyMaskingActionToString(m, rule.action, hashLookup);
        });
        if (bankHit) {
          hitLabel ??= labelFor("builtin", rule.id, rule.id);
          hitKey ??= `builtin:${rule.id}`;
        }
        continue;
      }

      const rx = BUILTIN_VALUE_REGEXES[rule.id];
      if (!rx) continue;
      const clone = new RegExp(rx.source, rx.flags);
      if (clone.test(text)) {
        text = text.replace(new RegExp(rx.source, rx.flags), (m) => applyMaskingActionToString(m, rule.action, hashLookup));
        hitLabel ??= labelFor("builtin", rule.id, rule.id);
        hitKey ??= `builtin:${rule.id}`;
      }
    }

    return { text, hitLabel, hitKey };
  };

  const scrubStructuredJson = (targetDb: string, val: unknown, container: string | null): { value: unknown; hitLabel: string | null; hitKey: string | null } => {
    if (val === null || val === undefined) return { value: val, hitLabel: null, hitKey: null };
    if (Array.isArray(val)) {
      let hitLabel: string | null = null;
      let hitKey: string | null = null;
      const next = val.map((item) => {
        const r = scrubStructuredJson(targetDb, item, container);
        hitLabel ??= r.hitLabel;
        hitKey ??= r.hitKey;
        return r.value;
      });
      return { value: next, hitLabel, hitKey };
    }
    if (typeof val === "object") {
      const out: Record<string, unknown> = {};
      let hitLabel: string | null = null;
      let hitKey: string | null = null;
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const hit = matchCol(targetDb, container, k, k, undefined);
        if (hit) {
          if (hit.action.type === "remove_column") {
            hitLabel ??= hit.label;
            hitKey ??= hit.key;
            continue;
          }
          if (hit.action.type === "allow") {
            out[k] = v;
            continue;
          }
          if (v !== null && v !== undefined && typeof v !== "object") {
            out[k] = applyMaskingActionToString(String(v), hit.action, hashLookup);
            hitLabel ??= hit.label;
            hitKey ??= hit.key;
            continue;
          }
        }
        const sub = scrubStructuredJson(targetDb, v, container);
        out[k] = sub.value;
        hitLabel ??= sub.hitLabel;
        hitKey ??= sub.hitKey;
      }
      return { value: out, hitLabel, hitKey };
    }
    if (typeof val === "string") {
      const res = scrubValueText(targetDb, val);
      return { value: res.text, hitLabel: res.hitLabel, hitKey: res.hitKey };
    }
    return { value: val, hitLabel: null, hitKey: null };
  };

  const transformedFullRows = snapshot.rows.map((row) =>
    row.map((cell, colIdx) => {
      const outcome = colOutcomes[colIdx];
      const colDb = colTargetDbs[colIdx] ?? fallbackTargetDb;
      if (!outcome || cell === null || cell === undefined) return cell;
      if (outcome.removed || outcome.whitelisted || isTargetExempt(masking, connectionId, colDb)) return cell;
      if (outcome.action) {
        if (colFallbackValueScan[colIdx] && typeof cell === "string") {
          const res = scrubValueText(colDb, cell);
          if (res.hitKey) {
            return res.text;
          }
        }
        return applyMaskingActionToString(typeof cell === "string" ? cell : JSON.stringify(cell), outcome.action, hashLookup);
      }
      if (typeof cell === "string") {
        const trimmed = cell.trim();
        if (masking.maskStructuredJson && ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
          try {
            const parsed = JSON.parse(trimmed);
            const res = scrubStructuredJson(colDb, parsed, outcome.sourceTable);
            if (res.hitKey) {
              outcome.matchedRuleKey ??= res.hitKey;
              outcome.matchedRuleKind ??= "value";
              outcome.matchedRuleLabel ??= res.hitLabel;
              return JSON.stringify(res.value);
            }
          } catch {
            // fall through to text scrub
          }
        }
        const res = scrubValueText(colDb, cell);
        if (res.hitKey) {
          outcome.matchedRuleKey ??= res.hitKey;
          outcome.matchedRuleKind ??= "value";
          outcome.matchedRuleLabel ??= res.hitLabel;
          return res.text;
        }
      } else if (masking.maskStructuredJson && typeof cell === "object") {
        const res = scrubStructuredJson(colDb, cell, outcome.sourceTable);
        if (res.hitKey) {
          outcome.matchedRuleKey ??= res.hitKey;
          outcome.matchedRuleKind ??= "value";
          outcome.matchedRuleLabel ??= res.hitLabel;
          return res.value;
        }
      }
      return cell;
    }),
  );

  const visibleIndices = colOutcomes.filter((c) => !c.removed).map((c) => c.columnIndex);
  const visibleColumns = colOutcomes.filter((c) => !c.removed);
  const maskedRows = transformedFullRows.map((row) => visibleIndices.map((i) => row[i]));
  const hitColumnCount = colOutcomes.filter((c) => Boolean(c.matchedRuleKey) && !c.whitelisted).length;

  return {
    exempt: false,
    disabled: false,
    blockedReason: null,
    strictBlockedReason: null,
    columns: colOutcomes,
    visibleColumns,
    originalRows: snapshot.rows,
    maskedRows,
    hitColumnCount,
  };
}

function customColumnMatches(rule: McpCustomMaskingRule, columnName: string): boolean {
  if (rule.matchMode === "column_wildcard") {
    return multiWildcardMatch(rule.pattern, columnName);
  }
  if (rule.matchMode === "column_regex") {
    try {
      return new RegExp(rule.pattern).test(columnName);
    } catch {
      return false;
    }
  }
  return false;
}

export function isPlaygroundTargetPersistedInSavedConnections(connectionId: string, _database: string, savedConnections?: readonly MaskingVisibleConnectionItem[]): boolean {
  if (!savedConnections) return true;
  if (!connectionId) return false;
  return savedConnections.some((item) => item.connection.id === connectionId);
}

function collectHashCandidatesFromUnknown(val: unknown, out: Set<string>, limit = 512): void {
  if (out.size >= limit || val === null || val === undefined) return;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return;
    out.add(val);
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        collectHashCandidatesFromUnknown(JSON.parse(trimmed), out, limit);
      } catch {
        // plain string
      }
    }
    for (const rx of [CREDENTIAL_TOKEN_REGEX, BUILTIN_VALUE_REGEXES.email!, BUILTIN_VALUE_REGEXES.id_card!, BUILTIN_VALUE_REGEXES.bank_card!, BUILTIN_VALUE_REGEXES.phone!]) {
      const clone = new RegExp(rx.source, rx.flags);
      let m: RegExpExecArray | null;
      while ((m = clone.exec(val)) !== null && out.size < limit) {
        if (m[0]) out.add(m[0]);
      }
    }
    const uriClone = new RegExp(CREDENTIAL_URI_REGEX.source, CREDENTIAL_URI_REGEX.flags);
    let uriMatch: RegExpExecArray | null;
    while ((uriMatch = uriClone.exec(val)) !== null && out.size < limit) {
      if (uriMatch[2]) out.add(uriMatch[2]);
    }
    const kvClone = new RegExp(CREDENTIAL_KV_REGEX.source, CREDENTIAL_KV_REGEX.flags);
    let kvMatch: RegExpExecArray | null;
    while ((kvMatch = kvClone.exec(val)) !== null && out.size < limit) {
      if (kvMatch[4]) out.add(kvMatch[4]);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) collectHashCandidatesFromUnknown(item, out, limit);
    return;
  }
  if (typeof val === "object") {
    for (const v of Object.values(val as Record<string, unknown>)) {
      collectHashCandidatesFromUnknown(v, out, limit);
    }
    return;
  }
  out.add(JSON.stringify(val));
}

export function collectStableHashCandidatesForChannel(masking: Partial<McpMaskingPolicy> | null | undefined, channel: DataMaskingChannel, payload: { texts?: readonly (string | undefined)[]; rows?: readonly unknown[][] }): string[] {
  const profile = resolveChannelMaskingProfile(masking, channel);
  if (!profileUsesStableHash(profile)) return [];
  const out = new Set<string>();
  for (const row of payload.rows ?? []) {
    for (const cell of row) {
      collectHashCandidatesFromUnknown(cell, out);
    }
  }
  for (const text of payload.texts ?? []) {
    if (!text) continue;
    collectHashCandidatesFromUnknown(text, out);
    for (const rule of profile.customRules) {
      if (!rule.enabled || rule.matchMode !== "value_regex" || rule.action.type !== "stable_hash") continue;
      try {
        const rx = new RegExp(rule.pattern, "g");
        let m: RegExpExecArray | null;
        while ((m = rx.exec(text)) !== null && out.size < 512) {
          if (m[0]) out.add(m[0]);
        }
      } catch {
        // ignore invalid regex
      }
    }
  }
  return [...out];
}

/**
 * Scrubs free text (such as query errors or attached selections) for a target
 * channel (`mcp` or `ai_chat`) without treating column-name wildcards as
 * free-text matches (unless the text itself is a structured JSON payload).
 */
export function maskTextForChannel(masking: Partial<McpMaskingPolicy> | null | undefined, channel: DataMaskingChannel, connectionId: string, database: string, input: string, stableHashes?: Readonly<Record<string, string>>): string {
  const profile = resolveChannelMaskingProfile(masking, channel);
  if (!input || !profile.enabled) return input;
  if (connectionId && isTargetExempt(profile, connectionId, database)) return input;

  const activeCustom = profile.customRules.filter((r) => r.enabled && doesRuleCoverTarget(r, connectionId, database));
  const valueCustom = activeCustom.filter((r) => r.matchMode === "value_regex");
  const activeBuiltin = profile.builtinRules.filter((r) => r.enabled && doesRuleCoverTarget(r, connectionId, database));

  for (const rule of valueCustom) {
    if (rule.action.type !== "block_query") continue;
    try {
      if (new RegExp(rule.pattern).test(input)) {
        return "[REDACTED: blocked by data masking policy]";
      }
    } catch {
      // ignore invalid regex
    }
  }

  const trimmed = input.trim();
  if (profile.maskStructuredJson && ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    const preview = evaluateTabularPreview(
      { ...profile, strictMode: false },
      connectionId,
      database,
      {
        columns: ["__json_payload__"],
        columnTypes: ["json"],
        rows: [[input]],
        columnLineages: [{ resultName: "__json_payload__", isDirect: false, isPureCount: false, isConstant: false }],
        executionTimeMs: 0,
      },
      undefined,
      stableHashes,
    );
    if (preview.blockedReason) {
      return "[REDACTED: blocked by data masking policy]";
    }
    const cell = preview.maskedRows[0]?.[0];
    if (typeof cell === "string") return cell;
    if (cell !== undefined && cell !== null) return JSON.stringify(cell);
  }

  let text = input;
  for (const rule of valueCustom) {
    try {
      const rx = new RegExp(rule.pattern, "g");
      if (!rx.test(text)) continue;
      if (rule.action.type === "allow") return input;
      if (rule.action.type === "remove_column") {
        text = "";
      } else {
        text = text.replace(new RegExp(rule.pattern, "g"), (m) => applyMaskingActionToString(m, rule.action, stableHashes));
      }
    } catch {
      // ignore invalid regex
    }
  }

  for (const rule of activeBuiltin) {
    if (rule.id === "credentials") {
      const tokenRx = new RegExp(CREDENTIAL_TOKEN_REGEX.source, CREDENTIAL_TOKEN_REGEX.flags);
      if (tokenRx.test(text)) {
        text = text.replace(new RegExp(CREDENTIAL_TOKEN_REGEX.source, CREDENTIAL_TOKEN_REGEX.flags), (m) => applyMaskingActionToString(m, rule.action, stableHashes));
      }
      const uriRx = new RegExp(CREDENTIAL_URI_REGEX.source, CREDENTIAL_URI_REGEX.flags);
      if (uriRx.test(text)) {
        text = text.replace(new RegExp(CREDENTIAL_URI_REGEX.source, CREDENTIAL_URI_REGEX.flags), (_m, p1: string, secret: string, p3: string) => `${p1}${applyMaskingActionToString(secret, rule.action, stableHashes)}${p3}`);
      }
      const kvRx = new RegExp(CREDENTIAL_KV_REGEX.source, CREDENTIAL_KV_REGEX.flags);
      if (kvRx.test(text)) {
        text = text.replace(new RegExp(CREDENTIAL_KV_REGEX.source, CREDENTIAL_KV_REGEX.flags), (_m, k: string, sep: string, quote: string, secret: string) => `${k}${sep}${quote}${applyMaskingActionToString(secret, rule.action, stableHashes)}`);
      }
      continue;
    }
    if (rule.id === "email") {
      const emailRx = BUILTIN_VALUE_REGEXES.email!;
      const current = text;
      text = current.replace(new RegExp(emailRx.source, emailRx.flags), (m, offset: number) => {
        if (isInsideUriAuthorityOrPseudonym(current, offset, m)) return m;
        return applyMaskingActionToString(m, rule.action, stableHashes);
      });
      continue;
    }
    const rx = BUILTIN_VALUE_REGEXES[rule.id];
    if (!rx) continue;
    if (new RegExp(rx.source, rx.flags).test(text)) {
      text = text.replace(new RegExp(rx.source, rx.flags), (m) => applyMaskingActionToString(m, rule.action, stableHashes));
    }
  }

  return text;
}

/**
 * Masks tabular preview rows (such as `buildAiContext`'s `lastResultPreview`)
 * for a target channel (`mcp` or `ai_chat`), honoring column removal, query
 * blocking, structured JSON recursion, and table-scoped custom rules.
 */
export function maskTabularRowsForChannel(
  masking: Partial<McpMaskingPolicy> | null | undefined,
  channel: DataMaskingChannel,
  connectionId: string,
  database: string,
  columns: readonly string[],
  rows: readonly unknown[][],
  sourceTable?: string | null,
  stableHashes?: Readonly<Record<string, string>>,
): { columns: string[]; rows: unknown[][]; blocked: boolean } {
  const profile = resolveChannelMaskingProfile(masking, channel);
  if (!profile.enabled) {
    return { columns: [...columns], rows: rows.map((r) => [...r]), blocked: false };
  }
  const preview = evaluateTabularPreview(
    { ...profile, strictMode: false },
    connectionId,
    database,
    {
      columns: [...columns],
      columnTypes: columns.map(() => ""),
      rows: rows.map((r) => [...r]),
      columnLineages: columns.map((name) => ({
        resultName: name,
        sourceTable: sourceTable ?? null,
        sourceColumn: sourceTable ? name : null,
        isDirect: Boolean(sourceTable),
        isPureCount: false,
        isConstant: false,
      })),
      executionTimeMs: 0,
    },
    undefined,
    stableHashes,
  );
  if (preview.blockedReason) {
    return { columns: [], rows: [], blocked: true };
  }
  return {
    columns: preview.visibleColumns.map((col) => col.resultName),
    rows: preview.maskedRows,
    blocked: false,
  };
}

export interface CustomRuleTargetDescription {
  tableTokens: string[];
  patternTokens: string[];
  tableInlineText: string;
  patternInlineText: string;
  compactTarget: string;
  compactLabel: string;
}

export function splitCsvMaskingTokens(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function formatCustomRuleCompactTarget(rule: Pick<McpCustomMaskingRule, "tablePattern" | "matchMode" | "pattern">): string {
  const tableTokens = rule.matchMode !== "value_regex" ? splitCsvMaskingTokens(rule.tablePattern) : [];
  const isWildcard = rule.matchMode === "column_wildcard";
  const patternTokens = isWildcard ? splitCsvMaskingTokens(rule.pattern) : rule.pattern.trim() ? [rule.pattern.trim()] : [];
  const patternPart = isWildcard ? (tableTokens.length > 0 && patternTokens.length > 1 ? `{${patternTokens.join(", ")}}` : patternTokens.join(", ")) : `/${rule.pattern.trim()}/`;

  if (tableTokens.length === 0) {
    return isWildcard ? patternTokens.join(", ") : rule.pattern.trim();
  }
  const tablePart = tableTokens.length > 1 ? `{${tableTokens.join(", ")}}` : tableTokens[0];
  return `${tablePart}.${patternPart}`;
}

export function describeCustomRuleTarget(rule: Pick<McpCustomMaskingRule, "name" | "tablePattern" | "matchMode" | "pattern">): CustomRuleTargetDescription {
  const tableTokens = rule.matchMode !== "value_regex" ? splitCsvMaskingTokens(rule.tablePattern) : [];
  const patternTokens = rule.matchMode === "column_wildcard" ? splitCsvMaskingTokens(rule.pattern) : rule.pattern.trim() ? [rule.pattern.trim()] : [];
  const tableInlineText = tableTokens.join(", ");
  const patternInlineText = rule.matchMode === "column_wildcard" ? patternTokens.join(", ") : rule.pattern.trim();
  const compactTarget = formatCustomRuleCompactTarget(rule);
  const compactLabel = rule.name?.trim() || compactTarget;
  return {
    tableTokens,
    patternTokens,
    tableInlineText,
    patternInlineText,
    compactTarget,
    compactLabel,
  };
}

export function sampleValueForCustomRule(rule: McpCustomMaskingRule, samples?: MaskingSampleStrings): { table: string | null; column: string; value: string } {
  const firstTable = rule.tablePattern
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean)[0]
    ?.replace(/\*/g, "sample");
  const firstCol =
    rule.matchMode === "column_wildcard"
      ? rule.pattern
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)[0]
          ?.replace(/^\*/, "user")
          .replace(/\*$/, "value")
          .replace(/\*/g, "_") || "custom_field"
      : rule.matchMode === "value_regex"
        ? "remark_text"
        : "matched_field";

  const lower = firstCol.toLowerCase();
  let sample = samples?.generic || "sensitive_sample_9527";
  if (lower.includes("phone") || lower.includes("mobile") || lower.includes("tel")) sample = "13800138000";
  else if (lower.includes("mail")) sample = "user@company.com";
  else if (lower.includes("salary") || lower.includes("pay") || lower.includes("bonus") || lower.includes("amount")) sample = "38500.00";
  else if (lower.includes("token") || lower.includes("key") || lower.includes("secret")) sample = "sk-live-demo9876543210";
  else if (lower.includes("card")) sample = "6222021234567890123";
  else if (lower.includes("memo") || lower.includes("note") || lower.includes("remark")) sample = samples?.memo || "Leave at locker #4829, tel 13800138000";

  return {
    table: firstTable || null,
    column: firstCol,
    value: sample,
  };
}

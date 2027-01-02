<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, ArrowLeftRight, ChevronDown, ChevronRight, Copy, Database, FlaskConical, Globe, Pencil, Plus, Server, Shield, Target, Trash2, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { HelpTooltip } from "@/components/ui/tooltip";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, SidebarLayout } from "@/types/database";
import type { McpGlobalPolicy } from "@/lib/backend/tauri";
import McpMaskingScopePicker from "./McpMaskingScopePicker.vue";
import McpMaskingRuleDialog from "./McpMaskingRuleDialog.vue";
import McpMaskingPlayground from "./McpMaskingPlayground.vue";
import {
  MCP_BUILTIN_PRESETS,
  applyMaskingActionToString,
  builtinPresetSampleValue,
  countDeletedConnectionMaskingBindings,
  describeCustomRuleTarget,
  doesRuleCoverTarget,
  forkUnifiedPolicyToPerChannel,
  isScopeTargetCoveredByMcp,
  mergePerChannelPolicyToUnified,
  normalizeDataMaskingChannelProfile,
  normalizeDataMaskingPolicy,
  normalizeMaskingScopeTargets,
  removeDeletedConnectionMaskingBindings,
  resolveAllConnectionsForMasking,
  resolveChannelMaskingProfile,
  sampleValueForCustomRule,
  syncChannelMaskingProfile,
  updateEditingMaskingProfile,
  type DataMaskingChannel,
  type DataMaskingChannelMode,
  type DataMaskingChannelProfile,
  type DataMaskingPolicy,
  type MaskingSampleStrings,
  type McpBuiltinMaskingRule,
  type McpBuiltinRuleId,
  type McpCustomMaskingRule,
  type McpMaskingAction,
  type McpMaskingScopeTarget,
} from "@/lib/mcp/mcpMasking";

const EMPTY_MCP_POLICY: Pick<McpGlobalPolicy, "readOnly" | "allowDangerousSql" | "allowedConnectionIds" | "allowedGroupIds" | "connectionPolicies" | "groupPolicies"> = {
  readOnly: false,
  allowDangerousSql: false,
  allowedConnectionIds: null,
  allowedGroupIds: [],
  connectionPolicies: [],
  groupPolicies: [],
};

const props = withDefaults(
  defineProps<{
    masking?: Partial<DataMaskingPolicy> | null;
    mcpPolicy?: McpGlobalPolicy | null;
    /** Legacy compatibility fallback for isolated component specs. */
    policy?: (McpGlobalPolicy & { masking?: Partial<DataMaskingPolicy> | null }) | null;
    layout: SidebarLayout;
    connections: readonly ConnectionConfig[];
    disabled?: boolean;
    focusChannel?: DataMaskingChannel | null;
    focusChannelRevision?: number;
    hasUnsaved?: boolean;
    loadDatabases?: (connection: ConnectionConfig) => Promise<string[]>;
  }>(),
  {
    masking: undefined,
    mcpPolicy: undefined,
    policy: undefined,
    disabled: false,
    focusChannel: null,
    focusChannelRevision: 0,
    hasUnsaved: false,
    loadDatabases: undefined,
  },
);

const emit = defineEmits<{
  "update:masking": [masking: DataMaskingPolicy];
  apply: [];
  discard: [];
}>();

const { t } = useI18n();

// Shared per-open reactive database session cache across all scope pickers & playground
const sharedDatabaseCache = reactive(new Map<string, string[]>());

const advancedExpanded = ref(false);
const syncHighlightWithPlayground = ref(false);
const playgroundTarget = ref<{ connectionId: string; database: string }>({ connectionId: "", database: "" });
const flashingRuleKey = ref<string | null>(null);
const playgroundRef = ref<InstanceType<typeof McpMaskingPlayground> | null>(null);

// Scope modal state (used for Built-in Rule Scope & Top Exempt Scope picker)
const scopeModal = ref<{ kind: "exempt"; draft: McpMaskingScopeTarget[] } | { kind: "builtin"; builtinId: McpBuiltinRuleId; scopeMode: "all" | "selected"; draft: McpMaskingScopeTarget[] } | null>(null);

// Draggable Custom Rule Dialog state
const ruleDialogOpen = ref(false);
const ruleDialogMode = ref<"create" | "edit" | "clone">("create");
const ruleDialogInitial = ref<Partial<McpCustomMaskingRule> | null>(null);

// Per-channel Tab & Merge-to-Unified Dialog state
const activeChannelTab = ref<DataMaskingChannel>(props.focusChannel ?? "mcp");
const mergeUnifiedModalOpen = ref(false);
const mergeBaselineChannel = ref<DataMaskingChannel>("mcp");

watch(
  [() => props.focusChannel, () => props.focusChannelRevision],
  ([channel]) => {
    if (channel === "mcp" || channel === "ai_chat") {
      activeChannelTab.value = channel;
    }
  },
  { immediate: true },
);

const masking = computed(() => normalizeDataMaskingPolicy(props.masking ?? props.policy?.masking));
const isPerChannel = computed(() => masking.value.channelMode === "per_channel");
const editingTarget = computed<"unified" | DataMaskingChannel>(() => (isPerChannel.value ? activeChannelTab.value : "unified"));
const mcpProfile = computed(() => resolveChannelMaskingProfile(masking.value, "mcp"));
const aiChatProfile = computed(() => resolveChannelMaskingProfile(masking.value, "ai_chat"));
const editingProfile = computed<DataMaskingChannelProfile>(() => (isPerChannel.value ? (activeChannelTab.value === "mcp" ? mcpProfile.value : aiChatProfile.value) : normalizeDataMaskingChannelProfile(masking.value)));

const effectiveMcpPolicy = computed(() => props.mcpPolicy ?? props.policy ?? EMPTY_MCP_POLICY);
const visibleConnections = computed(() => resolveAllConnectionsForMasking(effectiveMcpPolicy.value, props.layout, props.connections));
const visibleConnById = computed(() => new Map(visibleConnections.value.map((item) => [item.connection.id, item])));
const connNameById = computed(() => new Map(visibleConnections.value.map((item) => [item.connection.id, item.connection.name])));
const onlyMcpChannelActive = computed(() => (isPerChannel.value ? activeChannelTab.value === "mcp" : masking.value.enabled && masking.value.applyToMcp && !masking.value.applyToAiChat));
const defaultOnlyShowMcpOpen = computed(() => isPerChannel.value && activeChannelTab.value === "mcp");
const noChannelSelected = computed(() => !isPerChannel.value && masking.value.enabled && !masking.value.applyToMcp && !masking.value.applyToAiChat);
const stableHashCache = ref<Record<string, string>>({});

const localizedSamples = computed<MaskingSampleStrings>(() => ({
  fullName: t("settings.mcpMasking.sampleFullName"),
  address: t("settings.mcpMasking.sampleAddress"),
  memo: t("settings.mcpMasking.sampleMemo"),
  memoShort: t("settings.mcpMasking.sampleMemoShort"),
  generic: t("settings.mcpMasking.sampleGenericSensitive"),
}));

async function ensureBackendStableHashes(candidates: string[]) {
  const missing = [...new Set(candidates.filter((v) => Boolean(v) && !stableHashCache.value[v]))];
  if (!missing.length) return;
  try {
    const resolved = await api.computeDataMaskingHashes(missing);
    if (resolved && Object.keys(resolved).length > 0) {
      stableHashCache.value = { ...stableHashCache.value, ...resolved };
    }
  } catch {
    // Offline/unit-test environments fall back cleanly to deterministic preview hash
  }
}

watch(
  [masking, localizedSamples],
  ([current, samplesObj]) => {
    const profilesToCheck = current.channelMode === "per_channel" ? [resolveChannelMaskingProfile(current, "mcp"), resolveChannelMaskingProfile(current, "ai_chat")] : [normalizeDataMaskingChannelProfile(current)];
    const hasStableHash = profilesToCheck.some((p) => p.builtinRules.some((r) => r.action.type === "stable_hash") || p.customRules.some((r) => r.action.type === "stable_hash"));
    if (!hasStableHash) return;
    const samples: string[] = MCP_BUILTIN_PRESETS.map((p) => builtinPresetSampleValue(p.id, samplesObj));
    for (const p of profilesToCheck) {
      for (const rule of p.customRules) {
        samples.push(sampleValueForCustomRule(rule, samplesObj).value);
      }
    }
    void ensureBackendStableHashes(samples);
  },
  { immediate: true },
);

function countExemptScopeItems(targets: readonly McpMaskingScopeTarget[]): number {
  let count = 0;
  for (const target of targets) {
    count += target.databaseMode === "all" ? 1 : target.databases.length;
  }
  return count;
}

const deletedBindingCount = computed(() => countDeletedConnectionMaskingBindings(masking.value, visibleConnections.value));
const enabledBuiltinCount = computed(() => editingProfile.value.builtinRules.filter((r) => r.enabled).length);
const enabledCustomCount = computed(() => editingProfile.value.customRules.filter((r) => r.enabled).length);
const mcpEnabledRuleCount = computed(() => mcpProfile.value.builtinRules.filter((r) => r.enabled).length + mcpProfile.value.customRules.filter((r) => r.enabled).length);
const aiEnabledRuleCount = computed(() => aiChatProfile.value.builtinRules.filter((r) => r.enabled).length + aiChatProfile.value.customRules.filter((r) => r.enabled).length);
const mcpExemptCount = computed(() => countExemptScopeItems(mcpProfile.value.exemptScopes));
const aiExemptCount = computed(() => countExemptScopeItems(aiChatProfile.value.exemptScopes));

const activeChannelContextLabel = computed(() => {
  if (!isPerChannel.value) return t("settings.mcpMasking.modeUnified");
  return activeChannelTab.value === "mcp" ? t("settings.mcpMasking.channelMcpLabel") : t("settings.mcpMasking.channelAiLabel");
});

const masterCardTitle = computed(() => {
  if (!isPerChannel.value) return t("settings.mcpMasking.masterTitle");
  return activeChannelTab.value === "mcp" ? t("settings.mcpMasking.masterTitleMcp") : t("settings.mcpMasking.masterTitleAi");
});

const masterCardDescription = computed(() => {
  if (!isPerChannel.value) return t("settings.mcpMasking.masterDescription");
  return activeChannelTab.value === "mcp" ? t("settings.mcpMasking.masterDescriptionMcp") : t("settings.mcpMasking.masterDescriptionAi");
});

const defaultScopeHintText = computed(() => {
  if (!isPerChannel.value) return t("settings.mcpMasking.defaultScopeHint");
  return activeChannelTab.value === "mcp" ? t("settings.mcpMasking.defaultScopeHintMcp") : t("settings.mcpMasking.defaultScopeHintAi");
});

function updateMasking(partial: Partial<DataMaskingPolicy>) {
  if (props.disabled) return;
  emit("update:masking", normalizeDataMaskingPolicy({ ...masking.value, ...partial }));
}

function updateProfile(patch: Partial<DataMaskingChannelProfile>) {
  if (props.disabled) return;
  emit("update:masking", updateEditingMaskingProfile(masking.value, editingTarget.value, patch));
}

function onMasterEnabledToggle(enabled: boolean) {
  if (props.disabled) return;
  if (!isPerChannel.value && enabled && !masking.value.applyToMcp && !masking.value.applyToAiChat) {
    updateMasking({ enabled: true, applyToMcp: true, applyToAiChat: true });
    return;
  }
  updateProfile({ enabled });
}

function switchChannelMode(nextMode: DataMaskingChannelMode) {
  if (props.disabled || nextMode === masking.value.channelMode) return;
  if (nextMode === "per_channel") {
    emit("update:masking", forkUnifiedPolicyToPerChannel(masking.value));
    return;
  }
  mergeBaselineChannel.value = activeChannelTab.value;
  mergeUnifiedModalOpen.value = true;
}

function confirmMergeToUnified() {
  if (props.disabled) return;
  emit("update:masking", mergePerChannelPolicyToUnified(masking.value, mergeBaselineChannel.value));
  mergeUnifiedModalOpen.value = false;
}

function syncRulesFromOtherChannel() {
  if (props.disabled || !isPerChannel.value) return;
  emit("update:masking", syncChannelMaskingProfile(masking.value, activeChannelTab.value));
}

function cleanDeletedBindings() {
  if (props.disabled) return;
  emit("update:masking", removeDeletedConnectionMaskingBindings(masking.value, visibleConnections.value));
}

// ---------------------------------------------------------------------------
// Exempt Scope Chips & Modal
// ---------------------------------------------------------------------------

interface ExemptChip {
  key: string;
  connectionId: string;
  database?: string;
  label: string;
  deleted: boolean;
  mcpInactiveHint: boolean;
}

const exemptChips = computed<ExemptChip[]>(() => {
  const chips: ExemptChip[] = [];
  for (const target of editingProfile.value.exemptScopes) {
    const connItem = visibleConnById.value.get(target.connectionId);
    const deleted = !connItem;
    const name = connItem?.connection.name ?? target.connectionId;
    if (target.databaseMode === "all") {
      chips.push({
        key: `${target.connectionId}::*`,
        connectionId: target.connectionId,
        label: `${name} (${t("settings.mcpAccessTreeDatabaseScopeAll")})`,
        deleted,
        mcpInactiveHint: !deleted && onlyMcpChannelActive.value && !isScopeTargetCoveredByMcp(target, connItem),
      });
    } else {
      for (const db of target.databases) {
        const singleTarget: McpMaskingScopeTarget = { connectionId: target.connectionId, databaseMode: "selected", databases: [db] };
        chips.push({
          key: `${target.connectionId}::${db}`,
          connectionId: target.connectionId,
          database: db,
          label: `${name} / ${db}`,
          deleted,
          mcpInactiveHint: !deleted && onlyMcpChannelActive.value && !isScopeTargetCoveredByMcp(singleTarget, connItem),
        });
      }
    }
  }
  return chips;
});

function openExemptModal() {
  scopeModal.value = {
    kind: "exempt",
    draft: normalizeMaskingScopeTargets(editingProfile.value.exemptScopes),
  };
}

function removeExemptChip(chip: ExemptChip) {
  if (!chip.database) {
    updateProfile({ exemptScopes: editingProfile.value.exemptScopes.filter((s) => s.connectionId !== chip.connectionId) });
    return;
  }
  const next = editingProfile.value.exemptScopes
    .map((s) => {
      if (s.connectionId !== chip.connectionId || s.databaseMode !== "selected") return s;
      return { ...s, databases: s.databases.filter((d) => d !== chip.database) };
    })
    .filter((s) => s.databaseMode === "all" || s.databases.length > 0);
  updateProfile({ exemptScopes: next });
}

function openBuiltinScopeModal(rule: McpBuiltinMaskingRule) {
  scopeModal.value = {
    kind: "builtin",
    builtinId: rule.id,
    scopeMode: rule.scopeMode,
    draft: normalizeMaskingScopeTargets(rule.scopes),
  };
}

function applyScopeModal() {
  const modal = scopeModal.value;
  if (!modal) return;
  if (modal.kind === "exempt") {
    updateProfile({ exemptScopes: normalizeMaskingScopeTargets(modal.draft) });
  } else {
    const cleaned = normalizeMaskingScopeTargets(modal.draft);
    const mode = modal.scopeMode === "selected" && cleaned.length > 0 ? "selected" : "all";
    updateProfile({
      builtinRules: editingProfile.value.builtinRules.map((r) =>
        r.id === modal.builtinId
          ? {
              ...r,
              scopeMode: mode,
              scopes: mode === "selected" ? cleaned : [],
            }
          : r,
      ),
    });
  }
  scopeModal.value = null;
}

// ---------------------------------------------------------------------------
// Built-in Rules Formatting & Strategy Options
// ---------------------------------------------------------------------------

function builtinSampleValue(id: McpBuiltinRuleId): string {
  return builtinPresetSampleValue(id, localizedSamples.value);
}

function builtinPreviewOutput(rule: McpBuiltinMaskingRule): string {
  const sample = builtinSampleValue(rule.id);
  if (rule.action.type === "remove_column") return t("settings.mcpMasking.previewColumnRemoved");
  return applyMaskingActionToString(sample, rule.action, stableHashCache.value);
}

function builtinActionKey(action: McpMaskingAction): string {
  switch (action.type) {
    case "partial_mask":
      return `partial:${action.prefixKeep}:${action.suffixKeep}`;
    case "email_mask":
      return "email_mask";
    case "fixed_replace":
      return "fixed_replace";
    case "stable_hash":
      return "stable_hash";
    case "remove_column":
      return "remove_column";
    default:
      return "fixed_replace";
  }
}

function builtinStrategyOptions(id: McpBuiltinRuleId): Array<{ value: string; label: string; action: McpMaskingAction }> {
  const base: Array<{ value: string; label: string; action: McpMaskingAction }> = [];
  if (id === "phone" || id === "id_card") {
    base.push({
      value: "partial:3:4",
      label: t("settings.mcpMasking.strategyKeep3And4"),
      action: { type: "partial_mask", prefixKeep: 3, suffixKeep: 4, maskChar: "*" },
    });
  } else if (id === "bank_card") {
    base.push({
      value: "partial:4:4",
      label: t("settings.mcpMasking.strategyKeep4And4"),
      action: { type: "partial_mask", prefixKeep: 4, suffixKeep: 4, maskChar: "*" },
    });
  } else if (id === "email") {
    base.push({
      value: "email_mask",
      label: t("settings.mcpMasking.actionEmailMask"),
      action: { type: "email_mask" },
    });
  } else if (id === "full_name") {
    base.push({
      value: "partial:1:0",
      label: t("settings.mcpMasking.strategyKeepFirst1"),
      action: { type: "partial_mask", prefixKeep: 1, suffixKeep: 0, maskChar: "*" },
    });
  } else if (id === "address") {
    base.push({
      value: "partial:6:0",
      label: t("settings.mcpMasking.strategyKeepFirst6"),
      action: { type: "partial_mask", prefixKeep: 6, suffixKeep: 0, maskChar: "*" },
    });
  }
  base.push(
    {
      value: "fixed_replace",
      label: t("settings.mcpMasking.strategyFixedStars"),
      action: { type: "fixed_replace", replacement: "******" },
    },
    {
      value: "stable_hash",
      label: t("settings.mcpMasking.actionStableHash"),
      action: { type: "stable_hash" },
    },
    {
      value: "remove_column",
      label: t("settings.mcpMasking.actionRemoveColumn"),
      action: { type: "remove_column" },
    },
  );
  return base;
}

function setBuiltinEnabled(id: McpBuiltinRuleId, enabled: boolean) {
  updateProfile({
    builtinRules: editingProfile.value.builtinRules.map((r) => (r.id === id ? { ...r, enabled } : r)),
  });
}

function setBuiltinStrategy(id: McpBuiltinRuleId, optionValue: string) {
  const opt = builtinStrategyOptions(id).find((o) => o.value === optionValue);
  if (!opt) return;
  updateProfile({
    builtinRules: editingProfile.value.builtinRules.map((r) => (r.id === id ? { ...r, action: { ...opt.action } } : r)),
  });
}

// ---------------------------------------------------------------------------
// Custom Rules CRUD + Draggable Dialog
// ---------------------------------------------------------------------------

function openCreateCustomRule(prefill?: Partial<McpCustomMaskingRule>, editRule?: McpCustomMaskingRule) {
  if (editRule) {
    ruleDialogMode.value = "edit";
    ruleDialogInitial.value = { ...editRule };
  } else {
    ruleDialogMode.value = "create";
    ruleDialogInitial.value = prefill ? { ...prefill } : null;
  }
  ruleDialogOpen.value = true;
}

function openCloneCustomRule(rule: McpCustomMaskingRule) {
  ruleDialogMode.value = "clone";
  ruleDialogInitial.value = {
    ...rule,
    name: rule.name ? `${rule.name} (${t("common.copy")})` : undefined,
  };
  ruleDialogOpen.value = true;
}

function onSaveCustomRule(saved: McpCustomMaskingRule) {
  const existsIdx = editingProfile.value.customRules.findIndex((r) => r.id === saved.id);
  const nextRules = [...editingProfile.value.customRules];
  if (existsIdx >= 0 && ruleDialogMode.value === "edit") {
    nextRules[existsIdx] = saved;
  } else {
    nextRules.push(saved);
  }
  updateProfile({ customRules: nextRules });
}

function toggleCustomRule(id: string, enabled: boolean) {
  updateProfile({
    customRules: editingProfile.value.customRules.map((r) => (r.id === id ? { ...r, enabled } : r)),
  });
}

function deleteCustomRule(id: string) {
  updateProfile({
    customRules: editingProfile.value.customRules.filter((r) => r.id !== id),
  });
}

function getCustomRuleDesc(rule: McpCustomMaskingRule) {
  return describeCustomRuleTarget(rule);
}

function formatCustomTableBadge(tableCount: number): string {
  const label = t("settings.mcpMasking.targetTableBadge");
  return tableCount > 1 ? `${label}(${tableCount})` : label;
}

function formatCustomFieldBadge(rule: McpCustomMaskingRule, patternCount: number): string {
  if (rule.matchMode === "column_regex") return t("settings.mcpMasking.targetColRegexBadge");
  if (rule.matchMode === "value_regex") return t("settings.mcpMasking.targetValRegexBadge");
  const label = t("settings.mcpMasking.targetFieldBadge");
  return patternCount > 1 ? `${label}(${patternCount})` : label;
}

const SCOPE_TOOLTIP_DB_PREVIEW_LIMIT = 8;

interface RuleScopeSummaryGroup {
  connectionId: string;
  connectionName: string;
  databaseMode: "all" | "selected";
  databases: string[];
  deleted: boolean;
  mcpInactiveHint: boolean;
}

interface RuleScopeSummary {
  text: string;
  overview: string;
  groups: RuleScopeSummaryGroup[];
  hasDeleted: boolean;
  hasMcpInactiveHint: boolean;
}

function formatRuleScopeSummary(rule: { scopeMode: "all" | "selected"; scopes: readonly McpMaskingScopeTarget[] }): RuleScopeSummary {
  if (rule.scopeMode === "all") {
    return { text: t("settings.mcpAccessTreeScopeAll"), overview: "", groups: [], hasDeleted: false, hasMcpInactiveHint: false };
  }
  if (!rule.scopes.length) {
    return { text: t("settings.mcpMasking.scopeEmptyShort"), overview: "", groups: [], hasDeleted: false, hasMcpInactiveHint: false };
  }
  let hasDeleted = false;
  let hasMcpInactiveHint = false;
  let allCount = 0;
  let totalDatabases = 0;
  const groups: RuleScopeSummaryGroup[] = [];
  for (const s of rule.scopes) {
    const connItem = visibleConnById.value.get(s.connectionId);
    const connName = connNameById.value.get(s.connectionId);
    const name = connName ?? s.connectionId;
    const deleted = !connItem;
    const mcpInactiveHint = !deleted && onlyMcpChannelActive.value && !isScopeTargetCoveredByMcp(s, connItem);
    if (deleted) {
      hasDeleted = true;
    } else if (mcpInactiveHint) {
      hasMcpInactiveHint = true;
    }
    if (s.databaseMode === "all") {
      allCount += 1;
      groups.push({ connectionId: s.connectionId, connectionName: name, databaseMode: "all", databases: [], deleted, mcpInactiveHint });
    } else {
      totalDatabases += s.databases.length;
      groups.push({ connectionId: s.connectionId, connectionName: name, databaseMode: "selected", databases: s.databases, deleted, mcpInactiveHint });
    }
  }
  const overview =
    allCount > 0 && totalDatabases > 0
      ? t("settings.mcpMasking.scopeSummaryConnectionsMixed", { connections: groups.length, allCount, databases: totalDatabases })
      : allCount > 0
        ? t("settings.mcpMasking.scopeSummaryConnectionsAll", { connections: groups.length })
        : t("settings.mcpMasking.scopeSummaryConnectionsDbs", { connections: groups.length, databases: totalDatabases });

  let text: string;
  if (groups.length === 1) {
    const only = groups[0];
    if (only.databaseMode === "all") {
      text = only.connectionName;
    } else if (only.databases.length === 1) {
      text = `${only.connectionName} / ${only.databases[0]}`;
    } else {
      text = `${only.connectionName} · ${t("settings.mcpMasking.scopeGroupDbCount", { count: only.databases.length })}`;
    }
  } else {
    text = overview;
  }
  return { text, overview, groups, hasDeleted, hasMcpInactiveHint };
}

function formatActionBadgeLabel(action: McpMaskingAction): string {
  switch (action.type) {
    case "partial_mask":
      return t("settings.mcpMasking.actionSummaryPartial", { prefix: action.prefixKeep, suffix: action.suffixKeep });
    case "email_mask":
      return t("settings.mcpMasking.actionEmailMask");
    case "fixed_replace":
      return `${t("settings.mcpMasking.actionFixedReplaceShort")} "${action.replacement}"`;
    case "stable_hash":
      return t("settings.mcpMasking.actionStableHash");
    case "remove_column":
      return t("settings.mcpMasking.actionRemoveColumn");
    case "block_query":
      return t("settings.mcpMasking.actionBlockQuery");
    case "allow":
      return t("settings.mcpMasking.actionAllow");
  }
}

// ---------------------------------------------------------------------------
// Bidirectional Rule <-> Playground Highlight & Locate
// ---------------------------------------------------------------------------

function isRuleHighlightedForPlayground(rule: McpBuiltinMaskingRule | McpCustomMaskingRule): boolean {
  if (!syncHighlightWithPlayground.value) return true;
  if (!editingProfile.value.enabled) return false;
  return rule.enabled && doesRuleCoverTarget(rule, playgroundTarget.value.connectionId, playgroundTarget.value.database);
}

function locateRuleFromPlayground(ruleKey: string) {
  flashingRuleKey.value = ruleKey;
  const el = document.querySelector(`[data-mcp-masking-rule-row="${CSS.escape(ruleKey)}"]`);
  el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => {
    if (flashingRuleKey.value === ruleKey) flashingRuleKey.value = null;
  }, 1800);
}

function previewRuleInPlayground(rule: McpBuiltinMaskingRule | McpCustomMaskingRule) {
  let connId: string | undefined;
  let db: string | undefined;
  if (rule.scopeMode === "selected" && rule.scopes.length > 0) {
    connId = rule.scopes[0].connectionId;
    if (rule.scopes[0].databaseMode === "selected" && rule.scopes[0].databases.length > 0) {
      db = rule.scopes[0].databases[0].replace(/\*/g, "01");
    }
  }
  playgroundRef.value?.focusPlaygroundForRule(connId, db);
  const el = document.querySelector("[data-mcp-masking-playground]");
  el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
</script>

<template>
  <div class="space-y-4" data-mcp-data-masking-panel>
    <!-- Unsaved Draft Reminder Banner (sticky while scrolling; disappears once applied) -->
    <div
      v-if="hasUnsaved"
      role="status"
      class="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-50/95 px-3 py-2 text-xs text-amber-900 shadow-xs backdrop-blur-xs dark:bg-amber-950/90 dark:text-amber-100"
      data-data-masking-unsaved-banner
    >
      <div class="flex min-w-0 items-center gap-2">
        <AlertTriangle class="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span class="min-w-0">{{ t("settings.mcpMasking.unsavedBannerHint") }}</span>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-1.5">
        <Button type="button" variant="outline" size="sm" class="h-7 border-amber-500/40 bg-background/80 px-2.5 text-xs hover:bg-background" :disabled="disabled" data-data-masking-discard @click="emit('discard')">
          {{ t("settings.mcpMasking.unsavedDiscard") }}
        </Button>
        <Button type="button" size="sm" class="h-7 px-2.5 text-xs" :disabled="disabled" data-data-masking-apply-banner @click="emit('apply')">
          {{ t("settings.mcpMasking.unsavedApplyNow") }}
        </Button>
      </div>
    </div>

    <!-- Deleted-Connection Bindings Alert (only triggers when a bound connection was deleted from DBX) -->
    <div v-if="deletedBindingCount > 0" role="alert" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-mcp-masking-stale-banner>
      <div class="flex items-center gap-2">
        <AlertTriangle class="size-3.5 shrink-0" />
        <span>{{ t("settings.mcpMasking.deletedBindingsAlert", { count: deletedBindingCount }) }}</span>
      </div>
      <Button type="button" variant="outline" size="sm" class="h-7 text-xs" :disabled="disabled" @click="cleanDeletedBindings">
        {{ t("settings.mcpMasking.cleanStaleBindingsButton") }}
      </Button>
    </div>

    <!-- 0. Configuration Mode Switcher Strip (Unified vs Per-Channel) -->
    <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background px-4 py-3" data-mcp-masking-mode-bar>
      <div class="flex min-w-0 items-center gap-2.5">
        <Shield class="size-4 shrink-0 text-primary" />
        <div class="min-w-0">
          <div class="text-sm font-semibold">{{ t("settings.dataMaskingTab") }}</div>
          <p class="text-xs text-muted-foreground">
            {{ isPerChannel ? t("settings.mcpMasking.modePerChannelSubtitle") : t("settings.mcpMasking.modeUnifiedSubtitle") }}
          </p>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <span class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.configModeLabel") }}</span>
        <div class="inline-flex rounded-md border bg-muted/50 p-0.5" data-mcp-masking-mode-toggle>
          <div
            class="inline-flex cursor-pointer items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-all"
            :class="[!isPerChannel ? 'bg-background text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground', disabled ? 'pointer-events-none opacity-50' : '']"
            @click="!disabled && switchChannelMode('unified')"
          >
            <button type="button" class="cursor-pointer border-0 bg-transparent p-0 font-inherit text-inherit" :disabled="disabled" data-mcp-masking-mode-btn="unified" @click.stop="switchChannelMode('unified')">
              {{ t("settings.mcpMasking.modeUnified") }}
            </button>
            <span class="inline-flex items-center" data-mcp-masking-mode-help="unified" @click.stop>
              <HelpTooltip :label="t('settings.mcpMasking.modeUnifiedHelp')" side="bottom" trigger-class="text-current opacity-65 hover:opacity-100" content-class="w-max max-w-[min(340px,calc(100vw-32px))]" />
            </span>
          </div>

          <div
            class="inline-flex cursor-pointer items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-all"
            :class="[isPerChannel ? 'bg-background text-primary shadow-xs' : 'text-muted-foreground hover:text-foreground', disabled ? 'pointer-events-none opacity-50' : '']"
            @click="!disabled && switchChannelMode('per_channel')"
          >
            <button type="button" class="cursor-pointer border-0 bg-transparent p-0 font-inherit text-inherit" :disabled="disabled" data-mcp-masking-mode-btn="per_channel" @click.stop="switchChannelMode('per_channel')">
              {{ t("settings.mcpMasking.modePerChannel") }}
            </button>
            <span class="inline-flex items-center" data-mcp-masking-mode-help="per_channel" @click.stop>
              <HelpTooltip :label="t('settings.mcpMasking.modePerChannelHelp')" side="bottom" trigger-class="text-current opacity-65 hover:opacity-100" content-class="w-max max-w-[min(360px,calc(100vw-32px))]" />
            </span>
          </div>
        </div>
      </div>
    </div>

    <!-- Per-Channel Independent Tabs (aligned with MCP page TabsList style) -->
    <Tabs v-if="isPerChannel" v-model="activeChannelTab" data-mcp-masking-channel-tabs>
      <TabsList class="grid h-9 w-full grid-cols-2">
        <TabsTrigger value="mcp" class="gap-2" data-mcp-masking-channel-tab="mcp">
          <span class="size-2 shrink-0 rounded-full" :class="mcpProfile.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/40'" />
          <span>{{ t("settings.mcpMasking.channelMcpLabel") }}</span>
          <span class="rounded-full bg-foreground/[0.07] px-1.5 py-0 text-[11px] font-medium tabular-nums">
            {{ mcpEnabledRuleCount }}
          </span>
        </TabsTrigger>

        <TabsTrigger value="ai_chat" class="gap-2" data-mcp-masking-channel-tab="ai_chat">
          <span class="size-2 shrink-0 rounded-full" :class="aiChatProfile.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/40'" />
          <span>{{ t("settings.mcpMasking.channelAiLabel") }}</span>
          <span class="rounded-full bg-foreground/[0.07] px-1.5 py-0 text-[11px] font-medium tabular-nums">
            {{ aiEnabledRuleCount }}
          </span>
        </TabsTrigger>
      </TabsList>
    </Tabs>

    <!-- 1. Master Control Card -->
    <section class="space-y-3 rounded-lg border bg-background p-4">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center gap-2">
            <Shield class="size-4 shrink-0 text-primary" />
            <Label for="mcp-masking-enabled" class="text-sm font-semibold">{{ masterCardTitle }}</Label>
            <Badge :variant="editingProfile.enabled && !noChannelSelected ? 'default' : 'outline'" class="text-[11px]">
              {{ editingProfile.enabled ? t("settings.mcpMasking.statusEnabled") : t("settings.mcpMasking.statusDisabled") }}
            </Badge>
          </div>
          <p class="text-xs leading-relaxed text-muted-foreground">{{ masterCardDescription }}</p>
          <p class="text-[11px] text-muted-foreground">
            {{
              t("settings.mcpMasking.masterSummary", {
                builtin: enabledBuiltinCount,
                custom: enabledCustomCount,
                connections: visibleConnections.length,
              })
            }}
          </p>
        </div>

        <div class="flex shrink-0 items-center gap-3">
          <Button v-if="isPerChannel" type="button" variant="outline" size="sm" class="h-7 gap-1.5 text-xs" :disabled="disabled" data-mcp-masking-sync-other-channel @click="syncRulesFromOtherChannel">
            <ArrowLeftRight class="size-3" />
            {{ activeChannelTab === "mcp" ? t("settings.mcpMasking.syncFromAiToMcp") : t("settings.mcpMasking.syncFromMcpToAi") }}
          </Button>
          <Switch id="mcp-masking-enabled" :model-value="editingProfile.enabled" :disabled="disabled" data-mcp-masking-master-switch @update:model-value="onMasterEnabledToggle(Boolean($event))" />
        </div>
      </div>

      <!-- Effective Channels Multi-Select Row (shown ONLY in Unified mode) -->
      <div v-if="!isPerChannel" class="space-y-2 border-t pt-3" data-mcp-masking-effective-channels>
        <div class="flex flex-wrap items-center gap-3 text-xs">
          <span class="font-medium text-muted-foreground">{{ t("settings.mcpMasking.channelsLabel") }}</span>

          <label class="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 transition-colors" :class="masking.applyToMcp ? 'border-primary/40 bg-primary/[0.04] text-foreground' : 'bg-muted/20 text-muted-foreground'" data-mcp-masking-channel-mcp>
            <input type="checkbox" class="m-0 size-3.5 shrink-0" :checked="masking.applyToMcp" :disabled="disabled" @change="updateMasking({ applyToMcp: ($event.target as HTMLInputElement).checked })" />
            <span class="font-medium">{{ t("settings.mcpMasking.channelMcpLabel") }}</span>
            <span class="hidden text-[11px] text-muted-foreground sm:inline">{{ t("settings.mcpMasking.channelMcpDesc") }}</span>
          </label>

          <label class="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 transition-colors" :class="masking.applyToAiChat ? 'border-primary/40 bg-primary/[0.04] text-foreground' : 'bg-muted/20 text-muted-foreground'" data-mcp-masking-channel-ai>
            <input type="checkbox" class="m-0 size-3.5 shrink-0" :checked="masking.applyToAiChat" :disabled="disabled" @change="updateMasking({ applyToAiChat: ($event.target as HTMLInputElement).checked })" />
            <span class="font-medium">{{ t("settings.mcpMasking.channelAiLabel") }}</span>
            <span class="hidden text-[11px] text-muted-foreground sm:inline">{{ t("settings.mcpMasking.channelAiDesc") }}</span>
          </label>
        </div>

        <div v-if="noChannelSelected" role="alert" class="flex items-center gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" data-mcp-masking-no-channel-warning>
          <AlertTriangle class="size-3.5 shrink-0" />
          <span>{{ t("settings.mcpMasking.noChannelSelectedWarning") }}</span>
        </div>
      </div>

      <!-- Default Scope & Lightweight Exempt Capsules -->
      <div class="space-y-2 border-t pt-3">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="text-muted-foreground">{{ defaultScopeHintText }}</span>
          <Button type="button" variant="outline" size="sm" class="h-7 gap-1 text-xs" :disabled="disabled || !visibleConnections.length" data-mcp-masking-add-exempt @click="openExemptModal">
            <Plus class="size-3" />
            {{ t("settings.mcpMasking.addExemptButton") }}
          </Button>
        </div>

        <div v-if="exemptChips.length > 0" class="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
          <span class="text-muted-foreground">{{ t("settings.mcpMasking.exemptLabel") }}</span>
          <span
            v-for="chip in exemptChips"
            :key="chip.key"
            class="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs"
            :class="chip.deleted ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200' : chip.mcpInactiveHint ? 'border-dashed bg-muted/35 text-muted-foreground' : 'bg-muted/50'"
            :title="chip.deleted ? t('settings.mcpMasking.scopeConnectionDeletedHint') : chip.mcpInactiveHint ? t('settings.mcpMasking.scopeNotOpenToMcpGentleHint') : chip.label"
          >
            <Server v-if="!chip.database" class="size-3 shrink-0 text-muted-foreground" />
            <Database v-else class="size-3 shrink-0 text-muted-foreground" />
            <span class="font-mono text-[11px]">{{ chip.label }}</span>
            <button type="button" class="text-muted-foreground hover:text-destructive" :disabled="disabled" @click="removeExemptChip(chip)">
              <X class="size-3" />
            </button>
          </span>
        </div>
      </div>

      <!-- Collapsible Advanced Security Options -->
      <div class="border-t pt-2.5">
        <button type="button" class="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground" @click="advancedExpanded = !advancedExpanded">
          <ChevronDown v-if="advancedExpanded" class="size-3.5" />
          <ChevronRight v-else class="size-3.5" />
          {{ t("settings.mcpMasking.advancedTitle") }}
        </button>

        <div v-if="advancedExpanded" class="mt-2.5 space-y-2 pl-5 text-xs">
          <label class="flex items-start gap-2">
            <input type="checkbox" class="mt-0.5 size-3.5 shrink-0" :checked="editingProfile.resolveSqlSourceColumns" :disabled="disabled" @change="updateProfile({ resolveSqlSourceColumns: ($event.target as HTMLInputElement).checked })" />
            <div>
              <span class="font-medium">{{ t("settings.mcpMasking.advResolveSqlLineage") }}</span>
              <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.advResolveSqlLineageDesc") }}</p>
            </div>
          </label>

          <label class="flex items-start gap-2">
            <input type="checkbox" class="mt-0.5 size-3.5 shrink-0" :checked="editingProfile.maskStructuredJson" :disabled="disabled" @change="updateProfile({ maskStructuredJson: ($event.target as HTMLInputElement).checked })" />
            <div>
              <span class="font-medium">{{ t("settings.mcpMasking.advMaskJson") }}</span>
              <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.advMaskJsonDesc") }}</p>
            </div>
          </label>

          <label class="flex items-start gap-2">
            <input type="checkbox" class="mt-0.5 size-3.5 shrink-0" :checked="editingProfile.strictMode" :disabled="disabled" @change="updateProfile({ strictMode: ($event.target as HTMLInputElement).checked })" />
            <div>
              <span class="font-medium">{{ t("settings.mcpMasking.advStrictMode") }}</span>
              <p class="text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.advStrictModeDesc") }}</p>
            </div>
          </label>
        </div>
      </div>
    </section>

    <!-- 2. Built-in Common Rules -->
    <section class="space-y-3 rounded-lg border bg-background p-4">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-sm font-semibold">{{ t("settings.mcpMasking.builtinSectionTitle") }}</h3>
          <Badge v-if="isPerChannel" variant="outline" class="text-[10px] font-normal" :class="activeChannelTab === 'ai_chat' ? 'border-violet-500/30 text-violet-700 dark:text-violet-300' : 'border-primary/30 text-primary'">
            {{ activeChannelContextLabel }}
          </Badge>
        </div>
        <p class="mt-0.5 text-xs text-muted-foreground">{{ t("settings.mcpMasking.builtinSectionDesc") }}</p>
      </div>

      <div class="divide-y rounded-md border">
        <div
          v-for="rule in editingProfile.builtinRules"
          :key="rule.id"
          :data-mcp-masking-rule-row="`builtin:${rule.id}`"
          class="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs transition-all"
          :class="[flashingRuleKey === `builtin:${rule.id}` ? 'bg-primary/10 ring-1 ring-primary' : '', !isRuleHighlightedForPlayground(rule) ? 'opacity-45' : '']"
        >
          <div class="flex min-w-0 flex-1 basis-72 items-center gap-2">
            <!-- Col 1: Switch + Fixed-width Rule Title -->
            <div class="flex w-40 shrink-0 items-center gap-2.5 sm:w-44">
              <Switch :model-value="rule.enabled" :disabled="disabled" @update:model-value="setBuiltinEnabled(rule.id, Boolean($event))" />
              <span class="truncate font-medium" :title="t(`settings.mcpMasking.builtin.${rule.id}.title`)">{{ t(`settings.mcpMasking.builtin.${rule.id}.title`) }}</span>
            </div>

            <!-- Col 2: Dedicated aligned Match Rule Help Icon column (hover popover) -->
            <div class="flex w-6 shrink-0 items-center justify-center" data-mcp-masking-builtin-help>
              <HelpTooltip :label="t(`settings.mcpMasking.builtin.${rule.id}.matchHint`)" side="right" content-class="w-max max-w-[min(380px,calc(100vw-32px))]" />
            </div>

            <!-- Col 3: Aligned Sample Transformation Preview -->
            <p class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" :title="`${builtinSampleValue(rule.id)} → ${builtinPreviewOutput(rule)}`">
              {{ builtinSampleValue(rule.id) }} → <span class="font-medium text-foreground">{{ builtinPreviewOutput(rule) }}</span>
            </p>
          </div>

          <!-- Col 4: Unified Right Controls (Playground button FIRST, aligned with Custom Rules below) -->
          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="icon" class="size-7 shrink-0 text-muted-foreground hover:text-foreground" :title="t('settings.mcpMasking.testInPlayground')" @click="previewRuleInPlayground(rule)">
              <FlaskConical class="size-3.5" />
            </Button>

            <!-- Target Scope Button -->
            <LightTooltip
              :text="formatRuleScopeSummary(rule).overview || formatRuleScopeSummary(rule).text"
              :disabled="rule.scopeMode === 'all' || !formatRuleScopeSummary(rule).groups.length"
              side="top"
              :side-offset="8"
              :delay="150"
              surface="popover"
              content-class="w-[min(420px,calc(100vw-32px))] border border-border shadow-lg"
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="h-7 min-w-32 max-w-48 justify-start gap-1.5 px-2.5 text-xs"
                :class="
                  formatRuleScopeSummary(rule).hasDeleted ? 'border-amber-500/40 text-amber-800 dark:text-amber-200' : formatRuleScopeSummary(rule).hasMcpInactiveHint ? 'border-dashed text-muted-foreground' : rule.scopeMode === 'selected' ? 'border-primary/40 text-primary' : 'text-muted-foreground'
                "
                :disabled="disabled"
                @click="openBuiltinScopeModal(rule)"
              >
                <Globe v-if="rule.scopeMode === 'all'" class="size-3 shrink-0" />
                <Target v-else class="size-3 shrink-0" />
                <span class="truncate">{{ formatRuleScopeSummary(rule).text }}</span>
              </Button>
              <template #content>
                <div class="text-xs" data-mcp-masking-scope-tooltip>
                  <div class="flex items-center gap-1.5 border-b border-border/70 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                    <Target class="size-3 shrink-0 text-primary" />
                    <span class="truncate">{{ formatRuleScopeSummary(rule).overview }}</span>
                  </div>
                  <div class="max-h-72 space-y-2 overflow-y-auto p-2.5">
                    <div
                      v-for="group in formatRuleScopeSummary(rule).groups"
                      :key="group.connectionId"
                      class="rounded-md border p-2"
                      :class="group.deleted ? 'border-amber-500/40 bg-amber-500/10' : group.mcpInactiveHint ? 'border-dashed border-border/80 bg-muted/20' : 'border-border/70 bg-muted/25'"
                      :data-mcp-masking-scope-tooltip-group="group.connectionId"
                    >
                      <div class="flex items-center justify-between gap-2">
                        <span class="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-semibold text-foreground">
                          <Server class="size-3 shrink-0 text-muted-foreground" />
                          <span class="truncate">{{ group.connectionName }}</span>
                        </span>
                        <span class="shrink-0 rounded border border-border/60 bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {{ group.databaseMode === "all" ? t("settings.mcpAccessTreeDatabaseScopeAll") : t("settings.mcpMasking.scopeGroupDbCount", { count: group.databases.length }) }}
                        </span>
                      </div>
                      <div v-if="group.databases.length" class="mt-1.5 flex flex-wrap items-center gap-1">
                        <code v-for="db in group.databases.slice(0, SCOPE_TOOLTIP_DB_PREVIEW_LIMIT)" :key="`${group.connectionId}::${db}`" class="max-w-full truncate rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground/90">
                          {{ db }}
                        </code>
                        <span v-if="group.databases.length > SCOPE_TOOLTIP_DB_PREVIEW_LIMIT" class="rounded border border-dashed border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground"> +{{ group.databases.length - SCOPE_TOOLTIP_DB_PREVIEW_LIMIT }} </span>
                      </div>
                    </div>
                    <p v-if="formatRuleScopeSummary(rule).hasDeleted" class="text-[11px] text-amber-700 dark:text-amber-300">
                      {{ t("settings.mcpMasking.scopeConnectionDeletedHint") }}
                    </p>
                    <p v-if="formatRuleScopeSummary(rule).hasMcpInactiveHint" class="text-[11px] text-muted-foreground">
                      {{ t("settings.mcpMasking.scopeNotOpenToMcpGentleHint") }}
                    </p>
                  </div>
                </div>
              </template>
            </LightTooltip>

            <!-- Strategy Selector -->
            <Select :model-value="builtinActionKey(rule.action)" :disabled="disabled" @update:model-value="setBuiltinStrategy(rule.id, String($event))">
              <SelectTrigger class="h-7 w-36 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="opt in builtinStrategyOptions(rule.id)" :key="opt.value" :value="opt.value">
                  {{ opt.label }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. Custom Masking Rules -->
    <section class="space-y-3 rounded-lg border bg-background p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-sm font-semibold">{{ t("settings.mcpMasking.customSectionTitle") }}</h3>
            <Badge v-if="isPerChannel" variant="outline" class="text-[10px] font-normal" :class="activeChannelTab === 'ai_chat' ? 'border-violet-500/30 text-violet-700 dark:text-violet-300' : 'border-primary/30 text-primary'">
              {{ activeChannelContextLabel }}
            </Badge>
          </div>
          <p class="mt-0.5 text-xs text-muted-foreground">{{ t("settings.mcpMasking.customSectionDesc") }}</p>
        </div>
        <Button type="button" size="sm" class="h-8 gap-1.5 text-xs" :disabled="disabled" data-mcp-masking-add-custom @click="openCreateCustomRule()">
          <Plus class="size-3.5" />
          {{ t("settings.mcpMasking.addCustomRuleButton") }}
        </Button>
      </div>

      <div v-if="editingProfile.customRules.length" class="divide-y rounded-md border">
        <div
          v-for="rule in editingProfile.customRules"
          :key="rule.id"
          :data-mcp-masking-rule-row="`custom:${rule.id}`"
          class="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs transition-all sm:flex-nowrap"
          :class="[flashingRuleKey === `custom:${rule.id}` ? 'bg-primary/10 ring-1 ring-primary' : '', !isRuleHighlightedForPlayground(rule) ? 'opacity-45' : '']"
        >
          <div class="flex min-w-0 flex-1 items-center gap-2.5">
            <Switch class="shrink-0" :model-value="rule.enabled" :disabled="disabled" @update:model-value="toggleCustomRule(rule.id, Boolean($event))" />

            <LightTooltip :text="getCustomRuleDesc(rule).compactTarget" side="top" :side-offset="10" :delay="120" surface="popover" content-class="w-max max-w-[min(420px,calc(100vw-32px))] border border-border shadow-lg">
              <div class="inline-flex max-w-full min-w-0 items-center gap-1.5" data-mcp-masking-custom-rule-target>
                <span v-if="getCustomRuleDesc(rule).tableTokens.length" class="inline-flex max-w-44 min-w-14 shrink items-center gap-1 rounded border border-border/80 bg-muted/45 px-1.5 py-0.5 sm:max-w-56" data-mcp-masking-custom-table-pill>
                  <span class="shrink-0 text-[10px] font-medium text-muted-foreground">
                    {{ formatCustomTableBadge(getCustomRuleDesc(rule).tableTokens.length) }}
                  </span>
                  <code class="min-w-0 truncate font-mono text-[11px] font-medium text-foreground/90">
                    {{ getCustomRuleDesc(rule).tableInlineText }}
                  </code>
                </span>

                <span class="inline-flex min-w-14 shrink items-center gap-1 rounded border border-primary/20 bg-primary/[0.04] px-1.5 py-0.5" :class="getCustomRuleDesc(rule).tableTokens.length ? 'max-w-48 sm:max-w-60' : 'max-w-64 sm:max-w-96'" data-mcp-masking-custom-field-pill>
                  <span class="shrink-0 text-[10px] font-medium text-primary/85">
                    {{ formatCustomFieldBadge(rule, getCustomRuleDesc(rule).patternTokens.length) }}
                  </span>
                  <code class="min-w-0 truncate font-mono text-xs font-semibold text-foreground">
                    {{ getCustomRuleDesc(rule).patternInlineText }}
                  </code>
                </span>

                <span v-if="rule.name" class="max-w-36 min-w-10 shrink truncate text-muted-foreground sm:max-w-48" data-mcp-masking-custom-rule-name> ({{ rule.name }}) </span>
              </div>

              <template #content>
                <div class="space-y-2 p-2.5 text-xs leading-relaxed" data-mcp-masking-custom-rule-tooltip>
                  <p v-if="rule.name" class="break-words font-medium text-foreground">
                    {{ rule.name }}
                  </p>

                  <div v-if="getCustomRuleDesc(rule).tableTokens.length" class="space-y-1">
                    <div class="text-[11px] font-medium text-muted-foreground">{{ t("settings.mcpMasking.targetTableBadge") }} ({{ getCustomRuleDesc(rule).tableTokens.length }})</div>
                    <div class="flex flex-wrap gap-1">
                      <code v-for="(tbl, idx) in getCustomRuleDesc(rule).tableTokens" :key="`tbl-${idx}-${tbl}`" class="max-w-full break-all rounded border border-border/80 bg-muted/55 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                        {{ tbl }}
                      </code>
                    </div>
                  </div>

                  <div class="space-y-1">
                    <div class="text-[11px] font-medium text-muted-foreground">
                      <template v-if="rule.matchMode === 'column_wildcard'"> {{ t("settings.mcpMasking.targetFieldBadge") }} ({{ getCustomRuleDesc(rule).patternTokens.length }}) </template>
                      <template v-else-if="rule.matchMode === 'column_regex'">
                        {{ t("settings.mcpMasking.matchModeColumnRegex") }}
                      </template>
                      <template v-else>
                        {{ t("settings.mcpMasking.matchModeValueRegex") }}
                      </template>
                    </div>
                    <div v-if="rule.matchMode === 'column_wildcard'" class="flex flex-wrap gap-1">
                      <code v-for="(pat, idx) in getCustomRuleDesc(rule).patternTokens" :key="`pat-${idx}-${pat}`" class="max-w-full break-all rounded border border-primary/25 bg-primary/[0.06] px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
                        {{ pat }}
                      </code>
                    </div>
                    <code v-else class="block max-w-full break-all rounded border border-primary/25 bg-primary/[0.06] px-2 py-1 font-mono text-[11px] font-medium text-foreground">
                      {{ rule.pattern }}
                    </code>
                  </div>
                </div>
              </template>
            </LightTooltip>
          </div>

          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <LightTooltip
                :text="formatRuleScopeSummary(rule).overview || formatRuleScopeSummary(rule).text"
                :disabled="rule.scopeMode === 'all' || !formatRuleScopeSummary(rule).groups.length"
                side="top"
                :side-offset="8"
                :delay="150"
                surface="popover"
                content-class="w-[min(420px,calc(100vw-32px))] border border-border shadow-lg"
              >
                <Badge
                  variant="outline"
                  class="max-w-52 gap-1 text-[10px] font-normal"
                  :class="
                    formatRuleScopeSummary(rule).hasDeleted
                      ? 'border-amber-500/40 text-amber-800 dark:text-amber-200'
                      : formatRuleScopeSummary(rule).hasMcpInactiveHint
                        ? 'border-dashed text-muted-foreground'
                        : rule.scopeMode === 'selected'
                          ? 'border-primary/30 bg-primary/[0.04] text-primary'
                          : 'text-muted-foreground'
                  "
                >
                  <Globe v-if="rule.scopeMode === 'all'" class="size-2.5 shrink-0" />
                  <Target v-else class="size-2.5 shrink-0" />
                  <span class="truncate">{{ formatRuleScopeSummary(rule).text }}</span>
                </Badge>
                <template #content>
                  <div class="text-xs" data-mcp-masking-scope-tooltip>
                    <div class="flex items-center gap-1.5 border-b border-border/70 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                      <Target class="size-3 shrink-0 text-primary" />
                      <span class="truncate">{{ formatRuleScopeSummary(rule).overview }}</span>
                    </div>
                    <div class="max-h-72 space-y-2 overflow-y-auto p-2.5">
                      <div
                        v-for="group in formatRuleScopeSummary(rule).groups"
                        :key="group.connectionId"
                        class="rounded-md border p-2"
                        :class="group.deleted ? 'border-amber-500/40 bg-amber-500/10' : group.mcpInactiveHint ? 'border-dashed border-border/80 bg-muted/20' : 'border-border/70 bg-muted/25'"
                        :data-mcp-masking-scope-tooltip-group="group.connectionId"
                      >
                        <div class="flex items-center justify-between gap-2">
                          <span class="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-semibold text-foreground">
                            <Server class="size-3 shrink-0 text-muted-foreground" />
                            <span class="truncate">{{ group.connectionName }}</span>
                          </span>
                          <span class="shrink-0 rounded border border-border/60 bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {{ group.databaseMode === "all" ? t("settings.mcpAccessTreeDatabaseScopeAll") : t("settings.mcpMasking.scopeGroupDbCount", { count: group.databases.length }) }}
                          </span>
                        </div>
                        <div v-if="group.databases.length" class="mt-1.5 flex flex-wrap items-center gap-1">
                          <code v-for="db in group.databases.slice(0, SCOPE_TOOLTIP_DB_PREVIEW_LIMIT)" :key="`${group.connectionId}::${db}`" class="max-w-full truncate rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground/90">
                            {{ db }}
                          </code>
                          <span v-if="group.databases.length > SCOPE_TOOLTIP_DB_PREVIEW_LIMIT" class="rounded border border-dashed border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                            +{{ group.databases.length - SCOPE_TOOLTIP_DB_PREVIEW_LIMIT }}
                          </span>
                        </div>
                      </div>
                      <p v-if="formatRuleScopeSummary(rule).hasDeleted" class="text-[11px] text-amber-700 dark:text-amber-300">
                        {{ t("settings.mcpMasking.scopeConnectionDeletedHint") }}
                      </p>
                      <p v-if="formatRuleScopeSummary(rule).hasMcpInactiveHint" class="text-[11px] text-muted-foreground">
                        {{ t("settings.mcpMasking.scopeNotOpenToMcpGentleHint") }}
                      </p>
                    </div>
                  </div>
                </template>
              </LightTooltip>

              <LightTooltip :text="formatActionBadgeLabel(rule.action)" :disabled="rule.action.type !== 'fixed_replace' || rule.action.replacement.length <= 14" side="top" :side-offset="8" :delay="150" content-class="max-w-[320px] break-all">
                <Badge variant="outline" class="max-w-40 text-[10px] font-normal" :class="rule.action.type === 'allow' ? 'border-emerald-500/40 bg-emerald-500/[0.06] text-emerald-700 dark:text-emerald-300' : ''">
                  <span class="truncate">{{ formatActionBadgeLabel(rule.action) }}</span>
                </Badge>
              </LightTooltip>
            </div>

            <span class="hidden h-3.5 w-px bg-border/60 sm:inline-block" aria-hidden="true" />

            <div class="flex shrink-0 items-center gap-1">
              <Button type="button" variant="ghost" size="icon" class="size-7 text-muted-foreground hover:text-foreground" :title="t('settings.mcpMasking.testInPlayground')" @click="previewRuleInPlayground(rule)">
                <FlaskConical class="size-3.5" />
              </Button>
              <Button type="button" variant="ghost" size="sm" class="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground" :disabled="disabled" @click="openCloneCustomRule(rule)">
                <Copy class="size-3" />
                {{ t("common.copy") }}
              </Button>
              <Button type="button" variant="ghost" size="sm" class="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground" :disabled="disabled" @click="openCreateCustomRule(undefined, rule)">
                <Pencil class="size-3" />
                {{ t("common.edit") }}
              </Button>
              <Button type="button" variant="ghost" size="icon" class="size-7 text-muted-foreground hover:text-destructive" :disabled="disabled" :aria-label="t('common.delete')" @click="deleteCustomRule(rule.id)">
                <Trash2 class="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="rounded-md border border-dashed px-4 py-5 text-center text-xs text-muted-foreground">
        {{ t("settings.mcpMasking.customEmptyHint") }}
      </div>
    </section>

    <!-- 4. Interactive Data Masking Playground -->
    <McpMaskingPlayground
      ref="playgroundRef"
      :masking="editingProfile"
      :editing-channel="editingTarget"
      :visible-connections="visibleConnections"
      :disabled="disabled"
      :sync-highlight="syncHighlightWithPlayground"
      :has-unsaved="hasUnsaved"
      :load-databases="loadDatabases"
      :database-cache="sharedDatabaseCache"
      :stable-hashes="stableHashCache"
      @update:masking="updateProfile($event)"
      @update:sync-highlight="syncHighlightWithPlayground = $event"
      @update:target="playgroundTarget = $event"
      @locate-rule="locateRuleFromPlayground"
      @open-rule-dialog="openCreateCustomRule"
    />

    <!-- Draggable Non-Dimming Custom Rule Dialog -->
    <McpMaskingRuleDialog
      v-model:open="ruleDialogOpen"
      :mode="ruleDialogMode"
      :initial-rule="ruleDialogInitial"
      :visible-connections="visibleConnections"
      :only-mcp-channel-active="onlyMcpChannelActive"
      :default-only-show-mcp-open="defaultOnlyShowMcpOpen"
      :load-databases="loadDatabases"
      :database-cache="sharedDatabaseCache"
      :stable-hashes="stableHashCache"
      @save="onSaveCustomRule"
    />

    <!-- Merge Back to Unified Confirmation Modal -->
    <Dialog :open="mergeUnifiedModalOpen" @update:open="!$event && (mergeUnifiedModalOpen = false)">
      <DialogContent class="sm:max-w-md" data-mcp-masking-merge-modal>
        <DialogHeader>
          <DialogTitle>{{ t("settings.mcpMasking.mergeModalTitle") }}</DialogTitle>
          <DialogDescription>{{ t("settings.mcpMasking.mergeModalDesc") }}</DialogDescription>
        </DialogHeader>

        <div class="space-y-2.5 py-1 text-xs">
          <label class="flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors" :class="mergeBaselineChannel === 'mcp' ? 'border-primary/50 bg-primary/[0.04]' : 'hover:bg-muted/40'" data-mcp-masking-merge-option="mcp">
            <input v-model="mergeBaselineChannel" type="radio" value="mcp" class="mt-0.5 m-0" />
            <div class="space-y-0.5">
              <div class="font-semibold text-foreground">{{ t("settings.mcpMasking.mergeKeepMcpTitle") }}</div>
              <div class="text-[11px] text-muted-foreground">
                {{
                  t("settings.mcpMasking.mergeChannelSummary", {
                    status: mcpProfile.enabled ? t("settings.mcpMasking.statusEnabled") : t("settings.mcpMasking.statusDisabled"),
                    rules: mcpEnabledRuleCount,
                    exempts: mcpExemptCount,
                  })
                }}
              </div>
            </div>
          </label>

          <label class="flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors" :class="mergeBaselineChannel === 'ai_chat' ? 'border-primary/50 bg-primary/[0.04]' : 'hover:bg-muted/40'" data-mcp-masking-merge-option="ai_chat">
            <input v-model="mergeBaselineChannel" type="radio" value="ai_chat" class="mt-0.5 m-0" />
            <div class="space-y-0.5">
              <div class="font-semibold text-foreground">{{ t("settings.mcpMasking.mergeKeepAiTitle") }}</div>
              <div class="text-[11px] text-muted-foreground">
                {{
                  t("settings.mcpMasking.mergeChannelSummary", {
                    status: aiChatProfile.enabled ? t("settings.mcpMasking.statusEnabled") : t("settings.mcpMasking.statusDisabled"),
                    rules: aiEnabledRuleCount,
                    exempts: aiExemptCount,
                  })
                }}
              </div>
            </div>
          </label>
        </div>

        <div class="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" size="sm" @click="mergeUnifiedModalOpen = false">{{ t("common.cancel") }}</Button>
          <Button type="button" size="sm" data-mcp-masking-merge-confirm @click="confirmMergeToUnified">{{ t("settings.mcpMasking.mergeConfirmButton") }}</Button>
        </div>
      </DialogContent>
    </Dialog>

    <!-- Dual-Pane Scope Picker Modal for Built-in Rules & Exempt List -->
    <Dialog :open="scopeModal !== null" @update:open="!$event && (scopeModal = null)">
      <DialogContent class="flex max-h-[88vh] flex-col overflow-hidden sm:max-w-3xl">
        <DialogHeader class="shrink-0">
          <DialogTitle>
            {{
              scopeModal?.kind === "exempt"
                ? t("settings.mcpMasking.exemptModalTitle")
                : t("settings.mcpMasking.builtinScopeModalTitle", {
                    name: scopeModal ? t(`settings.mcpMasking.builtin.${scopeModal.builtinId}.title`) : "",
                  })
            }}
          </DialogTitle>
          <DialogDescription>
            {{ t(scopeModal?.kind === "exempt" ? "settings.mcpMasking.exemptModalDesc" : "settings.mcpMasking.builtinScopeModalDesc") }}
          </DialogDescription>
        </DialogHeader>

        <div v-if="scopeModal" class="min-h-0 flex-1 space-y-3 overflow-y-auto py-1">
          <div v-if="scopeModal.kind === 'builtin'" class="flex flex-wrap gap-2">
            <label class="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs" :class="scopeModal.scopeMode === 'all' ? 'border-primary bg-primary/5 font-medium' : ''">
              <input v-model="scopeModal.scopeMode" type="radio" value="all" class="m-0" />
              {{ t("settings.mcpMasking.ruleScopeAllConnections") }}
            </label>
            <label class="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs" :class="scopeModal.scopeMode === 'selected' ? 'border-primary bg-primary/5 font-medium' : ''">
              <input v-model="scopeModal.scopeMode" type="radio" value="selected" class="m-0" />
              {{ t("settings.mcpMasking.ruleScopeSelectedConnections") }}
            </label>
          </div>

          <McpMaskingScopePicker
            v-if="scopeModal.kind === 'exempt' || scopeModal.scopeMode === 'selected'"
            v-model="scopeModal.draft"
            :visible-connections="visibleConnections"
            :only-mcp-channel-active="onlyMcpChannelActive"
            :default-only-show-mcp-open="defaultOnlyShowMcpOpen"
            :load-databases="loadDatabases"
            :database-cache="sharedDatabaseCache"
          />
        </div>

        <div class="flex shrink-0 justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" size="sm" @click="scopeModal = null">{{ t("common.cancel") }}</Button>
          <Button type="button" size="sm" @click="applyScopeModal">{{ t("common.confirm") }}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>

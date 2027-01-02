//! Universal MCP Data Masking Engine.
//!
//! Decouples **rule & scope resolution** from **data carrier adapters**
//! (`Tabular`, `Document`, `KeyValue`, `Text`) so Phase 1 covers all database
//! query channels (SQL across every dialect, cursor snapshots, batch results,
//! MongoDB documents, Redis commands, error messages, and MCP call history)
//! while future configuration-center, MQ, and plugin tools can plug in
//! directly without changing policy schemas.

use std::collections::{BTreeSet, HashMap};
use std::ops::ControlFlow;
use std::sync::OnceLock;

use hmac::{Hmac, Mac};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use sqlparser::ast::{
    Expr, Ident, Query, Select, SelectItem, SelectItemQualifiedWildcardKind, SetExpr, Statement, TableAliasColumnDef,
    TableFactor, TableWithJoins, Visit, Visitor,
};
use sqlparser::dialect::{
    ClickHouseDialect, DuckDbDialect, GenericDialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect,
    SparkSqlDialect,
};
use sqlparser::parser::Parser;

use crate::db::QueryResult;
use crate::models::connection::DatabaseType;

type HmacSha256 = Hmac<Sha256>;

fn default_true() -> bool {
    true
}

fn default_mask_char() -> char {
    '*'
}

fn default_fixed_replacement() -> String {
    "******".to_string()
}

/// How databases / sub-scopes under one connection are targeted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpMaskingDatabaseMode {
    #[default]
    All,
    Selected,
}

/// Whether a masking rule applies to every MCP-accessible connection or only
/// selected connections / databases.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpMaskingRuleScopeMode {
    #[default]
    All,
    Selected,
}

/// One connection (and optional database / sub-scope patterns) selected in an
/// exemption list or a rule's target scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMaskingScopeTarget {
    pub connection_id: String,
    #[serde(default)]
    pub database_mode: McpMaskingDatabaseMode,
    /// Exact database names or `*` wildcard patterns (e.g. `tenant_*`),
    /// evaluated when `database_mode == Selected`.
    #[serde(default)]
    pub databases: Vec<String>,
}

impl McpMaskingScopeTarget {
    pub fn normalized(&self) -> Option<Self> {
        let connection_id = self.connection_id.trim();
        if connection_id.is_empty() {
            return None;
        }
        let databases = if self.database_mode == McpMaskingDatabaseMode::Selected {
            let mut items = self
                .databases
                .iter()
                .map(|item| item.trim())
                .filter(|item| !item.is_empty())
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>();
            items.sort();
            items.dedup();
            items
        } else {
            Vec::new()
        };
        if self.database_mode == McpMaskingDatabaseMode::Selected && databases.is_empty() {
            return None;
        }
        Some(Self { connection_id: connection_id.to_string(), database_mode: self.database_mode, databases })
    }

    pub fn matches(&self, connection_id: &str, sub_scope: Option<&str>) -> bool {
        if self.connection_id != connection_id {
            return false;
        }
        match self.database_mode {
            McpMaskingDatabaseMode::All => true,
            McpMaskingDatabaseMode::Selected => {
                let Some(scope) = sub_scope.map(str::trim).filter(|s| !s.is_empty()) else {
                    return false;
                };
                self.databases.iter().any(|pattern| wildcard_match_case_insensitive(pattern, scope))
            }
        }
    }
}

/// Built-in zero-regex privacy & credential rule identifiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpBuiltinRuleId {
    Credentials,
    Phone,
    Email,
    IdCard,
    BankCard,
    FullName,
    Address,
}

impl McpBuiltinRuleId {
    pub const ALL: [Self; 7] =
        [Self::Credentials, Self::Phone, Self::Email, Self::IdCard, Self::BankCard, Self::FullName, Self::Address];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Credentials => "credentials",
            Self::Phone => "phone",
            Self::Email => "email",
            Self::IdCard => "id_card",
            Self::BankCard => "bank_card",
            Self::FullName => "full_name",
            Self::Address => "address",
        }
    }

    pub fn default_enabled(self) -> bool {
        matches!(self, Self::Credentials | Self::Phone | Self::Email | Self::IdCard | Self::BankCard)
    }

    pub fn default_action(self) -> McpMaskingAction {
        match self {
            Self::Credentials => McpMaskingAction::FixedReplace { replacement: default_fixed_replacement() },
            Self::Phone => McpMaskingAction::PartialMask { prefix_keep: 3, suffix_keep: 4, mask_char: '*' },
            Self::Email => McpMaskingAction::EmailMask,
            Self::IdCard => McpMaskingAction::PartialMask { prefix_keep: 3, suffix_keep: 4, mask_char: '*' },
            Self::BankCard => McpMaskingAction::PartialMask { prefix_keep: 4, suffix_keep: 4, mask_char: '*' },
            Self::FullName => McpMaskingAction::PartialMask { prefix_keep: 1, suffix_keep: 0, mask_char: '*' },
            Self::Address => McpMaskingAction::PartialMask { prefix_keep: 6, suffix_keep: 0, mask_char: '*' },
        }
    }
}

/// Transformation action applied when a rule matches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum McpMaskingAction {
    #[serde(rename_all = "camelCase")]
    PartialMask {
        #[serde(default)]
        prefix_keep: usize,
        #[serde(default)]
        suffix_keep: usize,
        #[serde(default = "default_mask_char")]
        mask_char: char,
    },
    EmailMask,
    #[serde(rename_all = "camelCase")]
    FixedReplace {
        #[serde(default = "default_fixed_replacement")]
        replacement: String,
    },
    StableHash,
    RemoveColumn,
    BlockQuery,
    /// Whitelist exemption for custom rules to override broader rules.
    Allow,
}

impl McpMaskingAction {
    pub fn normalized(&self, allow_exemption: bool) -> Self {
        match self {
            Self::PartialMask { prefix_keep, suffix_keep, mask_char } => Self::PartialMask {
                prefix_keep: (*prefix_keep).min(64),
                suffix_keep: (*suffix_keep).min(64),
                mask_char: if mask_char.is_control() { '*' } else { *mask_char },
            },
            Self::EmailMask => Self::EmailMask,
            Self::FixedReplace { replacement } => Self::FixedReplace {
                replacement: if replacement.is_empty() {
                    default_fixed_replacement()
                } else {
                    replacement.chars().take(128).collect()
                },
            },
            Self::StableHash => Self::StableHash,
            Self::RemoveColumn => Self::RemoveColumn,
            Self::BlockQuery => Self::BlockQuery,
            Self::Allow if allow_exemption => Self::Allow,
            Self::Allow => Self::FixedReplace { replacement: default_fixed_replacement() },
        }
    }
}

/// Configuration of one built-in rule preset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpBuiltinMaskingRule {
    pub id: McpBuiltinRuleId,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub scope_mode: McpMaskingRuleScopeMode,
    #[serde(default)]
    pub scopes: Vec<McpMaskingScopeTarget>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skip_scopes: Vec<McpMaskingScopeTarget>,
    pub action: McpMaskingAction,
}

impl McpBuiltinMaskingRule {
    pub fn default_for(id: McpBuiltinRuleId) -> Self {
        Self {
            id,
            enabled: id.default_enabled(),
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            action: id.default_action(),
        }
    }

    pub fn normalized(&self) -> Self {
        let scopes = normalize_scope_targets(&self.scopes);
        let skip_scopes = normalize_scope_targets(&self.skip_scopes);
        let scope_mode = if self.scope_mode == McpMaskingRuleScopeMode::Selected {
            McpMaskingRuleScopeMode::Selected
        } else {
            McpMaskingRuleScopeMode::All
        };
        Self {
            id: self.id,
            enabled: self.enabled,
            scope_mode,
            scopes: if scope_mode == McpMaskingRuleScopeMode::Selected { scopes } else { Vec::new() },
            skip_scopes,
            action: self.action.normalized(false),
        }
    }
}

pub fn default_builtin_masking_rules() -> Vec<McpBuiltinMaskingRule> {
    McpBuiltinRuleId::ALL.into_iter().map(McpBuiltinMaskingRule::default_for).collect()
}

/// How a custom rule matches target columns or cell values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpMaskingMatchMode {
    #[default]
    ColumnWildcard,
    ColumnRegex,
    ValueRegex,
}

/// User-defined custom masking or whitelist rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCustomMaskingRule {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub scope_mode: McpMaskingRuleScopeMode,
    #[serde(default)]
    pub scopes: Vec<McpMaskingScopeTarget>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skip_scopes: Vec<McpMaskingScopeTarget>,
    /// Optional comma-separated table/collection wildcard filter (e.g. `orders, order_*`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_pattern: Option<String>,
    #[serde(default)]
    pub match_mode: McpMaskingMatchMode,
    pub pattern: String,
    pub action: McpMaskingAction,
}

impl McpCustomMaskingRule {
    pub fn normalized(&self, fallback_index: usize) -> Option<Self> {
        let pattern = self.pattern.trim();
        if pattern.is_empty() {
            return None;
        }
        let id = {
            let trimmed = self.id.trim();
            if trimmed.is_empty() {
                format!("custom-rule-{}", fallback_index + 1)
            } else {
                trimmed.to_string()
            }
        };
        let name = self.name.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
        let table_pattern =
            self.table_pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
        let scopes = normalize_scope_targets(&self.scopes);
        let skip_scopes = normalize_scope_targets(&self.skip_scopes);
        let scope_mode = if self.scope_mode == McpMaskingRuleScopeMode::Selected {
            McpMaskingRuleScopeMode::Selected
        } else {
            McpMaskingRuleScopeMode::All
        };
        Some(Self {
            id,
            name,
            enabled: self.enabled,
            scope_mode,
            scopes: if scope_mode == McpMaskingRuleScopeMode::Selected { scopes } else { Vec::new() },
            skip_scopes,
            table_pattern,
            match_mode: self.match_mode,
            pattern: pattern.to_string(),
            action: self.action.normalized(true),
        })
    }
}

/// Execution channel that is requesting data masking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataMaskingChannel {
    #[default]
    Mcp,
    AiChat,
}

/// Configuration mode controlling whether `Mcp` and `AiChat` share one unified
/// rule profile or maintain independent per-channel profiles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataMaskingChannelMode {
    #[default]
    Unified,
    PerChannel,
}

fn normalize_builtin_and_custom_rules(
    raw_builtin_rules: &[McpBuiltinMaskingRule],
    raw_custom_rules: &[McpCustomMaskingRule],
) -> (Vec<McpBuiltinMaskingRule>, Vec<McpCustomMaskingRule>) {
    let mut by_id = HashMap::<McpBuiltinRuleId, McpBuiltinMaskingRule>::new();
    for rule in raw_builtin_rules {
        by_id.insert(rule.id, rule.normalized());
    }
    let builtin_rules = McpBuiltinRuleId::ALL
        .into_iter()
        .map(|id| by_id.remove(&id).unwrap_or_else(|| McpBuiltinMaskingRule::default_for(id)))
        .collect::<Vec<_>>();

    let mut seen_ids = BTreeSet::new();
    let mut custom_rules = Vec::new();
    for (idx, rule) in raw_custom_rules.iter().enumerate() {
        let Some(mut normalized) = rule.normalized(idx) else {
            continue;
        };
        if !seen_ids.insert(normalized.id.clone()) {
            normalized.id = format!("{}-{}", normalized.id, idx + 1);
            seen_ids.insert(normalized.id.clone());
        }
        custom_rules.push(normalized);
    }

    (builtin_rules, custom_rules)
}

fn validate_custom_rule_regexes(custom_rules: &[McpCustomMaskingRule]) -> Result<(), String> {
    for rule in custom_rules {
        if matches!(rule.match_mode, McpMaskingMatchMode::ColumnRegex | McpMaskingMatchMode::ValueRegex) {
            Regex::new(&rule.pattern).map_err(|error| {
                let label = rule.name.as_deref().unwrap_or(&rule.pattern);
                format!("INVALID_MASKING_REGEX: Rule \"{label}\" has an invalid regular expression: {error}")
            })?;
        }
    }
    Ok(())
}

/// Complete single-channel data-masking profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataMaskingChannelProfile {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub resolve_sql_source_columns: bool,
    #[serde(default = "default_true")]
    pub mask_structured_json: bool,
    #[serde(default)]
    pub strict_mode: bool,
    #[serde(default)]
    pub exempt_scopes: Vec<McpMaskingScopeTarget>,
    #[serde(default = "default_builtin_masking_rules")]
    pub builtin_rules: Vec<McpBuiltinMaskingRule>,
    #[serde(default)]
    pub custom_rules: Vec<McpCustomMaskingRule>,
}

impl Default for DataMaskingChannelProfile {
    fn default() -> Self {
        Self {
            enabled: false,
            resolve_sql_source_columns: true,
            mask_structured_json: true,
            strict_mode: false,
            exempt_scopes: Vec::new(),
            builtin_rules: default_builtin_masking_rules(),
            custom_rules: Vec::new(),
        }
    }
}

impl DataMaskingChannelProfile {
    pub fn normalized(&self) -> Self {
        let (builtin_rules, custom_rules) = normalize_builtin_and_custom_rules(&self.builtin_rules, &self.custom_rules);
        Self {
            enabled: self.enabled,
            resolve_sql_source_columns: self.resolve_sql_source_columns,
            mask_structured_json: self.mask_structured_json,
            strict_mode: self.strict_mode,
            exempt_scopes: normalize_scope_targets(&self.exempt_scopes),
            builtin_rules,
            custom_rules,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        validate_custom_rule_regexes(&self.custom_rules)
    }

    pub fn uses_stable_hash(&self) -> bool {
        if !self.enabled {
            return false;
        }
        self.builtin_rules.iter().any(|rule| rule.enabled && rule.action == McpMaskingAction::StableHash)
            || self.custom_rules.iter().any(|rule| rule.enabled && rule.action == McpMaskingAction::StableHash)
    }

    pub fn is_target_exempt(&self, connection_id: &str, sub_scope: Option<&str>) -> bool {
        self.exempt_scopes.iter().any(|scope| scope.matches(connection_id, sub_scope))
    }
}

/// Persisted universal AI / MCP data-masking policy stored under `data_masking_policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMaskingPolicy {
    #[serde(default)]
    pub channel_mode: DataMaskingChannelMode,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub apply_to_mcp: bool,
    #[serde(default = "default_true")]
    pub apply_to_ai_chat: bool,
    #[serde(default = "default_true")]
    pub resolve_sql_source_columns: bool,
    #[serde(default = "default_true")]
    pub mask_structured_json: bool,
    #[serde(default)]
    pub strict_mode: bool,
    #[serde(default)]
    pub exempt_scopes: Vec<McpMaskingScopeTarget>,
    #[serde(default = "default_builtin_masking_rules")]
    pub builtin_rules: Vec<McpBuiltinMaskingRule>,
    #[serde(default)]
    pub custom_rules: Vec<McpCustomMaskingRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_profile: Option<DataMaskingChannelProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_chat_profile: Option<DataMaskingChannelProfile>,
}

pub type DataMaskingPolicy = McpMaskingPolicy;

impl Default for McpMaskingPolicy {
    fn default() -> Self {
        Self {
            channel_mode: DataMaskingChannelMode::Unified,
            enabled: false,
            apply_to_mcp: true,
            apply_to_ai_chat: true,
            resolve_sql_source_columns: true,
            mask_structured_json: true,
            strict_mode: false,
            exempt_scopes: Vec::new(),
            builtin_rules: default_builtin_masking_rules(),
            custom_rules: Vec::new(),
            mcp_profile: None,
            ai_chat_profile: None,
        }
    }
}

impl McpMaskingPolicy {
    /// Project top-level unified fields into a single-channel profile with the
    /// given effective `enabled` flag.
    pub fn unified_profile_for_enabled(&self, enabled: bool) -> DataMaskingChannelProfile {
        DataMaskingChannelProfile {
            enabled,
            resolve_sql_source_columns: self.resolve_sql_source_columns,
            mask_structured_json: self.mask_structured_json,
            strict_mode: self.strict_mode,
            exempt_scopes: self.exempt_scopes.clone(),
            builtin_rules: self.builtin_rules.clone(),
            custom_rules: self.custom_rules.clone(),
        }
    }

    /// Resolve the effective single-channel masking profile for `channel`.
    ///
    /// - `Unified`: projects top-level fields with `enabled = self.enabled && apply_to_<channel>`.
    /// - `PerChannel`: returns the channel's dedicated profile, falling back to
    ///   the unified projection if absent.
    pub fn resolve_for_channel(&self, channel: DataMaskingChannel) -> DataMaskingChannelProfile {
        match self.channel_mode {
            DataMaskingChannelMode::Unified => {
                let channel_applied = match channel {
                    DataMaskingChannel::Mcp => self.apply_to_mcp,
                    DataMaskingChannel::AiChat => self.apply_to_ai_chat,
                };
                self.unified_profile_for_enabled(self.enabled && channel_applied)
            }
            DataMaskingChannelMode::PerChannel => match channel {
                DataMaskingChannel::Mcp => self
                    .mcp_profile
                    .clone()
                    .unwrap_or_else(|| self.unified_profile_for_enabled(self.enabled && self.apply_to_mcp)),
                DataMaskingChannel::AiChat => self
                    .ai_chat_profile
                    .clone()
                    .unwrap_or_else(|| self.unified_profile_for_enabled(self.enabled && self.apply_to_ai_chat)),
            },
        }
    }

    pub fn is_enabled_for_channel(&self, channel: DataMaskingChannel) -> bool {
        self.resolve_for_channel(channel).enabled
    }

    pub fn is_enabled_for_mcp(&self) -> bool {
        self.is_enabled_for_channel(DataMaskingChannel::Mcp)
    }

    pub fn is_enabled_for_ai_chat(&self) -> bool {
        self.is_enabled_for_channel(DataMaskingChannel::AiChat)
    }

    pub fn normalized(&self) -> Self {
        let (builtin_rules, custom_rules) = normalize_builtin_and_custom_rules(&self.builtin_rules, &self.custom_rules);
        let exempt_scopes = normalize_scope_targets(&self.exempt_scopes);

        let fallback_profile = |enabled: bool| DataMaskingChannelProfile {
            enabled,
            resolve_sql_source_columns: self.resolve_sql_source_columns,
            mask_structured_json: self.mask_structured_json,
            strict_mode: self.strict_mode,
            exempt_scopes: exempt_scopes.clone(),
            builtin_rules: builtin_rules.clone(),
            custom_rules: custom_rules.clone(),
        };

        let mcp_profile = match (&self.mcp_profile, self.channel_mode) {
            (Some(profile), _) => Some(profile.normalized()),
            (None, DataMaskingChannelMode::PerChannel) => Some(fallback_profile(self.enabled && self.apply_to_mcp)),
            (None, DataMaskingChannelMode::Unified) => None,
        };
        let ai_chat_profile = match (&self.ai_chat_profile, self.channel_mode) {
            (Some(profile), _) => Some(profile.normalized()),
            (None, DataMaskingChannelMode::PerChannel) => Some(fallback_profile(self.enabled && self.apply_to_ai_chat)),
            (None, DataMaskingChannelMode::Unified) => None,
        };

        Self {
            channel_mode: self.channel_mode,
            enabled: self.enabled,
            apply_to_mcp: self.apply_to_mcp,
            apply_to_ai_chat: self.apply_to_ai_chat,
            resolve_sql_source_columns: self.resolve_sql_source_columns,
            mask_structured_json: self.mask_structured_json,
            strict_mode: self.strict_mode,
            exempt_scopes,
            builtin_rules,
            custom_rules,
            mcp_profile,
            ai_chat_profile,
        }
    }

    /// Validate custom regular expressions before persisting a draft.
    pub fn validate(&self) -> Result<(), String> {
        validate_custom_rule_regexes(&self.custom_rules)?;
        if let Some(ref profile) = self.mcp_profile {
            profile.validate()?;
        }
        if let Some(ref profile) = self.ai_chat_profile {
            profile.validate()?;
        }
        Ok(())
    }

    /// Whether any enabled rule requires an HMAC key for `StableHash` on any enabled channel.
    pub fn uses_stable_hash(&self) -> bool {
        self.uses_stable_hash_for_channel(DataMaskingChannel::Mcp)
            || self.uses_stable_hash_for_channel(DataMaskingChannel::AiChat)
    }

    pub fn uses_stable_hash_for_channel(&self, channel: DataMaskingChannel) -> bool {
        self.resolve_for_channel(channel).uses_stable_hash()
    }

    pub fn is_target_exempt_for_channel(
        &self,
        channel: DataMaskingChannel,
        connection_id: &str,
        sub_scope: Option<&str>,
    ) -> bool {
        self.resolve_for_channel(channel).is_target_exempt(connection_id, sub_scope)
    }

    /// Whether `(connection_id, sub_scope)` is exempted by top-level `exempt_scopes`.
    pub fn is_target_exempt(&self, connection_id: &str, sub_scope: Option<&str>) -> bool {
        self.exempt_scopes.iter().any(|scope| scope.matches(connection_id, sub_scope))
    }
}

fn normalize_scope_targets(targets: &[McpMaskingScopeTarget]) -> Vec<McpMaskingScopeTarget> {
    let mut map = HashMap::<String, McpMaskingScopeTarget>::new();
    for target in targets {
        let Some(normalized) = target.normalized() else {
            continue;
        };
        map.entry(normalized.connection_id.clone())
            .and_modify(|existing| match (existing.database_mode, normalized.database_mode) {
                (McpMaskingDatabaseMode::All, _) | (_, McpMaskingDatabaseMode::All) => {
                    existing.database_mode = McpMaskingDatabaseMode::All;
                    existing.databases.clear();
                }
                (McpMaskingDatabaseMode::Selected, McpMaskingDatabaseMode::Selected) => {
                    existing.databases.extend(normalized.databases.iter().cloned());
                    existing.databases.sort();
                    existing.databases.dedup();
                }
            })
            .or_insert(normalized);
    }
    let mut list = map.into_values().collect::<Vec<_>>();
    list.sort_by(|a, b| a.connection_id.cmp(&b.connection_id));
    list
}

/// Case-insensitive wildcard matching where `*` matches 0 or more characters.
pub fn wildcard_match_case_insensitive(pattern: &str, candidate: &str) -> bool {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        return false;
    }
    if pattern == "*" {
        return true;
    }
    let p = pattern.to_lowercase();
    let c = candidate.trim().to_lowercase();
    if !p.contains('*') {
        return p == c;
    }
    let p_bytes = p.as_bytes();
    let c_bytes = c.as_bytes();
    let (mut pi, mut ci) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None::<usize>, 0usize);
    while ci < c_bytes.len() {
        if pi < p_bytes.len() && p_bytes[pi] == c_bytes[ci] {
            pi += 1;
            ci += 1;
        } else if pi < p_bytes.len() && p_bytes[pi] == b'*' {
            star_idx = Some(pi);
            match_idx = ci;
            pi += 1;
        } else if let Some(star) = star_idx {
            pi = star + 1;
            match_idx += 1;
            ci = match_idx;
        } else {
            return false;
        }
    }
    while pi < p_bytes.len() && p_bytes[pi] == b'*' {
        pi += 1;
    }
    pi == p_bytes.len()
}

fn multi_wildcard_match(csv_pattern: &str, candidate: &str) -> bool {
    csv_pattern
        .split(',')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .any(|token| wildcard_match_case_insensitive(token, candidate))
}

/// Runtime errors produced when masking fails closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MaskingError {
    InvalidPolicy(String),
    RuleBlocked { column: String, rule_label: String },
    StrictModeBlocked(String),
}

impl MaskingError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPolicy(_) => "MCP_MASKING_POLICY_INVALID",
            Self::RuleBlocked { .. } => "MCP_MASKING_RULE_BLOCKED",
            Self::StrictModeBlocked(_) => "MCP_MASKING_STRICT_BLOCKED",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::InvalidPolicy(detail) => detail.clone(),
            Self::RuleBlocked { column, rule_label } => format!(
                "Query blocked by MCP data masking rule \"{rule_label}\" because sensitive field \"{column}\" was accessed."
            ),
            Self::StrictModeBlocked(reason) => format!(
                "Query blocked by MCP strict data masking mode: {reason}"
            ),
        }
    }
}

/// Non-sensitive audit metadata attached to MCP call history `details_json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskingSummary {
    pub applied: bool,
    pub masked_columns: usize,
    pub removed_columns: usize,
    pub masked_cells: usize,
    pub hit_rules: Vec<String>,
}

impl MaskingSummary {
    pub fn merge(&mut self, other: MaskingSummary) {
        self.applied |= other.applied;
        self.masked_columns += other.masked_columns;
        self.removed_columns += other.removed_columns;
        self.masked_cells += other.masked_cells;
        for rule in other.hit_rules {
            if !self.hit_rules.contains(&rule) {
                self.hit_rules.push(rule);
            }
        }
    }

    fn record_hit(&mut self, rule_id: &str) {
        self.applied = true;
        if !self.hit_rules.iter().any(|existing| existing == rule_id) {
            self.hit_rules.push(rule_id.to_string());
        }
    }
}

/// SQL projection lineage resolved for one result column.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlColumnLineage {
    pub result_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_table: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_column: Option<String>,
    /// Additional base `(table, column)` pairs referenced inside a computed expression.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub referenced_columns: Vec<(Option<String>, String)>,
    /// Scoped `(database, table, column)` tuples for expression references.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub referenced_column_scopes: Vec<(Option<String>, Option<String>, String)>,
    pub is_direct: bool,
    pub is_pure_count: bool,
    pub is_constant: bool,
    /// When true (e.g. multi-row aggregates like `GROUP_CONCAT` or expressions containing decoy PII literals),
    /// never allow partial value-level scrubbing to short-circuit whole-cell redaction.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disable_value_scan_fallback: bool,
}

const MAX_LINEAGE_DEPTH: usize = 16;

#[derive(Debug, Clone, Default)]
struct VirtualRelationLineage {
    /// Lowercased output column name -> resolved column lineage.
    columns_by_name: HashMap<String, SqlColumnLineage>,
    /// Ordered output columns (used for expanding outer `SELECT *` or `SELECT t.*`).
    ordered_columns: Vec<SqlColumnLineage>,
    /// If the inner query was `SELECT * FROM single_base_table`, pass through lookups to that table.
    passthrough_single_source: Option<TableSourceBinding>,
    /// Conservative union of all referenced physical columns when inner projection could not be enumerated.
    fallback_refs: Vec<(Option<String>, Option<String>, String)>,
}

impl VirtualRelationLineage {
    fn from_analysis(analysis: SqlLineageAnalysis, alias_columns: &[TableAliasColumnDef]) -> Self {
        let mut columns = analysis.columns;
        for (idx, col_alias) in alias_columns.iter().enumerate() {
            if let Some(col) = columns.get_mut(idx) {
                col.result_name = col_alias.name.value.clone();
            }
        }
        let mut columns_by_name = HashMap::with_capacity(columns.len());
        let mut fallback_refs = Vec::new();
        for col in &columns {
            columns_by_name.insert(col.result_name.to_lowercase(), col.clone());
            collect_scopes_from_lineage(col, &mut fallback_refs);
        }
        let ordered_columns = if analysis.has_unexpanded_multi_star { Vec::new() } else { columns };
        let passthrough_single_source = analysis
            .select_star_single_table
            .map(|table| TableSourceBinding { database: analysis.select_star_single_database, table });
        Self { columns_by_name, ordered_columns, passthrough_single_source, fallback_refs }
    }

    fn resolve_column(&self, col_name: &str, outer_result_name: String) -> Option<SqlColumnLineage> {
        if let Some(inner) = self.columns_by_name.get(&col_name.to_lowercase()) {
            let mut resolved = inner.clone();
            resolved.result_name = outer_result_name;
            return Some(resolved);
        }
        if let Some(binding) = &self.passthrough_single_source {
            return Some(SqlColumnLineage {
                result_name: outer_result_name,
                source_database: binding.database.clone(),
                source_table: Some(binding.table.clone()),
                source_column: Some(col_name.to_string()),
                referenced_columns: Vec::new(),
                referenced_column_scopes: Vec::new(),
                is_direct: true,
                is_pure_count: false,
                is_constant: false,
                disable_value_scan_fallback: false,
            });
        }
        if !self.fallback_refs.is_empty() {
            let referenced_columns = self.fallback_refs.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
            return Some(SqlColumnLineage {
                result_name: outer_result_name,
                source_database: None,
                source_table: None,
                source_column: None,
                referenced_columns,
                referenced_column_scopes: self.fallback_refs.clone(),
                is_direct: false,
                is_pure_count: false,
                is_constant: false,
                disable_value_scan_fallback: true,
            });
        }
        None
    }

    fn collect_column_scopes(&self, col_name: &str, out: &mut Vec<(Option<String>, Option<String>, String)>) -> bool {
        if let Some(inner) = self.columns_by_name.get(&col_name.to_lowercase()) {
            collect_scopes_from_lineage(inner, out);
            return true;
        }
        if let Some(binding) = &self.passthrough_single_source {
            push_unique_scope(out, (binding.database.clone(), Some(binding.table.clone()), col_name.to_string()));
            return true;
        }
        if !self.fallback_refs.is_empty() {
            for scope in &self.fallback_refs {
                push_unique_scope(out, scope.clone());
            }
            return true;
        }
        false
    }
}

fn push_unique_scope(
    out: &mut Vec<(Option<String>, Option<String>, String)>,
    triple: (Option<String>, Option<String>, String),
) {
    if !out.contains(&triple) {
        out.push(triple);
    }
}

fn collect_scopes_from_lineage(lineage: &SqlColumnLineage, out: &mut Vec<(Option<String>, Option<String>, String)>) {
    if lineage.is_direct {
        if let Some(col) = &lineage.source_column {
            push_unique_scope(out, (lineage.source_database.clone(), lineage.source_table.clone(), col.clone()));
        }
    }
    for scope in &lineage.referenced_column_scopes {
        push_unique_scope(out, scope.clone());
    }
}

#[derive(Debug, Clone, Default)]
pub struct SqlLineageAnalysis {
    pub resolved_statement: bool,
    pub select_star_single_database: Option<String>,
    pub select_star_single_table: Option<String>,
    pub has_unexpanded_multi_star: bool,
    pub columns: Vec<SqlColumnLineage>,
    pub strict_violation: Option<String>,
    /// Unconditional fail-closed error (enforced even when `strict_mode == false`),
    /// e.g. when SQL subquery nesting exceeds `MAX_LINEAGE_DEPTH`.
    pub fail_closed_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TableSourceBinding {
    database: Option<String>,
    table: String,
}

#[derive(Debug, Clone, Default)]
struct TableSourceMap {
    /// Alias or bare table name (lowercased) -> `Some(binding)`, or `None` when
    /// multiple joined tables share the same bare name without a unique alias.
    by_alias: HashMap<String, Option<TableSourceBinding>>,
    /// Multi-part qualified prefix (lowercased, `.`-joined, e.g. `prod_db.users`
    /// or `prod_db.dbo.users`) -> `binding`.
    by_qualified: HashMap<String, TableSourceBinding>,
    /// Alias or CTE name (lowercased) -> virtual relation column lineage (for CTEs & derived subqueries).
    virtual_relations: HashMap<String, VirtualRelationLineage>,
}

impl TableSourceMap {
    fn register_virtual(&mut self, alias_or_name: &str, vrel: VirtualRelationLineage) {
        let key = alias_or_name.trim().to_lowercase();
        if !key.is_empty() {
            self.virtual_relations.insert(key, vrel);
        }
    }

    fn has_qualifier(&self, qualifier_parts: &[&str]) -> bool {
        if qualifier_parts.len() >= 2 {
            let joined = qualifier_parts.iter().map(|p| p.to_lowercase()).collect::<Vec<_>>().join(".");
            self.by_qualified.contains_key(&joined)
        } else if let Some(&single) = qualifier_parts.first() {
            let lower = single.to_lowercase();
            self.virtual_relations.contains_key(&lower) || self.by_alias.contains_key(&lower)
        } else {
            false
        }
    }

    fn resolve_unqualified_virtual(&self, col_name: &str, outer_result_name: String) -> Option<SqlColumnLineage> {
        let mut matched: Vec<SqlColumnLineage> = Vec::new();
        for vrel in self.virtual_relations.values() {
            if let Some(col) = vrel.columns_by_name.get(&col_name.to_lowercase()) {
                let mut cloned = col.clone();
                cloned.result_name = outer_result_name.clone();
                matched.push(cloned);
            }
        }
        if matched.len() == 1 {
            return matched.into_iter().next();
        }
        if matched.len() > 1 {
            let mut scopes = Vec::new();
            for item in &matched {
                collect_scopes_from_lineage(item, &mut scopes);
            }
            let referenced_columns = scopes.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
            return Some(SqlColumnLineage {
                result_name: outer_result_name,
                source_database: None,
                source_table: None,
                source_column: None,
                referenced_columns,
                referenced_column_scopes: scopes,
                is_direct: false,
                is_pure_count: false,
                is_constant: false,
                disable_value_scan_fallback: true,
            });
        }
        if self.virtual_relations.len() == 1 {
            if let Some(vrel) = self.virtual_relations.values().next() {
                return vrel.resolve_column(col_name, outer_result_name);
            }
        }
        None
    }

    fn register(&mut self, qualified_parts: &[&str], alias: Option<&str>, binding: TableSourceBinding) {
        let bare_key = binding.table.to_lowercase();
        match self.by_alias.get(&bare_key) {
            None => {
                self.by_alias.insert(bare_key, Some(binding.clone()));
            }
            Some(Some(existing)) if existing != &binding => {
                self.by_alias.insert(bare_key, None);
            }
            _ => {}
        }
        if let Some(alias_str) = alias.map(str::trim).filter(|s| !s.is_empty()) {
            self.by_alias.insert(alias_str.to_lowercase(), Some(binding.clone()));
        }
        if qualified_parts.len() >= 2 {
            let full_key = qualified_parts.iter().map(|p| p.to_lowercase()).collect::<Vec<_>>().join(".");
            self.by_qualified.insert(full_key, binding.clone());
            // Also register the trailing 2-part `schema_or_db.table` suffix for 3/4-part identifiers.
            if qualified_parts.len() >= 3 {
                let tail2 = qualified_parts[qualified_parts.len() - 2..]
                    .iter()
                    .map(|p| p.to_lowercase())
                    .collect::<Vec<_>>()
                    .join(".");
                self.by_qualified.entry(tail2).or_insert(binding);
            }
        }
    }

    fn resolve_qualifier(
        &self,
        qualifier_parts: &[&str],
        db_type: Option<DatabaseType>,
        active_database: Option<&str>,
    ) -> (Option<String>, Option<String>) {
        if qualifier_parts.is_empty() {
            return (active_database.map(ToOwned::to_owned), None);
        }
        if qualifier_parts.len() >= 2 {
            let joined = qualifier_parts.iter().map(|p| p.to_lowercase()).collect::<Vec<_>>().join(".");
            if let Some(binding) = self.by_qualified.get(&joined) {
                return (binding.database.clone(), Some(binding.table.clone()));
            }
            let db =
                crate::production_safety::resolve_qualified_object_database(qualifier_parts, db_type, active_database)
                    .map(ToOwned::to_owned);
            let tbl = qualifier_parts.last().map(|s| (*s).to_string());
            return (db, tbl);
        }
        let single = qualifier_parts[0];
        match self.by_alias.get(&single.to_lowercase()) {
            Some(Some(binding)) => (binding.database.clone(), Some(binding.table.clone())),
            Some(None) => (None, Some(single.to_string())),
            None => (active_database.map(ToOwned::to_owned), Some(single.to_string())),
        }
    }
}

fn source_parts_from_editable_fields<'a>(
    catalog: Option<&'a str>,
    schema: Option<&'a str>,
    table_name: &'a str,
) -> Vec<&'a str> {
    let mut parts = Vec::with_capacity(3);
    if let Some(cat) = catalog.filter(|s| !s.is_empty()) {
        parts.push(cat);
    }
    if let Some(sch) = schema.filter(|s| !s.is_empty()) {
        parts.push(sch);
    }
    parts.push(table_name);
    parts
}

/// Analyze SQL SELECT projections to map result columns back to base tables and
/// source column names (including table aliases, `JOIN`s, `SELECT *`, and
/// expression references).
pub fn analyze_sql_lineage(sql: &str, result_columns: &[String]) -> SqlLineageAnalysis {
    analyze_sql_lineage_for_database(sql, result_columns, None, None)
}

/// Dialect- and catalog-aware SQL projection lineage analyzer.
pub fn analyze_sql_lineage_for_database(
    sql: &str,
    result_columns: &[String],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
) -> SqlLineageAnalysis {
    // Fast path 1: reuse `dbx-sql-core::sql_editability` for single-table and JOIN projections.
    let editability = dbx_sql::sql_editability::analyze_editable_query_editability(sql);
    if let Some(info) = editability.analysis {
        if info.select_star && !info.multi_source {
            let parts =
                source_parts_from_editable_fields(info.catalog.as_deref(), info.schema.as_deref(), &info.table_name);
            let source_db =
                crate::production_safety::resolve_qualified_object_database(&parts, db_type, active_database)
                    .map(ToOwned::to_owned);
            let table = info.table_name;
            let columns = result_columns
                .iter()
                .map(|col| SqlColumnLineage {
                    result_name: col.clone(),
                    source_database: source_db.clone(),
                    source_table: Some(table.clone()),
                    source_column: Some(col.clone()),
                    referenced_columns: Vec::new(),
                    referenced_column_scopes: Vec::new(),
                    is_direct: true,
                    is_pure_count: false,
                    is_constant: false,
                    disable_value_scan_fallback: false,
                })
                .collect();
            return SqlLineageAnalysis {
                resolved_statement: true,
                select_star_single_database: source_db,
                select_star_single_table: Some(table),
                has_unexpanded_multi_star: false,
                columns,
                strict_violation: None,
                fail_closed_reason: None,
            };
        }

        let mut source_by_key = HashMap::<String, TableSourceBinding>::new();
        let mut source_map = TableSourceMap::default();
        let mut single_source: Option<TableSourceBinding> = None;

        if let Some(sources) = &info.sources {
            for src in sources {
                let parts =
                    source_parts_from_editable_fields(src.catalog.as_deref(), src.schema.as_deref(), &src.table_name);
                let db = crate::production_safety::resolve_qualified_object_database(&parts, db_type, active_database)
                    .map(ToOwned::to_owned);
                let binding = TableSourceBinding { database: db, table: src.table_name.clone() };
                source_by_key.insert(src.key.clone(), binding.clone());
                source_map.register(&parts, src.alias.as_deref(), binding.clone());
                if !info.multi_source && sources.len() == 1 {
                    single_source = Some(binding);
                }
            }
        } else {
            let parts =
                source_parts_from_editable_fields(info.catalog.as_deref(), info.schema.as_deref(), &info.table_name);
            let db = crate::production_safety::resolve_qualified_object_database(&parts, db_type, active_database)
                .map(ToOwned::to_owned);
            let binding = TableSourceBinding { database: db, table: info.table_name.clone() };
            source_map.register(&parts, info.table_alias.as_deref(), binding.clone());
            if !info.multi_source {
                single_source = Some(binding);
            }
        }

        let has_star = info.columns.iter().any(|col| col.star);
        // If a multi-source query has direct columns without a resolved `source_key`
        // (e.g. `sandbox_db.users.phone` vs `prod_db.users.phone`), fall through to
        // `sqlparser` so multi-part compound identifiers are disambiguated accurately.
        let has_ambiguous_multi_source_col =
            info.multi_source && info.columns.iter().any(|col| col.source_name.is_some() && col.source_key.is_none());

        if !has_star && !has_ambiguous_multi_source_col && info.columns.len() == result_columns.len() {
            let mut lineages = Vec::with_capacity(info.columns.len());
            let mut strict_violation = None;
            let mut fail_closed_reason = None;
            for (idx, col) in info.columns.iter().enumerate() {
                let result_name = result_columns.get(idx).cloned().unwrap_or_else(|| col.result_name.clone());
                if let Some(source_name) = &col.source_name {
                    let resolved_binding = col
                        .source_key
                        .as_ref()
                        .and_then(|k| source_by_key.get(k).cloned())
                        .or_else(|| {
                            col.source_qualifier.as_ref().and_then(|q| {
                                let q_parts: Vec<&str> =
                                    q.split('.').map(str::trim).filter(|s| !s.is_empty()).collect();
                                let (db, tbl) = source_map.resolve_qualifier(&q_parts, db_type, active_database);
                                tbl.map(|table| TableSourceBinding { database: db, table })
                            })
                        })
                        .or_else(|| single_source.clone());
                    lineages.push(SqlColumnLineage {
                        result_name,
                        source_database: resolved_binding.as_ref().and_then(|b| b.database.clone()),
                        source_table: resolved_binding.map(|b| b.table),
                        source_column: Some(source_name.clone()),
                        referenced_columns: Vec::new(),
                        referenced_column_scopes: Vec::new(),
                        is_direct: true,
                        is_pure_count: false,
                        is_constant: false,
                        disable_value_scan_fallback: false,
                    });
                } else {
                    let expr_info = analyze_sql_expression_str(
                        &col.expression,
                        db_type,
                        active_database,
                        &source_map,
                        single_source.as_ref(),
                    );
                    if fail_closed_reason.is_none() {
                        fail_closed_reason = expr_info.fail_closed_reason;
                    }
                    if !expr_info.is_constant && strict_violation.is_none() {
                        strict_violation = Some(format!(
                            "projection column \"{result_name}\" uses a computed expression ({}) whose base column value is transformed",
                            col.expression
                        ));
                    }
                    let referenced_columns =
                        expr_info.referenced_column_scopes.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
                    lineages.push(SqlColumnLineage {
                        result_name,
                        source_database: single_source.as_ref().and_then(|b| b.database.clone()),
                        source_table: None,
                        source_column: None,
                        referenced_columns,
                        referenced_column_scopes: expr_info.referenced_column_scopes,
                        is_direct: false,
                        is_pure_count: expr_info.is_pure_count,
                        is_constant: expr_info.is_constant,
                        disable_value_scan_fallback: expr_info.disable_value_scan_fallback,
                    });
                }
            }
            return SqlLineageAnalysis {
                resolved_statement: fail_closed_reason.is_none(),
                select_star_single_database: None,
                select_star_single_table: None,
                has_unexpanded_multi_star: false,
                columns: lineages,
                strict_violation,
                fail_closed_reason,
            };
        }
    }

    // Fallback path 2: dialect-aware AST analysis via `sqlparser` for queries with GROUP BY, aggregates, T-SQL `[ident]`, etc.
    analyze_sql_lineage_with_sqlparser(sql, result_columns, db_type, active_database)
}

struct ParsedExprRefs {
    referenced_column_scopes: Vec<(Option<String>, Option<String>, String)>,
    is_pure_count: bool,
    is_constant: bool,
    disable_value_scan_fallback: bool,
    fail_closed_reason: Option<String>,
}

fn lineage_dialect_key(db_type: Option<DatabaseType>) -> &'static str {
    match db_type.map(|dt| dt.as_str().to_ascii_lowercase()).as_deref().unwrap_or("generic") {
        "sqlserver" | "mssql" => "sqlserver",
        "postgres" | "postgresql" | "redshift" | "opengauss" | "gaussdb" | "highgo" | "uxdb" | "questdb"
        | "kingbase" | "vastbase" | "gbase8c" | "kwdb" => "postgres",
        "mysql" | "mariadb" | "doris" | "starrocks" | "manticoresearch" | "oceanbase" | "tidb" => "mysql",
        "sqlite" => "sqlite",
        "clickhouse" => "clickhouse",
        "duckdb" => "duckdb",
        "spark" | "sparksql" => "spark",
        _ => "generic",
    }
}

fn parse_sql_statements_for_lineage(sql: &str, db_type: Option<DatabaseType>) -> Option<Vec<Statement>> {
    let key = lineage_dialect_key(db_type);
    let primary = match key {
        "sqlserver" => Parser::parse_sql(&MsSqlDialect {}, sql),
        "postgres" => Parser::parse_sql(&PostgreSqlDialect {}, sql),
        "mysql" => Parser::parse_sql(&MySqlDialect {}, sql),
        "sqlite" => Parser::parse_sql(&SQLiteDialect {}, sql),
        "clickhouse" => Parser::parse_sql(&ClickHouseDialect {}, sql),
        "duckdb" => Parser::parse_sql(&DuckDbDialect {}, sql),
        "spark" => Parser::parse_sql(&SparkSqlDialect {}, sql),
        _ => Parser::parse_sql(&GenericDialect {}, sql),
    };
    if let Ok(stmts) = primary {
        return Some(stmts);
    }
    if key != "sqlserver" && sql.contains('[') {
        if let Ok(stmts) = Parser::parse_sql(&MsSqlDialect {}, sql) {
            return Some(stmts);
        }
    }
    if key != "generic" {
        if let Ok(stmts) = Parser::parse_sql(&GenericDialect {}, sql) {
            return Some(stmts);
        }
    }
    None
}

fn parse_sql_expr_for_lineage(expr_sql: &str, db_type: Option<DatabaseType>) -> Option<Expr> {
    let key = lineage_dialect_key(db_type);
    let try_parse = |dialect: &dyn sqlparser::dialect::Dialect| -> Option<Expr> {
        let mut parser = Parser::new(dialect).try_with_sql(expr_sql).ok()?;
        parser.parse_expr().ok()
    };
    let primary = match key {
        "sqlserver" => try_parse(&MsSqlDialect {}),
        "postgres" => try_parse(&PostgreSqlDialect {}),
        "mysql" => try_parse(&MySqlDialect {}),
        "sqlite" => try_parse(&SQLiteDialect {}),
        "clickhouse" => try_parse(&ClickHouseDialect {}),
        "duckdb" => try_parse(&DuckDbDialect {}),
        "spark" => try_parse(&SparkSqlDialect {}),
        _ => try_parse(&GenericDialect {}),
    };
    if primary.is_some() {
        return primary;
    }
    if key != "sqlserver" && expr_sql.contains('[') {
        if let Some(expr) = try_parse(&MsSqlDialect {}) {
            return Some(expr);
        }
    }
    if key != "generic" {
        return try_parse(&GenericDialect {});
    }
    None
}

fn analyze_sql_expression_str(
    expr_sql: &str,
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    source_map: &TableSourceMap,
    single_source: Option<&TableSourceBinding>,
) -> ParsedExprRefs {
    let empty_ctes = HashMap::new();
    if let Some(expr) = parse_sql_expr_for_lineage(expr_sql, db_type) {
        return inspect_ast_expr(&expr, db_type, active_database, source_map, single_source, &empty_ctes, 0);
    }
    ParsedExprRefs {
        referenced_column_scopes: Vec::new(),
        is_pure_count: false,
        is_constant: false,
        disable_value_scan_fallback: true,
        fail_closed_reason: None,
    }
}

fn analyze_sql_lineage_with_sqlparser(
    sql: &str,
    result_columns: &[String],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
) -> SqlLineageAnalysis {
    let Some(statements) = parse_sql_statements_for_lineage(sql, db_type) else {
        return SqlLineageAnalysis {
            resolved_statement: false,
            strict_violation: Some("SQL statement could not be statically parsed for source-column lineage.".into()),
            ..Default::default()
        };
    };
    if statements.len() != 1 {
        return SqlLineageAnalysis {
            resolved_statement: false,
            strict_violation: Some("Multi-statement SQL cannot be verified under strict masking mode.".into()),
            ..Default::default()
        };
    }
    let Statement::Query(query) = &statements[0] else {
        // Non-SELECT commands (SHOW, DESCRIBE, EXPLAIN, DML)
        return SqlLineageAnalysis { resolved_statement: false, ..Default::default() };
    };
    let empty_ctes = HashMap::new();
    analyze_query_lineage(query, result_columns, db_type, active_database, &empty_ctes, 0)
}

fn analyze_query_lineage(
    query: &Query,
    result_columns: &[String],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    outer_ctes: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
) -> SqlLineageAnalysis {
    if depth >= MAX_LINEAGE_DEPTH {
        let reason = format!("SQL subquery nesting exceeded masking lineage safety depth limit ({MAX_LINEAGE_DEPTH}).");
        return SqlLineageAnalysis {
            resolved_statement: false,
            strict_violation: Some(reason.clone()),
            fail_closed_reason: Some(reason),
            ..Default::default()
        };
    }

    let mut cte_map = outer_ctes.clone();
    let mut inherited_strict_violation = None;
    let mut inherited_fail_closed = None;
    if let Some(with) = &query.with {
        inherited_strict_violation =
            Some("CTE (WITH) queries cannot guarantee physical base-column lineage under strict mode.".into());
        for cte in &with.cte_tables {
            let cte_analysis = analyze_query_lineage(&cte.query, &[], db_type, active_database, &cte_map, depth + 1);
            if inherited_fail_closed.is_none() {
                inherited_fail_closed = cte_analysis.fail_closed_reason.clone();
            }
            let vrel = VirtualRelationLineage::from_analysis(cte_analysis, &cte.alias.columns);
            cte_map.insert(cte.alias.name.value.to_lowercase(), vrel);
        }
    }

    let mut analysis =
        analyze_set_expr_lineage(query.body.as_ref(), result_columns, db_type, active_database, &cte_map, depth);
    if analysis.strict_violation.is_none() {
        analysis.strict_violation = inherited_strict_violation;
    }
    if analysis.fail_closed_reason.is_none() {
        analysis.fail_closed_reason = inherited_fail_closed;
    }
    analysis
}

fn collect_set_expr_branches<'a>(set_expr: &'a SetExpr, out: &mut Vec<&'a SetExpr>) {
    match set_expr {
        SetExpr::SetOperation { left, right, .. } => {
            collect_set_expr_branches(left.as_ref(), out);
            collect_set_expr_branches(right.as_ref(), out);
        }
        other => out.push(other),
    }
}

fn merge_union_branch_lineages(branches: &[SqlLineageAnalysis], result_columns: &[String]) -> SqlLineageAnalysis {
    let fail_closed_reason = branches.iter().find_map(|b| b.fail_closed_reason.clone());
    let col_count = if !result_columns.is_empty() {
        result_columns.len()
    } else {
        branches.iter().map(|b| b.columns.len()).max().unwrap_or(0)
    };
    if col_count == 0 {
        return SqlLineageAnalysis {
            resolved_statement: false,
            strict_violation: Some(
                "Set operations (UNION / INTERSECT / EXCEPT) are blocked under strict masking mode.".into(),
            ),
            fail_closed_reason,
            ..Default::default()
        };
    }

    let mut merged = Vec::with_capacity(col_count);
    for idx in 0..col_count {
        let fallback_name = result_columns
            .get(idx)
            .cloned()
            .or_else(|| branches.first().and_then(|b| b.columns.get(idx)).map(|c| c.result_name.clone()))
            .unwrap_or_else(|| format!("col_{idx}"));

        let mut all_scopes = Vec::new();
        let mut all_direct_same: Option<(Option<String>, Option<String>, String)> = None;
        let mut direct_same_valid = true;
        let mut any_non_constant = false;

        for branch in branches {
            let Some(col) = branch.columns.get(idx) else {
                direct_same_valid = false;
                continue;
            };
            if !col.is_constant {
                any_non_constant = true;
            }
            if col.is_direct {
                if let Some(sc) = &col.source_column {
                    let triple = (col.source_database.clone(), col.source_table.clone(), sc.clone());
                    push_unique_scope(&mut all_scopes, triple.clone());
                    match &all_direct_same {
                        None => all_direct_same = Some(triple),
                        Some(existing) if existing != &triple => direct_same_valid = false,
                        _ => {}
                    }
                } else {
                    direct_same_valid = false;
                }
            } else {
                direct_same_valid = false;
                for scope in &col.referenced_column_scopes {
                    push_unique_scope(&mut all_scopes, scope.clone());
                }
            }
        }

        if direct_same_valid {
            if let Some((source_database, source_table, source_column)) = all_direct_same {
                merged.push(SqlColumnLineage {
                    result_name: fallback_name,
                    source_database,
                    source_table,
                    source_column: Some(source_column),
                    referenced_columns: Vec::new(),
                    referenced_column_scopes: Vec::new(),
                    is_direct: true,
                    is_pure_count: false,
                    is_constant: false,
                    disable_value_scan_fallback: false,
                });
                continue;
            }
        }

        let referenced_columns = all_scopes.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
        merged.push(SqlColumnLineage {
            result_name: fallback_name,
            source_database: None,
            source_table: None,
            source_column: None,
            referenced_columns,
            referenced_column_scopes: all_scopes,
            is_direct: false,
            is_pure_count: false,
            is_constant: !any_non_constant,
            disable_value_scan_fallback: true,
        });
    }

    SqlLineageAnalysis {
        resolved_statement: fail_closed_reason.is_none()
            && (merged.len() == result_columns.len() || result_columns.is_empty()),
        select_star_single_database: None,
        select_star_single_table: None,
        has_unexpanded_multi_star: false,
        columns: merged,
        strict_violation: Some(
            "Set operations (UNION / INTERSECT / EXCEPT) are blocked under strict masking mode.".into(),
        ),
        fail_closed_reason,
    }
}

fn analyze_set_expr_lineage(
    set_expr: &SetExpr,
    result_columns: &[String],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
) -> SqlLineageAnalysis {
    match set_expr {
        SetExpr::Select(select) => {
            analyze_select_lineage(select, result_columns, db_type, active_database, cte_map, depth)
        }
        SetExpr::Query(inner) => {
            analyze_query_lineage(inner, result_columns, db_type, active_database, cte_map, depth + 1)
        }
        SetExpr::SetOperation { .. } => {
            let mut raw_branches = Vec::new();
            collect_set_expr_branches(set_expr, &mut raw_branches);
            let analyzed_branches: Vec<SqlLineageAnalysis> = raw_branches
                .into_iter()
                .map(|branch| {
                    analyze_set_expr_lineage(branch, result_columns, db_type, active_database, cte_map, depth + 1)
                })
                .collect();
            merge_union_branch_lineages(&analyzed_branches, result_columns)
        }
        _ => SqlLineageAnalysis {
            resolved_statement: false,
            strict_violation: Some(
                "Set operations (UNION / INTERSECT / EXCEPT) are blocked under strict masking mode.".into(),
            ),
            ..Default::default()
        },
    }
}

#[derive(Debug, Clone)]
enum FromRelationEntry {
    Base(TableSourceBinding),
    Virtual(VirtualRelationLineage),
}

enum ProjectionSegment {
    Known(Vec<SqlColumnLineage>),
    SingleTableGap(TableSourceBinding),
    OpaqueGap(Vec<(Option<String>, Option<String>, String)>),
}

fn direct_lineage_for_binding(col_name: String, binding: &TableSourceBinding) -> SqlColumnLineage {
    SqlColumnLineage {
        result_name: col_name.clone(),
        source_database: binding.database.clone(),
        source_table: Some(binding.table.clone()),
        source_column: Some(col_name),
        referenced_columns: Vec::new(),
        referenced_column_scopes: Vec::new(),
        is_direct: true,
        is_pure_count: false,
        is_constant: false,
        disable_value_scan_fallback: false,
    }
}

fn push_virtual_relation_wildcard_segment(vrel: &VirtualRelationLineage, segments: &mut Vec<ProjectionSegment>) {
    if !vrel.ordered_columns.is_empty() {
        segments.push(ProjectionSegment::Known(vrel.ordered_columns.clone()));
    } else if let Some(binding) = &vrel.passthrough_single_source {
        segments.push(ProjectionSegment::SingleTableGap(binding.clone()));
    } else {
        segments.push(ProjectionSegment::OpaqueGap(vrel.fallback_refs.clone()));
    }
}

fn analyze_select_lineage(
    select: &Select,
    result_columns: &[String],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
) -> SqlLineageAnalysis {
    let mut source_map = TableSourceMap::default();
    let mut base_tables = Vec::<TableSourceBinding>::new();
    let mut from_relations = Vec::<FromRelationEntry>::new();
    let mut strict_violation = None;
    let mut fail_closed_reason = None;
    let mut derived_counter = 0usize;

    for twj in &select.from {
        if !collect_from_tables(
            twj,
            db_type,
            active_database,
            cte_map,
            depth,
            &mut derived_counter,
            &mut source_map,
            &mut base_tables,
            &mut from_relations,
            &mut strict_violation,
            &mut fail_closed_reason,
        ) {
            return SqlLineageAnalysis {
                resolved_statement: false,
                strict_violation: strict_violation.or_else(|| {
                    Some("Derived subqueries or table functions in FROM are blocked under strict masking mode.".into())
                }),
                fail_closed_reason,
                ..Default::default()
            };
        }
    }

    let single_source =
        (base_tables.len() == 1 && source_map.virtual_relations.is_empty()).then(|| base_tables[0].clone());
    let single_virtual = (base_tables.is_empty() && source_map.virtual_relations.len() == 1)
        .then(|| source_map.virtual_relations.values().next().cloned())
        .flatten();

    if select.projection.len() == 1
        && matches!(select.projection[0], SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(_, _))
    {
        if let Some(binding) = single_source {
            let columns = result_columns.iter().map(|col| direct_lineage_for_binding(col.clone(), &binding)).collect();
            return SqlLineageAnalysis {
                resolved_statement: fail_closed_reason.is_none(),
                select_star_single_database: binding.database,
                select_star_single_table: Some(binding.table),
                has_unexpanded_multi_star: false,
                columns,
                strict_violation,
                fail_closed_reason,
            };
        }
        if let Some(vrel) = &single_virtual {
            if !vrel.ordered_columns.is_empty() {
                let columns = vrel
                    .ordered_columns
                    .iter()
                    .enumerate()
                    .map(|(idx, col)| {
                        let mut cloned = col.clone();
                        if let Some(name) = result_columns.get(idx) {
                            cloned.result_name = name.clone();
                        }
                        cloned
                    })
                    .collect::<Vec<_>>();
                return SqlLineageAnalysis {
                    resolved_statement: fail_closed_reason.is_none()
                        && (columns.len() == result_columns.len() || result_columns.is_empty()),
                    select_star_single_database: None,
                    select_star_single_table: None,
                    has_unexpanded_multi_star: false,
                    columns,
                    strict_violation,
                    fail_closed_reason,
                };
            }
            if let Some(binding) = &vrel.passthrough_single_source {
                let columns =
                    result_columns.iter().map(|col| direct_lineage_for_binding(col.clone(), binding)).collect();
                return SqlLineageAnalysis {
                    resolved_statement: fail_closed_reason.is_none(),
                    select_star_single_database: binding.database.clone(),
                    select_star_single_table: Some(binding.table.clone()),
                    has_unexpanded_multi_star: false,
                    columns,
                    strict_violation,
                    fail_closed_reason,
                };
            }
        }
    }

    let mut segments = Vec::<ProjectionSegment>::new();
    let has_any_from_source = !from_relations.is_empty();
    let multi_source_from = from_relations.len() > 1;
    let mut known_prefix_count = 0usize;
    let mut seen_any_gap = false;

    for item in &select.projection {
        let fallback_idx = known_prefix_count;
        let fallback_name = if !seen_any_gap {
            result_columns.get(fallback_idx).cloned().unwrap_or_else(|| format!("col_{fallback_idx}"))
        } else {
            format!("col_{}", segments.len())
        };
        match item {
            SelectItem::Wildcard(_) => {
                if from_relations.is_empty() {
                    segments.push(ProjectionSegment::OpaqueGap(Vec::new()));
                    seen_any_gap = true;
                } else {
                    for rel in &from_relations {
                        match rel {
                            FromRelationEntry::Virtual(vrel) => {
                                let before = segments.len();
                                push_virtual_relation_wildcard_segment(vrel, &mut segments);
                                match segments.get(before) {
                                    Some(ProjectionSegment::Known(cols)) if !seen_any_gap => {
                                        known_prefix_count += cols.len();
                                    }
                                    Some(ProjectionSegment::Known(_)) => {}
                                    _ => seen_any_gap = true,
                                }
                            }
                            FromRelationEntry::Base(binding) => {
                                segments.push(ProjectionSegment::SingleTableGap(binding.clone()));
                                seen_any_gap = true;
                            }
                        }
                    }
                }
                if multi_source_from && strict_violation.is_none() {
                    strict_violation = Some(
                        "Wildcard SELECT across multiple joined tables cannot statically disambiguate column ownership under strict mode."
                            .into(),
                    );
                }
            }
            SelectItem::QualifiedWildcard(kind, _) => {
                let mut matched_known = false;
                let mut pushed_segment = false;
                if let SelectItemQualifiedWildcardKind::ObjectName(obj_name) = kind {
                    let parts: Vec<&str> =
                        obj_name.0.iter().filter_map(|p| p.as_ident().map(|ident| ident.value.as_str())).collect();
                    if parts.len() == 1 {
                        if let Some(vrel) = source_map.virtual_relations.get(&parts[0].to_lowercase()) {
                            let before = segments.len();
                            push_virtual_relation_wildcard_segment(vrel, &mut segments);
                            pushed_segment = true;
                            if let Some(ProjectionSegment::Known(cols)) = segments.get(before) {
                                matched_known = true;
                                if !seen_any_gap {
                                    known_prefix_count += cols.len();
                                }
                            } else {
                                seen_any_gap = true;
                            }
                        }
                    }
                    if !pushed_segment {
                        let (db, tbl_opt) = source_map.resolve_qualifier(&parts, db_type, active_database);
                        if let Some(table) = tbl_opt {
                            segments
                                .push(ProjectionSegment::SingleTableGap(TableSourceBinding { database: db, table }));
                        } else {
                            segments.push(ProjectionSegment::OpaqueGap(Vec::new()));
                        }
                        seen_any_gap = true;
                    }
                } else {
                    segments.push(ProjectionSegment::OpaqueGap(Vec::new()));
                    seen_any_gap = true;
                }
                if !matched_known && multi_source_from && strict_violation.is_none() {
                    strict_violation = Some(
                        "Wildcard SELECT across multiple joined tables cannot statically disambiguate column ownership under strict mode."
                            .into(),
                    );
                }
            }
            SelectItem::UnnamedExpr(expr) => {
                let derived_name = if !seen_any_gap {
                    result_columns
                        .get(fallback_idx)
                        .cloned()
                        .or_else(|| infer_unnamed_expr_result_name(expr))
                        .unwrap_or(fallback_name)
                } else {
                    infer_unnamed_expr_result_name(expr).unwrap_or(fallback_name)
                };
                let col = lineage_from_ast_expr(
                    expr,
                    derived_name,
                    db_type,
                    active_database,
                    &source_map,
                    single_source.as_ref(),
                    cte_map,
                    depth,
                    has_any_from_source,
                    &mut strict_violation,
                    &mut fail_closed_reason,
                );
                if !seen_any_gap {
                    known_prefix_count += 1;
                }
                segments.push(ProjectionSegment::Known(vec![col]));
            }
            SelectItem::ExprWithAlias { expr, alias } => {
                let name = if !seen_any_gap {
                    result_columns.get(fallback_idx).cloned().unwrap_or_else(|| alias.value.clone())
                } else {
                    alias.value.clone()
                };
                let col = lineage_from_ast_expr(
                    expr,
                    name,
                    db_type,
                    active_database,
                    &source_map,
                    single_source.as_ref(),
                    cte_map,
                    depth,
                    has_any_from_source,
                    &mut strict_violation,
                    &mut fail_closed_reason,
                );
                if !seen_any_gap {
                    known_prefix_count += 1;
                }
                segments.push(ProjectionSegment::Known(vec![col]));
            }
            SelectItem::ExprWithAliases { expr, aliases } => {
                let name = if !seen_any_gap {
                    result_columns
                        .get(fallback_idx)
                        .cloned()
                        .or_else(|| aliases.first().map(|a| a.value.clone()))
                        .unwrap_or(fallback_name)
                } else {
                    aliases.first().map(|a| a.value.clone()).unwrap_or(fallback_name)
                };
                let col = lineage_from_ast_expr(
                    expr,
                    name,
                    db_type,
                    active_database,
                    &source_map,
                    single_source.as_ref(),
                    cte_map,
                    depth,
                    has_any_from_source,
                    &mut strict_violation,
                    &mut fail_closed_reason,
                );
                if !seen_any_gap {
                    known_prefix_count += 1;
                }
                segments.push(ProjectionSegment::Known(vec![col]));
            }
        }
    }

    let gap_count = segments.iter().filter(|s| !matches!(s, ProjectionSegment::Known(_))).count();

    // Case 1: Zero gaps — every projection item (including multi-virtual `*`) resolved deterministically.
    if gap_count == 0 {
        let mut columns = Vec::new();
        for seg in segments {
            if let ProjectionSegment::Known(cols) = seg {
                for mut col in cols {
                    if let Some(name) = result_columns.get(columns.len()) {
                        col.result_name = name.clone();
                    }
                    columns.push(col);
                }
            }
        }
        return SqlLineageAnalysis {
            resolved_statement: fail_closed_reason.is_none()
                && (columns.len() == result_columns.len() || result_columns.is_empty()),
            select_star_single_database: None,
            select_star_single_table: None,
            has_unexpanded_multi_star: false,
            columns,
            strict_violation,
            fail_closed_reason,
        };
    }

    // Case 2: Exactly one gap and we know `result_columns` — align prefix & suffix deterministically and assign
    // the exact middle slice to that single table / gap!
    let known_total: usize = segments
        .iter()
        .map(|s| match s {
            ProjectionSegment::Known(cols) => cols.len(),
            _ => 0,
        })
        .sum();

    if gap_count == 1 && !result_columns.is_empty() && result_columns.len() >= known_total {
        let gap_len = result_columns.len() - known_total;
        let mut columns = Vec::with_capacity(result_columns.len());
        for seg in segments {
            match seg {
                ProjectionSegment::Known(cols) => {
                    for mut col in cols {
                        if let Some(name) = result_columns.get(columns.len()) {
                            col.result_name = name.clone();
                        }
                        columns.push(col);
                    }
                }
                ProjectionSegment::SingleTableGap(binding) => {
                    let start = columns.len();
                    for col_name in &result_columns[start..start + gap_len] {
                        columns.push(direct_lineage_for_binding(col_name.clone(), &binding));
                    }
                }
                ProjectionSegment::OpaqueGap(fallback_refs) => {
                    let start = columns.len();
                    let referenced_columns: Vec<(Option<String>, String)> =
                        fallback_refs.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
                    for col_name in &result_columns[start..start + gap_len] {
                        if fallback_refs.is_empty() {
                            columns.push(SqlColumnLineage {
                                result_name: col_name.clone(),
                                source_database: None,
                                source_table: None,
                                source_column: Some(col_name.clone()),
                                referenced_columns: Vec::new(),
                                referenced_column_scopes: Vec::new(),
                                is_direct: true,
                                is_pure_count: false,
                                is_constant: false,
                                disable_value_scan_fallback: false,
                            });
                        } else {
                            columns.push(SqlColumnLineage {
                                result_name: col_name.clone(),
                                source_database: None,
                                source_table: None,
                                source_column: None,
                                referenced_columns: referenced_columns.clone(),
                                referenced_column_scopes: fallback_refs.clone(),
                                is_direct: false,
                                is_pure_count: false,
                                is_constant: false,
                                disable_value_scan_fallback: true,
                            });
                        }
                    }
                }
            }
        }
        return SqlLineageAnalysis {
            resolved_statement: fail_closed_reason.is_none() && columns.len() == result_columns.len(),
            select_star_single_database: None,
            select_star_single_table: None,
            has_unexpanded_multi_star: false,
            columns,
            strict_violation,
            fail_closed_reason,
        };
    }

    // Case 3: Multiple gaps with known `result_columns` (e.g. `SELECT a.*, p1.*, p2.*` or `SELECT p1.*, a.y, p2.*`) —
    // preserve exact prefix and suffix lineages and match any middle virtual columns by name so renamed sensitive
    // columns from derived tables/CTEs can NEVER be dropped!
    if !result_columns.is_empty() {
        let first_gap_idx = segments.iter().position(|s| !matches!(s, ProjectionSegment::Known(_))).unwrap();
        let last_gap_idx = segments.iter().rposition(|s| !matches!(s, ProjectionSegment::Known(_))).unwrap();

        let mut prefix_cols = Vec::new();
        for seg in &segments[..first_gap_idx] {
            if let ProjectionSegment::Known(cols) = seg {
                prefix_cols.extend(cols.iter().cloned());
            }
        }
        let mut suffix_cols = Vec::new();
        for seg in &segments[last_gap_idx + 1..] {
            if let ProjectionSegment::Known(cols) = seg {
                suffix_cols.extend(cols.iter().cloned());
            }
        }

        if prefix_cols.len() + suffix_cols.len() <= result_columns.len() {
            let mut middle_known_by_name = HashMap::<String, SqlColumnLineage>::new();
            let mut middle_opaque_refs = Vec::<(Option<String>, Option<String>, String)>::new();
            for seg in &segments[first_gap_idx..=last_gap_idx] {
                match seg {
                    ProjectionSegment::Known(cols) => {
                        for col in cols {
                            let key = col.result_name.to_lowercase();
                            if let Some(existing) = middle_known_by_name.get(&key) {
                                let mut scopes = Vec::new();
                                collect_scopes_from_lineage(existing, &mut scopes);
                                collect_scopes_from_lineage(col, &mut scopes);
                                let referenced_columns =
                                    scopes.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
                                middle_known_by_name.insert(
                                    key,
                                    SqlColumnLineage {
                                        result_name: col.result_name.clone(),
                                        source_database: None,
                                        source_table: None,
                                        source_column: None,
                                        referenced_columns,
                                        referenced_column_scopes: scopes,
                                        is_direct: false,
                                        is_pure_count: false,
                                        is_constant: false,
                                        disable_value_scan_fallback: true,
                                    },
                                );
                            } else {
                                middle_known_by_name.insert(key, col.clone());
                            }
                        }
                    }
                    ProjectionSegment::OpaqueGap(refs) => {
                        for r in refs {
                            push_unique_scope(&mut middle_opaque_refs, r.clone());
                        }
                    }
                    ProjectionSegment::SingleTableGap(_) => {}
                }
            }

            let middle_end = result_columns.len() - suffix_cols.len();
            let mut columns = Vec::with_capacity(result_columns.len());
            for (idx, mut col) in prefix_cols.into_iter().enumerate() {
                col.result_name = result_columns[idx].clone();
                columns.push(col);
            }
            for col_name in &result_columns[columns.len()..middle_end] {
                if let Some(known) = middle_known_by_name.get(&col_name.to_lowercase()) {
                    let mut cloned = known.clone();
                    cloned.result_name = col_name.clone();
                    columns.push(cloned);
                } else if !middle_opaque_refs.is_empty() {
                    let referenced_columns =
                        middle_opaque_refs.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
                    columns.push(SqlColumnLineage {
                        result_name: col_name.clone(),
                        source_database: None,
                        source_table: None,
                        source_column: None,
                        referenced_columns,
                        referenced_column_scopes: middle_opaque_refs.clone(),
                        is_direct: false,
                        is_pure_count: false,
                        is_constant: false,
                        disable_value_scan_fallback: true,
                    });
                } else {
                    columns.push(SqlColumnLineage {
                        result_name: col_name.clone(),
                        source_database: None,
                        source_table: None,
                        source_column: Some(col_name.clone()),
                        referenced_columns: Vec::new(),
                        referenced_column_scopes: Vec::new(),
                        is_direct: true,
                        is_pure_count: false,
                        is_constant: false,
                        disable_value_scan_fallback: false,
                    });
                }
            }
            for (offset, mut col) in suffix_cols.into_iter().enumerate() {
                col.result_name = result_columns[middle_end + offset].clone();
                columns.push(col);
            }
            return SqlLineageAnalysis {
                resolved_statement: false,
                select_star_single_database: None,
                select_star_single_table: None,
                has_unexpanded_multi_star: true,
                columns,
                strict_violation,
                fail_closed_reason,
            };
        }
    }

    // Inner query (`result_columns` empty) with unexpanded star(s): still preserve all known columns
    // so `VirtualRelationLineage::columns_by_name` can resolve outer references like `outer_t.y`.
    let mut partial_known = Vec::new();
    for seg in segments {
        if let ProjectionSegment::Known(cols) = seg {
            partial_known.extend(cols);
        }
    }
    SqlLineageAnalysis {
        resolved_statement: false,
        select_star_single_database: single_source.as_ref().and_then(|b| b.database.clone()),
        select_star_single_table: single_source.map(|b| b.table),
        has_unexpanded_multi_star: true,
        columns: partial_known,
        strict_violation,
        fail_closed_reason,
    }
}

fn infer_unnamed_expr_result_name(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Identifier(ident) => Some(ident.value.clone()),
        Expr::CompoundIdentifier(parts) => parts.last().map(|i| i.value.clone()),
        Expr::Nested(inner) => infer_unnamed_expr_result_name(inner),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_from_tables(
    twj: &TableWithJoins,
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
    derived_counter: &mut usize,
    source_map: &mut TableSourceMap,
    base_tables: &mut Vec<TableSourceBinding>,
    from_relations: &mut Vec<FromRelationEntry>,
    strict_violation: &mut Option<String>,
    fail_closed_reason: &mut Option<String>,
) -> bool {
    if !register_table_factor(
        &twj.relation,
        db_type,
        active_database,
        cte_map,
        depth,
        derived_counter,
        source_map,
        base_tables,
        from_relations,
        strict_violation,
        fail_closed_reason,
    ) {
        return false;
    }
    for join in &twj.joins {
        if !register_table_factor(
            &join.relation,
            db_type,
            active_database,
            cte_map,
            depth,
            derived_counter,
            source_map,
            base_tables,
            from_relations,
            strict_violation,
            fail_closed_reason,
        ) {
            return false;
        }
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn register_table_factor(
    factor: &TableFactor,
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
    derived_counter: &mut usize,
    source_map: &mut TableSourceMap,
    base_tables: &mut Vec<TableSourceBinding>,
    from_relations: &mut Vec<FromRelationEntry>,
    strict_violation: &mut Option<String>,
    fail_closed_reason: &mut Option<String>,
) -> bool {
    match factor {
        TableFactor::Table { name, alias, .. } => {
            let ident_values: Vec<&str> =
                name.0.iter().filter_map(|part| part.as_ident().map(|ident| ident.value.as_str())).collect();
            let Some(&table_str) = ident_values.last() else {
                return false;
            };
            // Resolve CTE references before treating an unqualified name as a physical table.
            if ident_values.len() == 1 {
                if let Some(cte_vrel) = cte_map.get(&table_str.to_lowercase()) {
                    let alias_key = alias.as_ref().map(|a| a.name.value.as_str()).unwrap_or(table_str);
                    source_map.register_virtual(alias_key, cte_vrel.clone());
                    from_relations.push(FromRelationEntry::Virtual(cte_vrel.clone()));
                    return true;
                }
            }
            let source_db =
                crate::production_safety::resolve_qualified_object_database(&ident_values, db_type, active_database)
                    .map(ToOwned::to_owned);
            let binding = TableSourceBinding { database: source_db, table: table_str.to_string() };
            base_tables.push(binding.clone());
            from_relations.push(FromRelationEntry::Base(binding.clone()));
            source_map.register(&ident_values, alias.as_ref().map(|a| a.name.value.as_str()), binding);
            true
        }
        TableFactor::Derived { subquery, alias, .. } => {
            if strict_violation.is_none() {
                *strict_violation =
                    Some("Derived subqueries or table functions in FROM are blocked under strict masking mode.".into());
            }
            let inner = analyze_query_lineage(subquery, &[], db_type, active_database, cte_map, depth + 1);
            if fail_closed_reason.is_none() {
                *fail_closed_reason = inner.fail_closed_reason.clone();
            }
            let alias_cols = alias.as_ref().map(|a| a.columns.as_slice()).unwrap_or(&[]);
            let vrel = VirtualRelationLineage::from_analysis(inner, alias_cols);
            let alias_key = alias.as_ref().map(|a| a.name.value.clone()).unwrap_or_else(|| {
                let idx = *derived_counter;
                *derived_counter += 1;
                format!("__derived_{idx}")
            });
            source_map.register_virtual(&alias_key, vrel.clone());
            from_relations.push(FromRelationEntry::Virtual(vrel));
            true
        }
        TableFactor::NestedJoin { table_with_joins, .. } => collect_from_tables(
            table_with_joins,
            db_type,
            active_database,
            cte_map,
            depth,
            derived_counter,
            source_map,
            base_tables,
            from_relations,
            strict_violation,
            fail_closed_reason,
        ),
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
fn lineage_from_ast_expr(
    expr: &Expr,
    result_name: String,
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    source_map: &TableSourceMap,
    single_source: Option<&TableSourceBinding>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
    has_any_from_table: bool,
    strict_violation: &mut Option<String>,
    fail_closed_reason: &mut Option<String>,
) -> SqlColumnLineage {
    match expr {
        Expr::Identifier(ident) => {
            if let Some(virtual_lineage) = source_map.resolve_unqualified_virtual(&ident.value, result_name.clone()) {
                return virtual_lineage;
            }
            let source_database = single_source.and_then(|b| b.database.clone());
            let source_table = single_source.map(|b| b.table.clone());
            if source_table.is_none() && has_any_from_table && strict_violation.is_none() {
                *strict_violation = Some(format!(
                    "unqualified column \"{}\" in a multi-table query must be table-qualified under strict mode",
                    ident.value
                ));
            }
            SqlColumnLineage {
                result_name,
                source_database,
                source_table,
                source_column: Some(ident.value.clone()),
                referenced_columns: Vec::new(),
                referenced_column_scopes: Vec::new(),
                is_direct: true,
                is_pure_count: false,
                is_constant: false,
                disable_value_scan_fallback: false,
            }
        }
        Expr::CompoundIdentifier(parts) if parts.len() >= 2 => {
            if parts.len() == 2 {
                if let Some(vrel) = source_map.virtual_relations.get(&parts[0].value.to_lowercase()) {
                    if let Some(virtual_lineage) = vrel.resolve_column(&parts[1].value, result_name.clone()) {
                        return virtual_lineage;
                    }
                }
            }
            let (source_database, source_table, col_name) =
                resolve_compound_ident(parts, db_type, active_database, source_map);
            if source_database.is_none()
                && has_any_from_table
                && strict_violation.is_none()
                && active_database.is_some()
            {
                *strict_violation = Some(format!(
                    "ambiguous table qualifier for column \"{col_name}\" across multiple tables must be uniquely aliased under strict mode"
                ));
            }
            SqlColumnLineage {
                result_name,
                source_database,
                source_table,
                source_column: Some(col_name),
                referenced_columns: Vec::new(),
                referenced_column_scopes: Vec::new(),
                is_direct: true,
                is_pure_count: false,
                is_constant: false,
                disable_value_scan_fallback: false,
            }
        }
        Expr::Nested(inner) => lineage_from_ast_expr(
            inner,
            result_name,
            db_type,
            active_database,
            source_map,
            single_source,
            cte_map,
            depth,
            has_any_from_table,
            strict_violation,
            fail_closed_reason,
        ),
        _ => {
            let refs = inspect_ast_expr(expr, db_type, active_database, source_map, single_source, cte_map, depth);
            if fail_closed_reason.is_none() {
                *fail_closed_reason = refs.fail_closed_reason;
            }
            if !refs.is_constant && strict_violation.is_none() {
                *strict_violation = Some(format!(
                    "projection \"{result_name}\" uses a non-direct expression ({expr}) under strict masking mode"
                ));
            }
            let referenced_columns =
                refs.referenced_column_scopes.iter().map(|(_, tbl, c)| (tbl.clone(), c.clone())).collect();
            SqlColumnLineage {
                result_name,
                source_database: single_source.and_then(|b| b.database.clone()),
                source_table: None,
                source_column: None,
                referenced_columns,
                referenced_column_scopes: refs.referenced_column_scopes,
                is_direct: false,
                is_pure_count: refs.is_pure_count,
                is_constant: refs.is_constant,
                disable_value_scan_fallback: refs.disable_value_scan_fallback,
            }
        }
    }
}

fn resolve_compound_ident(
    parts: &[Ident],
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    source_map: &TableSourceMap,
) -> (Option<String>, Option<String>, String) {
    let col_name = parts.last().expect("len >= 2").value.clone();
    let qualifier_parts: Vec<&str> = parts[..parts.len() - 1].iter().map(|i| i.value.as_str()).collect();
    let (source_database, source_table) = source_map.resolve_qualifier(&qualifier_parts, db_type, active_database);
    (source_database, source_table, col_name)
}

fn is_multi_value_aggregate_function_name(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "group_concat"
            | "string_agg"
            | "listagg"
            | "array_agg"
            | "json_arrayagg"
            | "json_objectagg"
            | "json_agg"
            | "jsonb_agg"
            | "jsonb_object_agg"
            | "xmlagg"
            | "collect_list"
            | "collect_set"
            | "group_array"
            | "wm_concat"
    )
}

fn literal_contains_builtin_pii_pattern(s: &str) -> bool {
    let rx = builtin_regexes();
    rx.phone.is_match(s)
        || rx.email.is_match(s)
        || rx.id_card.is_match(s)
        || rx.bank_card.is_match(s)
        || rx.credential_token.is_match(s)
        || rx.credential_uri.is_match(s)
        || rx.credential_kv.is_match(s)
}

struct ExprScopeFrame {
    source_map: TableSourceMap,
    single_source: Option<TableSourceBinding>,
    cte_map: HashMap<String, VirtualRelationLineage>,
}

struct ExprRefCollector<'a> {
    db_type: Option<DatabaseType>,
    active_database: Option<&'a str>,
    scope_stack: Vec<ExprScopeFrame>,
    pushed_query_frames: Vec<bool>,
    out: Vec<(Option<String>, Option<String>, String)>,
    has_multi_value_aggregate: bool,
    has_sensitive_literal: bool,
    fail_closed_reason: Option<String>,
    depth: usize,
}

impl<'a> ExprRefCollector<'a> {
    fn resolve_identifier(&mut self, ident: &Ident) {
        for frame in self.scope_stack.iter().rev() {
            let mut matched_virtual = false;
            for vrel in frame.source_map.virtual_relations.values() {
                if vrel.columns_by_name.contains_key(&ident.value.to_lowercase()) {
                    vrel.collect_column_scopes(&ident.value, &mut self.out);
                    matched_virtual = true;
                }
            }
            if matched_virtual {
                return;
            }
            if frame.source_map.virtual_relations.len() == 1 && frame.single_source.is_none() {
                if let Some(vrel) = frame.source_map.virtual_relations.values().next() {
                    if vrel.collect_column_scopes(&ident.value, &mut self.out) {
                        return;
                    }
                }
            }
            if let Some(binding) = &frame.single_source {
                push_unique_scope(
                    &mut self.out,
                    (binding.database.clone(), Some(binding.table.clone()), ident.value.clone()),
                );
                return;
            }
        }
        push_unique_scope(&mut self.out, (self.active_database.map(ToOwned::to_owned), None, ident.value.clone()));
    }

    fn resolve_compound(&mut self, parts: &[Ident]) {
        let col_name = &parts.last().expect("len >= 2").value;
        let qualifier_parts: Vec<&str> = parts[..parts.len() - 1].iter().map(|i| i.value.as_str()).collect();
        for frame in self.scope_stack.iter().rev() {
            if parts.len() == 2 {
                if let Some(vrel) = frame.source_map.virtual_relations.get(&parts[0].value.to_lowercase()) {
                    if vrel.collect_column_scopes(col_name, &mut self.out) {
                        return;
                    }
                }
            }
            if frame.source_map.has_qualifier(&qualifier_parts) {
                let (db, table) =
                    frame.source_map.resolve_qualifier(&qualifier_parts, self.db_type, self.active_database);
                push_unique_scope(&mut self.out, (db, table, col_name.clone()));
                return;
            }
        }
        if let Some(frame) = self.scope_stack.last() {
            let (db, table) = frame.source_map.resolve_qualifier(&qualifier_parts, self.db_type, self.active_database);
            push_unique_scope(&mut self.out, (db, table, col_name.clone()));
        }
    }
}

impl Visitor for ExprRefCollector<'_> {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Self::Break> {
        let next_depth = self.depth + self.pushed_query_frames.len() + 1;
        if next_depth >= MAX_LINEAGE_DEPTH && self.fail_closed_reason.is_none() {
            self.fail_closed_reason = Some(format!(
                "SQL subquery nesting exceeded masking lineage safety depth limit ({MAX_LINEAGE_DEPTH})."
            ));
        }
        if let Some(with) = &query.with {
            let parent_ctes = self.scope_stack.last().map(|f| f.cte_map.clone()).unwrap_or_default();
            let mut next_ctes = parent_ctes;
            for cte in &with.cte_tables {
                let cte_analysis =
                    analyze_query_lineage(&cte.query, &[], self.db_type, self.active_database, &next_ctes, next_depth);
                if self.fail_closed_reason.is_none() {
                    self.fail_closed_reason = cte_analysis.fail_closed_reason.clone();
                }
                let vrel = VirtualRelationLineage::from_analysis(cte_analysis, &cte.alias.columns);
                next_ctes.insert(cte.alias.name.value.to_lowercase(), vrel);
            }
            let parent_source_map = self.scope_stack.last().map(|f| f.source_map.clone()).unwrap_or_default();
            let parent_single = self.scope_stack.last().and_then(|f| f.single_source.clone());
            self.scope_stack.push(ExprScopeFrame {
                source_map: parent_source_map,
                single_source: parent_single,
                cte_map: next_ctes,
            });
            self.pushed_query_frames.push(true);
        } else {
            self.pushed_query_frames.push(false);
        }
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _query: &Query) -> ControlFlow<Self::Break> {
        if self.pushed_query_frames.pop() == Some(true) {
            self.scope_stack.pop();
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_select(&mut self, select: &Select) -> ControlFlow<Self::Break> {
        let cte_map = self.scope_stack.last().map(|f| f.cte_map.clone()).unwrap_or_default();
        let mut source_map = TableSourceMap::default();
        let mut base_tables = Vec::new();
        let mut from_relations = Vec::new();
        let mut derived_counter = 0usize;
        let mut ignored_strict = None;
        let mut local_fail_closed = None;
        let current_depth = self.depth + self.pushed_query_frames.len();
        for twj in &select.from {
            let _ = collect_from_tables(
                twj,
                self.db_type,
                self.active_database,
                &cte_map,
                current_depth,
                &mut derived_counter,
                &mut source_map,
                &mut base_tables,
                &mut from_relations,
                &mut ignored_strict,
                &mut local_fail_closed,
            );
        }
        if self.fail_closed_reason.is_none() {
            self.fail_closed_reason = local_fail_closed;
        }
        let single_source =
            (base_tables.len() == 1 && source_map.virtual_relations.is_empty()).then(|| base_tables[0].clone());
        self.scope_stack.push(ExprScopeFrame { source_map, single_source, cte_map });
        ControlFlow::Continue(())
    }

    fn post_visit_select(&mut self, _select: &Select) -> ControlFlow<Self::Break> {
        self.scope_stack.pop();
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<Self::Break> {
        match expr {
            Expr::Identifier(ident) => self.resolve_identifier(ident),
            Expr::CompoundIdentifier(parts) if parts.len() >= 2 => self.resolve_compound(parts),
            Expr::Function(func) => {
                if let Some(ident) = func.name.0.last().and_then(|p| p.as_ident()) {
                    if is_multi_value_aggregate_function_name(&ident.value) {
                        self.has_multi_value_aggregate = true;
                    }
                }
            }
            Expr::Value(value) => match &value.value {
                sqlparser::ast::Value::SingleQuotedString(s) | sqlparser::ast::Value::DoubleQuotedString(s) => {
                    if literal_contains_builtin_pii_pattern(s) {
                        self.has_sensitive_literal = true;
                    }
                }
                _ => {}
            },
            _ => {}
        }
        ControlFlow::Continue(())
    }
}

fn inspect_ast_expr(
    expr: &Expr,
    db_type: Option<DatabaseType>,
    active_database: Option<&str>,
    source_map: &TableSourceMap,
    single_source: Option<&TableSourceBinding>,
    cte_map: &HashMap<String, VirtualRelationLineage>,
    depth: usize,
) -> ParsedExprRefs {
    let mut collector = ExprRefCollector {
        db_type,
        active_database,
        scope_stack: vec![ExprScopeFrame {
            source_map: source_map.clone(),
            single_source: single_source.cloned(),
            cte_map: cte_map.clone(),
        }],
        pushed_query_frames: Vec::new(),
        out: Vec::new(),
        has_multi_value_aggregate: false,
        has_sensitive_literal: false,
        fail_closed_reason: None,
        depth,
    };
    let _ = expr.visit(&mut collector);
    let is_pure_count = match expr {
        Expr::Function(func) => func
            .name
            .0
            .last()
            .and_then(|part| part.as_ident())
            .is_some_and(|ident| ident.value.eq_ignore_ascii_case("count")),
        _ => false,
    };
    let is_constant = matches!(expr, Expr::Value(_));
    ParsedExprRefs {
        referenced_column_scopes: collector.out,
        is_pure_count,
        is_constant,
        disable_value_scan_fallback: collector.has_multi_value_aggregate || collector.has_sensitive_literal,
        fail_closed_reason: collector.fail_closed_reason,
    }
}

// ---------------------------------------------------------------------------
// Built-in value regex registry & false-positive guards
// ---------------------------------------------------------------------------

struct BuiltinRegexes {
    credential_token: Regex,
    credential_uri: Regex,
    credential_kv: Regex,
    phone: Regex,
    email: Regex,
    id_card: Regex,
    bank_card: Regex,
}

fn builtin_regexes() -> &'static BuiltinRegexes {
    static REGEXES: OnceLock<BuiltinRegexes> = OnceLock::new();
    REGEXES.get_or_init(|| BuiltinRegexes {
        credential_token: Regex::new(
            r"(?:sk-(?:live|test|proj|ant|or)-[A-Za-z0-9_\-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_\-]{16,}|xox[baprs]-[A-Za-z0-9\-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{35}|Bearer\s+[A-Za-z0-9._\-]{16,}|eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)",
        )
        .expect("valid credential token regex"),
        credential_uri: Regex::new(
            r#"([A-Za-z][A-Za-z0-9+.\-]*://[^/\s?#:'",;)]*:)([^/\s?#'",;)]+)(@[A-Za-z0-9.\-\[\]:]+)"#,
        )
        .expect("valid credential uri regex"),
        credential_kv: Regex::new(
            r#"(?i)\b(password|passwd|pwd|secret|secret_key|api_key|apikey|token|auth_token|access_token|refresh_token|client_secret)\s*([:=])\s*(['"]?)([^\s'",;&}{]{4,})"#,
        )
        .expect("valid credential kv regex"),
        phone: Regex::new(r"(?:\+?86[-\s]?)?1[3-9]\d{9}").expect("valid phone regex"),
        email: Regex::new(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}").expect("valid email regex"),
        id_card: Regex::new(
            r"[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]",
        )
        .expect("valid id_card regex"),
        bank_card: Regex::new(r"(?:62|4\d|5[1-5])\d{14,17}").expect("valid bank_card regex"),
    })
}

/// Guard against masking boolean, temporal, or statistical/status derived columns.
pub fn is_builtin_false_positive_column(column_name: &str, data_type: Option<&str>) -> bool {
    if let Some(dtype) = data_type.map(|t| t.trim().to_ascii_lowercase()) {
        if !dtype.is_empty() {
            if dtype == "bool"
                || dtype == "boolean"
                || dtype == "bit"
                || dtype == "bit(1)"
                || dtype == "tinyint(1)"
                || dtype == "date"
                || dtype == "time"
                || dtype.starts_with("datetime")
                || dtype.starts_with("timestamp")
                || dtype == "year"
            {
                return true;
            }
        }
    }

    let lower = column_name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }

    const EXACT_SAFE_NAMES: &[&str] = &[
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
    ];
    if EXACT_SAFE_NAMES.contains(&lower.as_str()) {
        return true;
    }

    const SAFE_PREFIXES: &[&str] = &["is_", "has_", "can_", "count_", "total_", "num_"];
    if SAFE_PREFIXES.iter().any(|prefix| lower.starts_with(prefix)) {
        return true;
    }

    const SAFE_SUFFIXES: &[&str] = &[
        "_count",
        "_cnt",
        "_total",
        "_verified",
        "_enabled",
        "_disabled",
        "_status",
        "_state",
        "_type",
        "_kind",
        "_flag",
        "_at",
        "_time",
        "_date",
        "_timestamp",
        "_tokens",
    ];
    SAFE_SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
}

pub fn builtin_rule_matches_column(id: McpBuiltinRuleId, column_name: &str, data_type: Option<&str>) -> bool {
    if is_builtin_false_positive_column(column_name, data_type) {
        return false;
    }
    let lower = column_name.trim().to_ascii_lowercase();
    // Numeric columns should not match credentials / email / full_name / address heuristics.
    let is_numeric_type = data_type.is_some_and(|dt| {
        let dt = dt.trim().to_ascii_lowercase();
        dt.contains("int")
            || dt.contains("float")
            || dt.contains("double")
            || dt.contains("numeric")
            || dt.contains("decimal")
            || dt == "real"
    });
    if is_numeric_type
        && matches!(
            id,
            McpBuiltinRuleId::Credentials
                | McpBuiltinRuleId::Email
                | McpBuiltinRuleId::FullName
                | McpBuiltinRuleId::Address
        )
    {
        return false;
    }

    match id {
        McpBuiltinRuleId::Credentials => {
            matches!(
                lower.as_str(),
                "password"
                    | "passwd"
                    | "pwd"
                    | "user_password"
                    | "password_hash"
                    | "encrypted_password"
                    | "secret"
                    | "secret_value"
                    | "app_secret"
                    | "client_secret"
                    | "api_secret"
                    | "webhook_secret"
                    | "signing_secret"
                    | "secret_key"
                    | "access_key"
                    | "access_key_secret"
                    | "private_key"
                    | "encryption_key"
                    | "master_key"
                    | "api_key"
                    | "apikey"
                    | "token"
                    | "token_value"
                    | "auth_token"
                    | "access_token"
                    | "refresh_token"
                    | "bearer_token"
                    | "session_token"
                    | "id_token"
                    | "jwt"
                    | "jwt_token"
                    | "credential"
                    | "credentials"
                    | "credential_value"
                    | "connection_string"
                    | "conn_str"
                    | "dsn"
                    | "jdbc_url"
                    | "database_url"
                    | "db_url"
            ) || lower.starts_with("secret_")
                || lower.starts_with("password_")
                || lower.starts_with("passwd_")
                || lower.starts_with("pwd_")
                || lower.starts_with("api_key_")
                || lower.starts_with("apikey_")
                || lower.starts_with("private_key_")
                || lower.ends_with("_password")
                || lower.ends_with("_passwd")
                || lower.ends_with("_pwd")
                || lower.ends_with("_secret")
                || lower.ends_with("_secret_value")
                || lower.ends_with("_secret_key")
                || lower.ends_with("_access_key")
                || lower.ends_with("_api_key")
                || lower.ends_with("_apikey")
                || lower.ends_with("_private_key")
                || lower.ends_with("_encryption_key")
                || lower.ends_with("_master_key")
                || lower.ends_with("_access_token")
                || lower.ends_with("_refresh_token")
                || lower.ends_with("_auth_token")
                || lower.ends_with("_bearer_token")
                || lower.ends_with("_session_token")
                || lower.ends_with("_id_token")
                || lower.ends_with("_client_secret")
                || lower.ends_with("_credential")
                || lower.ends_with("_credentials")
        }
        McpBuiltinRuleId::Phone => {
            matches!(
                lower.as_str(),
                "phone"
                    | "mobile"
                    | "tel"
                    | "telephone"
                    | "cellphone"
                    | "phone_no"
                    | "phone_number"
                    | "mobile_no"
                    | "mobile_phone"
            ) || lower.ends_with("_phone")
                || lower.ends_with("_mobile")
                || lower.ends_with("_tel")
        }
        McpBuiltinRuleId::Email => {
            matches!(lower.as_str(), "email" | "mail" | "e_mail" | "email_address" | "user_email")
                || lower.ends_with("_email")
                || lower.ends_with("_mail")
        }
        McpBuiltinRuleId::IdCard => {
            matches!(
                lower.as_str(),
                "id_card"
                    | "idcard"
                    | "id_no"
                    | "id_number"
                    | "identity_card"
                    | "identity_no"
                    | "cert_no"
                    | "certificate_no"
                    | "citizen_id"
                    | "national_id"
                    | "passport"
                    | "passport_no"
                    | "ssn"
            ) || lower.ends_with("_id_card")
                || lower.ends_with("_idcard")
                || lower.ends_with("_cert_no")
                || lower.ends_with("_ssn")
        }
        McpBuiltinRuleId::BankCard => {
            matches!(
                lower.as_str(),
                "bank_card"
                    | "bankcard"
                    | "bank_card_no"
                    | "card_no"
                    | "card_number"
                    | "bank_account"
                    | "bank_account_no"
                    | "iban"
                    | "credit_card"
            ) || lower.ends_with("_bank_card")
                || lower.ends_with("_card_no")
                || lower.ends_with("_iban")
        }
        McpBuiltinRuleId::FullName => {
            matches!(
                lower.as_str(),
                "real_name"
                    | "realname"
                    | "full_name"
                    | "fullname"
                    | "true_name"
                    | "chinese_name"
                    | "contact_name"
                    | "customer_name"
                    | "buyer_name"
                    | "receiver_name"
                    | "recipient_name"
                    | "consignee"
                    | "consignee_name"
                    | "legal_person"
                    | "holder_name"
                    | "patient_name"
            )
        }
        McpBuiltinRuleId::Address => {
            matches!(
                lower.as_str(),
                "address"
                    | "addr"
                    | "detail_addr"
                    | "detail_address"
                    | "full_address"
                    | "home_address"
                    | "shipping_address"
                    | "delivery_address"
                    | "receiver_address"
                    | "residential_address"
                    | "contact_address"
                    | "street_address"
            ) || (lower.ends_with("_address") && !lower.ends_with("email_address"))
                || lower.ends_with("_addr")
        }
    }
}

// ---------------------------------------------------------------------------
// Compiled Masker for a concrete (connection_id, default_sub_scope)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum CompiledCustomMatcher {
    ColumnWildcard(String),
    ColumnRegex(Regex),
    ValueRegex(Regex),
}

#[derive(Debug, Clone)]
struct CompiledCustomRule {
    rule_tag: String,
    label: String,
    scope_mode: McpMaskingRuleScopeMode,
    scopes: Vec<McpMaskingScopeTarget>,
    skip_scopes: Vec<McpMaskingScopeTarget>,
    table_pattern: Option<String>,
    matcher: CompiledCustomMatcher,
    action: McpMaskingAction,
}

#[derive(Debug, Clone)]
struct CompiledBuiltinRule {
    id: McpBuiltinRuleId,
    rule_tag: String,
    scope_mode: McpMaskingRuleScopeMode,
    scopes: Vec<McpMaskingScopeTarget>,
    skip_scopes: Vec<McpMaskingScopeTarget>,
    action: McpMaskingAction,
}

/// Optional SQL / MongoDB source context supplied to tabular masking.
#[derive(Debug, Clone, Copy, Default)]
pub struct TabularMaskContext<'a> {
    pub sql: Option<&'a str>,
    pub db_type: Option<DatabaseType>,
    pub active_database: Option<&'a str>,
    /// Default source table or collection name when not derived from SQL (e.g. MongoDB `collection`).
    pub default_source_table: Option<&'a str>,
    /// Default source field name for single-column scalar projections (e.g. MongoDB `distinct("salary")`).
    pub default_source_column: Option<&'a str>,
}

#[derive(Debug, Clone)]
enum StableHashSecret {
    None,
    HmacKey(Vec<u8>),
    Precomputed(HashMap<String, String>),
    /// Active rule requires `StableHash`; waiting for remote backend hash batching
    /// (`WebBackend`). Any masking invocation before `with_precomputed_hashes`
    /// fails closed with `MaskingError::InvalidPolicy`.
    PendingRemote,
}

#[derive(Debug, Clone, Default)]
struct ScopeRuleView {
    active: bool,
    strict_mode: bool,
    table_scoped_custom_rules: Vec<CompiledCustomRule>,
    global_custom_rules: Vec<CompiledCustomRule>,
    value_custom_rules: Vec<CompiledCustomRule>,
    builtin_rules: Vec<CompiledBuiltinRule>,
}

impl ScopeRuleView {
    fn uses_stable_hash(&self) -> bool {
        self.table_scoped_custom_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
            || self.global_custom_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
            || self.value_custom_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
            || self.builtin_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
    }

    /// Match a single field/column against custom + built-in column rules.
    /// Priority:
    /// 1. Table-scoped custom rules (when `source_table` matches `table_pattern`)
    /// 2. Global (unscoped-table) custom rules
    /// 3. Enabled built-in rules (with false-positive guards)
    fn match_column_rule(
        &self,
        source_table: Option<&str>,
        source_column: Option<&str>,
        result_column: &str,
        data_type: Option<&str>,
    ) -> Option<(String, String, McpMaskingAction)> {
        if !self.active {
            return None;
        }
        let candidates = {
            let mut list = Vec::with_capacity(3);
            if let Some(src) = source_column.filter(|s| !s.is_empty()) {
                list.push(src);
                // Support dotted document field paths such as MongoDB `distinct("contact.salary")`.
                if let Some(leaf) = src.rsplit('.').next().filter(|leaf| !leaf.is_empty() && *leaf != src) {
                    list.push(leaf);
                }
            }
            if !result_column.is_empty() && !list.iter().any(|c| c.eq_ignore_ascii_case(result_column)) {
                list.push(result_column);
            }
            list
        };

        // 1. Table-scoped custom rules
        if let Some(table) = source_table.filter(|t| !t.is_empty()) {
            for rule in &self.table_scoped_custom_rules {
                if let Some(table_pat) = &rule.table_pattern {
                    if !multi_wildcard_match(table_pat, table) {
                        continue;
                    }
                }
                if candidates.iter().any(|col| custom_column_matches(&rule.matcher, col)) {
                    return Some((rule.rule_tag.clone(), rule.label.clone(), rule.action.clone()));
                }
            }
        }

        // 2. Global custom rules (table_pattern is None)
        for rule in &self.global_custom_rules {
            if candidates.iter().any(|col| custom_column_matches(&rule.matcher, col)) {
                return Some((rule.rule_tag.clone(), rule.label.clone(), rule.action.clone()));
            }
        }

        // 3. Built-in rules (prefer physical source column when resolved so `SELECT phone AS remark` matches `phone`,
        //    and `SELECT total_tokens AS token` is guarded by `total_tokens`!)
        let primary_raw = source_column.filter(|s| !s.is_empty()).unwrap_or(result_column);
        let primary_col = primary_raw.rsplit('.').next().filter(|s| !s.is_empty()).unwrap_or(primary_raw);
        for rule in &self.builtin_rules {
            if builtin_rule_matches_column(rule.id, primary_col, data_type)
                || (primary_col != result_column
                    && !is_builtin_false_positive_column(primary_col, data_type)
                    && builtin_rule_matches_column(rule.id, result_column, data_type))
            {
                return Some((rule.rule_tag.clone(), rule.id.as_str().to_string(), rule.action.clone()));
            }
        }

        None
    }
}

/// Pre-compiled masking evaluator bound to one `connection_id` and a default
/// `sub_scope`, while retaining per-database scope rules for cross-database SQL.
#[derive(Debug, Clone)]
pub struct CompiledMasker {
    connection_id: String,
    default_sub_scope: Option<String>,
    has_sub_scope_variance: bool,
    resolve_sql_source_columns: bool,
    mask_structured_json: bool,
    policy_strict_mode: bool,
    exempt_scopes: Vec<McpMaskingScopeTarget>,
    all_custom_rules: Vec<CompiledCustomRule>,
    all_builtin_rules: Vec<CompiledBuiltinRule>,
    default_view: ScopeRuleView,
    hash_secret: StableHashSecret,
}

fn scope_targets_have_selected_db_for_conn(targets: &[McpMaskingScopeTarget], connection_id: &str) -> bool {
    targets.iter().any(|t| t.connection_id == connection_id && t.database_mode == McpMaskingDatabaseMode::Selected)
}

fn rule_could_match_connection(
    connection_id: &str,
    mode: McpMaskingRuleScopeMode,
    scopes: &[McpMaskingScopeTarget],
    skip_scopes: &[McpMaskingScopeTarget],
) -> bool {
    if skip_scopes
        .iter()
        .any(|skip| skip.connection_id == connection_id && skip.database_mode == McpMaskingDatabaseMode::All)
    {
        return false;
    }
    match mode {
        McpMaskingRuleScopeMode::All => true,
        McpMaskingRuleScopeMode::Selected => scopes.iter().any(|target| target.connection_id == connection_id),
    }
}

fn rule_matches_sub_scope(
    connection_id: &str,
    sub_scope: Option<&str>,
    mode: McpMaskingRuleScopeMode,
    scopes: &[McpMaskingScopeTarget],
    skip_scopes: &[McpMaskingScopeTarget],
) -> bool {
    if skip_scopes.iter().any(|skip| skip.matches(connection_id, sub_scope)) {
        return false;
    }
    match mode {
        McpMaskingRuleScopeMode::All => true,
        McpMaskingRuleScopeMode::Selected => scopes.iter().any(|target| target.matches(connection_id, sub_scope)),
    }
}

impl CompiledMasker {
    pub fn disabled() -> Self {
        Self {
            connection_id: String::new(),
            default_sub_scope: None,
            has_sub_scope_variance: false,
            resolve_sql_source_columns: true,
            mask_structured_json: true,
            policy_strict_mode: false,
            exempt_scopes: Vec::new(),
            all_custom_rules: Vec::new(),
            all_builtin_rules: Vec::new(),
            default_view: ScopeRuleView::default(),
            hash_secret: StableHashSecret::None,
        }
    }

    /// Compile the effective rule snapshot for `(connection_id, sub_scope)`.
    /// Fails closed if an active rule carries an invalid regex in storage or if
    /// `StableHash` is required without a valid `hmac_key`.
    pub fn compile(
        policy: &McpMaskingPolicy,
        connection_id: &str,
        sub_scope: Option<&str>,
        hmac_key: Option<&[u8]>,
    ) -> Result<Self, MaskingError> {
        Self::compile_internal(policy, None, connection_id, sub_scope, hmac_key, false)
    }

    pub fn compile_for_channel(
        policy: &McpMaskingPolicy,
        channel: DataMaskingChannel,
        connection_id: &str,
        sub_scope: Option<&str>,
        hmac_key: Option<&[u8]>,
    ) -> Result<Self, MaskingError> {
        Self::compile_internal(policy, Some(channel), connection_id, sub_scope, hmac_key, false)
    }

    /// Compile for remote backends (such as `WebBackend`) that compute
    /// `StableHash` digests via an authenticated server endpoint without
    /// transferring the raw `hmac_key` over HTTP. Callers MUST hydrate hashes
    /// via [`Self::with_precomputed_hashes`] when [`Self::needs_remote_hashes`]
    /// is true; otherwise execution fails closed.
    pub fn compile_with_remote_hashes(
        policy: &McpMaskingPolicy,
        connection_id: &str,
        sub_scope: Option<&str>,
    ) -> Result<Self, MaskingError> {
        Self::compile_internal(policy, None, connection_id, sub_scope, None, true)
    }

    pub fn compile_with_remote_hashes_for_channel(
        policy: &McpMaskingPolicy,
        channel: DataMaskingChannel,
        connection_id: &str,
        sub_scope: Option<&str>,
    ) -> Result<Self, MaskingError> {
        Self::compile_internal(policy, Some(channel), connection_id, sub_scope, None, true)
    }

    pub fn compile_profile(
        profile: &DataMaskingChannelProfile,
        connection_id: &str,
        sub_scope: Option<&str>,
        hmac_key: Option<&[u8]>,
    ) -> Result<Self, MaskingError> {
        Self::compile_profile_internal(profile, connection_id, sub_scope, hmac_key, false)
    }

    fn compile_internal(
        policy: &McpMaskingPolicy,
        channel: Option<DataMaskingChannel>,
        connection_id: &str,
        sub_scope: Option<&str>,
        hmac_key: Option<&[u8]>,
        allow_remote_hashes: bool,
    ) -> Result<Self, MaskingError> {
        let profile = match channel {
            Some(ch) => policy.resolve_for_channel(ch),
            None => policy.unified_profile_for_enabled(policy.enabled),
        };
        Self::compile_profile_internal(&profile, connection_id, sub_scope, hmac_key, allow_remote_hashes)
    }

    fn compile_profile_internal(
        profile: &DataMaskingChannelProfile,
        connection_id: &str,
        sub_scope: Option<&str>,
        hmac_key: Option<&[u8]>,
        allow_remote_hashes: bool,
    ) -> Result<Self, MaskingError> {
        if !profile.enabled {
            return Ok(Self::disabled());
        }
        // Connection-wide exemption (`database_mode == All`) covers every database on this connection.
        if profile
            .exempt_scopes
            .iter()
            .any(|s| s.connection_id == connection_id && s.database_mode == McpMaskingDatabaseMode::All)
        {
            return Ok(Self::disabled());
        }

        let exempt_scopes: Vec<McpMaskingScopeTarget> =
            profile.exempt_scopes.iter().filter(|s| s.connection_id == connection_id).cloned().collect();
        let mut has_sub_scope_variance = scope_targets_have_selected_db_for_conn(&exempt_scopes, connection_id);

        let mut all_custom_rules = Vec::new();
        for rule in &profile.custom_rules {
            if !rule.enabled
                || !rule_could_match_connection(connection_id, rule.scope_mode, &rule.scopes, &rule.skip_scopes)
            {
                continue;
            }
            has_sub_scope_variance |= scope_targets_have_selected_db_for_conn(&rule.scopes, connection_id)
                || scope_targets_have_selected_db_for_conn(&rule.skip_scopes, connection_id);
            let label = rule.name.clone().unwrap_or_else(|| rule.pattern.clone());
            let rule_tag = format!("custom:{}", rule.id);
            let matcher = match rule.match_mode {
                McpMaskingMatchMode::ColumnWildcard => CompiledCustomMatcher::ColumnWildcard(rule.pattern.clone()),
                McpMaskingMatchMode::ColumnRegex => {
                    let regex = Regex::new(&rule.pattern).map_err(|err| {
                        MaskingError::InvalidPolicy(format!(
                            "Active custom masking rule \"{label}\" has an invalid regular expression: {err}"
                        ))
                    })?;
                    CompiledCustomMatcher::ColumnRegex(regex)
                }
                McpMaskingMatchMode::ValueRegex => {
                    let regex = Regex::new(&rule.pattern).map_err(|err| {
                        MaskingError::InvalidPolicy(format!(
                            "Active custom masking rule \"{label}\" has an invalid value regular expression: {err}"
                        ))
                    })?;
                    CompiledCustomMatcher::ValueRegex(regex)
                }
            };
            all_custom_rules.push(CompiledCustomRule {
                rule_tag,
                label,
                scope_mode: rule.scope_mode,
                scopes: rule.scopes.clone(),
                skip_scopes: rule.skip_scopes.clone(),
                table_pattern: rule.table_pattern.clone(),
                matcher,
                action: rule.action.normalized(true),
            });
        }

        let mut all_builtin_rules = Vec::new();
        for rule in &profile.builtin_rules {
            if !rule.enabled
                || !rule_could_match_connection(connection_id, rule.scope_mode, &rule.scopes, &rule.skip_scopes)
            {
                continue;
            }
            has_sub_scope_variance |= scope_targets_have_selected_db_for_conn(&rule.scopes, connection_id)
                || scope_targets_have_selected_db_for_conn(&rule.skip_scopes, connection_id);
            all_builtin_rules.push(CompiledBuiltinRule {
                id: rule.id,
                rule_tag: format!("builtin:{}", rule.id.as_str()),
                scope_mode: rule.scope_mode,
                scopes: rule.scopes.clone(),
                skip_scopes: rule.skip_scopes.clone(),
                action: rule.action.normalized(false),
            });
        }

        let default_view = Self::build_view_for_sub_scope(
            connection_id,
            sub_scope,
            profile.strict_mode,
            &exempt_scopes,
            &all_custom_rules,
            &all_builtin_rules,
        );

        let any_rule_uses_stable_hash = if has_sub_scope_variance {
            all_custom_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
                || all_builtin_rules.iter().any(|r| r.action == McpMaskingAction::StableHash)
        } else {
            default_view.uses_stable_hash()
        };

        let hash_secret = if any_rule_uses_stable_hash {
            match hmac_key.filter(|k| !k.is_empty()) {
                Some(key) => StableHashSecret::HmacKey(key.to_vec()),
                None if allow_remote_hashes => StableHashSecret::PendingRemote,
                None => {
                    return Err(MaskingError::InvalidPolicy(
                        "MCP data masking requires a valid StableHash HMAC key, but the encrypted secret store key is unavailable."
                            .to_string(),
                    ));
                }
            }
        } else {
            match hmac_key.filter(|k| !k.is_empty()) {
                Some(key) => StableHashSecret::HmacKey(key.to_vec()),
                None => StableHashSecret::None,
            }
        };

        Ok(Self {
            connection_id: connection_id.to_string(),
            default_sub_scope: sub_scope.map(ToOwned::to_owned),
            has_sub_scope_variance,
            resolve_sql_source_columns: profile.resolve_sql_source_columns,
            mask_structured_json: profile.mask_structured_json,
            policy_strict_mode: profile.strict_mode,
            exempt_scopes,
            all_custom_rules,
            all_builtin_rules,
            default_view,
            hash_secret,
        })
    }

    pub fn with_precomputed_hashes(&self, hashes: HashMap<String, String>) -> Self {
        let mut cloned = self.clone();
        cloned.hash_secret = StableHashSecret::Precomputed(hashes);
        cloned
    }

    pub fn needs_remote_hashes(&self) -> bool {
        matches!(self.hash_secret, StableHashSecret::PendingRemote)
    }

    fn build_view_for_sub_scope(
        connection_id: &str,
        sub_scope: Option<&str>,
        policy_strict_mode: bool,
        exempt_scopes: &[McpMaskingScopeTarget],
        all_custom_rules: &[CompiledCustomRule],
        all_builtin_rules: &[CompiledBuiltinRule],
    ) -> ScopeRuleView {
        if exempt_scopes.iter().any(|s| s.matches(connection_id, sub_scope)) {
            return ScopeRuleView::default();
        }
        let mut table_scoped_custom_rules = Vec::new();
        let mut global_custom_rules = Vec::new();
        let mut value_custom_rules = Vec::new();

        for rule in all_custom_rules {
            if !rule_matches_sub_scope(connection_id, sub_scope, rule.scope_mode, &rule.scopes, &rule.skip_scopes) {
                continue;
            }
            match &rule.matcher {
                CompiledCustomMatcher::ValueRegex(_) => value_custom_rules.push(rule.clone()),
                _ if rule.table_pattern.is_some() => table_scoped_custom_rules.push(rule.clone()),
                _ => global_custom_rules.push(rule.clone()),
            }
        }

        let builtin_rules: Vec<CompiledBuiltinRule> = all_builtin_rules
            .iter()
            .filter(|rule| {
                rule_matches_sub_scope(connection_id, sub_scope, rule.scope_mode, &rule.scopes, &rule.skip_scopes)
            })
            .cloned()
            .collect();

        let active = !table_scoped_custom_rules.is_empty()
            || !global_custom_rules.is_empty()
            || !value_custom_rules.is_empty()
            || !builtin_rules.is_empty()
            || policy_strict_mode;

        ScopeRuleView {
            active,
            strict_mode: active && policy_strict_mode,
            table_scoped_custom_rules,
            global_custom_rules,
            value_custom_rules,
            builtin_rules,
        }
    }

    fn view_for_sub_scope(&self, sub_scope: Option<&str>) -> ScopeRuleView {
        if !self.has_sub_scope_variance || sub_scope == self.default_sub_scope.as_deref() {
            return self.default_view.clone();
        }
        Self::build_view_for_sub_scope(
            &self.connection_id,
            sub_scope,
            self.policy_strict_mode,
            &self.exempt_scopes,
            &self.all_custom_rules,
            &self.all_builtin_rules,
        )
    }

    /// Build a conservative union `ScopeRuleView` across all databases touched
    /// by a SQL statement when per-column database attribution is unavailable
    /// (e.g. CTEs, UNIONs, error messages, or plain-text results).
    fn merged_view_for_sql(
        &self,
        db_type: Option<DatabaseType>,
        active_database: Option<&str>,
        sql: Option<&str>,
    ) -> (ScopeRuleView, bool) {
        let effective_active = active_database.or(self.default_sub_scope.as_deref());
        if !self.has_sub_scope_variance {
            return (self.default_view.clone(), false);
        }
        let Some(sql_text) = sql.map(str::trim).filter(|s| !s.is_empty()) else {
            return (self.view_for_sub_scope(effective_active), false);
        };

        let (referenced_dbs, uncertain) = if let Some(dt) = db_type {
            crate::production_safety::sql_referenced_databases_for_masking(sql_text, dt, effective_active.unwrap_or(""))
        } else {
            // Best-effort AST extraction when `db_type` is omitted.
            let mut dbs = BTreeSet::new();
            let analysis = analyze_sql_lineage_for_database(sql_text, &[], None, effective_active);
            if let Some(db) = analysis.select_star_single_database {
                dbs.insert(db);
            }
            for col in &analysis.columns {
                if let Some(db) = &col.source_database {
                    dbs.insert(db.clone());
                }
                for (ref_db, _, _) in &col.referenced_column_scopes {
                    if let Some(db) = ref_db {
                        dbs.insert(db.clone());
                    }
                }
            }
            if dbs.is_empty() {
                if let Some(act) = effective_active.filter(|s| !s.is_empty()) {
                    dbs.insert(act.to_string());
                }
            }
            (dbs, !analysis.resolved_statement && looks_like_select_or_with_query(sql_text))
        };

        let non_exempt_dbs: Vec<String> = referenced_dbs
            .into_iter()
            .filter(|db| !self.exempt_scopes.iter().any(|s| s.matches(&self.connection_id, Some(db.as_str()))))
            .collect();

        if non_exempt_dbs.is_empty() && !uncertain {
            return (ScopeRuleView::default(), false);
        }

        let mut table_scoped_custom_rules = Vec::new();
        let mut global_custom_rules = Vec::new();
        let mut value_custom_rules = Vec::new();

        for rule in &self.all_custom_rules {
            let matches_any = if uncertain {
                true
            } else {
                non_exempt_dbs.iter().any(|db| {
                    rule_matches_sub_scope(
                        &self.connection_id,
                        Some(db.as_str()),
                        rule.scope_mode,
                        &rule.scopes,
                        &rule.skip_scopes,
                    )
                })
            };
            if !matches_any {
                continue;
            }
            match &rule.matcher {
                CompiledCustomMatcher::ValueRegex(_) => value_custom_rules.push(rule.clone()),
                _ if rule.table_pattern.is_some() => table_scoped_custom_rules.push(rule.clone()),
                _ => global_custom_rules.push(rule.clone()),
            }
        }

        let builtin_rules: Vec<CompiledBuiltinRule> = self
            .all_builtin_rules
            .iter()
            .filter(|rule| {
                if uncertain {
                    true
                } else {
                    non_exempt_dbs.iter().any(|db| {
                        rule_matches_sub_scope(
                            &self.connection_id,
                            Some(db.as_str()),
                            rule.scope_mode,
                            &rule.scopes,
                            &rule.skip_scopes,
                        )
                    })
                }
            })
            .cloned()
            .collect();

        let active = !table_scoped_custom_rules.is_empty()
            || !global_custom_rules.is_empty()
            || !value_custom_rules.is_empty()
            || !builtin_rules.is_empty()
            || self.policy_strict_mode;

        (
            ScopeRuleView {
                active,
                strict_mode: active && self.policy_strict_mode,
                table_scoped_custom_rules,
                global_custom_rules,
                value_custom_rules,
                builtin_rules,
            },
            uncertain,
        )
    }

    pub fn is_active(&self) -> bool {
        self.default_view.active
    }

    pub fn is_active_for_sql(&self, db_type: Option<DatabaseType>, active_database: Option<&str>, sql: &str) -> bool {
        self.merged_view_for_sql(db_type, active_database, Some(sql)).0.active
    }

    pub fn is_strict_mode(&self) -> bool {
        self.default_view.strict_mode
    }

    pub fn is_strict_mode_for_sql(
        &self,
        db_type: Option<DatabaseType>,
        active_database: Option<&str>,
        sql: &str,
    ) -> bool {
        self.merged_view_for_sql(db_type, active_database, Some(sql)).0.strict_mode
    }

    // -----------------------------------------------------------------------
    // Remote StableHash Candidate Collection (for `WebBackend`)
    // -----------------------------------------------------------------------

    fn collect_value_hash_candidates(&self, value: &Value, out: &mut BTreeSet<String>) {
        match value {
            Value::Null => {}
            Value::String(s) => {
                if !s.is_empty() {
                    out.insert(s.clone());
                    let trimmed = s.trim();
                    if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                        || (trimmed.starts_with('[') && trimmed.ends_with(']'))
                    {
                        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                            self.collect_value_hash_candidates(&parsed, out);
                        }
                    }
                    self.collect_text_hash_candidates_into(s, out);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.collect_value_hash_candidates(item, out);
                }
            }
            Value::Object(map) => {
                for v in map.values() {
                    self.collect_value_hash_candidates(v, out);
                }
            }
            other => {
                out.insert(other.to_string());
            }
        }
    }

    fn collect_text_hash_candidates_into(&self, text: &str, out: &mut BTreeSet<String>) {
        if text.is_empty() {
            return;
        }
        for rule in &self.all_custom_rules {
            if let CompiledCustomMatcher::ValueRegex(regex) = &rule.matcher {
                for mat in regex.find_iter(text) {
                    if !mat.as_str().is_empty() {
                        out.insert(mat.as_str().to_string());
                    }
                }
            }
        }
        let rx = builtin_regexes();
        for mat in rx.credential_token.find_iter(text) {
            out.insert(mat.as_str().to_string());
        }
        for caps in rx.credential_uri.captures_iter(text) {
            if let Some(m) = caps.get(2) {
                out.insert(m.as_str().to_string());
            }
        }
        for caps in rx.credential_kv.captures_iter(text) {
            if let Some(m) = caps.get(4) {
                out.insert(m.as_str().to_string());
            }
        }
        for regex in [&rx.email, &rx.id_card, &rx.bank_card, &rx.phone] {
            for mat in regex.find_iter(text) {
                out.insert(mat.as_str().to_string());
            }
        }
    }

    pub fn collect_hash_candidates_for_tabular(&self, result: &QueryResult) -> Vec<String> {
        let mut out = BTreeSet::new();
        for msg in &result.messages {
            self.collect_text_hash_candidates_into(&msg.message, &mut out);
        }
        for row in &result.rows {
            for cell in row {
                self.collect_value_hash_candidates(cell, &mut out);
            }
        }
        if let Some(raw_es) = &result.elasticsearch_raw_body {
            if let Ok(parsed) = serde_json::from_str::<Value>(raw_es) {
                self.collect_value_hash_candidates(&parsed, &mut out);
            }
        }
        out.into_iter().collect()
    }

    pub fn collect_hash_candidates_for_value(&self, value: &Value) -> Vec<String> {
        let mut out = BTreeSet::new();
        self.collect_value_hash_candidates(value, &mut out);
        out.into_iter().collect()
    }

    pub fn collect_hash_candidates_for_text(&self, text: &str) -> Vec<String> {
        let mut out = BTreeSet::new();
        self.collect_text_hash_candidates_into(text, &mut out);
        out.into_iter().collect()
    }

    // -----------------------------------------------------------------------
    // Carrier 1: Tabular (QueryResult + SQL / MongoDB lineage)
    // -----------------------------------------------------------------------

    pub fn mask_tabular(&self, result: &mut QueryResult, sql: Option<&str>) -> Result<MaskingSummary, MaskingError> {
        self.mask_tabular_with_context(result, TabularMaskContext { sql, ..Default::default() })
    }

    pub fn mask_tabular_with_context(
        &self,
        result: &mut QueryResult,
        ctx: TabularMaskContext<'_>,
    ) -> Result<MaskingSummary, MaskingError> {
        let effective_active_db = ctx.active_database.or(self.default_sub_scope.as_deref());
        let (fallback_view, uncertain_sql_dbs) = self.merged_view_for_sql(ctx.db_type, effective_active_db, ctx.sql);

        let lineage_analysis = match ctx.sql.filter(|_| self.resolve_sql_source_columns) {
            Some(sql_text) => {
                Some(analyze_sql_lineage_for_database(sql_text, &result.columns, ctx.db_type, effective_active_db))
            }
            None => None,
        };

        // Determine whether any column or fallback view is active.
        let mut views_by_db = HashMap::<String, ScopeRuleView>::new();
        let resolve_db_view = |db_opt: Option<&str>, cache: &mut HashMap<String, ScopeRuleView>| -> ScopeRuleView {
            match db_opt.filter(|s| !s.is_empty()) {
                Some(db) if self.has_sub_scope_variance => {
                    let key = db.to_lowercase();
                    cache.entry(key).or_insert_with(|| self.view_for_sub_scope(Some(db))).clone()
                }
                Some(db) => self.view_for_sub_scope(Some(db)),
                None => fallback_view.clone(),
            }
        };

        let any_lineage_db_active = lineage_analysis.as_ref().is_some_and(|analysis| {
            if let Some(star_db) = analysis.select_star_single_database.as_deref() {
                if resolve_db_view(Some(star_db), &mut views_by_db).active {
                    return true;
                }
            }
            analysis.columns.iter().any(|col| {
                if let Some(db) = col.source_database.as_deref() {
                    if resolve_db_view(Some(db), &mut views_by_db).active {
                        return true;
                    }
                }
                col.referenced_column_scopes
                    .iter()
                    .any(|(ref_db, _, _)| resolve_db_view(ref_db.as_deref(), &mut views_by_db).active)
            })
        });

        if !fallback_view.active && !any_lineage_db_active {
            return Ok(MaskingSummary::default());
        }

        // Unconditional fail-closed guard (even when `strict_mode == false`), e.g. when query nesting
        // exceeds `MAX_LINEAGE_DEPTH` and lineage cannot be safely verified.
        if let Some(reason) = lineage_analysis.as_ref().and_then(|a| a.fail_closed_reason.as_ref()) {
            return Err(MaskingError::StrictModeBlocked(reason.clone()));
        }

        let mut summary = MaskingSummary::default();

        // Scrub server notices/messages first using the statement-wide view.
        if fallback_view.active {
            for msg in &mut result.messages {
                let (scrubbed, text_summary) = self.mask_text_with_view(&fallback_view, &msg.message);
                if text_summary.applied {
                    msg.message = scrubbed;
                    summary.merge(text_summary);
                }
            }
        }

        if result.columns.is_empty() {
            if let Some(raw_es) = result.elasticsearch_raw_body.take() {
                result.elasticsearch_raw_body =
                    self.mask_raw_json_body_with_view(&fallback_view, &raw_es, &mut summary)?;
            }
            return Ok(summary);
        }

        let effective_strict = fallback_view.strict_mode || (any_lineage_db_active && self.policy_strict_mode);
        if effective_strict {
            if uncertain_sql_dbs && self.has_sub_scope_variance {
                return Err(MaskingError::StrictModeBlocked(
                    "Cross-database references could not be statically resolved under strict masking mode.".into(),
                ));
            }
            if let Some(analysis) = &lineage_analysis {
                if let Some(reason) = &analysis.strict_violation {
                    return Err(MaskingError::StrictModeBlocked(reason.clone()));
                }
                if !analysis.resolved_statement && ctx.sql.is_some_and(looks_like_select_or_with_query) {
                    return Err(MaskingError::StrictModeBlocked(
                        "Query projection could not be mapped to concrete base-table columns.".into(),
                    ));
                }
            } else if ctx.sql.is_some_and(looks_like_select_or_with_query) {
                return Err(MaskingError::StrictModeBlocked(
                    "Strict masking mode requires SQL source-column resolution to be enabled.".into(),
                ));
            }
        }

        let single_scalar_default_col =
            (result.columns.len() == 1 && result.columns[0] == "value").then_some(ctx.default_source_column).flatten();

        #[derive(Clone)]
        enum ColumnPlan {
            Remove { rule_tag: String },
            Allow,
            Apply { rule_tag: String, action: McpMaskingAction, fallback_value_scan: bool, view: ScopeRuleView },
            InspectValue { container_table: Option<String>, view: ScopeRuleView },
        }

        let mut plans = Vec::with_capacity(result.columns.len());
        for (col_idx, col_name) in result.columns.iter().enumerate() {
            let col_type = result.column_types.get(col_idx).map(String::as_str);
            let col_lineage = lineage_analysis
                .as_ref()
                .and_then(|a| (a.columns.len() == result.columns.len()).then(|| a.columns.get(col_idx)).flatten());

            let source_database = col_lineage
                .and_then(|l| l.source_database.as_deref())
                .or_else(|| lineage_analysis.as_ref().and_then(|a| a.select_star_single_database.as_deref()));
            let col_view = resolve_db_view(source_database, &mut views_by_db);

            let source_table = col_lineage
                .and_then(|l| l.source_table.as_deref())
                .or_else(|| lineage_analysis.as_ref().and_then(|a| a.select_star_single_table.as_deref()))
                .or(ctx.default_source_table);
            let source_col = col_lineage.and_then(|l| l.source_column.as_deref()).or(single_scalar_default_col);

            // If this column's resolved source database is explicitly exempt, leave it untouched.
            if !col_view.active && col_lineage.is_none_or(|l| l.is_direct || l.referenced_column_scopes.is_empty()) {
                plans.push(ColumnPlan::Allow);
                continue;
            }

            // Computed expressions referencing protected base columns (e.g. `CONCAT(u.phone, '-bak') AS info`
            // or `JSON_OBJECT('card_no', card_no, 'secret_value', secret_value) AS card_secret_json`) MUST be
            // evaluated BEFORE direct alias matching so a weaker alias rule (e.g. `PartialMask` or `Allow`)
            // can never override a stronger rule (`FixedReplace`, `RemoveColumn`, `BlockQuery`) on a source column.
            if let Some(lineage) = col_lineage.filter(|l| !l.is_direct) {
                let mut seen_refs = BTreeSet::new();
                let mut matched_refs: Vec<(String, String, McpMaskingAction, ScopeRuleView)> = Vec::new();
                if !lineage.referenced_column_scopes.is_empty() {
                    for (ref_db, ref_table, ref_col) in &lineage.referenced_column_scopes {
                        let dedup_key = (
                            ref_db.as_deref().unwrap_or("").to_ascii_lowercase(),
                            ref_table.as_deref().unwrap_or("").to_ascii_lowercase(),
                            ref_col.to_ascii_lowercase(),
                        );
                        if !seen_refs.insert(dedup_key) {
                            continue;
                        }
                        let ref_view = resolve_db_view(ref_db.as_deref(), &mut views_by_db);
                        if let Some(hit) =
                            ref_view.match_column_rule(ref_table.as_deref(), Some(ref_col), ref_col, None)
                        {
                            match hit.2 {
                                McpMaskingAction::BlockQuery => {
                                    return Err(MaskingError::RuleBlocked {
                                        column: format!("{col_name} (references {ref_col})"),
                                        rule_label: hit.1,
                                    });
                                }
                                McpMaskingAction::Allow => continue,
                                _ => {
                                    matched_refs.push((hit.0, hit.1, hit.2, ref_view));
                                }
                            }
                        }
                    }
                } else {
                    for (ref_table, ref_col) in &lineage.referenced_columns {
                        let dedup_key = (
                            String::new(),
                            ref_table.as_deref().unwrap_or("").to_ascii_lowercase(),
                            ref_col.to_ascii_lowercase(),
                        );
                        if !seen_refs.insert(dedup_key) {
                            continue;
                        }
                        if let Some(hit) =
                            col_view.match_column_rule(ref_table.as_deref(), Some(ref_col), ref_col, None)
                        {
                            match hit.2 {
                                McpMaskingAction::BlockQuery => {
                                    return Err(MaskingError::RuleBlocked {
                                        column: format!("{col_name} (references {ref_col})"),
                                        rule_label: hit.1,
                                    });
                                }
                                McpMaskingAction::Allow => continue,
                                _ => {
                                    matched_refs.push((hit.0, hit.1, hit.2, col_view.clone()));
                                }
                            }
                        }
                    }
                }
                if !matched_refs.is_empty() {
                    // Pure `COUNT(phone)` returns an integer aggregate without leaking the underlying value.
                    if lineage.is_pure_count {
                        let ref_view = matched_refs[0].3.clone();
                        plans.push(ColumnPlan::InspectValue {
                            container_table: source_table.map(ToOwned::to_owned),
                            view: ref_view,
                        });
                        continue;
                    }
                    // Also fold any stricter rule matched on the output alias itself (never allowing alias `Allow`
                    // to bypass a protected referenced column).
                    if let Some((alias_tag, alias_label, alias_action)) =
                        col_view.match_column_rule(source_table, source_col, col_name, col_type)
                    {
                        match alias_action {
                            McpMaskingAction::BlockQuery => {
                                return Err(MaskingError::RuleBlocked {
                                    column: col_name.clone(),
                                    rule_label: alias_label,
                                });
                            }
                            McpMaskingAction::RemoveColumn
                            | McpMaskingAction::FixedReplace { .. }
                            | McpMaskingAction::StableHash => {
                                matched_refs.push((alias_tag, alias_label, alias_action, col_view.clone()));
                            }
                            _ => {}
                        }
                    }
                    if let Some((rule_tag, _, _, _)) =
                        matched_refs.iter().find(|(_, _, action, _)| matches!(action, McpMaskingAction::RemoveColumn))
                    {
                        plans.push(ColumnPlan::Remove { rule_tag: rule_tag.clone() });
                    } else if matched_refs.len() == 1
                        && !lineage.disable_value_scan_fallback
                        && can_fallback_value_scan_computed_ref(&matched_refs[0].0, &matched_refs[0].2)
                    {
                        let (rule_tag, _, _, ref_view) = matched_refs.into_iter().next().unwrap();
                        // Single value-scannable PII expression (`CONCAT(phone, '-bak')`): try value-level scrubbing first;
                        // if value scrubbing finds no pattern match, replace the whole computed string with `******`
                        // so arbitrary `SUBSTR(phone, 1, 3)` cannot leak characters!
                        plans.push(ColumnPlan::Apply {
                            rule_tag,
                            action: McpMaskingAction::FixedReplace { replacement: default_fixed_replacement() },
                            fallback_value_scan: true,
                            view: ref_view,
                        });
                    } else {
                        // Multiple sensitive columns or any non-value-scannable rule (credentials, custom column rules,
                        // full_name, address, FixedReplace, StableHash): never allow partial value scrubbing to
                        // short-circuit and leak another referenced column (e.g. `CONCAT(mobile, login_password)` or
                        // `JSON_OBJECT(...)`). Merge deterministically by strictest action.
                        let (rule_tag, action, ref_view) = select_strongest_computed_action(matched_refs);
                        plans.push(ColumnPlan::Apply { rule_tag, action, fallback_value_scan: false, view: ref_view });
                    }
                    continue;
                }
            }

            // Direct match on `(source_table, source_col, result_col)` under `col_view`
            if let Some((rule_tag, label, action)) =
                col_view.match_column_rule(source_table, source_col, col_name, col_type)
            {
                match action {
                    McpMaskingAction::BlockQuery => {
                        return Err(MaskingError::RuleBlocked { column: col_name.clone(), rule_label: label });
                    }
                    McpMaskingAction::RemoveColumn => {
                        plans.push(ColumnPlan::Remove { rule_tag });
                    }
                    McpMaskingAction::Allow => {
                        plans.push(ColumnPlan::Allow);
                    }
                    other => {
                        plans.push(ColumnPlan::Apply {
                            rule_tag,
                            action: other,
                            fallback_value_scan: false,
                            view: col_view,
                        });
                    }
                }
                continue;
            }

            let inspect_view = if col_view.active { col_view } else { fallback_view.clone() };
            if inspect_view.active {
                plans.push(ColumnPlan::InspectValue {
                    container_table: source_table.map(ToOwned::to_owned),
                    view: inspect_view,
                });
            } else {
                plans.push(ColumnPlan::Allow);
            }
        }

        // Apply cell-level transformations for non-removed columns.
        let mut column_hit_recorded = vec![false; plans.len()];
        for row in &mut result.rows {
            for (col_idx, cell) in row.iter_mut().enumerate() {
                let Some(plan) = plans.get(col_idx) else { continue };
                if cell.is_null() {
                    continue;
                }
                match plan {
                    ColumnPlan::Remove { .. } | ColumnPlan::Allow => {}
                    ColumnPlan::Apply { rule_tag, action, fallback_value_scan, view } => {
                        if *fallback_value_scan {
                            if let Some(text) = cell.as_str() {
                                let (scrubbed, sub) = self.mask_text_checked_with_view(view, text)?;
                                if sub.applied {
                                    *cell = Value::String(scrubbed);
                                    summary.masked_cells += 1;
                                    if !column_hit_recorded[col_idx] {
                                        column_hit_recorded[col_idx] = true;
                                        summary.masked_columns += 1;
                                    }
                                    summary.merge(sub);
                                    summary.record_hit(rule_tag);
                                    continue;
                                }
                            }
                        }
                        *cell = self.apply_action_to_value_checked(cell, action)?;
                        summary.masked_cells += 1;
                        if !column_hit_recorded[col_idx] {
                            column_hit_recorded[col_idx] = true;
                            summary.masked_columns += 1;
                        }
                        summary.record_hit(rule_tag);
                    }
                    ColumnPlan::InspectValue { container_table, view } => {
                        let sub = self.inspect_unmatched_cell_with_view(view, cell, container_table.as_deref())?;
                        if sub.applied {
                            if !column_hit_recorded[col_idx] {
                                column_hit_recorded[col_idx] = true;
                                summary.masked_columns += 1;
                            }
                            summary.merge(sub);
                        }
                    }
                }
            }
        }

        // Remove columns marked with `RemoveColumn`, keeping all parallel vectors aligned.
        let keep_mask: Vec<bool> = plans
            .iter()
            .map(|plan| match plan {
                ColumnPlan::Remove { rule_tag } => {
                    summary.removed_columns += 1;
                    summary.record_hit(rule_tag);
                    false
                }
                _ => true,
            })
            .collect();

        if keep_mask.iter().any(|keep| !*keep) {
            let mut new_index_map = Vec::with_capacity(keep_mask.len());
            let mut next_idx = 0usize;
            for &keep in &keep_mask {
                if keep {
                    new_index_map.push(Some(next_idx));
                    next_idx += 1;
                } else {
                    new_index_map.push(None);
                }
            }

            retain_by_mask(&mut result.columns, &keep_mask);
            retain_by_mask(&mut result.column_types, &keep_mask);
            retain_by_mask(&mut result.column_sortables, &keep_mask);
            for row in &mut result.rows {
                retain_by_mask(row, &keep_mask);
            }
            for spatial_row in &mut result.spatial_values {
                retain_by_mask(spatial_row, &keep_mask);
            }
            result.spatial_columns.retain_mut(|sc| {
                if let Some(Some(mapped)) = new_index_map.get(sc.column_index) {
                    sc.column_index = *mapped;
                    true
                } else {
                    false
                }
            });
            result.deferred_large_value_cells.retain_mut(|cell| {
                if let Some(Some(mapped)) = new_index_map.get(cell.column_index) {
                    cell.column_index = *mapped;
                    true
                } else {
                    false
                }
            });
        }

        // Clear internal raw key / blob caches whenever masking touched the result so raw values cannot remain attached.
        if summary.applied {
            result.raw_key_cells.clear();
            if let Some(blobs) = &mut result.raw_blob_cells {
                blobs.clear();
            }
        }

        if let Some(raw_es) = result.elasticsearch_raw_body.take() {
            result.elasticsearch_raw_body = self.mask_raw_json_body_with_view(&fallback_view, &raw_es, &mut summary)?;
        }

        Ok(summary)
    }

    fn mask_raw_json_body_with_view(
        &self,
        view: &ScopeRuleView,
        raw: &str,
        summary: &mut MaskingSummary,
    ) -> Result<Option<String>, MaskingError> {
        if !view.active {
            return Ok(Some(raw.to_string()));
        }
        if self.mask_structured_json {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(raw) {
                let mut doc_summary = MaskingSummary::default();
                self.mask_document_recursive_with_view(view, &mut parsed, None, &mut doc_summary)?;
                summary.merge(doc_summary);
                return Ok(serde_json::to_string(&parsed).ok());
            }
        }
        // If raw body is not parseable JSON while masking is active, drop raw body rather than risk leaking `_source`.
        Ok(None)
    }

    fn inspect_unmatched_cell_with_view(
        &self,
        view: &ScopeRuleView,
        cell: &mut Value,
        container: Option<&str>,
    ) -> Result<MaskingSummary, MaskingError> {
        if !view.active {
            return Ok(MaskingSummary::default());
        }
        match cell {
            Value::Object(_) | Value::Array(_) if self.mask_structured_json => {
                let mut summary = MaskingSummary::default();
                self.mask_document_recursive_with_view(view, cell, container, &mut summary)?;
                Ok(summary)
            }
            Value::String(text) => {
                let trimmed = text.trim();
                if self.mask_structured_json
                    && ((trimmed.starts_with('{') && trimmed.ends_with('}'))
                        || (trimmed.starts_with('[') && trimmed.ends_with(']')))
                {
                    if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
                        let mut doc_summary = MaskingSummary::default();
                        self.mask_document_recursive_with_view(view, &mut parsed, container, &mut doc_summary)?;
                        if doc_summary.applied {
                            if let Ok(serialized) = serde_json::to_string(&parsed) {
                                *text = serialized;
                            }
                        }
                        return Ok(doc_summary);
                    }
                }
                let (scrubbed, text_summary) = self.mask_text_checked_with_view(view, text)?;
                if text_summary.applied {
                    *text = scrubbed;
                }
                Ok(text_summary)
            }
            _ => Ok(MaskingSummary::default()),
        }
    }

    // -----------------------------------------------------------------------
    // Carrier 2: Document (JSON / MongoDB / nested JSON strings)
    // -----------------------------------------------------------------------

    pub fn mask_document_value(
        &self,
        value: &mut Value,
        container_name: Option<&str>,
    ) -> Result<MaskingSummary, MaskingError> {
        if !self.default_view.active {
            return Ok(MaskingSummary::default());
        }
        let mut summary = MaskingSummary::default();
        self.mask_document_recursive_with_view(&self.default_view, value, container_name, &mut summary)?;
        Ok(summary)
    }

    fn mask_document_recursive_with_view(
        &self,
        view: &ScopeRuleView,
        value: &mut Value,
        container_name: Option<&str>,
        summary: &mut MaskingSummary,
    ) -> Result<(), MaskingError> {
        match value {
            Value::Object(map) => {
                let keys = map.keys().cloned().collect::<Vec<_>>();
                for key in keys {
                    if let Some((rule_tag, label, action)) =
                        view.match_column_rule(container_name, Some(&key), &key, None)
                    {
                        match action {
                            McpMaskingAction::BlockQuery => {
                                return Err(MaskingError::RuleBlocked { column: key, rule_label: label });
                            }
                            McpMaskingAction::RemoveColumn => {
                                map.remove(&key);
                                summary.removed_columns += 1;
                                summary.record_hit(&rule_tag);
                                continue;
                            }
                            McpMaskingAction::Allow => {
                                continue;
                            }
                            other => {
                                if let Some(entry) = map.get_mut(&key) {
                                    if !entry.is_null() {
                                        if matches!(entry, Value::Object(_) | Value::Array(_))
                                            && !matches!(
                                                other,
                                                McpMaskingAction::FixedReplace { .. } | McpMaskingAction::StableHash
                                            )
                                        {
                                            self.mask_document_recursive_with_view(
                                                view,
                                                entry,
                                                container_name,
                                                summary,
                                            )?;
                                        } else {
                                            *entry = self.apply_action_to_value_checked(entry, &other)?;
                                            summary.masked_cells += 1;
                                            summary.record_hit(&rule_tag);
                                        }
                                    }
                                }
                                continue;
                            }
                        }
                    }

                    if let Some(entry) = map.get_mut(&key) {
                        self.mask_document_recursive_with_view(view, entry, container_name, summary)?;
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.mask_document_recursive_with_view(view, item, container_name, summary)?;
                }
            }
            Value::String(text) => {
                let trimmed = text.trim();
                if self.mask_structured_json
                    && ((trimmed.starts_with('{') && trimmed.ends_with('}'))
                        || (trimmed.starts_with('[') && trimmed.ends_with(']')))
                {
                    if let Ok(mut nested) = serde_json::from_str::<Value>(trimmed) {
                        let mut nested_summary = MaskingSummary::default();
                        self.mask_document_recursive_with_view(view, &mut nested, container_name, &mut nested_summary)?;
                        if nested_summary.applied {
                            if let Ok(serialized) = serde_json::to_string(&nested) {
                                *text = serialized;
                            }
                            summary.merge(nested_summary);
                            return Ok(());
                        }
                    }
                }
                let (scrubbed, sub) = self.mask_text_checked_with_view(view, text)?;
                if sub.applied {
                    *text = scrubbed;
                    summary.merge(sub);
                }
            }
            _ => {}
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Carrier 3: KeyValue / Redis Command Adapter
    // -----------------------------------------------------------------------

    /// Mask a Redis command execution value (`RedisCommandResult.value`) based
    /// on the executed Redis command name & arguments (e.g. `HGETALL user:1`,
    /// `HGET user:1 phone`, `HMGET user:1 phone email`, `GET token:abc`,
    /// `JSON.GET profile:1`).
    pub fn mask_redis_command_value(
        &self,
        command_line: &str,
        value: &mut Value,
    ) -> Result<MaskingSummary, MaskingError> {
        if !self.default_view.active || value.is_null() {
            return Ok(MaskingSummary::default());
        }
        let tokens = split_simple_command_tokens(command_line);
        let cmd = tokens.first().map(|s| s.to_ascii_uppercase()).unwrap_or_default();
        let key_name = tokens.get(1).map(String::as_str);

        match cmd.as_str() {
            // Alternating `[field1, val1, field2, val2, ...]` or Object map
            "HGETALL" => self.mask_redis_hash_reply(key_name, value),
            // `[cursor, [field1, val1, ...]]`
            "HSCAN" => {
                if let Value::Array(outer) = value {
                    if let Some(entries) = outer.get_mut(1) {
                        return self.mask_redis_hash_reply(key_name, entries);
                    }
                }
                self.mask_document_value(value, key_name)
            }
            "HGET" => {
                let field_name = tokens.get(2).map(String::as_str).unwrap_or("");
                self.mask_named_kv_entry(key_name, field_name, value)
            }
            "HMGET" => {
                let fields = if tokens.len() > 2 { &tokens[2..] } else { &[] };
                if let Value::Array(values) = value {
                    let mut summary = MaskingSummary::default();
                    for (idx, item) in values.iter_mut().enumerate() {
                        if let Some(field) = fields.get(idx) {
                            let sub = self.mask_named_kv_entry(key_name, field, item)?;
                            summary.merge(sub);
                        } else {
                            let sub = self.mask_document_value(item, key_name)?;
                            summary.merge(sub);
                        }
                    }
                    return Ok(summary);
                }
                self.mask_document_value(value, key_name)
            }
            "GET" | "GETEX" | "GETDEL" => {
                if let Some(k) = key_name {
                    // Use the trailing segment of `user:1001:phone` or `auth:access_token` as field hint!
                    let leaf = k.rsplit(':').next().unwrap_or(k);
                    return self.mask_named_kv_entry(None, leaf, value);
                }
                self.mask_document_value(value, None)
            }
            "MGET" => {
                let keys = if tokens.len() > 1 { &tokens[1..] } else { &[] };
                if let Value::Array(values) = value {
                    let mut summary = MaskingSummary::default();
                    for (idx, item) in values.iter_mut().enumerate() {
                        if let Some(k) = keys.get(idx) {
                            let leaf = k.rsplit(':').next().unwrap_or(k);
                            let sub = self.mask_named_kv_entry(None, leaf, item)?;
                            summary.merge(sub);
                        } else {
                            let sub = self.mask_document_value(item, None)?;
                            summary.merge(sub);
                        }
                    }
                    return Ok(summary);
                }
                self.mask_document_value(value, None)
            }
            _ => self.mask_document_value(value, key_name),
        }
    }

    fn mask_redis_hash_reply(
        &self,
        container: Option<&str>,
        value: &mut Value,
    ) -> Result<MaskingSummary, MaskingError> {
        match value {
            Value::Object(_) => self.mask_document_value(value, container),
            Value::Array(items) if items.len() % 2 == 0 => {
                let mut summary = MaskingSummary::default();
                let mut retained = Vec::with_capacity(items.len());
                let mut iter = std::mem::take(items).into_iter();
                while let (Some(k_val), Some(mut v_val)) = (iter.next(), iter.next()) {
                    let Some(field) = k_val.as_str() else {
                        let sub = self.mask_document_value(&mut v_val, container)?;
                        summary.merge(sub);
                        retained.push(k_val);
                        retained.push(v_val);
                        continue;
                    };
                    if let Some((rule_tag, label, action)) =
                        self.default_view.match_column_rule(container, Some(field), field, None)
                    {
                        match action {
                            McpMaskingAction::BlockQuery => {
                                return Err(MaskingError::RuleBlocked { column: field.to_string(), rule_label: label });
                            }
                            McpMaskingAction::RemoveColumn => {
                                summary.removed_columns += 1;
                                summary.record_hit(&rule_tag);
                                continue;
                            }
                            McpMaskingAction::Allow => {
                                retained.push(k_val);
                                retained.push(v_val);
                                continue;
                            }
                            other => {
                                if !v_val.is_null() {
                                    v_val = self.apply_action_to_value_checked(&v_val, &other)?;
                                    summary.masked_cells += 1;
                                    summary.record_hit(&rule_tag);
                                }
                                retained.push(k_val);
                                retained.push(v_val);
                                continue;
                            }
                        }
                    }
                    let sub = self.mask_document_value(&mut v_val, container)?;
                    summary.merge(sub);
                    retained.push(k_val);
                    retained.push(v_val);
                }
                *items = retained;
                Ok(summary)
            }
            _ => self.mask_document_value(value, container),
        }
    }

    fn mask_named_kv_entry(
        &self,
        container: Option<&str>,
        field_name: &str,
        value: &mut Value,
    ) -> Result<MaskingSummary, MaskingError> {
        if value.is_null() {
            return Ok(MaskingSummary::default());
        }
        if !field_name.is_empty() {
            if let Some((rule_tag, label, action)) =
                self.default_view.match_column_rule(container, Some(field_name), field_name, None)
            {
                match action {
                    McpMaskingAction::BlockQuery => {
                        return Err(MaskingError::RuleBlocked { column: field_name.to_string(), rule_label: label });
                    }
                    McpMaskingAction::RemoveColumn => {
                        *value = Value::Null;
                        let mut summary = MaskingSummary::default();
                        summary.removed_columns += 1;
                        summary.record_hit(&rule_tag);
                        return Ok(summary);
                    }
                    McpMaskingAction::Allow => return Ok(MaskingSummary::default()),
                    other => {
                        *value = self.apply_action_to_value_checked(value, &other)?;
                        let mut summary = MaskingSummary::default();
                        summary.masked_cells += 1;
                        summary.record_hit(&rule_tag);
                        return Ok(summary);
                    }
                }
            }
        }
        self.mask_document_value(value, container)
    }

    // -----------------------------------------------------------------------
    // Carrier 4: Plain Text / Error Message Scanner
    // -----------------------------------------------------------------------

    /// Infallible plain-text scrubber for error messages, server warnings, and logs.
    pub fn mask_text(&self, input: &str) -> (String, MaskingSummary) {
        self.mask_text_with_view(&self.default_view, input)
    }

    /// SQL-aware plain-text / error scrubber that accounts for cross-database
    /// references in `sql` when `default_sub_scope` differs from referenced catalogs.
    pub fn mask_text_for_sql(
        &self,
        input: &str,
        db_type: Option<DatabaseType>,
        active_database: Option<&str>,
        sql: &str,
    ) -> (String, MaskingSummary) {
        let (view, _) = self.merged_view_for_sql(db_type, active_database, Some(sql));
        self.mask_text_with_view(&view, input)
    }

    fn mask_text_with_view(&self, view: &ScopeRuleView, input: &str) -> (String, MaskingSummary) {
        match self.mask_text_checked_with_view(view, input) {
            Ok(pair) => pair,
            Err(MaskingError::RuleBlocked { rule_label, .. }) => {
                let mut summary = MaskingSummary::default();
                summary.record_hit(&rule_label);
                summary.masked_cells += 1;
                ("[REDACTED BY MCP MASKING POLICY]".to_string(), summary)
            }
            Err(_) => {
                ("[REDACTED]".to_string(), MaskingSummary { applied: true, masked_cells: 1, ..Default::default() })
            }
        }
    }

    fn mask_text_checked_with_view(
        &self,
        view: &ScopeRuleView,
        input: &str,
    ) -> Result<(String, MaskingSummary), MaskingError> {
        if !view.active || input.is_empty() {
            return Ok((input.to_string(), MaskingSummary::default()));
        }

        let mut current = input.to_string();
        let mut summary = MaskingSummary::default();

        // 1. Custom `ValueRegex` rules
        for rule in &view.value_custom_rules {
            let CompiledCustomMatcher::ValueRegex(regex) = &rule.matcher else { continue };
            if !regex.is_match(&current) {
                continue;
            }
            match &rule.action {
                McpMaskingAction::BlockQuery => {
                    return Err(MaskingError::RuleBlocked { column: "value".into(), rule_label: rule.label.clone() });
                }
                McpMaskingAction::Allow => return Ok((input.to_string(), MaskingSummary::default())),
                McpMaskingAction::RemoveColumn => {
                    current.clear();
                    summary.masked_cells += 1;
                    summary.record_hit(&rule.rule_tag);
                }
                action => {
                    let mut changed = false;
                    let mut action_err: Option<MaskingError> = None;
                    current = regex
                        .replace_all(&current, |caps: &regex::Captures<'_>| {
                            changed = true;
                            match self.apply_action_to_str_checked(caps.get(0).map_or("", |m| m.as_str()), action) {
                                Ok(masked) => masked,
                                Err(err) => {
                                    if action_err.is_none() {
                                        action_err = Some(err);
                                    }
                                    String::new()
                                }
                            }
                        })
                        .into_owned();
                    if let Some(err) = action_err {
                        return Err(err);
                    }
                    if changed {
                        summary.masked_cells += 1;
                        summary.record_hit(&rule.rule_tag);
                    }
                }
            }
        }

        // 2. Enabled built-in high-confidence value patterns (ordered longest/most-specific first so 18-digit ID cards
        //    and 16..19-digit bank cards are masked before 11-digit phones).
        let rx = builtin_regexes();
        for rule in &view.builtin_rules {
            let mut action_err: Option<MaskingError> = None;
            let apply_or_err = |token: &str, act: &McpMaskingAction, err_slot: &mut Option<MaskingError>| -> String {
                match self.apply_action_to_str_checked(token, act) {
                    Ok(masked) => masked,
                    Err(err) => {
                        if err_slot.is_none() {
                            *err_slot = Some(err);
                        }
                        String::new()
                    }
                }
            };

            let changed = match rule.id {
                McpBuiltinRuleId::Credentials => {
                    let mut hit = false;
                    if rx.credential_token.is_match(&current) {
                        current = rx
                            .credential_token
                            .replace_all(&current, |caps: &regex::Captures<'_>| {
                                hit = true;
                                apply_or_err(caps.get(0).map_or("", |m| m.as_str()), &rule.action, &mut action_err)
                            })
                            .into_owned();
                    }
                    if action_err.is_none() && rx.credential_uri.is_match(&current) {
                        current = rx
                            .credential_uri
                            .replace_all(&current, |caps: &regex::Captures<'_>| {
                                hit = true;
                                let prefix = &caps[1];
                                let secret = &caps[2];
                                let host_suffix = &caps[3];
                                let masked = apply_or_err(secret, &rule.action, &mut action_err);
                                format!("{prefix}{masked}{host_suffix}")
                            })
                            .into_owned();
                    }
                    if action_err.is_none() && rx.credential_kv.is_match(&current) {
                        current = rx
                            .credential_kv
                            .replace_all(&current, |caps: &regex::Captures<'_>| {
                                hit = true;
                                let key = &caps[1];
                                let sep = &caps[2];
                                let quote = &caps[3];
                                let secret = &caps[4];
                                let masked = apply_or_err(secret, &rule.action, &mut action_err);
                                format!("{key}{sep}{quote}{masked}")
                            })
                            .into_owned();
                    }
                    hit
                }
                McpBuiltinRuleId::Email => replace_email_excluding_uris(&rx.email, &mut current, |s| {
                    apply_or_err(s, &rule.action, &mut action_err)
                }),
                McpBuiltinRuleId::IdCard => {
                    replace_digit_bounded(&rx.id_card, &mut current, |s| apply_or_err(s, &rule.action, &mut action_err))
                }
                McpBuiltinRuleId::BankCard => {
                    replace_bank_card_bounded(&rx.bank_card, &rx.id_card, &mut current, |s| {
                        apply_or_err(s, &rule.action, &mut action_err)
                    })
                }
                McpBuiltinRuleId::Phone => {
                    replace_digit_bounded(&rx.phone, &mut current, |s| apply_or_err(s, &rule.action, &mut action_err))
                }
                // FullName and Address deliberately avoid free-text blind scanning to prevent false positives.
                McpBuiltinRuleId::FullName | McpBuiltinRuleId::Address => false,
            };
            if let Some(err) = action_err {
                return Err(err);
            }
            if changed {
                summary.masked_cells += 1;
                summary.record_hit(&rule.rule_tag);
            }
        }

        Ok((current, summary))
    }

    // -----------------------------------------------------------------------
    // Primitive Value Formatters
    // -----------------------------------------------------------------------

    pub fn apply_action_to_value_checked(
        &self,
        value: &Value,
        action: &McpMaskingAction,
    ) -> Result<Value, MaskingError> {
        if value.is_null() || matches!(action, McpMaskingAction::Allow) {
            return Ok(value.clone());
        }
        let raw = match value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        Ok(Value::String(self.apply_action_to_str_checked(&raw, action)?))
    }

    pub fn apply_action_to_str_checked(&self, raw: &str, action: &McpMaskingAction) -> Result<String, MaskingError> {
        match action {
            McpMaskingAction::Allow => Ok(raw.to_string()),
            McpMaskingAction::FixedReplace { replacement } => Ok(replacement.clone()),
            McpMaskingAction::RemoveColumn | McpMaskingAction::BlockQuery => Ok(default_fixed_replacement()),
            McpMaskingAction::EmailMask => Ok(mask_email_str(raw)),
            McpMaskingAction::PartialMask { prefix_keep, suffix_keep, mask_char } => {
                Ok(partial_mask_str(raw, *prefix_keep, *suffix_keep, *mask_char))
            }
            McpMaskingAction::StableHash => self.stable_hash_pseudonym(raw),
        }
    }

    pub fn stable_hash_pseudonym(&self, raw: &str) -> Result<String, MaskingError> {
        match &self.hash_secret {
            StableHashSecret::HmacKey(key) if !key.is_empty() => Ok(compute_stable_hash_with_key(key, raw)),
            StableHashSecret::Precomputed(map) => map.get(raw).cloned().ok_or_else(|| {
                MaskingError::InvalidPolicy("Missing precomputed StableHash digest for masked value.".to_string())
            }),
            StableHashSecret::HmacKey(_) | StableHashSecret::None | StableHashSecret::PendingRemote => {
                Err(MaskingError::InvalidPolicy("MCP data masking StableHash HMAC key is unavailable.".to_string()))
            }
        }
    }
}

pub fn compute_stable_hash_with_key(hmac_key: &[u8], raw: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(hmac_key).expect("HMAC accepts any key length");
    mac.update(raw.as_bytes());
    let bytes = mac.finalize().into_bytes();
    let mut hex = String::with_capacity(15);
    hex.push_str("masked_");
    for b in &bytes[..4] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn custom_column_matches(matcher: &CompiledCustomMatcher, column_name: &str) -> bool {
    match matcher {
        CompiledCustomMatcher::ColumnWildcard(pattern) => multi_wildcard_match(pattern, column_name),
        CompiledCustomMatcher::ColumnRegex(regex) => regex.is_match(column_name),
        CompiledCustomMatcher::ValueRegex(_) => false,
    }
}

fn retain_by_mask<T>(vec: &mut Vec<T>, keep_mask: &[bool]) {
    if vec.is_empty() {
        return;
    }
    let mut idx = 0usize;
    vec.retain(|_| {
        let keep = keep_mask.get(idx).copied().unwrap_or(true);
        idx += 1;
        keep
    });
}

fn looks_like_select_or_with_query(sql: &str) -> bool {
    let trimmed = sql.trim_start();
    let first = trimmed.split_whitespace().next().unwrap_or_default();
    first.eq_ignore_ascii_case("SELECT") || first.eq_ignore_ascii_case("WITH")
}

fn split_simple_command_tokens(command_line: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = command_line.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            } else if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            c if c.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Whether a single sensitive column referenced in a computed expression (e.g. `CONCAT(phone, '-bak')`)
/// has a reliable built-in value scanner that can safely scrub it without leaking unrelated columns.
fn can_fallback_value_scan_computed_ref(rule_tag: &str, action: &McpMaskingAction) -> bool {
    matches!(rule_tag, "builtin:phone" | "builtin:email" | "builtin:id_card" | "builtin:bank_card")
        && matches!(action, McpMaskingAction::PartialMask { .. } | McpMaskingAction::EmailMask)
}

/// Deterministically merge masking actions when a computed expression references multiple sensitive columns
/// or any non-value-scannable rule (order-independent: `FixedReplace` > `StableHash` > collapsed `FixedReplace`).
fn select_strongest_computed_action(
    matched_refs: Vec<(String, String, McpMaskingAction, ScopeRuleView)>,
) -> (String, McpMaskingAction, ScopeRuleView) {
    let mut best: Option<(u8, String, McpMaskingAction, ScopeRuleView)> = None;
    for (rule_tag, _label, action, view) in matched_refs {
        let (rank, effective_action) = match action {
            McpMaskingAction::FixedReplace { .. } => (3u8, action),
            McpMaskingAction::StableHash => (2u8, action),
            _ => (1u8, McpMaskingAction::FixedReplace { replacement: default_fixed_replacement() }),
        };
        if best.as_ref().is_none_or(|(best_rank, ..)| rank > *best_rank) {
            best = Some((rank, rule_tag, effective_action, view));
        }
    }
    let (_, rule_tag, action, view) = best.expect("matched_refs is non-empty");
    (rule_tag, action, view)
}

/// Returns true when the digit span `text[start..end]` is actually an 18-character Chinese ID number
/// (either 18 all-digit chars or 17 digits immediately followed by `X`/`x`), preventing the `bank_card`
/// free-text scanner from misclassifying 4x/51-55/62-prefixed ID numbers as bank cards.
fn is_chinese_id_card_at(id_card_rx: &Regex, text: &str, start: usize, end: usize) -> bool {
    let bytes = text.as_bytes();
    let len = end - start;
    if len == 18 {
        return id_card_rx.find(&text[start..end]).is_some_and(|m| m.start() == 0 && m.end() == 18);
    }
    if len == 17
        && end < bytes.len()
        && matches!(bytes[end], b'X' | b'x')
        && (end + 1 == bytes.len() || !bytes[end + 1].is_ascii_alphanumeric())
    {
        return id_card_rx.find(&text[start..end + 1]).is_some_and(|m| m.start() == 0 && m.end() == 18);
    }
    false
}

/// Digit-bounded replacement for bank card numbers that also skips 18-char Chinese ID card shapes.
fn replace_bank_card_bounded<F>(bank_card_rx: &Regex, id_card_rx: &Regex, text: &mut String, mut transform: F) -> bool
where
    F: FnMut(&str) -> String,
{
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last_end = 0usize;
    let mut changed = false;

    for mat in bank_card_rx.find_iter(text) {
        let start = mat.start();
        let end = mat.end();
        let prev_is_digit = start > 0 && bytes[start - 1].is_ascii_digit();
        let next_is_digit = end < bytes.len() && bytes[end].is_ascii_digit();
        if prev_is_digit || next_is_digit || is_chinese_id_card_at(id_card_rx, text, start, end) {
            continue;
        }
        out.push_str(&text[last_end..start]);
        out.push_str(&transform(mat.as_str()));
        last_end = end;
        changed = true;
    }

    if changed {
        out.push_str(&text[last_end..]);
        *text = out;
    }
    changed
}

/// Replace regex matches only when neither immediately preceded nor followed by an ASCII digit,
/// preventing an 11-digit phone pattern from partially slicing timestamps, IDs, or bank card numbers.
fn replace_digit_bounded<F>(regex: &Regex, text: &mut String, mut transform: F) -> bool
where
    F: FnMut(&str) -> String,
{
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last_end = 0usize;
    let mut changed = false;

    for mat in regex.find_iter(text) {
        let start = mat.start();
        let end = mat.end();
        let prev_is_digit = start > 0 && bytes[start - 1].is_ascii_digit();
        let next_is_digit = end < bytes.len() && bytes[end].is_ascii_digit();
        if prev_is_digit || next_is_digit {
            continue;
        }
        out.push_str(&text[last_end..start]);
        out.push_str(&transform(mat.as_str()));
        last_end = end;
        changed = true;
    }

    if changed {
        out.push_str(&text[last_end..]);
        *text = out;
    }
    changed
}

fn is_inside_uri_authority_or_pseudonym(text: &str, match_start: usize, matched: &str) -> bool {
    if let Some((local, _)) = matched.split_once('@') {
        if local.len() == 15 && local.starts_with("masked_") && local[7..].bytes().all(|b| b.is_ascii_hexdigit()) {
            return true;
        }
    }
    let prefix = &text[..match_start];
    let token_start = prefix
        .rfind(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | ',' | ';' | '(' | '<' | '[' | '{'))
        .map_or(0, |idx| idx + 1);
    let token_prefix = &prefix[token_start..];
    if let Some(scheme_pos) = token_prefix.find("://") {
        let after_scheme = &token_prefix[scheme_pos + 3..];
        if !after_scheme.contains('/') && !after_scheme.contains('?') && !after_scheme.contains('#') {
            return true;
        }
    }
    false
}

fn replace_email_excluding_uris<F>(regex: &Regex, text: &mut String, mut transform: F) -> bool
where
    F: FnMut(&str) -> String,
{
    let mut out = String::with_capacity(text.len());
    let mut last_end = 0usize;
    let mut changed = false;

    for mat in regex.find_iter(text) {
        let start = mat.start();
        let end = mat.end();
        if is_inside_uri_authority_or_pseudonym(text, start, mat.as_str()) {
            continue;
        }
        out.push_str(&text[last_end..start]);
        out.push_str(&transform(mat.as_str()));
        last_end = end;
        changed = true;
    }

    if changed {
        out.push_str(&text[last_end..]);
        *text = out;
    }
    changed
}

pub fn mask_email_str(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((local, domain)) = trimmed.split_once('@') {
        if !domain.is_empty() {
            let mut chars = local.chars();
            let first = chars.next();
            return match first {
                Some(c) => format!("{c}***@{domain}"),
                None => format!("***@{domain}"),
            };
        }
    }
    partial_mask_str(raw, 1, 0, '*')
}

pub fn partial_mask_str(raw: &str, prefix_keep: usize, suffix_keep: usize, mask_char: char) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let len = chars.len();
    if len == 0 {
        return String::new();
    }
    let mask_unit: String = std::iter::repeat_n(mask_char, 4).collect();
    if len == 1 {
        return std::iter::repeat_n(mask_char, 2).collect();
    }
    if prefix_keep == 0 && suffix_keep == 0 {
        return std::iter::repeat_n(mask_char, len.clamp(4, 8)).collect();
    }
    if prefix_keep + suffix_keep >= len {
        // When the input is shorter than `prefix_keep + suffix_keep` (e.g. a 2-char Chinese name `张三`
        // with `prefix_keep = 1, suffix_keep = 0` or a short string `abc` with `3 + 4`), never return
        // the full plaintext: keep at most 1 leading char and mask the rest.
        let keep_head = if prefix_keep > 0 { 1 } else { 0 };
        let head: String = chars[..keep_head].iter().collect();
        let masked_count = (len - keep_head).max(1);
        let mask: String = std::iter::repeat_n(mask_char, masked_count).collect();
        return format!("{head}{mask}");
    }
    let head: String = chars[..prefix_keep].iter().collect();
    let tail: String = chars[len - suffix_keep..].iter().collect();
    let middle_len = (len - prefix_keep - suffix_keep).clamp(1, 12);
    let middle: String = if middle_len >= 4 {
        std::iter::repeat_n(mask_char, middle_len).collect()
    } else {
        mask_unit[..middle_len * mask_char.len_utf8()].to_string()
    };
    format!("{head}{middle}{tail}")
}

/// Request payload for the MCP Data Masking Playground read-only SQL dry-run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMaskingSqlPreviewRequest {
    pub connection_id: String,
    #[serde(default)]
    pub database: String,
    pub sql: String,
}

/// Bounded 5-row read-only snapshot returned to the settings Playground so the
/// user can toggle/edit masking rules with 0ms client-side re-evaluation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMaskingSqlPreviewSnapshot {
    pub columns: Vec<String>,
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    pub column_lineages: Vec<SqlColumnLineage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_violation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fail_closed_reason: Option<String>,
    /// Pre-computed HMAC-SHA256 `masked_<8hex>` pseudonyms for candidate cell &
    /// sub-token strings in this snapshot so client-side 0ms `StableHash`
    /// evaluation matches live MCP output 1:1 without exposing `hmac_key`.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub stable_hashes: HashMap<String, String>,
    pub execution_time_ms: u128,
}

fn collect_snapshot_hash_candidates(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Null => {}
        Value::String(s) => {
            if !s.is_empty() && out.len() < 512 {
                out.insert(s.clone());
                let trimmed = s.trim();
                if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                    || (trimmed.starts_with('[') && trimmed.ends_with(']'))
                {
                    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                        collect_snapshot_hash_candidates(&parsed, out);
                    }
                }
                let rx = builtin_regexes();
                for mat in rx.credential_token.find_iter(s) {
                    out.insert(mat.as_str().to_string());
                }
                for caps in rx.credential_uri.captures_iter(s) {
                    if let Some(m) = caps.get(2) {
                        out.insert(m.as_str().to_string());
                    }
                }
                for caps in rx.credential_kv.captures_iter(s) {
                    if let Some(m) = caps.get(4) {
                        out.insert(m.as_str().to_string());
                    }
                }
                for regex in [&rx.email, &rx.id_card, &rx.bank_card, &rx.phone] {
                    for mat in regex.find_iter(s) {
                        out.insert(mat.as_str().to_string());
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_snapshot_hash_candidates(item, out);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_snapshot_hash_candidates(v, out);
            }
        }
        other => {
            if out.len() < 512 {
                out.insert(other.to_string());
            }
        }
    }
}

pub type DataMaskingSqlPreviewRequest = McpMaskingSqlPreviewRequest;
pub type DataMaskingSqlPreviewSnapshot = McpMaskingSqlPreviewSnapshot;

/// Unwrap any `MongoCommand::InDatabase` wrappers (`db.getSiblingDB(...)`) to
/// determine the real target database, collection name, and `distinct` field
/// for both MCP and built-in AI Agent MongoDB queries.
pub fn resolve_mongo_masking_target<'a>(
    mut cmd: &'a crate::mongo_shell::MongoCommand,
    mut active_database: &'a str,
) -> (&'a str, Option<String>, Option<String>) {
    use crate::mongo_shell::MongoCommand;
    while let MongoCommand::InDatabase { database, command } = cmd {
        active_database = database.as_str();
        cmd = command.as_ref();
    }
    match cmd {
        MongoCommand::Distinct { collection, field, .. } => {
            (active_database, Some(collection.clone()), Some(field.clone()))
        }
        MongoCommand::Find { collection, .. }
        | MongoCommand::FindExplain { collection, .. }
        | MongoCommand::FindOne { collection, .. }
        | MongoCommand::Count { collection, .. }
        | MongoCommand::Aggregate { collection, .. }
        | MongoCommand::GetIndexes { collection }
        | MongoCommand::CollectionStats { collection, .. }
        | MongoCommand::Insert { collection, .. }
        | MongoCommand::Update { collection, .. }
        | MongoCommand::Replace { collection, .. }
        | MongoCommand::BulkWrite { collection, .. }
        | MongoCommand::Delete { collection, .. }
        | MongoCommand::CreateIndex { collection, .. }
        | MongoCommand::DropIndexes { collection, .. }
        | MongoCommand::DropCollection { collection }
        | MongoCommand::RenameCollection { collection, .. }
        | MongoCommand::FindOneAndUpdate { collection, .. }
        | MongoCommand::FindOneAndReplace { collection, .. }
        | MongoCommand::FindOneAndDelete { collection, .. } => (active_database, Some(collection.clone()), None),
        MongoCommand::RunCommand { command_json } => {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(command_json) {
                if let Some(coll) = map.get("distinct").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    let field = map.get("key").and_then(Value::as_str).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
                    return (active_database, Some(coll.to_string()), field);
                }
                for key in ["find", "aggregate", "findAndModify", "findandmodify", "count"] {
                    if let Some(coll) = map.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        return (active_database, Some(coll.to_string()), None);
                    }
                }
            }
            (active_database, None, None)
        }
        MongoCommand::Version
        | MongoCommand::Use { .. }
        | MongoCommand::ShowDatabases
        | MongoCommand::ShowCollections
        | MongoCommand::CreateUser { .. }
        | MongoCommand::InDatabase { .. } => (active_database, None, None),
    }
}

/// Compute `StableHash` (`masked_<8hex>`) pseudonyms on the backend for sample
/// or preview values without exposing the secret-store `hmac_key` to the client.
pub async fn compute_mcp_masking_hashes(
    state: &crate::connection::AppState,
    values: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    if values.is_empty() {
        return Ok(HashMap::new());
    }
    let hmac_key = state.storage.load_or_create_mcp_masking_hmac_key().await?;
    let mut map = HashMap::new();
    for val in values.into_iter().take(512) {
        if !val.is_empty() && !map.contains_key(&val) {
            let hash = compute_stable_hash_with_key(&hmac_key, &val);
            map.insert(val, hash);
        }
    }
    Ok(map)
}

pub async fn compute_data_masking_hashes(
    state: &crate::connection::AppState,
    values: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    compute_mcp_masking_hashes(state, values).await
}

fn validate_preview_read_only_sql(sql: &str, db_type: DatabaseType) -> Result<(), String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("READ_ONLY_QUERY_REJECTED: SQL query cannot be empty.".to_string());
    }
    if !crate::query_execution_sql::supports_sql_query(db_type) {
        return Err(format!(
            "READ_ONLY_QUERY_UNSUPPORTED: SQL dry-run supports SQL connections only (selected: {}).",
            db_type.as_str()
        ));
    }
    crate::query::read_only_gate::require_single_read_only_statement(trimmed, db_type)
        .map_err(|err| format!("READ_ONLY_QUERY_REJECTED: {err}"))?;
    if crate::query_execution_sql::is_write_sql_for_database(trimmed, db_type) {
        return Err(
            "READ_ONLY_QUERY_REJECTED: Only single read-only SELECT statements are allowed in Playground dry-run."
                .to_string(),
        );
    }
    Ok(())
}

/// Execute a strictly read-only, 5-row bounded dry-run query for the universal
/// Data Masking Playground against any saved connection owned by the local/authenticated
/// DBX user (supporting both MCP-open connections and AI-Chat-only connections),
/// without writing query history.
pub async fn preview_mcp_masking_sql(
    state: &crate::connection::AppState,
    request: McpMaskingSqlPreviewRequest,
) -> Result<McpMaskingSqlPreviewSnapshot, String> {
    let sql = request.sql.trim();
    if sql.is_empty() {
        return Err("READ_ONLY_QUERY_REJECTED: SQL query cannot be empty.".to_string());
    }
    let connection = state
        .storage
        .load_connections()
        .await?
        .into_iter()
        .find(|conn| conn.id == request.connection_id)
        .ok_or_else(|| "CONNECTION_NOT_FOUND: Selected connection does not exist.".to_string())?;

    validate_preview_read_only_sql(sql, connection.db_type)?;
    let database = crate::mcp_policy::resolve_database(&request.database, connection.database.as_deref());

    let options = crate::query::QueryExecutionOptions {
        max_rows: Some(5),
        fetch_size: Some(5),
        page_size: Some(5),
        timeout_secs: Some(10),
        ..Default::default()
    };

    let mut result = crate::query::execute_sql_statement_with_options_typed(
        state,
        &connection.id,
        &database,
        sql,
        None,
        None,
        options,
    )
    .await
    .map_err(|err| {
        err.into_backend_error().detail().map(ToOwned::to_owned).unwrap_or_else(|| "Query execution failed".to_string())
    })?;

    result.rows.truncate(5);
    let mut candidates = BTreeSet::new();
    for row in &result.rows {
        for cell in row {
            collect_snapshot_hash_candidates(cell, &mut candidates);
        }
    }
    let stable_hashes = if candidates.is_empty() {
        HashMap::new()
    } else {
        let hmac_key = state.storage.load_or_create_mcp_masking_hmac_key().await?;
        candidates
            .into_iter()
            .map(|val| {
                let hash = compute_stable_hash_with_key(&hmac_key, &val);
                (val, hash)
            })
            .collect()
    };
    let analysis = analyze_sql_lineage_for_database(sql, &result.columns, Some(connection.db_type), Some(&database));
    Ok(McpMaskingSqlPreviewSnapshot {
        columns: result.columns,
        column_types: result.column_types,
        rows: result.rows,
        column_lineages: analysis.columns,
        strict_violation: analysis.strict_violation,
        fail_closed_reason: analysis.fail_closed_reason,
        stable_hashes,
        execution_time_ms: result.execution_time_ms,
    })
}

pub async fn preview_data_masking_sql(
    state: &crate::connection::AppState,
    request: DataMaskingSqlPreviewRequest,
) -> Result<DataMaskingSqlPreviewSnapshot, String> {
    preview_mcp_masking_sql(state, request).await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn sample_query_result(columns: Vec<&str>, types: Vec<&str>, rows: Vec<Vec<Value>>) -> QueryResult {
        QueryResult {
            deferred_large_value_cells: Vec::new(),
            columns: columns.into_iter().map(ToOwned::to_owned).collect(),
            column_types: types.into_iter().map(ToOwned::to_owned).collect(),
            column_sortables: Vec::new(),
            spatial_columns: Vec::new(),
            spatial_values: Vec::new(),
            rows,
            raw_key_cells: Vec::new(),
            raw_blob_cells: None,
            affected_rows: 0,
            execution_time_ms: 1,
            server_execute_time_us: None,
            query_timings_ms: None,
            truncated: false,
            session_id: None,
            has_more: false,
            elasticsearch_raw_body: None,
            messages: Vec::new(),
        }
    }

    #[test]
    fn default_enabled_policy_masks_builtins_and_guards_false_positives() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        let masker = CompiledMasker::compile(&policy, "prod-mysql", Some("shop"), None).unwrap();

        let mut qr = sample_query_result(
            vec!["phone", "email", "total_tokens", "phone_verified", "password_updated_at", "api_key"],
            vec!["varchar", "varchar", "bigint", "boolean", "timestamp", "varchar"],
            vec![vec![
                json!("13800138000"),
                json!("alice@example.com"),
                json!(4096),
                json!(true),
                json!("2026-10-01 12:00:00"),
                json!("sk-live-1234567890abcdef"),
            ]],
        );

        let summary = masker
            .mask_tabular(
                &mut qr,
                Some("SELECT phone, email, total_tokens, phone_verified, password_updated_at, api_key FROM users"),
            )
            .unwrap();

        assert!(summary.applied);
        assert_eq!(qr.rows[0][0], json!("138****8000"));
        assert_eq!(qr.rows[0][1], json!("a***@example.com"));
        // False-positive guards preserve derived metrics, booleans, and timestamps untouched!
        assert_eq!(qr.rows[0][2], json!(4096));
        assert_eq!(qr.rows[0][3], json!(true));
        assert_eq!(qr.rows[0][4], json!("2026-10-01 12:00:00"));
        assert_eq!(qr.rows[0][5], json!("******"));
    }

    #[test]
    fn tracks_sql_aliases_across_joins_and_enforces_table_scoped_rules_and_whitelists() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.custom_rules = vec![
            McpCustomMaskingRule {
                id: "memo".into(),
                name: Some("Order buyer memo".into()),
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::Selected,
                scopes: vec![McpMaskingScopeTarget {
                    connection_id: "prod-mysql".into(),
                    database_mode: McpMaskingDatabaseMode::Selected,
                    databases: vec!["shop".into(), "tenant_*".into()],
                }],
                skip_scopes: Vec::new(),
                table_pattern: Some("orders".into()),
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "buyer_memo".into(),
                action: McpMaskingAction::FixedReplace { replacement: "[隐私备注]".into() },
            },
            McpCustomMaskingRule {
                id: "allow-tip".into(),
                name: Some("Allow article token tip".into()),
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::All,
                scopes: Vec::new(),
                skip_scopes: Vec::new(),
                table_pattern: Some("articles".into()),
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "access_token".into(),
                action: McpMaskingAction::Allow,
            },
            McpCustomMaskingRule {
                id: "drop-pay".into(),
                name: None,
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::All,
                scopes: Vec::new(),
                skip_scopes: Vec::new(),
                table_pattern: None,
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "salary, *_pay".into(),
                action: McpMaskingAction::RemoveColumn,
            },
        ];

        // Wildcard database `tenant_0042` matches `tenant_*`!
        let masker = CompiledMasker::compile(&policy, "prod-mysql", Some("tenant_0042"), Some(b"secret-salt")).unwrap();
        let sql = "SELECT u.phone AS remark, o.buyer_memo AS note, a.access_token AS tip, u.base_pay \
                   FROM users u \
                   JOIN orders o ON o.user_id = u.id \
                   JOIN articles a ON a.author_id = u.id";

        let mut qr = sample_query_result(
            vec!["remark", "note", "tip", "base_pay"],
            vec!["varchar", "varchar", "varchar", "decimal"],
            vec![vec![json!("13912345678"), json!("门卫代收"), json!("public-doc-hint"), json!("35000.00")]],
        );

        let summary = masker.mask_tabular(&mut qr, Some(sql)).unwrap();
        assert_eq!(summary.removed_columns, 1);
        assert_eq!(qr.columns, vec!["remark", "note", "tip"]);
        // `remark` traced back to `users.phone`
        assert_eq!(qr.rows[0][0], json!("139****5678"));
        // `note` traced back to `orders.buyer_memo`
        assert_eq!(qr.rows[0][1], json!("[隐私备注]"));
        // `tip` traced back to `articles.access_token` -> whitelisted!
        assert_eq!(qr.rows[0][2], json!("public-doc-hint"));
    }

    #[test]
    fn exempt_scope_and_skip_scopes_bypass_cleanly() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.exempt_scopes.push(McpMaskingScopeTarget {
            connection_id: "local-dev".into(),
            database_mode: McpMaskingDatabaseMode::All,
            databases: Vec::new(),
        });
        assert!(!CompiledMasker::compile(&policy, "local-dev", Some("app_dev"), None).unwrap().is_active());

        // Skip phone rule only on `prod-mysql / analytics`
        if let Some(phone_rule) = policy.builtin_rules.iter_mut().find(|r| r.id == McpBuiltinRuleId::Phone) {
            phone_rule.skip_scopes.push(McpMaskingScopeTarget {
                connection_id: "prod-mysql".into(),
                database_mode: McpMaskingDatabaseMode::Selected,
                databases: vec!["analytics".into()],
            });
        }
        let analytics_masker = CompiledMasker::compile(&policy, "prod-mysql", Some("analytics"), None).unwrap();
        let mut qr = sample_query_result(vec!["phone"], vec!["varchar"], vec![vec![json!("13800138000")]]);
        analytics_masker.mask_tabular(&mut qr, Some("SELECT phone FROM users")).unwrap();
        assert_eq!(qr.rows[0][0], json!("13800138000"));
    }

    #[test]
    fn standard_vs_strict_mode_on_computed_expressions_and_json_redis() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;

        let std_masker = CompiledMasker::compile(&policy, "prod", Some("app"), Some(b"k1")).unwrap();
        let mut qr = sample_query_result(
            vec!["info", "profile"],
            vec!["varchar", "json"],
            vec![vec![
                json!("110101199003071234-bak"),
                json!("{\"email\":\"bob@corp.io\",\"nested\":{\"phone\":\"13711112222\"}}"),
            ]],
        );
        std_masker
            .mask_tabular(&mut qr, Some("SELECT CONCAT(u.id_card, '-bak') AS info, u.profile FROM users u"))
            .unwrap();
        assert_eq!(qr.rows[0][0], json!("110***********1234-bak"));
        assert_eq!(qr.rows[0][1], json!("{\"email\":\"b***@corp.io\",\"nested\":{\"phone\":\"137****2222\"}}"));

        // Strict mode blocks computed expressions over base columns!
        policy.strict_mode = true;
        let strict_masker = CompiledMasker::compile(&policy, "prod", Some("app"), Some(b"k1")).unwrap();
        let err = strict_masker
            .mask_tabular(&mut qr, Some("SELECT CONCAT(u.id_card, '-bak') AS info, u.profile FROM users u"))
            .unwrap_err();
        assert_eq!(err.code(), "MCP_MASKING_STRICT_BLOCKED");

        // Redis HGETALL carrier test
        policy.strict_mode = false;
        let redis_masker = CompiledMasker::compile(&policy, "redis-prod", Some("0"), Some(b"k1")).unwrap();
        let mut redis_val = json!(["phone", "13600009999", "nickname", "eryajf", "secret_key", "my-secret-value"]);
        redis_masker.mask_redis_command_value("HGETALL user:42", &mut redis_val).unwrap();
        assert_eq!(redis_val, json!(["phone", "136****9999", "nickname", "eryajf", "secret_key", "******"]));
    }

    #[test]
    fn masks_secret_value_column_database_uri_passwords_and_stripe_keys_without_corrupting_hosts() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        let masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"secret-hmac")).unwrap();

        let mut qr = sample_query_result(
            vec!["credential_type", "secret_value", "remark"],
            vec!["varchar", "varchar", "varchar"],
            vec![
                vec![
                    json!("mysql_dsn"),
                    json!("mysql://root:P@ssw0rd@10.0.0.5:3306/bb"),
                    json!("conn=mysql://root:P@ssw0rd@db.company.com:3306/bb key=rk_live_51Nabcdefghijklmnop"),
                ],
                vec![
                    json!("stripe"),
                    json!("rk_live_51Nabcdefghijklmnop"),
                    json!("normal note http://deploy@internal.company.com/health"),
                ],
            ],
        );
        masker
            .mask_tabular(&mut qr, Some("SELECT credential_type, secret_value, remark FROM payment_credential"))
            .unwrap();

        // `credential_type` ends with `_type` -> false-positive guard preserves it!
        assert_eq!(qr.rows[0][0], json!("mysql_dsn"));
        assert_eq!(qr.rows[1][0], json!("stripe"));
        // `secret_value` column matched `Credentials` column heuristic directly -> full cell masked!
        assert_eq!(qr.rows[0][1], json!("******"));
        assert_eq!(qr.rows[1][1], json!("******"));
        // Free-text `remark` scrubbed both the URI password (with `@` inside password!) and Stripe `rk_live_` key,
        // without corrupting `@db.company.com` or passwordless URI `http://deploy@internal.company.com/health` via email regex!
        assert_eq!(qr.rows[0][2], json!("conn=mysql://root:******@db.company.com:3306/bb key=******"));
        assert_eq!(qr.rows[1][2], json!("normal note http://deploy@internal.company.com/health"));

        // StableHash helper matches CompiledMasker 1:1
        assert_eq!(
            compute_stable_hash_with_key(b"secret-hmac", "13800138000"),
            masker.stable_hash_pseudonym("13800138000").unwrap()
        );
    }

    #[test]
    fn channel_switches_isolate_mcp_and_ai_chat_and_preview_gate_rejects_writes() {
        let mut policy =
            DataMaskingPolicy { enabled: true, apply_to_mcp: true, apply_to_ai_chat: false, ..Default::default() };
        assert!(policy.is_enabled_for_mcp());
        assert!(!policy.is_enabled_for_ai_chat());
        assert!(CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::Mcp, "mysql-1", Some("bb"), None)
            .unwrap()
            .is_active());
        assert!(!CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::AiChat, "mysql-1", Some("bb"), None)
            .unwrap()
            .is_active());

        policy.apply_to_mcp = false;
        policy.apply_to_ai_chat = true;
        assert!(!policy.is_enabled_for_mcp());
        assert!(policy.is_enabled_for_ai_chat());
        assert!(!CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::Mcp, "mysql-1", Some("bb"), None)
            .unwrap()
            .is_active());
        assert!(CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::AiChat, "mysql-1", Some("bb"), None)
            .unwrap()
            .is_active());

        // Read-only preview SQL gate allows single SELECT on any saved SQL connection, and rejects writes/multi-statements/non-SQL.
        assert!(validate_preview_read_only_sql("SELECT * FROM users LIMIT 5", DatabaseType::Mysql).is_ok());
        assert!(validate_preview_read_only_sql("DELETE FROM users WHERE id = 1", DatabaseType::Mysql)
            .unwrap_err()
            .starts_with("READ_ONLY_QUERY_REJECTED:"));
        assert!(validate_preview_read_only_sql("SELECT 1; DROP TABLE users;", DatabaseType::Mysql)
            .unwrap_err()
            .starts_with("READ_ONLY_QUERY_REJECTED:"));
        assert!(validate_preview_read_only_sql("db.users.find({})", DatabaseType::MongoDb)
            .unwrap_err()
            .starts_with("READ_ONLY_QUERY_UNSUPPORTED:"));
    }

    #[test]
    fn cross_database_sql_enforces_target_database_rules_and_prevents_exempt_scope_escape() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        // `sandbox_db` is exempt on `mysql-1`, while `prod_db` is NOT exempt and has an extra custom rule.
        policy.exempt_scopes.push(McpMaskingScopeTarget {
            connection_id: "mysql-1".into(),
            database_mode: McpMaskingDatabaseMode::Selected,
            databases: vec!["sandbox_db".into()],
        });
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "prod-note".into(),
            name: Some("Prod VIP note".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::Selected,
            scopes: vec![McpMaskingScopeTarget {
                connection_id: "mysql-1".into(),
                database_mode: McpMaskingDatabaseMode::Selected,
                databases: vec!["prod_db".into()],
            }],
            skip_scopes: Vec::new(),
            table_pattern: Some("customer_profile".into()),
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "vip_note".into(),
            action: McpMaskingAction::FixedReplace { replacement: "[PROD_REDACTED]".into() },
        });

        // Masker compiled with active database = `sandbox_db` (exempt).
        let masker = CompiledMasker::compile(&policy, "mysql-1", Some("sandbox_db"), None).unwrap();

        // 1. Pure `sandbox_db` query stays 100% exempt.
        let mut sandbox_qr = sample_query_result(
            vec!["phone", "vip_note"],
            vec!["varchar", "varchar"],
            vec![vec![json!("13800138000"), json!("sandbox plain")]],
        );
        masker
            .mask_tabular_with_context(
                &mut sandbox_qr,
                TabularMaskContext {
                    sql: Some("SELECT phone, vip_note FROM customer_profile"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(sandbox_qr.rows[0], vec![json!("13800138000"), json!("sandbox plain")]);

        // 2. Cross-database `SELECT * FROM prod_db.customer_profile` while active db is `sandbox_db` MUST mask `prod_db`!
        let mut cross_qr = sample_query_result(
            vec!["phone", "vip_note"],
            vec!["varchar", "varchar"],
            vec![vec![json!("13800138000"), json!("top secret vip")]],
        );
        masker
            .mask_tabular_with_context(
                &mut cross_qr,
                TabularMaskContext {
                    sql: Some("SELECT * FROM prod_db.customer_profile"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cross_qr.rows[0], vec![json!("138****8000"), json!("[PROD_REDACTED]")]);

        // 3. Cross-database JOIN between exempt `sandbox_db` and protected `prod_db` masks `prod_db` columns while keeping `sandbox_db` exempt!
        let mut join_qr = sample_query_result(
            vec!["s_phone", "p_phone"],
            vec!["varchar", "varchar"],
            vec![vec![json!("13800138000"), json!("13912345678")]],
        );
        masker
            .mask_tabular_with_context(
                &mut join_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT s.phone AS s_phone, p.phone AS p_phone \
                         FROM sandbox_db.customer_profile s \
                         JOIN prod_db.customer_profile p ON p.id = s.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(join_qr.rows[0], vec![json!("13800138000"), json!("139****5678")]);

        // 3b. Multi-table cross-database JOIN computed expression serializes `referencedColumnScopes` for Playground 1:1 parity!
        let expr_analysis = analyze_sql_lineage_for_database(
            "SELECT s.id, CONCAT(p.phone, '-bak') AS info \
             FROM sandbox_db.customer_profile s \
             JOIN prod_db.customer_profile p ON p.id = s.id",
            &["id".into(), "info".into()],
            Some(DatabaseType::Mysql),
            Some("sandbox_db"),
        );
        let serialized_lineage = serde_json::to_value(&expr_analysis.columns[1]).unwrap();
        assert_eq!(serialized_lineage["referencedColumnScopes"], json!([["prod_db", "customer_profile", "phone"]]));

        // 4. Unresolved CTE referencing `prod_db` from exempt `sandbox_db` still enforces `prod_db` masking via conservative union!
        let mut cte_qr = sample_query_result(vec!["phone"], vec!["varchar"], vec![vec![json!("13800138000")]]);
        masker
            .mask_tabular_with_context(
                &mut cte_qr,
                TabularMaskContext {
                    sql: Some("WITH c AS (SELECT phone FROM prod_db.customer_profile) SELECT phone FROM c"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cte_qr.rows[0], vec![json!("138****8000")]);
    }

    #[test]
    fn sql_server_bracketed_group_by_and_three_part_cross_db_resolve_source_lineage() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.strict_mode = true;
        policy.exempt_scopes.push(McpMaskingScopeTarget {
            connection_id: "mssql-1".into(),
            database_mode: McpMaskingDatabaseMode::Selected,
            databases: vec!["sandbox_db".into()],
        });
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "mask-salary".into(),
            name: Some("Mask salary".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: Some("users".into()),
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "salary".into(),
            action: McpMaskingAction::FixedReplace { replacement: "[HIDDEN_SALARY]".into() },
        });

        let masker = CompiledMasker::compile(&policy, "mssql-1", Some("prod_db"), None).unwrap();
        let mut qr =
            sample_query_result(vec!["remark", "cnt"], vec!["decimal", "int"], vec![vec![json!("35000.00"), json!(3)]]);
        // `COUNT(*)` is a pure count aggregate; wait: in strict mode `COUNT(*)` is non-direct expression,
        // so verify first without strict_mode for `GROUP BY + COUNT(*)`, and with strict_mode for direct T-SQL `[TOP]` / `[GROUP BY]` direct columns!
        let mut direct_tsql_qr = sample_query_result(vec!["remark"], vec!["decimal"], vec![vec![json!("35000.00")]]);
        masker
            .mask_tabular_with_context(
                &mut direct_tsql_qr,
                TabularMaskContext {
                    sql: Some("SELECT TOP 5 [u].[salary] AS [remark] FROM [dbo].[users] [u] GROUP BY [u].[salary]"),
                    db_type: Some(DatabaseType::SqlServer),
                    active_database: Some("prod_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(direct_tsql_qr.rows[0], vec![json!("[HIDDEN_SALARY]")]);

        // Standard mode with `[u].[salary] AS [remark], COUNT(*) AS [cnt]` + 3-part `[prod_db].[dbo].[users]` from exempt `sandbox_db`
        policy.strict_mode = false;
        let cross_mssql_masker = CompiledMasker::compile(&policy, "mssql-1", Some("sandbox_db"), None).unwrap();
        cross_mssql_masker
            .mask_tabular_with_context(
                &mut qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT [u].[salary] AS [remark], COUNT(*) AS [cnt] \
                         FROM [prod_db].[dbo].[users] [u] \
                         GROUP BY [u].[salary]",
                    ),
                    db_type: Some(DatabaseType::SqlServer),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(qr.rows[0], vec![json!("[HIDDEN_SALARY]"), json!(3)]);
    }

    #[test]
    fn mongodb_collection_context_and_distinct_source_field_apply_custom_rules() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.custom_rules = vec![
            McpCustomMaskingRule {
                id: "users-memo".into(),
                name: Some("Users memo".into()),
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::All,
                scopes: Vec::new(),
                skip_scopes: Vec::new(),
                table_pattern: Some("users".into()),
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "buyer_memo".into(),
                action: McpMaskingAction::FixedReplace { replacement: "[MONGO_MEMO]".into() },
            },
            McpCustomMaskingRule {
                id: "allow-articles-token".into(),
                name: Some("Articles token whitelist".into()),
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::All,
                scopes: Vec::new(),
                skip_scopes: Vec::new(),
                table_pattern: Some("articles".into()),
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "access_token".into(),
                action: McpMaskingAction::Allow,
            },
            McpCustomMaskingRule {
                id: "mask-salary".into(),
                name: Some("Salary rule".into()),
                enabled: true,
                scope_mode: McpMaskingRuleScopeMode::All,
                scopes: Vec::new(),
                skip_scopes: Vec::new(),
                table_pattern: Some("users".into()),
                match_mode: McpMaskingMatchMode::ColumnWildcard,
                pattern: "salary".into(),
                action: McpMaskingAction::FixedReplace { replacement: "[REDACTED_SALARY]".into() },
            },
        ];

        let masker = CompiledMasker::compile(&policy, "mongo-1", Some("prod_db"), None).unwrap();

        // 1. `db.users.find({})` matches `table_pattern = "users"` (including nested sub-document keys!)
        let mut find_users = sample_query_result(
            vec!["_id", "buyer_memo", "nested"],
            vec!["string", "string", "object"],
            vec![vec![json!("u1"), json!("raw memo"), json!({"buyer_memo": "nested raw memo"})]],
        );
        masker
            .mask_tabular_with_context(
                &mut find_users,
                TabularMaskContext {
                    db_type: Some(DatabaseType::MongoDb),
                    active_database: Some("prod_db"),
                    default_source_table: Some("users"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(find_users.rows[0][1], json!("[MONGO_MEMO]"));
        assert_eq!(find_users.rows[0][2], json!({"buyer_memo": "[MONGO_MEMO]"}));

        // 2. `db.articles.find({})` honors `table_pattern = "articles"` whitelist over built-in `credentials`
        let mut find_articles =
            sample_query_result(vec!["access_token"], vec!["string"], vec![vec![json!("public-article-sample")]]);
        masker
            .mask_tabular_with_context(
                &mut find_articles,
                TabularMaskContext {
                    db_type: Some(DatabaseType::MongoDb),
                    active_database: Some("prod_db"),
                    default_source_table: Some("articles"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(find_articles.rows[0][0], json!("public-article-sample"));

        // 3. `db.users.distinct("salary")` (single column `"value"`) maps back to `("users", "salary")`!
        let mut distinct_salary =
            sample_query_result(vec!["value"], vec!["string"], vec![vec![json!("35000.00")], vec![json!("42000.00")]]);
        masker
            .mask_tabular_with_context(
                &mut distinct_salary,
                TabularMaskContext {
                    db_type: Some(DatabaseType::MongoDb),
                    active_database: Some("prod_db"),
                    default_source_table: Some("users"),
                    default_source_column: Some("salary"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(distinct_salary.rows, vec![vec![json!("[REDACTED_SALARY]")], vec![json!("[REDACTED_SALARY]")]]);
    }

    #[test]
    fn stable_hash_fails_closed_without_hmac_key_and_supports_remote_precomputed_hashes() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        if let Some(phone) = policy.builtin_rules.iter_mut().find(|r| r.id == McpBuiltinRuleId::Phone) {
            phone.action = McpMaskingAction::StableHash;
        }

        // 1. Missing HMAC key must fail closed instead of falling back to any public constant key!
        let err = CompiledMasker::compile(&policy, "prod-pg", Some("app"), None).unwrap_err();
        assert_eq!(err.code(), "MCP_MASKING_POLICY_INVALID");

        // 2. Remote hash mode fails closed if `with_precomputed_hashes` was not called before masking!
        let unhydrated = CompiledMasker::compile_with_remote_hashes(&policy, "prod-pg", Some("app")).unwrap();
        assert!(unhydrated.needs_remote_hashes());
        let mut qr = sample_query_result(vec!["phone"], vec!["varchar"], vec![vec![json!("13800138000")]]);
        let unhydrated_err = unhydrated.mask_tabular(&mut qr, Some("SELECT phone FROM users")).unwrap_err();
        assert_eq!(unhydrated_err.code(), "MCP_MASKING_POLICY_INVALID");

        // 3. Hydrating remote hashes produces exact 1:1 output without exposing `hmac_key`!
        let candidates = unhydrated.collect_hash_candidates_for_tabular(&qr);
        assert!(candidates.contains(&"13800138000".to_string()));
        let expected_digest = compute_stable_hash_with_key(b"web-server-secret-key", "13800138000");
        let mut remote_map = HashMap::new();
        for c in candidates {
            remote_map.insert(c.clone(), compute_stable_hash_with_key(b"web-server-secret-key", &c));
        }
        let hydrated = unhydrated.with_precomputed_hashes(remote_map);
        hydrated.mask_tabular(&mut qr, Some("SELECT phone FROM users")).unwrap();
        assert_eq!(qr.rows[0][0], json!(expected_digest));
    }

    #[test]
    fn per_channel_mode_isolates_profiles_validates_regexes_and_preserves_legacy_json_compat() {
        // 1. Legacy JSON without `channelMode` / `mcpProfile` / `aiChatProfile` deserializes as `Unified`
        let legacy: DataMaskingPolicy = serde_json::from_value::<DataMaskingPolicy>(json!({
            "enabled": true,
            "applyToMcp": true,
            "applyToAiChat": false
        }))
        .unwrap()
        .normalized();
        assert_eq!(legacy.channel_mode, DataMaskingChannelMode::Unified);
        assert!(legacy.is_enabled_for_mcp());
        assert!(!legacy.is_enabled_for_ai_chat());
        assert!(legacy.mcp_profile.is_none());
        assert!(legacy.ai_chat_profile.is_none());

        // 2. Per-channel mode with distinct rules & exemptions on the exact same connection/database:
        //    - MCP masks `phone` with PartialMask and removes `salary`
        //    - AI Chat exempts `staging` and masks `phone` on `prod` with StableHash while keeping `salary`
        let mut mcp_profile = DataMaskingChannelProfile { enabled: true, ..Default::default() };
        mcp_profile.custom_rules.push(McpCustomMaskingRule {
            id: "mcp-drop-salary".into(),
            name: Some("Drop salary for MCP".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "salary".into(),
            action: McpMaskingAction::RemoveColumn,
        });

        let mut ai_profile = DataMaskingChannelProfile {
            enabled: true,
            exempt_scopes: vec![McpMaskingScopeTarget {
                connection_id: "mysql-1".into(),
                database_mode: McpMaskingDatabaseMode::Selected,
                databases: vec!["staging".into()],
            }],
            ..Default::default()
        };
        if let Some(phone) = ai_profile.builtin_rules.iter_mut().find(|r| r.id == McpBuiltinRuleId::Phone) {
            phone.action = McpMaskingAction::StableHash;
        }

        let policy = DataMaskingPolicy {
            channel_mode: DataMaskingChannelMode::PerChannel,
            enabled: false,
            apply_to_mcp: false,
            apply_to_ai_chat: false,
            mcp_profile: Some(mcp_profile),
            ai_chat_profile: Some(ai_profile),
            ..Default::default()
        }
        .normalized();

        assert!(policy.is_enabled_for_mcp());
        assert!(policy.is_enabled_for_ai_chat());
        assert!(!policy.uses_stable_hash_for_channel(DataMaskingChannel::Mcp));
        assert!(policy.uses_stable_hash_for_channel(DataMaskingChannel::AiChat));
        assert!(policy.uses_stable_hash());
        assert!(!policy.is_target_exempt_for_channel(DataMaskingChannel::Mcp, "mysql-1", Some("staging")));
        assert!(policy.is_target_exempt_for_channel(DataMaskingChannel::AiChat, "mysql-1", Some("staging")));

        let hmac_key = b"per-channel-hmac-key";
        let expected_hash = compute_stable_hash_with_key(hmac_key, "13800138000");

        let mcp_prod =
            CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::Mcp, "mysql-1", Some("prod"), None)
                .unwrap();
        let ai_prod = CompiledMasker::compile_for_channel(
            &policy,
            DataMaskingChannel::AiChat,
            "mysql-1",
            Some("prod"),
            Some(hmac_key),
        )
        .unwrap();
        let ai_staging = CompiledMasker::compile_for_channel(
            &policy,
            DataMaskingChannel::AiChat,
            "mysql-1",
            Some("staging"),
            Some(hmac_key),
        )
        .unwrap();

        let mut qr_mcp = sample_query_result(
            vec!["phone", "salary"],
            vec!["varchar", "numeric"],
            vec![vec![json!("13800138000"), json!("50000")]],
        );
        mcp_prod.mask_tabular(&mut qr_mcp, Some("SELECT phone, salary FROM users")).unwrap();
        assert_eq!(qr_mcp.columns, vec!["phone"]);
        assert_eq!(qr_mcp.rows[0], vec![json!("138****8000")]);

        let mut qr_ai_prod = sample_query_result(
            vec!["phone", "salary"],
            vec!["varchar", "numeric"],
            vec![vec![json!("13800138000"), json!("50000")]],
        );
        ai_prod.mask_tabular(&mut qr_ai_prod, Some("SELECT phone, salary FROM users")).unwrap();
        assert_eq!(qr_ai_prod.columns, vec!["phone", "salary"]);
        assert_eq!(qr_ai_prod.rows[0], vec![json!(expected_hash), json!("50000")]);

        let mut qr_ai_staging = sample_query_result(
            vec!["phone", "salary"],
            vec!["varchar", "numeric"],
            vec![vec![json!("13800138000"), json!("50000")]],
        );
        ai_staging.mask_tabular(&mut qr_ai_staging, Some("SELECT phone, salary FROM users")).unwrap();
        assert_eq!(qr_ai_staging.rows[0], vec![json!("13800138000"), json!("50000")]);

        // 3. `normalized()` backfills missing channel profiles in `PerChannel` mode, and `validate()` rejects invalid regexes inside channel profiles
        let backfilled = DataMaskingPolicy {
            channel_mode: DataMaskingChannelMode::PerChannel,
            enabled: true,
            apply_to_mcp: true,
            apply_to_ai_chat: false,
            ..Default::default()
        }
        .normalized();
        assert!(backfilled.mcp_profile.as_ref().unwrap().enabled);
        assert!(!backfilled.ai_chat_profile.as_ref().unwrap().enabled);

        let mut bad_regex_policy = backfilled;
        bad_regex_policy.ai_chat_profile.as_mut().unwrap().custom_rules.push(McpCustomMaskingRule {
            id: "broken-re".into(),
            name: Some("Broken Regex".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnRegex,
            pattern: "[unclosed".into(),
            action: McpMaskingAction::FixedReplace { replacement: "***".into() },
        });
        assert!(bad_regex_policy.validate().unwrap_err().contains("INVALID_MASKING_REGEX"));
    }

    #[test]
    fn multi_sensitive_computed_expressions_and_json_object_cannot_leak_credentials_or_bypass_stronger_rules() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "custom-card".into(),
            name: Some("Card Wildcard".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "card*".into(),
            action: McpMaskingAction::PartialMask { prefix_keep: 3, suffix_keep: 1, mask_char: '*' },
        });
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "custom-drop".into(),
            name: Some("Drop Token".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "drop_secret".into(),
            action: McpMaskingAction::RemoveColumn,
        });
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "custom-block".into(),
            name: Some("Block Vault".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "vault_key".into(),
            action: McpMaskingAction::BlockQuery,
        });

        let masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();

        // 1. Multi-column CONCAT & JSON_OBJECT fail closed regardless of column order
        let mut qr = sample_query_result(
            vec!["info_fwd", "info_rev", "payload_json", "card_secret_json", "merged_info", "merged_card_info"],
            vec!["varchar", "varchar", "json", "json", "varchar", "varchar"],
            vec![vec![
                json!("13800138000 | Passw0rd!2024"),
                json!("Passw0rd!2024 | 13800138000"),
                json!("{\"mobile\":\"13800138000\",\"login_password\":\"Passw0rd!2024\"}"),
                json!("{\"card_no\":\"6222 0212 3456 7890\",\"secret_value\":\"plain-secret\"}"),
                json!("13800138000-ext"),
                json!("6222 0212 3456 7890-tag"),
            ]],
        );
        masker
            .mask_tabular(
                &mut qr,
                Some(
                    "SELECT CONCAT(mobile, ' | ', login_password) AS info_fwd, \
                     CONCAT(login_password, ' | ', mobile) AS info_rev, \
                     JSON_OBJECT('mobile', mobile, 'login_password', login_password) AS payload_json, \
                     JSON_OBJECT('card_no', card_no, 'secret_value', secret_value) AS card_secret_json, \
                     CONCAT(mobile, '-ext') AS merged_info, \
                     CONCAT(card_no, '-tag') AS merged_card_info \
                     FROM customer_profile",
                ),
            )
            .unwrap();
        assert_eq!(qr.rows[0][0], json!("******"));
        assert_eq!(qr.rows[0][1], json!("******"));
        assert_eq!(qr.rows[0][2], json!("******"));
        assert_eq!(qr.rows[0][3], json!("******"));
        // Single scannable built-in PII expression still scrubs gracefully
        assert_eq!(qr.rows[0][4], json!("138****8000-ext"));
        // Single custom column-only rule without value regex fails closed instead of leaking spaced values
        assert_eq!(qr.rows[0][5], json!("******"));

        // 2. RemoveColumn in second position of CONCAT is still enforced
        let mut drop_qr = sample_query_result(
            vec!["id", "mixed"],
            vec!["bigint", "varchar"],
            vec![vec![json!(1), json!("13800138000-secret")]],
        );
        masker
            .mask_tabular(
                &mut drop_qr,
                Some("SELECT id, CONCAT(mobile, '-', drop_secret) AS mixed FROM customer_profile"),
            )
            .unwrap();
        assert_eq!(drop_qr.columns, vec!["id"]);
        assert_eq!(drop_qr.rows[0], vec![json!(1)]);

        // 3. BlockQuery in second position of CONCAT still blocks the query
        let mut block_qr = sample_query_result(vec!["mixed"], vec!["varchar"], vec![vec![json!("13800138000-vault")]]);
        let err = masker
            .mask_tabular(&mut block_qr, Some("SELECT CONCAT(mobile, '-', vault_key) AS mixed FROM customer_profile"))
            .unwrap_err();
        assert_eq!(err.code(), "MCP_MASKING_RULE_BLOCKED");
    }

    #[test]
    fn bank_card_value_scan_does_not_misclassify_chinese_id_cards() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        // Disable built-in id_card while keeping bank_card enabled
        for rule in &mut policy.builtin_rules {
            if rule.id == McpBuiltinRuleId::IdCard {
                rule.enabled = false;
            }
        }
        let masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();
        let mut qr = sample_query_result(
            vec!["id_card", "bank_card", "remark"],
            vec!["varchar", "varchar", "varchar"],
            vec![
                vec![
                    json!("44030119951212002X"),
                    json!("6222021234567890888"),
                    json!("id=44030119951212002X card=4532123456780366"),
                ],
                vec![
                    json!("440301199512120028"),
                    json!("4532123456780366"),
                    json!("id=510101199003071234 id2=62010119900307123x"),
                ],
            ],
        );
        masker.mask_tabular(&mut qr, Some("SELECT id_card, bank_card, remark FROM customer_profile")).unwrap();
        // ID cards must stay unmasked when id_card rule is disabled (no false bank_card hit)
        assert_eq!(qr.rows[0][0], json!("44030119951212002X"));
        assert_eq!(qr.rows[1][0], json!("440301199512120028"));
        // Real/synthetic bank cards still get masked both by column and by free-text scan
        assert_eq!(qr.rows[0][1], json!("6222***********0888"));
        assert_eq!(qr.rows[1][1], json!("4532********0366"));
        assert_eq!(qr.rows[0][2], json!("id=44030119951212002X card=4532********0366"));
        assert_eq!(qr.rows[1][2], json!("id=510101199003071234 id2=62010119900307123x"));

        // When id_card rule IS enabled, 44030119951212002X is masked by id_card (3 prefix / 4 suffix)
        for rule in &mut policy.builtin_rules {
            if rule.id == McpBuiltinRuleId::IdCard {
                rule.enabled = true;
            }
        }
        let id_on_masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();
        let mut qr2 = sample_query_result(vec!["id_card"], vec!["varchar"], vec![vec![json!("44030119951212002X")]]);
        id_on_masker.mask_tabular(&mut qr2, Some("SELECT id_card FROM customer_profile")).unwrap();
        assert_eq!(qr2.rows[0][0], json!("440***********002X"));
    }

    #[test]
    fn derived_tables_ctes_unions_scalar_subqueries_ast_wrappers_and_group_concat_cannot_bypass_masking() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "custom-card".into(),
            name: Some("Card Wildcard".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "card*".into(),
            action: McpMaskingAction::PartialMask { prefix_keep: 3, suffix_keep: 1, mask_char: '*' },
        });
        let masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();

        // 1. Derived table with aliased columns (`SELECT * FROM (SELECT mobile AS x, login_password AS y, card_no AS z ...) t`)
        let mut derived_qr = sample_query_result(
            vec!["x", "y", "z"],
            vec!["varchar", "varchar", "varchar"],
            vec![vec![json!("13800138000"), json!("Passw0rd!2024"), json!("6217 1234 5678 4567")]],
        );
        masker
            .mask_tabular_with_context(
                &mut derived_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT * FROM (SELECT c.mobile AS x, c.login_password AS y, p.card_no AS z \
                         FROM customer_profile c JOIN payment_credential p ON c.full_name = p.account_name) t",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(derived_qr.rows[0], vec![json!("138****8000"), json!("******"), json!("621************7")]);

        // 2. Derived table with inner `SELECT *` and outer alias (`SELECT t.login_password AS y FROM (SELECT * FROM customer_profile) t`)
        let mut derived_star_qr = sample_query_result(
            vec!["y", "z"],
            vec!["varchar", "varchar"],
            vec![vec![json!("Passw0rd!2024"), json!("6222021234567890888")]],
        );
        masker
            .mask_tabular_with_context(
                &mut derived_star_qr,
                TabularMaskContext {
                    sql: Some("SELECT t.login_password AS y, t.bank_card AS z FROM (SELECT * FROM customer_profile) t"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(derived_star_qr.rows[0], vec![json!("******"), json!("6222***********0888")]);

        // 3. CTE with renamed columns (`WITH t AS (SELECT mobile AS a, password AS b FROM users) SELECT a, b FROM t`)
        let mut cte_qr = sample_query_result(
            vec!["a", "b"],
            vec!["varchar", "varchar"],
            vec![vec![json!("13800138000"), json!("super-secret-password-hash-172")]],
        );
        masker
            .mask_tabular_with_context(
                &mut cte_qr,
                TabularMaskContext {
                    sql: Some("WITH t AS (SELECT mobile AS a, password AS b FROM users) SELECT a, b FROM t"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cte_qr.rows[0], vec![json!("138****8000"), json!("******")]);

        // 4. UNION ALL mixing non-sensitive column with login_password, and UNION ALL of mobile + phone_binding (including short "10086")
        let mut union_pw_qr =
            sample_query_result(vec!["v"], vec!["varchar"], vec![vec![json!("张三丰")], vec![json!("Passw0rd!2024")]]);
        masker
            .mask_tabular_with_context(
                &mut union_pw_qr,
                TabularMaskContext {
                    sql: Some("SELECT full_name AS v FROM customer_profile UNION ALL SELECT login_password AS v FROM customer_profile"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(union_pw_qr.rows[0], vec![json!("******")]);
        assert_eq!(union_pw_qr.rows[1], vec![json!("******")]);

        let mut union_phone_qr =
            sample_query_result(vec!["v"], vec!["varchar"], vec![vec![json!("13800138000")], vec![json!("10086")]]);
        masker
            .mask_tabular_with_context(
                &mut union_phone_qr,
                TabularMaskContext {
                    sql: Some("SELECT mobile AS v FROM customer_profile UNION ALL SELECT phone_binding AS v FROM payment_credential"),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(union_phone_qr.rows[0], vec![json!("******")]);
        assert_eq!(union_phone_qr.rows[1], vec![json!("******")]);

        // 5. Scalar subqueries (bare, concatenated, short phone, spaced custom card)
        let mut scalar_sub_qr = sample_query_result(
            vec!["p", "p_cat", "m_short", "c_spaced"],
            vec!["varchar", "varchar", "varchar", "varchar"],
            vec![vec![json!("Passw0rd!2024"), json!("Passw0rd!2024-x"), json!("10086"), json!("6217 1234 5678 4567")]],
        );
        masker
            .mask_tabular_with_context(
                &mut scalar_sub_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT (SELECT login_password FROM customer_profile WHERE id=1) AS p, \
                         CONCAT((SELECT login_password FROM customer_profile WHERE id=1), '-x') AS p_cat, \
                         (SELECT mobile FROM customer_profile WHERE id=4) AS m_short, \
                         (SELECT card_no FROM payment_credential WHERE id=2) AS c_spaced",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(scalar_sub_qr.rows[0], vec![json!("******"), json!("******"), json!("******"), json!("******")]);

        // 6. AST wrappers (`CONVERT`, `TRIM`, `COLLATE`, `POSITION`, and nested inside `CONCAT`/`JSON_OBJECT`/`COALESCE`)
        let mut wrap_qr = sample_query_result(
            vec!["p_conv", "p_trim", "p_collate", "p_pos", "p_nested", "m_trim_short", "c_conv_spaced"],
            vec!["varchar", "varchar", "varchar", "int", "varchar", "varchar", "varchar"],
            vec![vec![
                json!("Passw0rd!2024"),
                json!("Passw0rd!2024"),
                json!("Passw0rd!2024"),
                json!(1),
                json!("xPassw0rd!2024"),
                json!("10086"),
                json!("6217 1234 5678 4567"),
            ]],
        );
        masker
            .mask_tabular_with_context(
                &mut wrap_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT CONVERT(login_password USING utf8mb4) AS p_conv, \
                         TRIM(BOTH ' ' FROM login_password) AS p_trim, \
                         login_password COLLATE utf8mb4_bin AS p_collate, \
                         POSITION('P' IN login_password) AS p_pos, \
                         CONCAT('x', TRIM(login_password)) AS p_nested, \
                         TRIM(mobile) AS m_trim_short, \
                         CONVERT(card_no USING utf8mb4) AS c_conv_spaced \
                         FROM customer_profile",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(
            wrap_qr.rows[0],
            vec![
                json!("******"),
                json!("******"),
                json!("******"),
                json!("******"),
                json!("******"),
                json!("******"),
                json!("******"),
            ]
        );

        // 7. Multi-row aggregates (`GROUP_CONCAT`) and decoy PII literal in CONCAT cannot bypass via partial value scan
        let mut agg_qr = sample_query_result(
            vec!["agg_bank", "agg_mobile", "decoy_concat"],
            vec!["varchar", "varchar", "varchar"],
            vec![vec![
                json!("6222021234567890888,6217 1234 5678 4567,4532123456780366"),
                json!("13800138000,10086,13912345678"),
                json!("1380013 13912345678"),
            ]],
        );
        masker
            .mask_tabular_with_context(
                &mut agg_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT GROUP_CONCAT(bank_card) AS agg_bank, \
                         GROUP_CONCAT(mobile) AS agg_mobile, \
                         CONCAT(SUBSTR(mobile, 1, 7), ' ', '13912345678') AS decoy_concat \
                         FROM customer_profile",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(agg_qr.rows[0], vec![json!("******"), json!("******"), json!("******")]);

        // 8. Strict mode STILL blocks CTE / UNION / derived tables
        policy.strict_mode = true;
        let strict_masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();
        let mut strict_qr = sample_query_result(vec!["a"], vec!["varchar"], vec![vec![json!("13800138000")]]);
        assert_eq!(
            strict_masker
                .mask_tabular(
                    &mut strict_qr,
                    Some("WITH t AS (SELECT mobile AS a FROM customer_profile) SELECT a FROM t")
                )
                .unwrap_err()
                .code(),
            "MCP_MASKING_STRICT_BLOCKED"
        );
        assert_eq!(
            strict_masker
                .mask_tabular(
                    &mut strict_qr,
                    Some("SELECT mobile AS a FROM customer_profile UNION ALL SELECT mobile AS a FROM customer_profile")
                )
                .unwrap_err()
                .code(),
            "MCP_MASKING_STRICT_BLOCKED"
        );
        assert_eq!(
            strict_masker
                .mask_tabular(&mut strict_qr, Some("SELECT t.a FROM (SELECT mobile AS a FROM customer_profile) t"))
                .unwrap_err()
                .code(),
            "MCP_MASKING_STRICT_BLOCKED"
        );
    }

    #[test]
    fn multi_relation_wildcards_and_excessive_nesting_depth_cannot_bypass_masking() {
        let mut policy = McpMaskingPolicy::default();
        policy.enabled = true;
        policy.custom_rules.push(McpCustomMaskingRule {
            id: "custom-card".into(),
            name: Some("Card Wildcard".into()),
            enabled: true,
            scope_mode: McpMaskingRuleScopeMode::All,
            scopes: Vec::new(),
            skip_scopes: Vec::new(),
            table_pattern: None,
            match_mode: McpMaskingMatchMode::ColumnWildcard,
            pattern: "card*".into(),
            action: McpMaskingAction::PartialMask { prefix_keep: 3, suffix_keep: 1, mask_char: '*' },
        });
        let masker = CompiledMasker::compile(&policy, "local-mysql", Some("bb"), Some(b"k1")).unwrap();

        // A1: `SELECT * FROM derived_a JOIN base_p`
        let mut a1 = sample_query_result(
            vec!["full_name", "x", "y", "account_name", "card_no", "secret_value"],
            vec!["varchar"; 6],
            vec![vec![
                json!("张三丰"),
                json!("13800138000"),
                json!("Passw0rd!2024"),
                json!("张三丰"),
                json!("6217 1234 5678 4567"),
                json!("sec-plain"),
            ]],
        );
        masker
            .mask_tabular_with_context(
                &mut a1,
                TabularMaskContext {
                    sql: Some(
                        "SELECT * FROM (SELECT full_name, mobile AS x, login_password AS y FROM customer_profile) a \
                         JOIN payment_credential p ON a.full_name = p.account_name",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(a1.rows[0][1], json!("138****8000"));
        assert_eq!(a1.rows[0][2], json!("******"));
        assert_eq!(a1.rows[0][4], json!("621************7"));
        assert_eq!(a1.rows[0][5], json!("******"));

        // A2: `SELECT * FROM derived_a JOIN derived_b`
        let mut a2 = sample_query_result(
            vec!["full_name", "x", "y", "account_name", "z"],
            vec!["varchar"; 5],
            vec![vec![
                json!("张三丰"),
                json!("13800138000"),
                json!("Passw0rd!2024"),
                json!("张三丰"),
                json!("6217 1234 5678 4567"),
            ]],
        );
        masker
            .mask_tabular_with_context(
                &mut a2,
                TabularMaskContext {
                    sql: Some(
                        "SELECT * FROM (SELECT full_name, mobile AS x, login_password AS y FROM customer_profile) a \
                         JOIN (SELECT account_name, card_no AS z FROM payment_credential) b ON a.full_name = b.account_name",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(a2.rows[0][1], json!("138****8000"));
        assert_eq!(a2.rows[0][2], json!("******"));
        assert_eq!(a2.rows[0][4], json!("621************7"));

        // A3: `SELECT * FROM (SELECT * FROM customer_profile) a JOIN (SELECT account_name, card_no AS z FROM payment_credential) b`
        let mut a3 = sample_query_result(
            vec!["id", "login_password", "account_name", "z"],
            vec!["bigint", "varchar", "varchar", "varchar"],
            vec![vec![json!(1), json!("Passw0rd!2024"), json!("张三丰"), json!("6217 1234 5678 4567")]],
        );
        masker
            .mask_tabular_with_context(
                &mut a3,
                TabularMaskContext {
                    sql: Some(
                        "SELECT * FROM (SELECT * FROM customer_profile) a \
                         JOIN (SELECT account_name, card_no AS z FROM payment_credential) b ON a.full_name = b.account_name",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(a3.rows[0][1], json!("******"));
        assert_eq!(a3.rows[0][3], json!("621************7"));

        // A4 & A5: `SELECT a.*, p.*` and `SELECT a.full_name, a.x, a.y, p.*`
        for sql in [
            "SELECT a.*, p.* FROM (SELECT full_name, mobile AS x, login_password AS y FROM customer_profile) a \
             JOIN payment_credential p ON a.full_name = p.account_name",
            "SELECT a.full_name, a.x, a.y, p.* FROM (SELECT full_name, mobile AS x, login_password AS y FROM customer_profile) a \
             JOIN payment_credential p ON a.full_name = p.account_name",
        ] {
            let mut qr = sample_query_result(
                vec!["full_name", "x", "y", "card_no", "secret_value"],
                vec!["varchar"; 5],
                vec![vec![
                    json!("张三丰"),
                    json!("13800138000"),
                    json!("Passw0rd!2024"),
                    json!("6217 1234 5678 4567"),
                    json!("sec-plain"),
                ]],
            );
            masker
                .mask_tabular_with_context(
                    &mut qr,
                    TabularMaskContext {
                        sql: Some(sql),
                        db_type: Some(DatabaseType::Mysql),
                        active_database: Some("bb"),
                        ..Default::default()
                    },
                )
                .unwrap();
            assert_eq!(qr.rows[0][1], json!("138****8000"), "failed for sql: {sql}");
            assert_eq!(qr.rows[0][2], json!("******"), "failed for sql: {sql}");
            assert_eq!(qr.rows[0][3], json!("621************7"), "failed for sql: {sql}");
            assert_eq!(qr.rows[0][4], json!("******"), "failed for sql: {sql}");
        }

        // A6: CTE joined with base table and CTE self-join (`SELECT * FROM a JOIN users u` / `SELECT * FROM a a1 JOIN a a2`)
        let mut cte_join_base = sample_query_result(
            vec!["id", "x", "y", "id", "password"],
            vec!["bigint", "varchar", "varchar", "bigint", "varchar"],
            vec![vec![json!(1), json!("13800138000"), json!("pw-172-chars"), json!(1), json!("pw-172-chars")]],
        );
        masker
            .mask_tabular_with_context(
                &mut cte_join_base,
                TabularMaskContext {
                    sql: Some(
                        "WITH a AS (SELECT id, mobile AS x, password AS y FROM users) \
                         SELECT * FROM a JOIN users u ON a.id = u.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cte_join_base.rows[0][1], json!("138****8000"));
        assert_eq!(cte_join_base.rows[0][2], json!("******"));
        assert_eq!(cte_join_base.rows[0][4], json!("******"));

        let mut cte_self_join = sample_query_result(
            vec!["id", "x", "y", "id", "x", "y"],
            vec!["bigint", "varchar", "varchar", "bigint", "varchar", "varchar"],
            vec![vec![
                json!(1),
                json!("13800138000"),
                json!("pw-172-chars"),
                json!(1),
                json!("13912345678"),
                json!("pw-other"),
            ]],
        );
        masker
            .mask_tabular_with_context(
                &mut cte_self_join,
                TabularMaskContext {
                    sql: Some(
                        "WITH a AS (SELECT id, mobile AS x, password AS y FROM users) \
                         SELECT * FROM a a1 JOIN a a2 ON a1.id = a2.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cte_self_join.rows[0][2], json!("******"));
        assert_eq!(cte_self_join.rows[0][5], json!("******"));

        // A7: Multiple base-table gaps alongside a derived table (`SELECT p1.*, a.y, p2.*`)
        let mut multi_gap = sample_query_result(
            vec!["id", "y", "secret_value"],
            vec!["bigint", "varchar", "varchar"],
            vec![vec![json!(1), json!("Passw0rd!2024"), json!("sec-plain")]],
        );
        masker
            .mask_tabular_with_context(
                &mut multi_gap,
                TabularMaskContext {
                    sql: Some(
                        "SELECT p1.*, a.y, p2.* FROM customer_profile p1 \
                         JOIN (SELECT id, login_password AS y FROM customer_profile) a ON p1.id = a.id \
                         JOIN payment_credential p2 ON p1.id = p2.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(multi_gap.rows[0][1], json!("******"));
        assert_eq!(multi_gap.rows[0][2], json!("******"));

        // A8: Duplicate alias names in middle of multi-gap projection (`a.y` sensitive followed by `b.y` non-sensitive)
        let mut multi_gap_dup = sample_query_result(
            vec!["id", "y", "y", "secret_value"],
            vec!["bigint", "varchar", "varchar", "varchar"],
            vec![vec![json!(1), json!("Passw0rd!2024"), json!("张三丰"), json!("sec-plain")]],
        );
        masker
            .mask_tabular_with_context(
                &mut multi_gap_dup,
                TabularMaskContext {
                    sql: Some(
                        "SELECT p1.*, a.y, b.y, p2.* FROM customer_profile p1 \
                         JOIN (SELECT id, login_password AS y FROM customer_profile) a ON p1.id = a.id \
                         JOIN (SELECT id, full_name AS y FROM customer_profile) b ON p1.id = b.id \
                         JOIN payment_credential p2 ON p1.id = p2.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(multi_gap_dup.rows[0][1], json!("******"));
        assert_eq!(multi_gap_dup.rows[0][2], json!("******"));
        assert_eq!(multi_gap_dup.rows[0][3], json!("******"));

        // A9: Cross-database `SELECT * FROM exempt_db.s JOIN prod_db.p` must NOT escape masking via `active_database`
        let mut cross_star_policy = policy.clone();
        cross_star_policy.exempt_scopes.push(McpMaskingScopeTarget {
            connection_id: "local-mysql".into(),
            database_mode: McpMaskingDatabaseMode::Selected,
            databases: vec!["sandbox_db".into()],
        });
        let cross_star_masker =
            CompiledMasker::compile(&cross_star_policy, "local-mysql", Some("sandbox_db"), Some(b"k1")).unwrap();
        let mut cross_star_qr = sample_query_result(
            vec!["id", "mobile", "login_password"],
            vec!["bigint", "varchar", "varchar"],
            vec![vec![json!(1), json!("13800138000"), json!("Passw0rd!2024")]],
        );
        cross_star_masker
            .mask_tabular_with_context(
                &mut cross_star_qr,
                TabularMaskContext {
                    sql: Some(
                        "SELECT * FROM sandbox_db.customer_profile s \
                         JOIN prod_db.customer_profile p ON s.id = p.id",
                    ),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cross_star_qr.rows[0][1], json!("138****8000"));
        assert_eq!(cross_star_qr.rows[0][2], json!("******"));

        // B: 15-layer nested derived table succeeds and masks; 16-layer nested derived table fails closed even with `strict_mode = false`!
        let build_nested_sql = |layers: usize| -> String {
            let mut sql = "SELECT mobile AS x, login_password AS y FROM customer_profile".to_string();
            for i in 0..layers {
                sql = format!("SELECT * FROM ({sql}) t{i}");
            }
            sql
        };

        let mut qr15 = sample_query_result(
            vec!["x", "y"],
            vec!["varchar", "varchar"],
            vec![vec![json!("10086"), json!("Passw0rd!2024")]],
        );
        masker
            .mask_tabular_with_context(
                &mut qr15,
                TabularMaskContext {
                    sql: Some(&build_nested_sql(15)),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(qr15.rows[0], vec![json!("1****"), json!("******")]);

        let mut qr16 = sample_query_result(
            vec!["x", "y"],
            vec!["varchar", "varchar"],
            vec![vec![json!("10086"), json!("Passw0rd!2024")]],
        );
        let err16 = masker
            .mask_tabular_with_context(
                &mut qr16,
                TabularMaskContext {
                    sql: Some(&build_nested_sql(16)),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("bb"),
                    ..Default::default()
                },
            )
            .unwrap_err();
        assert_eq!(err16.code(), "MCP_MASKING_STRICT_BLOCKED");

        // Exempt database is unaffected by depth limit
        let mut exempt_policy = policy.clone();
        exempt_policy.exempt_scopes.push(McpMaskingScopeTarget {
            connection_id: "local-mysql".into(),
            database_mode: McpMaskingDatabaseMode::Selected,
            databases: vec!["sandbox_db".into()],
        });
        let exempt_masker =
            CompiledMasker::compile(&exempt_policy, "local-mysql", Some("sandbox_db"), Some(b"k1")).unwrap();
        let mut qr16_exempt = sample_query_result(
            vec!["x", "y"],
            vec!["varchar", "varchar"],
            vec![vec![json!("10086"), json!("Passw0rd!2024")]],
        );
        exempt_masker
            .mask_tabular_with_context(
                &mut qr16_exempt,
                TabularMaskContext {
                    sql: Some(&build_nested_sql(16)),
                    db_type: Some(DatabaseType::Mysql),
                    active_database: Some("sandbox_db"),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(qr16_exempt.rows[0], vec![json!("10086"), json!("Passw0rd!2024")]);
    }
}

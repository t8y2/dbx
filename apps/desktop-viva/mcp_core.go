package main

import (
	"encoding/json"
	"slices"
)

// mcpLevel is what an MCP client may do with a resource.
type mcpLevel string

const (
	mcpInherit   mcpLevel = "inherit"
	mcpReadOnly  mcpLevel = "read_only"
	mcpSafeWrite mcpLevel = "safe_write"
	mcpFull      mcpLevel = "high_risk_write"
)

var mcpLevels = []mcpLevel{mcpReadOnly, mcpSafeWrite, mcpFull}

func mcpLevelOf(readOnly, dangerous bool) mcpLevel {
	switch {
	case readOnly:
		return mcpReadOnly
	case dangerous:
		return mcpFull
	}
	return mcpSafeWrite
}

func (l mcpLevel) flags() (readOnly, dangerous bool) { return l == mcpReadOnly, l == mcpFull }

type mcpDatabaseRule struct {
	DatabaseName      string `json:"databaseName"`
	ReadOnly          bool   `json:"readOnly"`
	AllowDangerousSQL bool   `json:"allowDangerousSql"`
}

// mcpConnectionRule is what the policy says of one connection. A rule without a version
// was saved before they had one, and is a ceiling over what the connection inherits.
type mcpConnectionRule struct {
	ConnectionID            string            `json:"connectionId"`
	ReadOnly                bool              `json:"readOnly"`
	AllowDangerousSQL       bool              `json:"allowDangerousSql"`
	ExecutionModeConfigured bool              `json:"executionModeConfigured"`
	Version                 *int              `json:"executionModePolicyVersion"`
	DatabaseScope           string            `json:"databaseScope"`
	AllowedDatabases        []string          `json:"allowedDatabases"`
	DatabasePolicies        []mcpDatabaseRule `json:"databasePolicies"`
	AllowSalesforceDML      bool              `json:"allowSalesforceDml"`
}

type mcpGroupRule struct {
	GroupID           string `json:"groupId"`
	ReadOnly          bool   `json:"readOnly"`
	AllowDangerousSQL bool   `json:"allowDangerousSql"`
}

// mcpPolicy is McpGlobalPolicy of the core. In the lists of what is allowed, nil is
// everything and an empty list nothing.
type mcpPolicy struct {
	ReadOnly             bool                `json:"readOnly"`
	AllowDangerousSQL    bool                `json:"allowDangerousSql"`
	PromptHighRiskSQL    bool                `json:"promptHighRiskSql"`
	CallConfirmation     string              `json:"callConfirmation,omitempty"`
	AllowedConnectionIDs []string            `json:"allowedConnectionIds"`
	AllowedGroupIDs      []string            `json:"allowedGroupIds"`
	AllowedToolNames     []string            `json:"allowedToolNames"`
	ConnectionPolicies   []mcpConnectionRule `json:"connectionPolicies"`
	GroupPolicies        []mcpGroupRule      `json:"groupPolicies"`
	QueryTimeoutSecs     *uint64             `json:"queryTimeoutSecs"`
	PluginToolsMode      string              `json:"pluginToolsMode,omitempty"`
}

// clone copies what an edit may change in place.
func (p mcpPolicy) clone() mcpPolicy {
	p.AllowedConnectionIDs, p.AllowedGroupIDs = slices.Clone(p.AllowedConnectionIDs), slices.Clone(p.AllowedGroupIDs)
	p.AllowedToolNames = slices.Clone(p.AllowedToolNames)
	p.GroupPolicies = slices.Clone(p.GroupPolicies)
	p.ConnectionPolicies = slices.Clone(p.ConnectionPolicies)
	for i := range p.ConnectionPolicies {
		rule := &p.ConnectionPolicies[i]
		rule.AllowedDatabases, rule.DatabasePolicies = slices.Clone(rule.AllowedDatabases), slices.Clone(rule.DatabasePolicies)
	}
	return p
}

// sent is the policy as the core reads it, which takes no null for these lists.
func (p mcpPolicy) sent() mcpPolicy {
	p = p.clone()
	p.AllowedGroupIDs = orEmpty(p.AllowedGroupIDs)
	p.ConnectionPolicies, p.GroupPolicies = orEmpty(p.ConnectionPolicies), orEmpty(p.GroupPolicies)
	for i := range p.ConnectionPolicies {
		rule := &p.ConnectionPolicies[i]
		rule.AllowedDatabases, rule.DatabasePolicies = orEmpty(rule.AllowedDatabases), orEmpty(rule.DatabasePolicies)
	}
	return p
}

func orEmpty[T any](list []T) []T {
	if list == nil {
		return []T{}
	}
	return list
}

func (p mcpPolicy) same(other mcpPolicy) bool {
	one, _ := json.Marshal(p.sent())
	two, _ := json.Marshal(other.sent())
	return string(one) == string(two)
}

type mcpLoaded struct {
	Policy mcpPolicy `json:"policy"`
	// Access has the rules only the second version of the policy holds.
	Access json.RawMessage `json:"access"`
	Error  string          `json:"error"`
	// Connections are the stored ones, which are what an MCP client can reach.
	Connections []connection `json:"connections"`
}

// mcpSetup is how an MCP client reaches this client.
type mcpSetup struct {
	DataDir        string `json:"dataDir"`
	LocalKeyPolicy string `json:"localKeyPolicy"`
	Port           int    `json:"port"` // of the bridge, or zero
	Problem        string `json:"problem"`
	Command        string `json:"command"` // the installed dbx-mcp, if found
	Version        string `json:"version"`
}

func (core *coreSession) mcpPolicy() (loaded mcpLoaded, err error) {
	return loaded, core.call("mcp.policy", struct{}{}, &loaded)
}

func (core *coreSession) saveMCPPolicy(policy mcpPolicy) error {
	return core.call("mcp.save", map[string]any{"policy": policy.sent()}, new(any))
}

func (core *coreSession) mcpSetup() (setup mcpSetup, err error) {
	return setup, core.call("mcp.setup", struct{}{}, &setup)
}

// mcpScript runs a function of the web client's rules for the settings (js/mcp.ts). It
// does no I/O, so a paint may call it.
func (core *coreSession) mcpScript(function string, request, reply any) error {
	return core.call("mcp.script", map[string]any{"function": function, "request": request}, reply)
}

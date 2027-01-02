package main

// The edits of the policy that is not applied yet, as EditorSettingsDialog.vue makes them.
// Levels that raise what a client may do to everything are confirmed by the caller.

import "slices"

const mcpPolicyVersion = 1

const (
	allDatabases      = "all"
	selectedDatabases = "selected"
)

func (p *mcpPolicy) level() mcpLevel { return mcpLevelOf(p.ReadOnly, p.AllowDangerousSQL) }

func (p *mcpPolicy) setLevel(level mcpLevel) { p.ReadOnly, p.AllowDangerousSQL = level.flags() }

func (p *mcpPolicy) connectionRule(id string) (mcpConnectionRule, bool) {
	i := slices.IndexFunc(p.ConnectionPolicies, func(rule mcpConnectionRule) bool { return rule.ConnectionID == id })
	if i < 0 {
		version := mcpPolicyVersion
		return mcpConnectionRule{ConnectionID: id, Version: &version, DatabaseScope: allDatabases}, false
	}
	return p.ConnectionPolicies[i], true
}

// meaningful says that a rule changes something. One that only says what is inherited is
// not kept, so that it follows later changes.
func (r *mcpConnectionRule) meaningful() bool {
	return r.ExecutionModeConfigured || r.DatabaseScope != allDatabases || len(r.DatabasePolicies) > 0 || r.AllowSalesforceDML
}

func (r *mcpConnectionRule) legacy() bool { return r.Version == nil || *r.Version != mcpPolicyVersion }

func (p *mcpPolicy) putConnectionRule(rule mcpConnectionRule) {
	rules := slices.DeleteFunc(slices.Clone(p.ConnectionPolicies), func(other mcpConnectionRule) bool { return other.ConnectionID == rule.ConnectionID })
	if rule.meaningful() {
		rules = append(rules, rule)
	}
	p.ConnectionPolicies = rules
}

// setting is what the connection itself says of its level.
func (r *mcpConnectionRule) setting() mcpLevel {
	if !r.ExecutionModeConfigured {
		return mcpInherit
	}
	return mcpLevelOf(r.ReadOnly, r.AllowDangerousSQL)
}

func (p *mcpPolicy) groupSetting(id string) mcpLevel {
	for _, rule := range p.GroupPolicies {
		if rule.GroupID == id {
			return mcpLevelOf(rule.ReadOnly, rule.AllowDangerousSQL)
		}
	}
	return mcpInherit
}

func (p *mcpPolicy) setGroupLevel(id string, level mcpLevel) {
	rules := slices.DeleteFunc(slices.Clone(p.GroupPolicies), func(rule mcpGroupRule) bool { return rule.GroupID == id })
	if level != mcpInherit {
		readOnly, dangerous := level.flags()
		rules = append(rules, mcpGroupRule{GroupID: id, ReadOnly: readOnly, AllowDangerousSQL: dangerous})
	}
	p.GroupPolicies = rules
}

func mcpRank(level mcpLevel) int { return slices.Index(mcpLevels, level) }

func mcpStricter(one, other mcpLevel) mcpLevel {
	if mcpRank(one) <= mcpRank(other) {
		return one
	}
	return other
}

// inherited is the level the closest group of path gives, else the global one. path is
// from the top down.
func (p *mcpPolicy) inherited(path []string) mcpLevel {
	for _, id := range slices.Backward(path) {
		if level := p.groupSetting(id); level != mcpInherit {
			return level
		}
	}
	return p.level()
}

// migrated turns a ceiling of an old rule into the override that does the same now.
func (p *mcpPolicy) migrated(rule mcpConnectionRule, path []string) mcpConnectionRule {
	inherited := p.inherited(path)
	own := rule.setting()
	if own == mcpInherit {
		own = inherited
	}
	effective := mcpStricter(own, inherited)
	policies := slices.Clone(rule.DatabasePolicies)
	for i := range policies {
		database := &policies[i]
		database.ReadOnly, database.AllowDangerousSQL = mcpStricter(mcpLevelOf(database.ReadOnly, database.AllowDangerousSQL), effective).flags()
	}
	rule.ReadOnly, rule.AllowDangerousSQL = effective.flags()
	rule.ExecutionModeConfigured, rule.DatabasePolicies = true, policies
	return rule
}

// setConnectionLevel gives a connection a level of its own, or has it inherit one.
func (p *mcpPolicy) setConnectionLevel(id string, path []string, level mcpLevel) {
	rule, known := p.connectionRule(id)
	switch {
	case known && rule.legacy() && level == mcpInherit:
		rule = p.migrated(rule, path)
	default:
		if known && rule.legacy() {
			rule.DatabasePolicies = p.migrated(rule, path).DatabasePolicies
		}
		rule.ReadOnly, rule.AllowDangerousSQL = level == mcpReadOnly, level == mcpFull
		rule.ExecutionModeConfigured = level != mcpInherit
	}
	version := mcpPolicyVersion
	rule.Version = &version
	// Read only takes back the writing of Salesforce records too.
	rule.AllowSalesforceDML = rule.AllowSalesforceDML && !rule.ReadOnly
	p.putConnectionRule(rule)
}

// allowSalesforceDML reports false for a connection that is read only.
func (p *mcpPolicy) allowSalesforceDML(id string, path []string, allowed bool) bool {
	rule, _ := p.connectionRule(id)
	if allowed {
		level := rule.setting()
		if level == mcpInherit {
			level = p.inherited(path)
		}
		if level == mcpReadOnly {
			return false
		}
	}
	rule.AllowSalesforceDML = allowed
	p.putConnectionRule(rule)
	return true
}

// customScope says that only what is chosen is visible to MCP clients.
func (p *mcpPolicy) customScope() bool { return p.AllowedConnectionIDs != nil }

func (p *mcpPolicy) setGroupVisible(id string, groups, connections []string, visible bool) {
	// A chosen group takes in what is chosen below it.
	p.AllowedGroupIDs = slices.DeleteFunc(slices.Clone(p.AllowedGroupIDs), func(other string) bool {
		return other == id || visible && slices.Contains(groups, other)
	})
	p.AllowedConnectionIDs = slices.DeleteFunc(orEmpty(slices.Clone(p.AllowedConnectionIDs)), func(other string) bool {
		return visible && slices.Contains(connections, other)
	})
	if visible {
		p.AllowedGroupIDs = append(p.AllowedGroupIDs, id)
	}
}

func (p *mcpPolicy) setConnectionVisible(id string, visible bool) {
	ids := slices.DeleteFunc(orEmpty(slices.Clone(p.AllowedConnectionIDs)), func(other string) bool { return other == id })
	if visible {
		ids = append(ids, id)
	}
	p.AllowedConnectionIDs = ids
}

// groupContents are the groups and connections below a group of the layout.
func groupContents(layout *connectionLayout, id string) (groups, connections []string) {
	var collect func(entries []layoutEntry)
	collect = func(entries []layoutEntry) {
		for _, entry := range entries {
			if entry.Type == connectionEntry {
				connections = append(connections, entry.ID)
				continue
			}
			groups = append(groups, entry.ID)
			collect(entry.Children)
		}
	}
	var find func(entries []layoutEntry)
	find = func(entries []layoutEntry) {
		for _, entry := range entries {
			if entry.Type != groupEntry {
				continue
			}
			if entry.ID == id {
				collect(entry.Children)
				return
			}
			find(entry.Children)
		}
	}
	find(layout.Order)
	return groups, connections
}

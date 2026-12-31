package main

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// redisGrouping is the groups a user sorts the keys of a connection into. They change what
// the list looks like and nothing about what is read (redisKeyGrouping.ts).
type redisGrouping struct {
	Version int         `json:"version"`
	Enabled bool        `json:"enabled"`
	Inside  string      `json:"inner_view"` // groupList or groupTree
	Rules   []groupRule `json:"rules"`
}

type groupRule struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Enabled  bool     `json:"enabled"`
	Includes []string `json:"includes"`
	Excludes []string `json:"excludes"`
}

const (
	groupList, groupTree = "list", "tree"

	groupRulesMost, groupPatternsMost, groupPatternBytes = 64, 64, 1024
)

var errGrouping = errors.New("Enter unique rule IDs, a name and at least one pattern per rule (maximum 64 rules, 64 patterns per list, 1024 bytes per pattern).")

func (l *redisLook) grouping() redisGrouping {
	if l.Grouping == nil {
		return redisGrouping{Version: 1, Inside: groupList, Rules: []groupRule{}}
	}
	return *l.Grouping
}

// checked is the groups as they are stored, or why they are not.
func (g redisGrouping) checked() (redisGrouping, error) {
	if len(g.Rules) > groupRulesMost {
		return g, errGrouping
	}
	rules, ids := []groupRule{}, map[string]bool{}
	for _, rule := range g.Rules {
		rule.Name = strings.TrimSpace(rule.Name)
		if rule.ID == "" || ids[rule.ID] || rule.Name == "" || len(rule.Includes)+len(rule.Excludes) == 0 {
			return g, errGrouping
		}
		ids[rule.ID] = true
		for _, patterns := range [][]string{rule.Includes, rule.Excludes} {
			if len(patterns) > groupPatternsMost || slices.ContainsFunc(patterns, func(p string) bool { return len(p) > groupPatternBytes }) {
				return g, errGrouping
			}
		}
		rules = append(rules, rule)
	}
	g.Rules = rules
	return g, nil
}

// keyGroups finds the group of a key: the first whose rule takes it.
type keyGroups struct {
	names []string
	rules []compiledRule
}

type compiledRule struct {
	id                 string
	includes, excludes []keyPattern
}

const unmatchedGroup = "Unmatched"

func compileGroups(rules []groupRule) *keyGroups {
	groups := &keyGroups{}
	compile := func(texts []string) (patterns []keyPattern) {
		for _, text := range texts {
			patterns = append(patterns, compileKeyPattern(text))
		}
		return patterns
	}
	for _, rule := range rules {
		if rule.Enabled {
			groups.names = append(groups.names, rule.Name)
			groups.rules = append(groups.rules, compiledRule{rule.ID, compile(rule.Includes), compile(rule.Excludes)})
		}
	}
	return groups
}

// of is the place of the group of a key, after the last one when no rule takes it.
func (g *keyGroups) of(name string) int {
	for i, rule := range g.rules {
		matches := func(p keyPattern) bool { return p.matches(name) }
		if (len(rule.includes) == 0 || slices.ContainsFunc(rule.includes, matches)) && !slices.ContainsFunc(rule.excludes, matches) {
			return i
		}
	}
	return len(g.rules)
}

// grouped reports whether the keys show in the groups of the user.
func (p *redisPage) grouped() bool { return p.look().grouping().Enabled }

// newTree is a tree without keys, for as many as there are.
func (l *keyList) newTree(count int) *keyTree {
	tree := newKeyTree(l.separator(count))
	if grouping := l.page.look().grouping(); grouping.Enabled {
		tree.group(compileGroups(grouping.Rules))
	}
	return tree
}

// followGrouping arranges the keys again when their groups changed, here or in another tab.
func (l *keyList) followGrouping() {
	text, _ := json.Marshal(l.page.look().Grouping)
	if string(text) == l.grouping {
		return
	}
	first := l.grouping == ""
	l.grouping = string(text)
	if !first || l.page.grouped() {
		l.arrange()
	}
}

func (p *redisPage) saveGrouping(grouping redisGrouping, done func()) {
	p.groups.saving, p.groups.failure = true, ""
	p.workspace.saveRedisLook(p.at.ConnectionID, map[string]any{"redis_key_grouping": grouping}, func(err error) {
		p.groups.saving = false
		if err != nil {
			p.groups.failure = err.Error()
			return
		}
		done()
	})
}

// declareGrouping is the part of the filter bar about the groups.
func (l *keyList) declareGrouping() {
	page, grouping := l.page, l.page.look().grouping()
	idle := !page.groups.saving
	button := pressedButton("Custom groups", grouping.Enabled)
	if !grouping.Enabled {
		button.Border(1, hairline)
	}
	if enabled(button, idle && !l.sweeping()).Clicked() {
		grouping.Enabled = !grouping.Enabled
		page.saveGrouping(grouping, func() {})
	}
	if grouping.Enabled {
		label, other := "List", groupTree
		if grouping.Inside == groupTree {
			label, other = "Tree", groupList
		}
		if enabled(pressedButton(label, false), idle).Clicked() {
			grouping.Inside = other
			page.saveGrouping(grouping, func() {})
		}
	}
}

// treeTooLarge reports whether the groups should show trees of more keys than a search
// makes one of.
func (l *keyList) treeTooLarge() bool {
	return l.page.grouped() && l.page.look().grouping().Inside == groupTree && l.hierarchySearch() && len(l.all) > treeKeysMost
}

func (l *keyList) declareTooLarge() {
	ui.Column().FillWidth().Basis(0).Grow(1).Pad(12).Gap(8).Children(func() {
		ui.Wrap(tr("This search exceeds the existing tree resource limit. Choose List to browse the loaded matches, or narrow the search to use Tree.")).FontSize(12).Color(mutedInk).FillWidth()
		if enabled(xsButton("Use List", nil), !l.page.groups.saving).Clicked() {
			grouping := l.page.look().grouping()
			grouping.Inside = groupList
			l.page.saveGrouping(grouping, func() {})
		}
	})
}

// declareGroup is the line of a group, or of a folder in one.
func (l *keyList) declareGroup(n *keyNode) {
	chevron := lucide.ChevronRight
	if l.expanded[n.id] {
		chevron = lucide.ChevronDown
	}
	ui.Icon(chevron).Size(12, 12).Shrink(0).Color(ink)
	ui.Text(n.label).FontSize(12).Color(ink).Ellipsis().EllipsisTooltip(true).Shrink(1).MinWidth(0)
	ui.Text(trf("(%d loaded)", n.count)).FontSize(12).Color(mutedInk).Shrink(0)
}

// groupingDialog edits the rules of the groups (RedisKeyGroupingDialog.vue).
type groupingDialog struct {
	open    bool
	draft   redisGrouping
	texts   []ruleTexts // of the rules, as they are typed
	saving  bool
	failure string
}

type ruleTexts struct{ includes, excludes string }

func (d *groupingDialog) begin(p *redisPage) {
	grouping := p.look().grouping()
	*d = groupingDialog{open: true, draft: grouping, saving: d.saving}
	d.draft.Rules = slices.Clone(grouping.Rules)
	for _, rule := range grouping.Rules {
		d.texts = append(d.texts, ruleTexts{strings.Join(rule.Includes, "\n"), strings.Join(rule.Excludes, "\n")})
	}
}

func (d *groupingDialog) add(name, pattern string) {
	d.draft.Rules = append(d.draft.Rules, groupRule{ID: uuid(nil), Name: name, Enabled: true})
	d.texts = append(d.texts, ruleTexts{includes: pattern})
}

func (d *groupingDialog) swap(i, j int) {
	rules, texts := d.draft.Rules, d.texts
	rules[i], rules[j] = rules[j], rules[i]
	texts[i], texts[j] = texts[j], texts[i]
}

func (d *groupingDialog) save(p *redisPage) {
	lines := func(text string) []string {
		return slices.DeleteFunc(strings.Split(text, "\n"), func(line string) bool { return line == "" })
	}
	for i := range d.draft.Rules {
		d.draft.Rules[i].Includes, d.draft.Rules[i].Excludes = lines(d.texts[i].includes), lines(d.texts[i].excludes)
	}
	grouping, err := d.draft.checked()
	if err != nil {
		d.failure = err.Error()
		return
	}
	// The bar can have changed these since the dialog opened.
	now := p.look().grouping()
	grouping.Enabled, grouping.Inside = now.Enabled, now.Inside
	p.saveGrouping(grouping, func() { d.open = false })
}

func (d *groupingDialog) declare(p *redisPage) {
	if !d.open {
		return
	}
	dismissed, closed := dialog{title: tr("Grouping rules"), width: 672}.declare(func() {
		ui.Column().FillWidth().Gap(16).PadBottom(8).Children(func() {
			ui.Wrap(tr("Connection-wide rules, first match wins. One case-sensitive Redis glob per line (*, ?, [a-z], backslash escape). Includes are OR; exclusions veto. Empty includes match all. Counts cover loaded keys only. Groups are not deletion boundaries.")).
				FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
			if len(d.draft.Rules) > 0 {
				ui.Scroll().FillWidth().MaxHeight(p.workspace.height * 0.5).Children(func() {
					ui.Column().FillWidth().Gap(12).PadRight(4).Children(func() {
						for i := range d.draft.Rules {
							d.declareRule(i)
						}
					})
				})
			}
			ui.Row().Gap(8).Children(func() {
				room := !d.saving && len(d.draft.Rules) < groupRulesMost
				if enabled(textButton("Add rule", outlineButton, nil), room).Clicked() {
					ui.After(func() { d.add("", "*") })
				}
				if enabled(textButton("Add Redisson example", outlineButton, nil), room).Clicked() {
					ui.After(func() { d.add("Redisson", "*:redisson_options") })
				}
			})
			if d.failure != "" {
				ui.Wrap(d.failure).FontSize(14).Color(danger).FillWidth()
			}
		})
	}, func() {
		ui.Spacer()
		if enabled(textButton("Cancel", outlineButton, nil), !d.saving).Clicked() {
			d.open = false
		}
		if enabled(textButton("Save", primaryButton, nil), !d.saving).Clicked() {
			ui.After(func() { d.save(p) })
		}
	})
	if (dismissed || closed) && !d.saving {
		d.open = false
	}
}

func (d *groupingDialog) declareRule(i int) {
	rule, texts := &d.draft.Rules[i], &d.texts[i]
	ui.Key(rule.ID)
	ui.Column().FillWidth().Shrink(0).Pad(12).Gap(8).Radius(4).Border(1, hairline).Children(func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
			if enabled(checkSquare(tr("Enable rule"), rule.Enabled, rule.Enabled), !d.saving).Clicked() {
				rule.Enabled = !rule.Enabled
				ui.Canvas().RequestFrame()
			}
			enabled(ui.TextField(&rule.Name, tr("Group name"), tr("Group name")).Basis(0).Grow(1).MinWidth(0), !d.saving)
			if enabled(namedButton("Move up", "↑", nil), !d.saving && i > 0).Clicked() {
				ui.After(func() { d.swap(i, i-1) })
			}
			if enabled(namedButton("Move down", "↓", nil), !d.saving && i+1 < len(d.draft.Rules)).Clicked() {
				ui.After(func() { d.swap(i, i+1) })
			}
			if enabled(xsButton("Remove", nil), !d.saving).Clicked() {
				ui.After(func() {
					d.draft.Rules, d.texts = slices.Delete(d.draft.Rules, i, i+1), slices.Delete(d.texts, i, i+1)
				})
			}
		})
		ui.Row().FillWidth().Gap(8).Children(func() {
			for _, field := range []struct {
				label string
				value *string
			}{{"Include patterns", &texts.includes}, {"Exclude patterns", &texts.excludes}} {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
					ui.Text(tr(field.label)).FontSize(12).Color(ink)
					enabled(ui.TextArea(field.value, tr(field.label), "").FillWidth().Height(56), !d.saving)
				})
			}
		})
	})
}

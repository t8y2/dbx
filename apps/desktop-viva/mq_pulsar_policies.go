package main

import (
	"encoding/json"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// The limits Pulsar has for a topic or a namespace (PoliciesPanel.vue, mqPolicyForms.ts).

// pulsarLimit is a number of a limit, under the name the server has for it.
type pulsarLimit struct {
	name, label string
	usual       int64 // where the server has none
	text        string
}

// pulsarRule is a form with what belongs together.
type pulsarRule struct {
	title  string
	method string // that sets it
	field  string // of the parameters
	limits []*pulsarLimit
	policy string // what happens when a backlog is too large; only that limit has one
	kind   string
}

// pulsarRules are the forms for what the server can do, with its settings in them.
func pulsarRules(can *mqAbilities, raw json.RawMessage) (rules []*pulsarRule) {
	found := readPulsarPolicies(raw)
	add := func(title, method, field string, values map[string]any, limits ...*pulsarLimit) *pulsarRule {
		for _, limit := range limits {
			n := limit.usual
			if stored, ok := pulsarNumber(values[limit.name]); ok {
				n = stored
			}
			limit.text = strconv.FormatInt(n, 10)
		}
		rule := &pulsarRule{title: title, method: method, field: field, limits: limits}
		rules = append(rules, rule)
		return rule
	}
	if can.RateLimits {
		add("Publish rate limit", "mq.setPublishRate", "rate", found.publish,
			&pulsarLimit{name: "publishThrottlingRateInMsg", label: "Messages / second"}, &pulsarLimit{name: "publishThrottlingRateInByte", label: "Bytes / second"})
		add("Dispatch rate limit", "mq.setDispatchRate", "rate", found.dispatch,
			&pulsarLimit{name: "dispatchThrottlingRateInMsg", label: "Messages / period"}, &pulsarLimit{name: "dispatchThrottlingRateInByte", label: "Bytes / period"}, &pulsarLimit{name: "ratePeriodInSecond", label: "Period (seconds)", usual: 1})
		add("Subscribe rate limit", "mq.setSubscribeRate", "rate", found.subscribe,
			&pulsarLimit{name: "subscribeThrottlingRatePerConsumer", label: "Messages per consumer / period"}, &pulsarLimit{name: "ratePeriodInSecond", label: "Period (seconds)", usual: 1})
	}
	if can.BacklogQuota {
		rule := add("Backlog quota", "mq.setBacklogQuota", "quota", found.backlog,
			&pulsarLimit{name: "limitSize", label: "Size limit (bytes)", usual: -1}, &pulsarLimit{name: "limitTime", label: "Time limit (seconds)", usual: -1})
		rule.policy, _ = found.backlog["policy"].(string)
		rule.kind, _ = found.backlog["quotaType"].(string)
		rule.policy, rule.kind = firstText(rule.policy, pulsarBacklogPolicies[0].value), firstText(rule.kind, "destination_storage")
	}
	if can.Retention {
		add("Message retention", "mq.setRetention", "retention", found.retention,
			&pulsarLimit{name: "retentionTimeInMinutes", label: "Retention time (minutes)", usual: -1}, &pulsarLimit{name: "retentionSizeInMb", label: "Retention size (MB)", usual: -1})
	}
	return rules
}

var pulsarBacklogPolicies = words{{"producer_request_hold", "Hold producer requests"}, {"producer_exception", "Reject with exception"}, {"consumer_backlog_eviction", "Evict consumer backlog"}}

func pulsarNumber(value any) (int64, bool) {
	switch value := value.(type) {
	case float64:
		return int64(value), true
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
		return n, err == nil
	}
	return 0, false
}

type pulsarPolicies struct{ publish, dispatch, subscribe, backlog, retention map[string]any }

// readPulsarPolicies finds the limits in what the server answers. Those of the topic come
// before those of its namespace, and some have had more than one name.
func readPulsarPolicies(raw json.RawMessage) (found pulsarPolicies) {
	var root map[string]any
	_ = json.Unmarshal(raw, &root) // what is missing has its usual value
	object := func(value any) map[string]any {
		fields, _ := value.(map[string]any)
		return fields
	}
	topic, namespace := object(root["topicPolicies"]), object(root["namespacePolicies"])
	if len(namespace) == 0 {
		namespace = root
	}
	first := func(own string, names ...string) map[string]any {
		if fields := object(topic[own]); len(fields) > 0 {
			return fields
		}
		if fields := object(root[own]); len(fields) > 0 {
			return fields
		}
		for _, name := range append([]string{own}, names...) {
			if fields := object(namespace[name]); len(fields) > 0 {
				return fields
			}
		}
		return nil
	}
	found.publish = pulsarOfCluster(first("publishRate", "publishMaxMessageRate"))
	found.dispatch = pulsarOfCluster(first("dispatchRate", "topicDispatchRate"))
	found.subscribe = pulsarOfCluster(first("subscribeRate", "clusterSubscribeRate"))
	found.retention = maps.Clone(first("retention", "retentionPolicies", "retention_policies"))
	if size, other := found.retention["retentionSizeInMB"]; other && found.retention["retentionSizeInMb"] == nil {
		found.retention["retentionSizeInMb"] = size
	}
	found.backlog = pulsarQuota(first("backlogQuota", "backlogQuotaMap", "backlog_quota_map"))
	return found
}

// pulsarOfCluster is a rate the server may have by the name of the cluster, as it does for
// namespaces. The web client does not look there and shows 0, which the next Save would
// then set. With more than one cluster it is unknown which one is meant.
func pulsarOfCluster(rate map[string]any) map[string]any {
	if len(rate) == 1 {
		for _, value := range rate {
			if inner, ok := value.(map[string]any); ok {
				return inner
			}
		}
	}
	return rate
}

// pulsarQuota is a limit for the backlog. The server has them by their kind, of which the
// first counts.
func pulsarQuota(quota map[string]any) map[string]any {
	limits := func(fields map[string]any) map[string]any {
		for _, name := range []string{"limit", "limitSize", "limitTime", "policy"} {
			if _, ok := fields[name]; ok {
				fields = maps.Clone(fields)
				if fields["limitSize"] == nil {
					fields["limitSize"] = fields["limit"]
				}
				return fields
			}
		}
		return nil
	}
	if fields := limits(quota); fields != nil {
		return fields
	}
	for _, kind := range slices.Sorted(maps.Keys(quota)) {
		inner, _ := quota[kind].(map[string]any)
		if fields := limits(inner); fields != nil {
			if fields["quotaType"] == nil {
				fields["quotaType"] = kind
			}
			return fields
		}
	}
	return nil
}

// values are what the form sets, and the facts about it for the question on production.
func (r *pulsarRule) values() (values map[string]any, facts []string, problem string) {
	values = map[string]any{}
	for _, limit := range r.limits {
		n, err := strconv.ParseInt(strings.TrimSpace(limit.text), 10, 64)
		switch {
		case limit.name == "ratePeriodInSecond" && (err != nil || n < 1):
			return nil, nil, tr(limit.label) + ": ≥ 1"
		case err != nil || n < -1:
			return nil, nil, tr(limit.label) + ": ≥ -1"
		case n > math.MaxInt32 && !strings.Contains(limit.name, "Byte") && limit.name != "limitSize":
			return nil, nil, tr(limit.label) + ": ≤ " + strconv.Itoa(math.MaxInt32)
		}
		values[limit.name] = n
		facts = append(facts, strings.ToLower(limit.label), strconv.FormatInt(n, 10))
	}
	if r.policy != "" {
		values["policy"], values["quotaType"] = r.policy, strings.TrimSpace(r.kind)
		facts = append(facts, "policy", r.policy, "type", strings.TrimSpace(r.kind))
	}
	return values, facts, ""
}

func (s *mqPolicies) saveRule(r *pulsarRule) {
	p := s.page
	s.saving.failure, s.notice = "", ""
	values, facts, problem := r.values()
	if problem != "" {
		s.saving.failure = problem
		return
	}
	scope := p.scope()
	p.workspace.guardMq(p.at, mqOperation(r.title, append([]string{"scope", p.scopeName()}, facts...)...), func() {
		p.write(&s.saving, r.method, map[string]any{"scope": scope, r.field: values}, func() {
			s.load()
			s.notice = trf("%s saved", tr(r.title))
		})
	})
}

func (s *mqPolicies) declareRules() {
	busy := s.saving.busy || s.request.busy
	for at := 0; at < len(s.rules); at += 3 {
		ui.Key("rules " + strconv.Itoa(at))
		ui.Row().FillWidth().Gap(12).Items(ui.Start).Children(func() {
			for i := at; i < at+3; i++ {
				ui.Key("rule " + strconv.Itoa(i))
				if i >= len(s.rules) {
					ui.Slot().Basis(0).Grow(1)
					continue
				}
				s.declareRule(s.rules[i], busy)
			}
		})
	}
}

func (s *mqPolicies) declareRule(r *pulsarRule, busy bool) {
	ui.Column().Basis(0).Grow(1).MinWidth(0).Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		ui.Text(tr(r.title)).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		for _, limit := range r.limits {
			mqField(tr(limit.label), func() { ui.TextField(&limit.text, tr(limit.label), "").FillWidth() })
		}
		if r.policy != "" {
			mqField(tr("Policy"), func() {
				policy, box := choose("Policy", r.policy, pulsarBacklogPolicies.options())
				box.FillWidth()
				r.policy = policy
			})
			mqField(tr("Type"), func() { ui.TextField(&r.kind, tr("Type"), "destination_storage").FillWidth() })
		}
		ui.Row().Children(func() {
			if enabled(textButton("Save", primaryButton, nil), !busy).Clicked() {
				ui.After(func() { s.saveRule(r) })
			}
		})
	})
}

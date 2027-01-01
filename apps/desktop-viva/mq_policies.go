package main

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// mqScope is what a policy or a permission is for, as the core reads it.
func (p *mqPage) scope() map[string]any {
	place := p.where()
	if !place.whole() || p.topic == nil && p.is(kafkaQueue) {
		return nil
	}
	scope := map[string]any{"level": "namespace", "tenant": place.Tenant, "namespace": place.Namespace}
	if p.topic != nil {
		scope["level"], scope["topic"], scope["persistent"] = "topic", p.topic.Short, p.topic.Persistent
	}
	return scope
}

// scopeName is the scope for the user. Kafka has nothing around a topic.
func (p *mqPage) scopeName() string {
	name := ""
	if place := p.where(); !p.look().flat() {
		name = place.Tenant + "/" + place.Namespace
		if p.topic != nil {
			name += "/"
		}
	}
	if p.topic != nil {
		name += p.topic.Short
	}
	return name
}

// kafkaRetention is how long and how much Kafka keeps of a topic.
type kafkaRetention struct {
	ms, bytes *int64 // nil for what the server did not tell
}

// readRetention takes it out of the settings of a topic.
func readRetention(policies json.RawMessage) (found kafkaRetention, refused string, readable bool) {
	var answer struct {
		Supported *bool                      `json:"configSupported"`
		Reason    string                     `json:"unsupportedReason"`
		Configs   map[string]json.RawMessage `json:"configs"`
	}
	_ = json.Unmarshal(policies, &answer) // what has none of it is shown as it is
	number := func(name string) *int64 {
		raw := answer.Configs[name]
		var entry struct {
			Value json.RawMessage `json:"value"`
		}
		if json.Unmarshal(raw, &entry) == nil && entry.Value != nil {
			raw = entry.Value
		}
		n, err := strconv.ParseInt(strings.Trim(string(raw), `"`), 10, 64)
		if err != nil {
			return nil
		}
		return &n
	}
	return kafkaRetention{number("retention.ms"), number("retention.bytes")}, answer.Reason, answer.Supported == nil || *answer.Supported
}

const (
	minuteMs = 60_000
	megabyte = 1 << 20
)

// inUnits is a limit in larger units for a field, which has only whole ones. A negative
// limit is none.
func inUnits(limit *int64, unit int64) string {
	switch {
	case limit == nil:
		return ""
	case *limit < 0:
		return "-1"
	}
	return strconv.FormatInt(*limit/unit, 10)
}

// retentionNote says what a field stands for, as the field cannot show it all.
func retentionNote(text string, stored *int64, unit int64, exact, small string) string {
	n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
	switch {
	case err != nil:
		return tr("Not set (inherits broker default)")
	case n == -1:
		return tr("Unlimited")
	case stored != nil && *stored > 0 && *stored%unit != 0 && n == *stored/unit:
		if n == 0 && small != "" {
			return trf(small, *stored)
		} else if n != 0 {
			return trf(exact, *stored)
		}
	}
	if n == 0 {
		return tr("0 = expire immediately (subject to the broker cleanup cycle)")
	}
	return ""
}

// mqPolicies shows and sets the limits of a topic or a namespace (PoliciesPanel.vue).
type mqPolicies struct {
	page     *mqPage
	request  mqRequest
	saving   mqRequest
	policies json.RawMessage
	stored   kafkaRetention
	refused  string
	readable bool
	minutes  string
	size     string
	notice   string
	text     sqlView
	rules    []*pulsarRule
}

func newMqPolicies(p *mqPage) *mqPolicies { return &mqPolicies{page: p} }

func (s *mqPolicies) load() {
	p := s.page
	scope := p.scope()
	if scope == nil {
		return
	}
	s.request.done = false
	mqRead(p, &s.request, "mq.policies", map[string]any{"scope": scope}, func(policies json.RawMessage) {
		s.policies = policies
		s.stored, s.refused, s.readable = readRetention(policies)
		if !p.is(kafkaQueue) {
			s.rules = pulsarRules(&p.can, policies)
		}
		s.minutes, s.size = inUnits(s.stored.ms, minuteMs), inUnits(s.stored.bytes, megabyte)
	})
}

// saveRetention sets what the user has changed. The rest may be more exact than the
// fields, or not be set at all.
func (s *mqPolicies) saveRetention() {
	p := s.page
	s.saving.failure, s.notice = "", ""
	fields, facts := map[string]any{}, []string{"topic", p.scopeName()}
	changed := false
	for _, limit := range []struct {
		label, field, flag, text, before string
	}{
		{"Retention time (minutes)", "retentionTimeInMinutes", "writeRetentionTime", s.minutes, inUnits(s.stored.ms, minuteMs)},
		{"Retention size (MB)", "retentionSizeInMb", "writeRetentionSize", s.size, inUnits(s.stored.bytes, megabyte)},
	} {
		text := strings.TrimSpace(limit.text)
		n := int64(-1)
		if text != "" {
			var err error
			if n, err = strconv.ParseInt(text, 10, 32); err != nil || n < -1 {
				s.saving.failure = tr(limit.label) + fmt.Sprintf(": -1–%d", math.MaxInt32)
				return
			}
		}
		fields[limit.field], fields[limit.flag] = n, text != limit.before
		if text != limit.before {
			changed = true
			facts = append(facts, strings.ToLower(limit.label), strconv.FormatInt(n, 10))
		}
	}
	if !changed {
		s.notice = tr("No changes; nothing was submitted")
		return
	}
	scope := p.scope()
	p.workspace.guardMq(p.at, mqOperation("Message retention", facts...), func() {
		p.write(&s.saving, "mq.setRetention", map[string]any{"scope": scope, "retention": fields}, func() {
			s.load()
			s.notice = trf("%s saved", tr("Message retention"))
		})
	})
}

func (s *mqPolicies) declare() {
	p := s.page
	mqBar("Policy management", func() {
		if name := p.scopeName(); p.scope() != nil {
			ui.Text(name).FontSize(13).Color(mutedInk).Ellipsis()
		}
		ui.Spacer()
		if p.scope() != nil {
			mqRefresh(&s.request, func() {
				s.notice = ""
				s.load()
			})
		}
	})
	if p.scope() == nil {
		if p.is(kafkaQueue) {
			mqNotice(tr("Select a topic first"))
		} else {
			mqNotice(tr("Select a namespace or topic"))
		}
		return
	}
	if failure := firstText(s.request.failure, s.saving.failure); failure != "" {
		mqFailure(failure)
	}
	if !s.request.done {
		if s.request.busy {
			mqNotice(tr("Loading..."))
		}
		return
	}
	if len(s.rules) > 0 { // these are too many for the height of the window
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(s.declareBody)
	} else {
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(s.declareBody)
	}
}

func (s *mqPolicies) declareBody() {
	p := s.page
	column := ui.Column().FillWidth().Pad(16).Gap(16)
	if len(s.rules) == 0 {
		column.Basis(0).Grow(1).MinHeight(0)
	}
	column.Children(func() {
		if s.notice != "" {
			mqSaid(s.notice)
		}
		if !s.readable {
			mqHint(s.refused)
		} else if len(s.rules) > 0 {
			s.declareRules()
		} else if p.can.Retention {
			s.declareRetention()
		}
		ui.Text(tr("Effective policies")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink).Shrink(0)
		text, _ := indented(string(s.policies))
		frame := ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip()
		if len(s.rules) > 0 {
			frame.Height(360)
		} else {
			frame.Basis(0).Grow(1).MinHeight(0)
		}
		frame.Children(func() {
			s.text.declare("Effective policies", text, dialectFor("")).Fill()
		})
	})
}

func mqSaid(text string) {
	ui.Row().FillWidth().Shrink(0).PadX(12).PadY(8).Radius(6).Background(green500.WithAlpha(0.1)).Children(func() {
		ui.Wrap(text).FontSize(13).Color(success).FillWidth()
	})
}

func (s *mqPolicies) declareRetention() {
	ui.Column().Width(380).Shrink(0).Pad(16).Gap(12).Radius(8).Border(1, hairline).Children(func() {
		ui.Text(tr("Message retention")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		limit := func(text *string, label, note string) {
			mqField(tr(label), func() {
				ui.TextField(text, tr(label), "").FillWidth()
				if note != "" {
					mqHint(note)
				}
			})
		}
		limit(&s.minutes, "Retention time (minutes)", retentionNote(s.minutes, s.stored.ms, minuteMs, "Actual value: %d ms (displayed as whole minutes)", ""))
		limit(&s.size, "Retention size (MB)", retentionNote(s.size, s.stored.bytes, megabyte, "Actual value: %d bytes (displayed as whole MB)", "<1 MB (actual %d bytes)"))
		ui.Row().Children(func() {
			if enabled(textButton("Save", primaryButton, nil), !s.saving.busy && !s.request.busy).Clicked() {
				ui.After(s.saveRetention)
			}
		})
	})
}

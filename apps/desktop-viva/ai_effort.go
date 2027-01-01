package main

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// aiEffort is how hard a model is told to think: AiEffortSelection.
type aiEffort struct {
	Kind  string          `json:"kind"`
	Value json.RawMessage `json:"value,omitempty"`
}

const (
	standardEffort = "providerDefault"
	noEffort       = "disabled"
)

func newEffort(kind string, value any) aiEffort {
	data, _ := json.Marshal(value)
	return aiEffort{kind, data}
}

func (e aiEffort) is(other aiEffort) bool {
	return e.Kind == other.Kind && string(e.Value) == string(other.Value)
}

// aiEffortChoice is the effort the user wants of a model.
type aiEffortChoice struct {
	aiChoice
	Effort aiEffort `json:"selection"`
}

// aiEffortRange is what a model can be told: AiEffortCapability.
type aiEffortRange struct {
	Kind        string           `json:"kind"`
	Options     []aiEffortOption `json:"options"`
	Special     []aiEffortOption `json:"specialValues"`
	Min         int              `json:"min"`
	Max         int              `json:"max"`
	Step        int              `json:"step"`
	Placeholder string           `json:"placeholder"`
}

type aiEffortOption struct {
	Label  string   `json:"label"`
	Effort aiEffort `json:"selection"`
}

// effort is what the user wants of a model, if they said so.
func (s *aiSettings) effort(model aiChoice) *aiEffort {
	for i := range s.Selection.Efforts {
		if choice := &s.Selection.Efforts[i]; choice.aiChoice == model {
			return &choice.Effort
		}
	}
	return nil
}

// label is the effort in words, as the model calls it when its range is known.
func (e *aiEffort) label(known *aiEffortRange) string {
	if e == nil || e.Kind == standardEffort {
		return tr("Provider default")
	}
	if known != nil {
		for _, option := range append(known.Options[:len(known.Options):len(known.Options)], known.Special...) {
			if option.Effort.is(*e) {
				return option.Label
			}
		}
	}
	var text string
	switch {
	case e.Kind == noEffort || string(e.Value) == "false":
		return trIn("ai.effortDisabled", "Disabled")
	case string(e.Value) == "true":
		return trIn("ai.effortEnabled", "Enabled")
	case json.Unmarshal(e.Value, &text) == nil:
		return text
	}
	return string(e.Value)
}

func (w *workspace) setEffort(model aiChoice, effort aiEffort) {
	selection := &w.ai.settings.Selection
	selection.Efforts = slices.DeleteFunc(slices.Clone(selection.Efforts), func(choice aiEffortChoice) bool { return choice.aiChoice == model })
	selection.Efforts = append(selection.Efforts, aiEffortChoice{model, effort})
	w.changeAI(aiSettingsPatch{Selection: map[string]any{"effortPreferences": selection.Efforts}})
}

// effortMenu is the part of the models' menu that is about the effort.
type effortMenu struct {
	open    bool
	of      aiChoice
	known   map[aiChoice]*aiEffortRange
	loading bool
	failure string
	text    string
	slider  ui.SliderState
}

func (m *effortMenu) load(w *workspace, model aiChoice) {
	m.of, m.loading, m.failure = model, true, ""
	w.background.run(func() func() {
		var found aiEffortRange
		err := w.core.call("ai.effort", map[string]string{"id": model.Config, "model": model.Model}, &found)
		return func() {
			if m.of != model {
				return
			}
			if m.loading = false; err != nil {
				m.failure = err.Error()
				return
			}
			if m.known == nil {
				m.known = map[aiChoice]*aiEffortRange{}
			}
			m.known[model] = &found
			m.fill(w)
		}
	})
}

// fill puts the chosen effort into the fields.
func (m *effortMenu) fill(w *workspace) {
	known, chosen := m.known[m.of], w.ai.settings.effort(m.of)
	m.text, m.slider.Value = "", float32(known.Min)
	if chosen != nil && (chosen.Kind == "text" || chosen.Kind == "integer") {
		m.text = chosen.label(nil)
		if n, err := strconv.Atoi(m.text); err == nil {
			m.slider.Value = float32(min(max(n, known.Min), known.Max))
		}
	}
}

func (m *effortMenu) declare(w *workspace, model aiChoice) {
	chosen := w.ai.settings.effort(model)
	known := m.known[model]
	row := ui.ButtonBase(tr("Effort")).FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	row.Children(func() {
		ui.Icon(lucide.ChevronLeft).Size(14, 14).Color(mutedInk)
		ui.Text(tr("Effort")).FontSize(12).Color(ink).Basis(0).Grow(1)
		ui.Text(chosen.label(known)).FontSize(12).Color(mutedInk).Ellipsis().MaxWidth(160)
	})
	if row.Clicked() {
		if m.open = !m.open; m.open && known == nil {
			m.load(w, model)
		} else if m.open {
			m.of = model
			m.fill(w)
		}
	}
	ui.Popover(row, &m.open, ui.PopoverSpec{Width: 288, Side: ui.PopoverLeft, Align: ui.End, Offset: 6, Padding: 8, Instant: true, Radius: 6}, func() {
		choice := func(label string, effort aiEffort) {
			on := chosen != nil && chosen.is(effort) || effort.Kind == standardEffort && (chosen == nil || chosen.Kind == standardEffort)
			if choiceRow(label, on, func() {}) {
				w.setEffort(model, effort)
			}
		}
		choice(tr("Provider default"), aiEffort{Kind: standardEffort})
		note := func(text string, color gfx.Color) {
			ui.Wrap(text).FontSize(12).LineHeight(16).Color(color).FillWidth().Pad(8)
		}
		switch {
		case m.loading:
			ui.Row().Pad(8).Gap(8).Items(ui.Center).Children(func() {
				ui.Spinner().Size(14, 14)
				ui.Text(tr("Loading effort levels...")).FontSize(12).Color(mutedInk)
			})
		case m.failure != "":
			ui.Row().FillWidth().PadX(8).Gap(8).Items(ui.Center).Children(func() {
				ui.Text(tr("Failed to load effort levels")).FontSize(12).Color(mutedInk).Ellipsis().Basis(0).Grow(1).Tooltip(m.failure)
				if messageButton(tr("Retry"), quietButton, nil).Clicked() {
					m.load(w, model)
				}
			})
		case known == nil:
		case known.Kind == "enum":
			for i, option := range known.Options {
				ui.KeyInt(i)
				choice(option.Label, option.Effort)
			}
		case known.Kind == "integer":
			for i, option := range known.Special {
				ui.KeyInt(i)
				choice(option.Label, option.Effort)
			}
			m.declareNumber(w, model, known)
		case known.Kind == "boolean":
			choice(trIn("ai.effortEnabled", "Enabled"), newEffort("boolean", true))
			choice(trIn("ai.effortDisabled", "Disabled"), newEffort("boolean", false))
		case known.Kind == "freeText":
			hint := known.Placeholder
			if hint == "" {
				hint = tr("Enter effort value")
			}
			ui.Row().FillWidth().Gap(4).PadTop(4).Items(ui.Center).Children(func() {
				field := ui.TextField(&m.text, tr("Effort"), hint, ui.MaxLength(64)).Basis(0).Grow(1).Height(26).FontSize(12)
				if field.Submitted() || messageButton(tr("Confirm"), primaryButton, nil).Clicked() {
					effort := aiEffort{Kind: standardEffort}
					if text := strings.TrimSpace(m.text); text != "" {
						effort = newEffort("text", text)
					}
					w.setEffort(model, effort)
				}
			})
		default:
			note(tr("This model does not support configurable effort"), mutedInk)
		}
	})
}

// declareNumber is an effort that is a number, on a slider and typed.
func (m *effortMenu) declareNumber(w *workspace, model aiChoice, known *aiEffortRange) {
	ui.Row().FillWidth().Gap(8).PadTop(4).Items(ui.Center).Children(func() {
		set := func(n int) {
			n = min(max(n, known.Min), known.Max)
			if known.Step > 1 {
				n = min(known.Min+(n-known.Min+known.Step/2)/known.Step*known.Step, known.Max)
			}
			m.text, m.slider.Value = strconv.Itoa(n), float32(n)
			w.setEffort(model, newEffort("integer", n))
		}
		if ui.Slider(&m.slider).SliderStyle(&settingSlider).Label(tr("Effort")).Basis(0).Grow(1).Range(float32(known.Min), float32(known.Max)).Step(float32(max(known.Step, 1))).Changed() {
			m.text = strconv.Itoa(int(m.slider.Value))
			if !m.slider.Dragging() {
				set(int(m.slider.Value))
			}
		}
		field := ui.TextField(&m.text, tr("Effort"), "").Width(72).Height(26).FontSize(12)
		submitted := field.Submitted()
		if messageButton(tr("Confirm"), primaryButton, nil).Clicked() || submitted {
			if n, err := strconv.Atoi(strings.TrimSpace(m.text)); err == nil {
				set(n)
			}
		}
	})
}

package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// pageModel is a page's use of the models of the user: one text at a time.
type pageModel struct {
	busy    bool
	id      string // that the page knows it by, when it hears of it piece by piece
	stop    context.CancelFunc
	allowed bool // without asking, until the page is closed
}

const noGeneration = "AI generation cancelled."

// askModel asks a model for a text, once the user agrees to what is sent and where.
func (p *pluginView) askModel(message pageMessage, params pageParams, answer pageAnswer) {
	model, load, w := &p.asks.model, p.loads, p.workspace
	streams := message.Method == "host.ai.generateTextStream"
	switch {
	case model.busy:
		answer(nil, errors.New("AI is already generating. Please wait."))
		return
	case streams && params.Request == "":
		answer(nil, errors.New("Invalid AI requestId."))
		return
	}
	ctx, stop := context.WithCancel(context.Background())
	*model = pageModel{busy: true, stop: stop, allowed: model.allowed}
	if streams {
		model.id = params.Request
	}
	done := func(text string, err error) {
		stop()
		if p.loads == load {
			*model = pageModel{allowed: model.allowed}
		}
		if err != nil {
			answer(nil, err)
		} else {
			answer(text, nil)
		}
	}
	tell := func(delta string, last bool) {
		if streams && p.loads == load && ctx.Err() == nil {
			p.tell(map[string]any{"type": "event", "method": "host.ai.generationChunk", "params": map[string]any{"requestId": params.Request, "delta": delta, "done": last}})
		}
	}
	var wanted map[string]any
	if json.Unmarshal(message.Params, &wanted) != nil || wanted == nil {
		done("", errors.New("Invalid AI prompt"))
		return
	}
	wanted["plugin"] = p.of.Plugin
	generate := func() {
		type piece struct {
			Delta string `json:"delta"`
			Text  string `json:"text"`
		}
		w.background.run(func() func() {
			var text string
			hear := func(pieces []piece) {
				for _, piece := range pieces {
					if text = piece.Text; piece.Delta != "" {
						w.background.post(func() { tell(piece.Delta, false) })
					}
				}
			}
			news := followTask(ctx, w.core.call, "plugins.generate", wanted, hear)
			hear(news.Updates)
			return func() {
				switch {
				case ctx.Err() != nil:
					done("", errors.New(noGeneration))
				case news.State == taskFailed:
					done("", errors.New(news.Error))
				default:
					tell("", true)
					done(text, nil)
				}
			}
		})
	}
	if model.allowed {
		generate()
		return
	}
	var configs []struct {
		ID   string `json:"configId"`
		Name string `json:"name"`
	}
	w.background.run(func() func() {
		err := w.core.call("plugins.request", map[string]any{"plugin": p.of.Plugin, "method": "host.ai.listProviders", "params": nil}, &configs)
		return func() {
			name := ""
			for _, config := range configs {
				if config.ID == params.Config {
					name = config.Name
				}
			}
			switch {
			case p.loads != load:
				stop()
				return
			case err != nil:
				done("", err)
				return
			case name == "":
				done("", errors.New("AI configuration or model is no longer available. Refresh the model list."))
				return
			}
			first, _, _ := strings.Cut(strings.TrimSpace(params.Prompt), "\n")
			if runes := []rune(first); len(runes) > 200 {
				first = string(runes[:200])
			}
			p.questions = append(p.questions, pageQuestion{
				title:    tr("Plugin AI generation"),
				text:     trf("%s will send a text to \"%s\" and receive the generated result.", p.plugin().Manifest.Name, name+" / "+params.Model),
				detail:   first + "\n\n" + trf("%s bytes in total", grouped(len(params.Prompt))),
				agree:    tr("Continue"),
				remember: tr("Do not ask again until this page is closed"),
				answer: func(agreed bool) {
					if !agreed || ctx.Err() != nil {
						done("", errors.New(noGeneration))
						return
					}
					model.allowed = p.remembers
					generate()
				},
			})
		}
	})
}

func (p *pluginView) cancelModel(id string, answer pageAnswer) {
	model := &p.asks.model
	running := id != "" && model.busy && model.id == id
	if running {
		model.stop()
	}
	answer(map[string]bool{"cancelled": running}, nil)
}

// aiTopic is what a chat is about that a page of a plugin has opened: AiPluginContext.
type aiTopic struct {
	PluginID   string          `json:"pluginId"`
	PluginName string          `json:"pluginName"`
	Title      string          `json:"title"`
	Captured   string          `json:"capturedAt"`
	Data       json.RawMessage `json:"data"`
	Mode       aiMode          `json:"mode,omitempty"`
}

// connection is the one the plugin names in its data.
func (t *aiTopic) connection() string {
	var data struct {
		ConnectionID string `json:"connectionId"`
	}
	_ = json.Unmarshal(t.Data, &data) // it need not name one
	return data.ConnectionID
}

type aiOpening struct {
	Topic  aiTopic `json:"context"`
	Prompt string  `json:"prompt"`
	Send   bool    `json:"send"`
	Mode   aiMode  `json:"mode"`
}

// openTopic begins a chat about what a plugin has handed over.
func (w *workspace) openTopic(opening aiOpening) {
	if !w.ai.loaded {
		w.ai.opening = &opening
		w.loadAI()
		return
	}
	c := w.ai.settings.Selection.newChat()
	c.topic, c.chosen, c.mode, c.action = &opening.Topic, true, askMode, generalAction
	if id := opening.Topic.connection(); w.connection(id) != nil {
		c.at = target{ConnectionID: id}
		if opening.Mode == agentMode {
			c.mode = agentMode
		}
	}
	c.picked = aiPick{c.mode, c.action}
	w.ai.chat, w.ai.panel.focus = c, true
	if w.dock.open != aiDock {
		w.openDock(aiDock)
	}
	if opening.Send && w.sendToAI(c, aiRequest{text: opening.Prompt, at: c.at}) {
		return
	}
	c.prompt.SetText(opening.Prompt)
}

// aiAdvice is a question that a page proposes.
type aiAdvice struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Prompt string `json:"prompt"`
}

// pageAdvice are those of a page, and the data they are about.
type pageAdvice struct {
	items   []aiAdvice
	context json.RawMessage
}

// advise reads what the page proposes: update, or what the manifest has when that is nil.
func (p *pluginView) advise(update json.RawMessage, answer pageAnswer) {
	if len(update) == 0 {
		update = json.RawMessage("null")
	}
	w, load := p.workspace, p.loads
	wanted := map[string]any{"plugin": p.of.Plugin, "contribution": p.of.Contribution, "context": p.of.Context, "update": update}
	w.background.run(func() func() {
		var advice struct {
			Items   []aiAdvice      `json:"items"`
			Context json.RawMessage `json:"context"`
		}
		err := w.core.call("plugins.advice", wanted, &advice)
		return func() {
			if err == nil && p.loads == load {
				p.advice = pageAdvice{advice.Items, advice.Context}
			}
			answer(nil, err)
		}
	})
}

// declareAdvice shows what the page on screen proposes to ask.
func (w *workspace) declareAdvice() {
	page, ok := w.page().(*pluginView)
	if !ok || len(page.advice.items) == 0 || page.plugin() == nil {
		return
	}
	ui.Flow().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(6).Justify(ui.Center).Children(func() {
		for _, item := range page.advice.items {
			ui.Key(item.ID)
			button := ui.ButtonBase(item.Label).Height(26).MaxWidth(w.dock.messageRoom()).PadX(10).Radius(13).Items(ui.Center).Border(1, hairline).
				Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(item.Prompt)
			button.Children(func() { ui.Text(item.Label).FontSize(11).Color(ink).Ellipsis().MinWidth(0) })
			if button.Clicked() {
				m := &page.plugin().Manifest
				ui.After(func() {
					w.openTopic(aiOpening{Topic: aiTopic{m.ID, m.Name, item.Label, timestamp(), page.advice.context, agentMode}, Prompt: item.Prompt, Send: true, Mode: agentMode})
				})
			}
		}
	})
}

// declareTopic says what a chat is about, in the place where others have their database.
func (w *workspace) declareTopic(topic *aiTopic, at target) {
	name := topic.PluginName
	if connection := w.connection(at.ConnectionID); connection != nil {
		name = connection.Name
	}
	ui.Row().FillWidth().PadX(4).Gap(4).Items(ui.Center).Children(func() {
		ui.Icon(lucide.Puzzle).Size(14, 14).Shrink(0).Color(violet500)
		ui.Text(name).FontSize(12).Color(mutedInk).Ellipsis().MinWidth(0)
		ui.Text(topic.Title).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk).Ellipsis().MinWidth(0)
	})
}

package main

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// storedChat is a chat in the store of the core: AiConversation. What this client has no
// use for is kept as it is.
type storedChat struct {
	ID             string          `json:"id"`
	Title          string          `json:"title"`
	ConnectionName string          `json:"connectionName"`
	ConnectionID   string          `json:"connectionId"`
	Database       string          `json:"database"`
	Schema         string          `json:"schema,omitempty"`
	Messages       []storedMessage `json:"messages"`
	Queued         string          `json:"queuedInput,omitempty"`
	Mode           aiMode          `json:"assistantMode,omitempty"`
	Action         string          `json:"assistantAction,omitempty"`
	Plugins        []string        `json:"pluginConnectionIds,omitempty"`
	Topic          *aiTopic        `json:"pluginContext,omitempty"`
	Created        string          `json:"createdAt"`
	Updated        string          `json:"updatedAt"`
}

type storedMessage struct {
	Role      string          `json:"role"`
	Content   string          `json:"content"`
	Reasoning string          `json:"reasoning,omitempty"`
	Kind      string          `json:"kind,omitempty"`
	Failed    bool            `json:"failed,omitempty"`
	At        *storedTarget   `json:"sourceBinding,omitempty"`
	Omitted   bool            `json:"selectionsOmitted,omitempty"`
	Mentions  []aiMention     `json:"mentions,omitempty"`
	Covered   json.RawMessage `json:"coveredMessages,omitempty"`
	Skills    json.RawMessage `json:"loadedSkillIds,omitempty"`
}

type storedTarget struct {
	ConnectionID string `json:"connectionId"`
	Database     string `json:"database"`
	Schema       string `json:"schema,omitempty"`
}

// chatEntry is a chat in the list.
type chatEntry struct {
	ID             string `json:"id"`
	Title          string `json:"title"`
	ConnectionID   string `json:"connectionId"`
	ConnectionName string `json:"connectionName"`
	Pinned         bool   `json:"pinned"`
	Updated        string `json:"updatedAt"`
}

// stored is the chat for the core. The text of excerpts is not kept, only that there was some.
func (c *aiChat) stored(connectionName string) storedChat {
	chat := storedChat{
		ID: c.id, Title: c.title(), ConnectionName: connectionName, ConnectionID: c.at.ConnectionID, Database: c.at.Database, Schema: c.at.Schema,
		Messages: []storedMessage{}, Mode: c.picked.mode, Action: c.picked.action, Plugins: c.plugins, Topic: c.topic, Created: c.created, Queued: c.queued,
	}
	for _, message := range c.messages {
		kept := message.kept
		kept.Role, kept.Content, kept.Reasoning, kept.Kind, kept.Failed = "assistant", message.text, message.reasoning, message.kind, message.failed
		kept.Mentions = message.mentions
		kept.Omitted = message.omitted || len(message.excerpts) > 0
		if message.user {
			kept.Role = "user"
		} else if message.at.ConnectionID != "" {
			kept.At = &storedTarget{message.at.ConnectionID, message.at.Database, message.at.Schema}
		}
		chat.Messages = append(chat.Messages, kept)
	}
	return chat
}

// restored is the chat as it was stored.
func (chat storedChat) restored(settings *aiSelection) *aiChat {
	c := settings.newChat()
	c.id, c.name, c.created, c.plugins, c.topic, c.queued = chat.ID, chat.Title, chat.Created, chat.Plugins, chat.Topic, chat.Queued
	c.move(target{ConnectionID: chat.ConnectionID, Database: chat.Database, Schema: chat.Schema})
	c.chosen = true
	c.picked = aiPick{chat.Mode, chat.Action}
	if chat.Mode == askMode || chat.Mode == agentMode {
		c.mode = chat.Mode
	}
	if slices.ContainsFunc(aiActions[c.mode], func(action aiAction) bool { return action.id == chat.Action }) {
		c.action = chat.Action
	}
	for _, kept := range chat.Messages {
		message := &aiMessage{
			user: kept.Role == "user", text: kept.Content, reasoning: kept.Reasoning, kind: kept.Kind, failed: kept.Failed,
			omitted: kept.Omitted, mentions: kept.Mentions, at: c.at, kept: kept,
		}
		if kept.At != nil {
			message.at = target{ConnectionID: kept.At.ConnectionID, Database: kept.At.Database, Schema: kept.At.Schema}
		}
		c.messages = append(c.messages, message)
	}
	return c
}

// keepChat stores a chat.
func (w *workspace) keepChat(c *aiChat) {
	connection := w.connection(c.at.ConnectionID)
	if connection == nil && c.topic == nil || len(c.messages) == 0 {
		return
	}
	if c.id == "" {
		c.id, c.created = randomID(), time.Now().UTC().Format("2006-01-02T15:04:05.000Z") // as JavaScript writes it
	}
	name := ""
	if connection != nil {
		name = connection.Name
	} else {
		name = c.topic.PluginName
	}
	chat := c.stored(name)
	w.background.run(func() func() {
		err := w.core.call("ai.saveChat", chat, new(any))
		return func() {
			if err != nil {
				w.report(err)
			} else if w.ai.past.open {
				w.ai.past.load(w)
			}
		}
	})
}

// openChat shows a chat of the list. One whose reply is on its way goes on as it is.
func (w *workspace) openChat(id string) {
	w.ai.past.open = false
	w.ai.panel.focus, w.ai.panel.toEnd = true, true
	if i := slices.IndexFunc(w.ai.running, func(c *aiChat) bool { return c.id == id }); i >= 0 {
		w.ai.chat = w.ai.running[i]
		return
	}
	before := w.chat()
	w.background.run(func() func() {
		var chat storedChat
		err := w.core.call("ai.chat", chatID{id}, &chat)
		return func() {
			if err != nil {
				w.report(err)
			} else if w.chat() == before {
				w.ai.chat = chat.restored(&w.ai.settings.Selection)
				w.ai.panel.toEnd = true
				w.weigh(w.ai.chat)
			}
		}
	})
}

type chatID struct {
	ID string `json:"id"`
}

// restoreChat opens the chat that was used last, when the settings want that.
func (w *workspace) restoreChat() {
	before := w.chat()
	w.background.run(func() func() {
		chats, err := w.core.chats("")
		return func() {
			if err != nil || len(chats) == 0 || w.chat() != before || len(before.messages) > 0 {
				return
			}
			w.openChat(slices.MaxFunc(chats, func(a, b chatEntry) int { return strings.Compare(a.Updated, b.Updated) }).ID)
		}
	})
}

func (core *coreSession) chats(query string) ([]chatEntry, error) {
	var chats []chatEntry
	err := core.call("ai.chats", struct {
		Query string `json:"query"`
	}{query}, &chats)
	return chats, err
}

// chatList is the list of earlier chats.
type chatList struct {
	open    bool
	search  ui.Field
	asked   string // the search the list is for, or is being read for
	loads   int
	chats   []chatEntry
	loaded  bool
	naming  string // the chat that gets another name
	name    string
	editing bool // the field for it has had the keyboard
}

func (l *chatList) load(w *workspace) {
	l.loads++
	l.asked = l.search.Text()
	query, load := l.asked, l.loads
	w.background.run(func() func() {
		chats, err := w.core.chats(query)
		return func() {
			if l.loads != load {
				return
			}
			w.report(err)
			l.chats, l.loaded = chats, true
		}
	})
}

// change does something to a chat in the store and reads the list again.
func (l *chatList) change(w *workspace, method string, params any, failed string) {
	w.background.run(func() func() {
		err := w.core.call(method, params, new(any))
		return func() {
			if err != nil && failed != "" {
				w.toaster.Show(tr(failed), err.Error(), ui.ToastError)
			} else {
				w.report(err)
			}
			l.load(w)
		}
	})
}

// declare shows the button and, under it, the list.
func (l *chatList) declare(w *workspace) {
	button := ui.ButtonBase(trIn("history.title", "History")).Size(24, 24).Shrink(0).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(trIn("history.title", "History"))
	button.Children(func() { ui.Icon(lucide.History).Size(16, 16).Color(ink) })
	if button.Clicked() {
		if l.open = !l.open; l.open {
			l.search.SetText("")
			l.naming = ""
			l.load(w)
		}
	}
	ui.Popover(button, &l.open, ui.PopoverSpec{Width: 320, Align: ui.End, Offset: 4, Padding: 4, Instant: true, Radius: 6}, func() {
		ui.TextField(&l.search, tr("Search conversations..."), tr("Search conversations...")).Icon(lucide.Search).FillWidth().Height(28).FontSize(12).AutoFocus()
		if l.search.Text() != l.asked {
			l.load(w)
		}
		if l.loaded && len(l.chats) == 0 {
			empty := "No conversations match your search"
			if l.asked == "" {
				empty = "No history yet"
			}
			ui.Text(tr(empty)).FontSize(12).Color(mutedInk).MarginTop(8).PadX(8).PadY(8)
			return
		}
		ui.Scroll().FillWidth().MaxHeight(300).MarginTop(4).Children(func() {
			pinned := len(l.chats) > 0 && l.chats[0].Pinned
			for i := range l.chats {
				chat := &l.chats[i]
				if pinned && (i == 0 || chat.Pinned != l.chats[i-1].Pinned) {
					label := "Pinned"
					if !chat.Pinned {
						label = "Recent"
					}
					ui.Text(trIn(map[bool]string{true: "history.pinnedGroup", false: "history.recentGroup"}[chat.Pinned], label)).FontSize(10).Weight(gfx.WeightMedium).Color(mutedInk).PadX(8).PadTop(6).PadBottom(2)
				}
				ui.Key(chat.ID)
				l.declareChat(w, chat)
			}
		})
	})
}

func (l *chatList) declareChat(w *workspace, chat *chatEntry) {
	if l.naming == chat.ID {
		field := ui.TextField(&l.name, tr("Rename conversation"), "").FillWidth().Height(28).FontSize(12).AutoFocus()
		focused := field.State().Focused
		l.editing = l.editing || focused
		switch {
		case field.Submitted() || l.editing && !focused:
			l.naming = ""
			if name := []rune(strings.TrimSpace(l.name)); len(name) > 0 && string(name) != chat.Title {
				chat.Title = string(name[:min(len(name), 50)])
				if c := w.chat(); c.id == chat.ID {
					c.name = chat.Title
				}
				for _, c := range w.ai.running {
					if c.id == chat.ID {
						c.name = chat.Title
					}
				}
				l.change(w, "ai.renameChat", struct {
					ID    string `json:"id"`
					Title string `json:"title"`
				}{chat.ID, chat.Title}, "Failed to rename conversation")
			}
		}
		return
	}
	running := slices.ContainsFunc(w.ai.running, func(c *aiChat) bool { return c.id == chat.ID })
	row := ui.ButtonBase(chat.Title).FillWidth().MinHeight(28).PadX(8).PadY(5).Gap(8).Radius(6).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
	if chat.ID == w.chat().id {
		row.Background(muted)
	}
	row.Children(func() {
		ui.Column().Basis(0).Grow(1).Children(func() {
			ui.Text(chat.Title).FontSize(12).Color(ink).Ellipsis()
			if chat.ConnectionName != "" {
				color := mutedInk
				if chat.ConnectionID != "" && w.connection(chat.ConnectionID) == nil {
					color = danger // it was deleted
				}
				ui.Text(chat.ConnectionName).FontSize(10).Color(color).Ellipsis()
			}
		})
		if running {
			ui.Spinner().Size(12, 12)
		}
		pin := "Pin conversation"
		if chat.Pinned {
			pin = "Unpin conversation"
		}
		if pinButton(tr(pin), chat.Pinned).Clicked() {
			l.change(w, "ai.pinChat", struct {
				ID     string `json:"id"`
				Pinned bool   `json:"pinned"`
			}{chat.ID, !chat.Pinned}, "Failed to update the pinned conversation")
		}
		if replyButton("Rename conversation", lucide.Pencil) {
			l.naming, l.name, l.editing = chat.ID, chat.Title, false
		}
		// The reply would store it again.
		if !running && replyButton("Delete conversation", lucide.X) {
			if chat.ID == w.chat().id {
				ui.After(w.newChat)
			}
			l.change(w, "ai.deleteChat", chatID{chat.ID}, "")
		}
	})
	if row.Clicked() {
		id := chat.ID
		ui.After(func() { w.openChat(id) })
	}
}

func pinButton(label string, pinned bool) ui.Box {
	button := ui.ButtonBase(label).Size(14, 14).Shrink(0).HitOutset(4, 4, 4, 4).Tooltip(label)
	color := mutedInk.WithAlpha(mutedInk.Alpha * 0.5)
	if pinned || button.State().Hovered {
		color = ink
	}
	return button.Children(func() { ui.Icon(lucide.Pin).Size(14, 14).Color(color) })
}

// chatDocument is a chat on its way into a file, or only a reply of it.
type chatDocument struct {
	ConnectionName string            `json:"connectionName"`
	Date           string            `json:"dateLabel"`
	Format         string            `json:"format"`
	Messages       []storedMessage   `json:"messages"`
	Labels         map[string]string `json:"labels"`
	Reply          *string           `json:"reply,omitempty"`
}

// exportChat asks for a file and writes the chat into it, or only reply.
func (w *workspace) exportChat(format string, reply *string) {
	c := w.chat()
	document := chatDocument{
		ConnectionName: w.connectionName(c.at.ConnectionID), Date: time.Now().Format(time.DateTime), Format: format, Messages: c.stored("").Messages, Reply: reply,
		Labels: map[string]string{
			"analysisLabel": tr("AI Analysis"), "userLabel": trIn("ai.conversationRoleUser", "User"), "assistantLabel": trIn("ai.conversationRoleAssistant", "AI"),
			"failedLabel": tr("This reply failed to generate"),
		},
	}
	w.background.run(func() func() {
		var made *struct {
			Content string `json:"content"`
			Name    string `json:"defaultFileName"`
		}
		err := w.core.call("ai.exportChat", document, &made)
		return func() {
			if err != nil || made == nil {
				w.report(err)
				if err == nil {
					w.toast("No messages to export yet")
				}
				return
			}
			extension, kind := "md", "Markdown"
			if format == "html" {
				extension, kind = "html", "HTML"
			}
			path, err := app.SaveFile(app.SaveFileOptions{SuggestedName: made.Name, DefaultExtension: extension, Filters: []app.FileFilter{{Name: kind, Pattern: "*." + extension}}})
			if err == nil {
				err = os.WriteFile(path, []byte(made.Content), 0o600)
			}
			if err != nil && !errors.Is(err, app.ErrCanceled) {
				w.toaster.Show(trf("Export failed: %s", err.Error()), "", ui.ToastError)
			}
		}
	})
}

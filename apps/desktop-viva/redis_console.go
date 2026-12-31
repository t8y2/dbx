package main

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// commandSafety is how the core says a command is to be handled.
type commandSafety string

const (
	safeCommand    commandSafety = "allowed"
	writeCommand   commandSafety = "write"
	confirmCommand commandSafety = "confirm"
	blockedCommand commandSafety = "blocked"
)

const (
	consoleEntriesMost = 500
	consoleOutputMost  = 1 << 20
	completionsMost    = 100
	completionPause    = 250 * time.Millisecond
)

var consolePrompt, consoleFailure, consoleOutput, consoleFill, consoleInk gfx.Color

var _ = themed(func(pick shades) {
	consolePrompt = pick(gfx.RGB(187, 77, 0), gfx.RGB(215, 186, 125))
	consoleFailure = pick(gfx.RGB(231, 0, 11), gfx.RGB(255, 107, 107))
	consoleOutput = pick(gfx.RGB(69, 85, 108), gfx.RGB(202, 213, 226))
	consoleInk = pick(gfx.RGB(29, 41, 61), gfx.RGB(226, 232, 240))
	consoleFill = pick(gfx.RGB(255, 255, 255), gfx.RGB(23, 27, 33))
})

// consoleEntry is a command that ran, and what came of it.
type consoleEntry struct {
	prompt, command string
	output          string
	failed          bool
	lines           []string // of MONITOR, which goes on
}

// redisConsole runs commands that the user types (the command line of RedisKeyBrowser.vue).
type redisConsole struct {
	page    *redisPage
	db      int // which SELECT changes
	entries []*consoleEntry
	running bool
	stop    context.CancelFunc // of MONITOR

	field ui.Field
	place int // in the commands before, counted from the end; 0 for a new one
	focus bool

	docs     *commandDocs
	learning bool // the server is asked for its commands
	known    []string
	wanted   string          // the start of the name that is typed
	asked    map[string]bool // the starts of names that keys were looked for by

	found    []commandHint
	at       completionPlace
	chosen   int
	open     bool
	typed    string
	dismiss  string // the text the list was closed for
	list     ui.ListState
	view     sqlView
	style    components.CodeEditorStyle
	inks     []gfx.Color // of the lines
	text     string
	changed  bool // the text has to be made again
	followed bool
}

func (c *redisConsole) prompt() string { return fmt.Sprintf("db%d>", c.db) }

func (c *redisConsole) guarded() bool { return prefs.BlockRedis }

// show opens the console and takes the keyboard.
func (c *redisConsole) show() {
	c.focus = true
	c.learn()
}

func (c *redisConsole) closed() {
	if c.stop != nil {
		c.stop()
	}
}

func (core *coreSession) runRedis(at redisPlace, command string, unguarded, record bool) (value any, err error) {
	var answer struct {
		Value json.RawMessage `json:"value"`
	}
	err = core.call("redis.run", struct {
		redisPlace
		Command string `json:"command"`
		Unsafe  bool   `json:"unsafeMode"`
		Record  bool   `json:"record"`
	}{at, command, unguarded, record}, &answer)
	if err != nil {
		return nil, err
	}
	return readDoc(string(answer.Value))
}

// learn asks the server which commands it has.
func (c *redisConsole) learn() {
	if c.docs != nil || c.learning {
		return
	}
	c.learning = true
	w, at := c.page.workspace, redisPlace{redisPlaceOf(c.page.at).ConnectionID, c.db}
	w.background.run(func() func() {
		all := map[string]*commandDoc{}
		if value, err := w.core.runRedis(at, "COMMAND DOCS", false, false); err == nil {
			readDocs(value, all)
		}
		if value, err := w.core.runRedis(at, "COMMAND", false, false); err == nil {
			readCatalog(value, all)
		}
		docs := newCommandDocs(all) // without any, nothing is guessed
		return func() { c.docs, c.learning, c.typed = docs, false, "\x00" }
	})
}

// keys are the names to complete with: those of the list, and some more of the server.
func (c *redisConsole) keys(prefix string) []string {
	l := c.page.keys
	here := c.db == redisPlaceOf(c.page.at).DB
	c.wanted = prefix
	names := c.known
	defer func() {
		// The server is only asked for more where what is known has little to offer.
		if len(keyCompletions(prefix, names)) < 10 && (!here || !l.entire && (l.more || len(l.all) == 0)) {
			c.lookFor(prefix)
		}
	}()
	if here {
		names = slices.Clone(names)
		seen := map[string]bool{}
		for _, name := range names {
			seen[name] = true
		}
		for _, key := range l.all {
			if name := key.Display; !seen[name] && !strings.Contains(name, `\`) {
				names = append(names, name)
			}
		}
		slices.Sort(names)
	}
	return names
}

// lookFor scans for names that start in a way, once for each.
func (c *redisConsole) lookFor(prefix string) {
	if c.asked[prefix] {
		return
	}
	if c.asked == nil {
		c.asked = map[string]bool{}
	}
	w, db := c.page.workspace, c.db
	w.background.run(func() func() {
		time.Sleep(completionPause) // the user may type on
		return func() {
			if c.wanted == prefix && c.db == db && !c.asked[prefix] {
				c.asked[prefix] = true
				c.scanFor(prefix)
			}
		}
	})
}

func (c *redisConsole) scanFor(prefix string) {
	w, db := c.page.workspace, c.db
	request := scanRequest{redisPlace: redisPlace{redisPlaceOf(c.page.at).ConnectionID, db}, Pattern: globText(prefix) + "*", Count: 1000, Calls: 5}
	w.background.run(func() func() {
		page, err := w.core.scanRedis(request)
		return func() {
			if err != nil || c.db != db {
				return // it is only a help
			}
			for _, key := range page.Keys {
				if !strings.Contains(key.Display, `\`) && !slices.Contains(c.known, key.Display) {
					c.known = append(c.known, key.Display)
				}
			}
			slices.Sort(c.known)
			c.typed = "\x00"
		}
	})
}

func (c *redisConsole) forgetKeys() { c.known, c.asked = nil, map[string]bool{} }

// follow completes what is typed.
func (c *redisConsole) follow() {
	text := c.field.Text()
	if text == c.typed || c.docs == nil {
		return
	}
	changed := c.typed != "\x00" && c.typed != text
	c.typed = text
	if text == "" || c.running || c.dismiss == text {
		c.open = false
		return
	}
	c.at, c.found = c.docs.complete(text, c.keys)
	c.found = c.found[:min(len(c.found), completionsMost)]
	if changed || c.chosen >= len(c.found) {
		c.chosen = 0
	}
	// What is there in full already needs no list.
	c.open = len(c.found) > 0 && !(len(c.found) == 1 && strings.EqualFold(c.found[0].insert, text[c.at.from:]))
}

// accept puts a commandHint in the text.
func (c *redisConsole) accept(i int) {
	found := c.found[i]
	text := c.field.Text()[:c.at.from] + found.insert
	if found.spaced && !found.example {
		text += " "
	}
	c.field.SetText(text)
	c.open, c.dismiss, c.focus = false, "", true
	if found.example || !found.spaced {
		c.dismiss = text // the example is to be filled in
	}
}

// settled reports whether the word under the cursor is the chosen commandHint already, so
// that Enter runs the command.
func (c *redisConsole) settled() bool {
	found := c.found[c.chosen]
	word := c.field.Text()[c.at.from:]
	return strings.EqualFold(word, found.insert) || strings.EqualFold(word, found.label)
}

func (c *redisConsole) commands() (commands []string) {
	for _, entry := range c.entries {
		if entry.command != "" {
			commands = append(commands, entry.command)
		}
	}
	return commands
}

// recall shows a command that ran before.
func (c *redisConsole) recall(step int) {
	commands := c.commands()
	c.place = min(max(c.place+step, 0), len(commands))
	text := ""
	if c.place > 0 {
		text = commands[len(commands)-c.place]
	}
	c.field.SetText(text)
	c.open, c.dismiss = false, text
}

func (c *redisConsole) key(event gfx.KeyEvent) gfx.EventResult {
	handled := gfx.EventResult{Handled: true, Repaint: true}
	if event.Release {
		return gfx.EventResult{}
	}
	switch event.Key {
	case gfx.KeyTab:
		if !c.open || event.Modifiers != 0 {
			return gfx.EventResult{}
		}
		c.accept(c.chosen)
	case gfx.KeyEscape:
		if !c.open {
			if c.stop == nil {
				return gfx.EventResult{}
			}
			c.stop()
			return handled
		}
		c.open, c.dismiss = false, c.field.Text()
	case gfx.KeyUp, gfx.KeyDown:
		step := 1
		if event.Key == gfx.KeyUp {
			step = -1
		}
		if c.open {
			c.chosen = min(max(c.chosen+step, 0), len(c.found)-1)
			c.list.ScrollTo(c.chosen, ui.ListCenter)
		} else if !c.running {
			c.recall(-step)
		}
	case gfx.KeyEnter:
		if c.open && !c.settled() {
			c.accept(c.chosen)
		} else {
			c.page.workspace.background.post(c.submit)
		}
	default:
		return gfx.EventResult{}
	}
	return handled
}

var clearsConsole = regexp.MustCompile(`(?i)^(?:clear|cls)\s*;?$`)
var monitors = regexp.MustCompile(`(?i)^monitor\s*;?$`)
var selects = regexp.MustCompile(`(?i)^select\s+(\d+)\s*;?$`)

func (c *redisConsole) submit() {
	command := strings.TrimSpace(c.field.Text())
	if c.running || command == "" {
		return
	}
	c.field.SetText("")
	c.open, c.place = false, 0
	if clearsConsole.MatchString(command) {
		c.clear()
		return
	}
	c.run(command)
}

func (c *redisConsole) clear() {
	if c.stop != nil {
		c.stop()
	}
	c.entries, c.changed = nil, true
}

func (c *redisConsole) say(entry *consoleEntry) *consoleEntry {
	if entry.prompt == "" {
		entry.prompt = c.prompt()
	}
	c.entries = append(c.entries, entry)
	c.entries = c.entries[max(len(c.entries)-consoleEntriesMost, 0):]
	c.changed = true
	return entry
}

// run asks the core how a command is to be handled, asks the user when that is due, and
// sends it.
func (c *redisConsole) run(command string) {
	w := c.page.workspace
	if monitors.MatchString(command) {
		c.monitor(command)
		return
	}
	c.running = true
	w.background.run(func() func() {
		var kind struct {
			Name   string        `json:"name"`
			Safety commandSafety `json:"safety"`
		}
		err := w.core.call("redis.classify", command, &kind)
		return func() {
			c.running = false
			if err != nil {
				c.say(&consoleEntry{command: command, output: err.Error(), failed: true})
				return
			}
			c.decide(command, kind.Name, kind.Safety)
		}
	})
}

func (c *redisConsole) decide(command, name string, safety commandSafety) {
	w := c.page.workspace
	connection := w.connection(c.page.at.ConnectionID)
	production := false
	if connection != nil {
		production, _ = connection.production(strconv.Itoa(c.db))
	}
	switch {
	case safety == blockedCommand && c.guarded():
		c.say(&consoleEntry{command: command, output: fmt.Sprintf("Command %s is blocked for safety. Disable the shield icon in the toolbar to allow.", name), failed: true})
	case safety != safeCommand && c.page.readOnly():
		c.send(command, safety) // the core tells why it does not
	case safety != safeCommand && production:
		w.redis.question.ask(redisQuestion{
			title: "Confirm production write", message: "This operation changes a production database and requires explicit confirmation.",
			commands: command, action: "Execute in production", proceed: func() { c.send(command, safety) },
		})
	case safety == confirmCommand && c.guarded():
		w.redis.question.ask(redisQuestion{message: redisCommandMessage, commands: command, action: "Execute", proceed: func() { c.send(command, safety) }})
	default:
		c.send(command, safety)
	}
}

func (c *redisConsole) send(command string, safety commandSafety) {
	if c.running {
		return
	}
	page, w := c.page, c.page.workspace
	entry := c.say(&consoleEntry{command: command})
	c.running = true
	at, unguarded := redisPlace{redisPlaceOf(page.at).ConnectionID, c.db}, !c.guarded()
	w.background.run(func() func() {
		value, err := w.core.runRedis(at, command, unguarded, true)
		output := ""
		if err == nil {
			output = consoleText(value, command)
			if len(output) > consoleOutputMost {
				output = strings.ToValidUTF8(output[:consoleOutputMost], "") + "\n… (the rest is not shown)"
			}
		}
		return func() {
			c.running, c.changed, c.focus = false, true, true
			if entry.output = output; err != nil {
				entry.output, entry.failed = err.Error(), true
				return
			}
			if match := selects.FindStringSubmatch(command); match != nil && value == "OK" {
				c.db, _ = strconv.Atoi(match[1])
				c.forgetKeys()
			}
			if safety != safeCommand {
				c.forgetKeys()
				page.commandRan()
			}
		}
	})
}

// commandRan reads what is shown again after a command that can have changed it.
func (p *redisPage) commandRan() {
	p.workspace.refreshRedisCounts(p.at.ConnectionID)
	if !p.keys.busy() {
		p.keys.load()
	}
	if v := &p.viewer; v.raw != "" && !v.changed() && !v.saving && !v.rows.member.open {
		v.load(v.rows.again)
	}
}

// monitor shows every command the server gets, until the user stops it.
func (c *redisConsole) monitor(command string) {
	w := c.page.workspace
	entry := c.say(&consoleEntry{command: command, output: "OK"})
	ctx, stop := context.WithCancel(context.Background())
	c.running, c.stop = true, stop
	at := redisPlaceOf(c.page.at)
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, "redis.monitor", at, func(batches [][]string) {
			w.background.post(func() {
				entry.lines = append(entry.lines, slices.Concat(batches...)...)
				entry.lines = entry.lines[max(len(entry.lines)-1000, 0):]
				c.changed = true
			})
		})
		return func() {
			stop()
			c.running, c.stop, c.changed, c.focus = false, nil, true, true
			entry.lines = append(entry.lines, news.ending()...)
		}
	})
}

// ending is what is left to show once a task is over.
func (n taskNews[P]) ending() []string {
	if n.State == taskFailed {
		return []string{"(error) " + n.Error}
	}
	return nil
}

// write makes the text of the console, with the color of each line.
func (c *redisConsole) write() {
	var out strings.Builder
	c.inks = c.inks[:0]
	put := func(text string, ink gfx.Color) {
		text = normalLines(text)
		out.WriteString(text + "\n")
		for range strings.Count(text, "\n") + 1 {
			c.inks = append(c.inks, ink)
		}
	}
	put("Welcome to the Redis command console", consoleInk)
	put("", consoleInk)
	for _, entry := range c.entries {
		put(entry.prompt+" "+entry.command, consolePrompt)
		if entry.output != "" {
			tint := consoleOutput
			if entry.failed {
				tint = consoleFailure
			}
			put(entry.output, tint)
		}
		if len(entry.lines) > 0 {
			put(strings.Join(entry.lines, "\n"), consoleOutput)
		}
		put("", consoleInk)
	}
	c.text, c.changed, c.followed = strings.TrimSuffix(out.String(), "\n"), false, false
}

// highlight gives a line its color; that of a command only its prompt.
func (c *redisConsole) highlight(_ string, i int, line string, runs []components.CodeEditorRun) []components.CodeEditorRun {
	if i >= len(c.inks) || line == "" {
		return runs
	}
	end := len(line)
	if c.inks[i] == consolePrompt {
		if at := strings.Index(line, "> "); at > 0 {
			end = at + 1
			runs = append(runs, components.CodeEditorRun{Start: 0, End: end, Color: c.inks[i]})
			return append(runs, components.CodeEditorRun{Start: end, End: len(line), Color: consoleInk})
		}
	}
	return append(runs, components.CodeEditorRun{Start: 0, End: end, Color: c.inks[i]})
}

// declareTools are the buttons at the end of the bar above the console.
func (c *redisConsole) declareTools() {
	const label = "Block dangerous Redis commands"
	guard := ui.ButtonBase(label).Size(24, 24).Shrink(0).Radius(6).Center().Focus(focusLook()).Tooltip(label)
	tint := mutedInk.WithAlpha(mutedInk.Alpha * 0.5)
	if c.guarded() {
		guard.Background(consolePrompt.WithAlpha(0.15))
		tint = consolePrompt
	} else {
		guard.Hover(ui.Look{}.Background(muted))
	}
	guard.Children(func() { ui.Icon(lucide.Shield).Size(14, 14).Color(tint) })
	if guard.Clicked() {
		c.focus = true
		on := !c.guarded()
		c.page.workspace.keepPreferences(func(p *preferences) { p.BlockRedis = on })
	}
	if toolIcon("Clear command history", lucide.Trash2, ink).Clicked() {
		ui.After(c.clear)
	}
}

func (c *redisConsole) declare() {
	c.learn()
	c.follow()
	if c.changed || c.text == "" {
		c.write()
	}
	ui.Column().Fill().Background(consoleFill).Children(func() {
		c.style = codeStyle
		c.style.ScrollPastEnd, c.style.GutterBorder, c.style.CurrentLine, c.style.Background, c.style.TextInset = false, ui.Color{}, ui.Color{}, consoleFill, 16
		ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).PadY(8).Children(func() {
			box := c.view.show("Redis console", c.text, components.CodeEditorSnapshot{FontSize: 13, TabWidth: 4, Wrap: true, Style: &c.style, HighlightLine: c.highlight, Gutter: &components.CodeEditorGutter{}, ScrollbarID: codeeditor.Shown})
			box.Fill()
			if !c.followed { // the newest output is at the end
				c.followed = true
				document, end := c.view.document, len(c.text)
				document.MoveTo(document.RuneIndex(end), false)
				c.view.view.Code.Reveal(end)
			}
		})
		c.declareInput()
	})
}

func (c *redisConsole) declareInput() {
	row := ui.Row().FillWidth().MinHeight(37).Shrink(0).PadX(16).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge)
	row.Children(func() {
		ui.Text(c.prompt()).FontSize(13).Mono().Color(consolePrompt).Shrink(0)
		box := ui.Row().Basis(0).Grow(1).MinWidth(0).Items(ui.Center)
		box.Children(func() {
			field := ui.TextFieldBase(&c.field, "Redis command", "Redis command, e.g. GET user:1").Basis(0).Grow(1).MinWidth(0).Height(20).FontSize(13).Mono().PlaceholderColor(mutedInk).OnKey(c.key)
			if c.running && c.stop == nil {
				field.Opacity(0.5)
			}
			if c.focus {
				c.focus = false
				field.RequestFocus()
			}
		})
		c.declareCompletions(box)
		switch {
		case c.stop != nil:
			if xsButton("Stop", &lucide.Square).Height(22).Clicked() {
				c.stop()
			}
		case c.running || c.learning:
			ui.Spinner().Size(14, 14)
		}
	})
}

func (c *redisConsole) declareCompletions(anchor ui.Box) {
	if !c.open || len(c.found) == 0 {
		return
	}
	open := true
	tall := func(found *commandHint) float32 {
		height := float32(28)
		if found.summary != "" {
			height += 16
		}
		if found.example {
			height += 16
		}
		return height
	}
	height := float32(0)
	for i := range c.found {
		if height += tall(&c.found[i]); height > 240 {
			break
		}
	}
	accepted := -1
	ui.Popover(anchor, &open, ui.PopoverSpec{Side: ui.PopoverTop, MatchAnchorWidth: true, Padding: 4, Offset: 12, Instant: true, KeepOpenOnAnchor: true}, func() {
		ui.List(&c.list, len(c.found), func(listed ui.ListRow) {
			found := c.found[listed.Index]
			element := listed.Element.FillWidth().PadX(12).Gap(12).Items(ui.Center).Radius(4).Height(tall(&found))
			if listed.Index == c.chosen {
				element.Background(accent)
			}
			element.Children(func() {
				ui.Column().Basis(0).Grow(1).MinWidth(0).Children(func() {
					ui.Text(found.label).FontSize(12).Mono().Color(ink).Ellipsis()
					if found.summary != "" {
						ui.Text(found.summary).FontSize(11).Color(mutedInk).Ellipsis()
					}
					if found.example {
						ui.Text(found.insert).FontSize(11).Mono().Color(mutedInk.WithAlpha(mutedInk.Alpha * 0.8)).Ellipsis()
					}
				})
				ui.Text(found.detail).FontSize(12).Color(mutedInk).Shrink(0)
			})
			if element.Clicked() {
				accepted = listed.Index
			}
		}).Label("Redis command completions").FillWidth().Height(min(height, 240))
	})
	switch {
	case accepted >= 0:
		c.accept(accepted)
	case !open:
		c.open, c.dismiss = false, c.field.Text()
	}
}

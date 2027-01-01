package main

import (
	"hash/maphash"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	textedit "github.com/vivaui/viva/text"
)

// Vim's modal editing on the document of the SQL editor, as far as the web client has it
// from codemirror-vim: the modes but that of blocks, motions, operators, text objects,
// registers, repeating, macros, marks, searches, Ex commands and ~/.dbx/vimrc.
//
// Keys are written as Vim writes them: "a", "<Esc>", "<C-r>".

type vimMode uint8

const (
	vimNormal vimMode = iota
	vimInsert
	vimReplace
	vimVisual
	vimVisualLine
)

// vimHost is what Vim asks of the editor around it.
type vimHost interface {
	clipboard() string
	setClipboard(text string)
	saveScript()
	// runAction does a :dbx action, and reports false for one that is not known.
	runAction(name string) bool
	// linesShown are the first and the last line in view.
	linesShown() (first, last int)
	// showLine scrolls a line to the middle, the top or the bottom: 'z', 't', 'b'.
	showLine(line int, where rune)
}

type vimRegister struct {
	text  string
	lines bool // it is of whole lines
}

// vimMemory is what Vim keeps for all editors.
type vimMemory struct {
	registers  map[rune]vimRegister
	macros     map[rune][]string
	maps       []vimMapping
	clipboard  bool // set clipboard=unnamedplus
	search     string
	backwards  bool // the last search was
	history    []string
	recording  rune // the register a macro is recorded into, or 0
	recorded   []string
	lastMacro  rune
	configured bool // ~/.dbx/vimrc was read
}

func newVimMemory() *vimMemory {
	return &vimMemory{registers: map[rune]vimRegister{}, macros: map[rune][]string{}}
}

// vimChange is a change that . does again.
type vimChange struct {
	command vimCommand
	// What was typed, for a change that inserted: offset of the edit from where the insert
	// began, the characters it took away and the text it put there.
	offset, removed int
	text            string
}

// vimStep is one change for u and Ctrl-R: the text before and after it, as hashes.
type vimStep struct{ before, after uint64 }

type vimInserting struct {
	start  int
	before []rune
	opened uint64 // the text before the command that began the insert
	count  int
	by     string // the command: "i", "o", "c" …
}

type vim struct {
	mode vimMode
	keys []string // of the command being typed

	anchor, head int // of the visual mode
	want         int // the column that j and k keep, or -1
	shown        textedit.Range

	line      *vimCommandLine // : / or ? being typed
	message   string
	findChar  rune
	findBy    string
	change    *vimChange
	repeating bool // . or a macro runs
	inserting *vimInserting
	marks     map[rune]int
	undone    []vimStep // what u takes back
	redone    []vimStep
	lastMode  vimMode // of the last visual selection, which gv brings back
	lastFrom  int
	lastTo    int

	highlight bool     // the places of the last search are marked
	depth     int      // of macros in macros
	typed     []string // keys that may be the start of a mapping

	doc  *textedit.Editor
	mem  *vimMemory
	host vimHost
	tab  int // the columns a Tab takes
}

var vimSeed = maphash.MakeSeed()

func (v *vim) hash() uint64  { return maphash.String(vimSeed, v.doc.String()) }
func (v *vim) text() vimText { return vimText(v.doc.String()) }
func (v *vim) cursor() int   { return v.doc.Caret() }
func (v *vim) visual() bool  { return v.mode == vimVisual || v.mode == vimVisualLine }
func (v *vim) inserts() bool { return v.mode == vimInsert || v.mode == vimReplace }

// setCursor puts the cursor of normal mode on a character.
func (v *vim) setCursor(at int) {
	at = v.text().clamp(at)
	v.doc.SetSelection(textedit.Range{Start: at, End: at})
	v.shown = v.doc.Selection()
}

// showVisual selects in the document what the visual mode has between its ends.
func (v *vim) showVisual() {
	t := v.text()
	v.anchor, v.head = max(0, min(v.anchor, len(t))), t.clamp(v.head)
	selection := textedit.Range{Start: v.anchor, End: min(v.head+1, len(t))}
	if v.head < v.anchor {
		selection = textedit.Range{Start: min(v.anchor+1, len(t)), End: v.head}
	}
	if v.mode == vimVisualLine {
		if v.head >= v.anchor {
			selection = textedit.Range{Start: t.lineStart(v.anchor), End: t.lineEnd(v.head)}
		} else {
			selection = textedit.Range{Start: t.lineEnd(v.anchor), End: t.lineStart(v.head)}
		}
	}
	v.doc.SetSelection(selection)
	v.shown = v.doc.Selection()
}

// adopt follows a selection that something else made: the mouse, a search or a button.
func (v *vim) adopt() {
	selection := v.doc.Selection()
	if selection == v.shown {
		return
	}
	v.shown, v.want = selection, -1
	if v.inserts() {
		return
	}
	v.keys, v.line = nil, nil
	switch {
	case selection.Start != selection.End:
		v.mode, v.anchor, v.head = vimVisual, selection.Start, selection.End-1
		if v.doc.Caret() == selection.Start { // it was selected backwards
			v.anchor, v.head = selection.End-1, selection.Start
		}
	case v.visual():
		v.mode = vimNormal
		v.setCursor(selection.End)
	default:
		v.setCursor(selection.End)
	}
}

// vimCommand is a command that is complete.
type vimCommand struct {
	count    int  // 0 when none was typed
	register rune // 0 for the unnamed one
	operator string
	motion   string // with an operator or alone; "line" for a doubled operator
	command  string // what is neither
	char     rune   // of f, r, m and their like
}

func (c vimCommand) times() int { return max(c.count, 1) }

type parseState uint8

const (
	commandPartial parseState = iota
	commandComplete
	commandUnknown
)

var vimOperators = map[string]bool{"d": true, "c": true, "y": true, ">": true, "<": true}

var vimMotions = map[string]bool{
	"h": true, "j": true, "k": true, "l": true, "w": true, "b": true, "e": true, "W": true, "B": true, "E": true,
	"0": true, "^": true, "$": true, "G": true, ";": true, ",": true, "%": true, "{": true, "}": true, "H": true, "M": true, "L": true,
	"+": true, "-": true, "_": true, "|": true, "n": true, "N": true, "*": true, "#": true,
	"<Space>": true, "<BS>": true, "<CR>": true, "<Left>": true, "<Right>": true, "<Up>": true, "<Down>": true, "<Home>": true, "<End>": true,
	"gg": true, "ge": true, "gE": true, "g_": true,
}

var vimCommands = map[string]bool{
	"i": true, "a": true, "I": true, "A": true, "o": true, "O": true, "x": true, "X": true, "s": true, "S": true,
	"R": true, "C": true, "D": true, "Y": true, "p": true, "P": true, "J": true, "u": true, "<C-r>": true, ".": true,
	"v": true, "V": true, "~": true, ":": true, "/": true, "?": true, "<C-d>": true, "<C-u>": true, "<C-f>": true, "<C-b>": true,
	"<Del>": true, "gv": true, "gJ": true, "zz": true, "zt": true, "zb": true,
}

var visualCommands = map[string]bool{
	"d": true, "c": true, "y": true, ">": true, "<": true, "x": true, "s": true, "u": true, "U": true, "~": true, "J": true,
	"p": true, "P": true, "D": true, "C": true, "X": true, "Y": true, "S": true, "R": true, "o": true, "O": true, "v": true, "V": true,
	":": true, "/": true, "?": true, "gu": true, "gU": true, "g~": true, "gJ": true, "<Del>": true,
}

// parseVim reads the keys of a command.
func parseVim(keys []string, visual bool) (vimCommand, parseState) {
	var c vimCommand
	i := 0
	count := func() {
		n := 0
		for i < len(keys) && len(keys[i]) == 1 && keys[i][0] >= '0' && keys[i][0] <= '9' && (n > 0 || keys[i] != "0") {
			n = min(n*10+int(keys[i][0]-'0'), 99999)
			i++
		}
		if n > 0 {
			c.count = max(c.count, 1) * n
		}
	}
	// key reads a key, with the g or z that begins it.
	key := func() (string, bool) {
		if i >= len(keys) {
			return "", false
		}
		k := keys[i]
		i++
		if k == "g" || k == "z" {
			if i >= len(keys) {
				return "", false
			}
			k += keys[i]
			i++
		}
		return k, true
	}
	char := func() bool {
		if i >= len(keys) {
			return false
		}
		switch k := keys[i]; {
		case k == "<CR>":
			c.char = '\n'
		case k == "<Tab>":
			c.char = '\t'
		case k == "<Space>":
			c.char = ' '
		case utf8.RuneCountInString(k) == 1:
			c.char, _ = utf8.DecodeRuneInString(k)
		}
		i++
		return true
	}
	// motion reads the motion that begins with k.
	motion := func(k string) parseState {
		c.motion = k
		switch k {
		case "f", "F", "t", "T", "'", "`":
			if !char() {
				return commandPartial
			}
			if c.char == 0 {
				return commandUnknown
			}
			return commandComplete
		}
		if vimMotions[k] {
			return commandComplete
		}
		return commandUnknown
	}
	object := func(around string) parseState {
		if !char() {
			return commandPartial
		}
		c.motion = around + string(c.char)
		if !strings.ContainsRune("wW\"'`()b[]{}B<>p", c.char) {
			return commandUnknown
		}
		return commandComplete
	}

	count()
	if i < len(keys) && keys[i] == `"` {
		i++
		if !char() {
			return c, commandPartial
		}
		c.register, c.char = c.char, 0
		count()
	}
	k, ok := key()
	if !ok {
		return c, commandPartial
	}
	switch {
	case visual && visualCommands[k]:
		c.command = k
		return c, commandComplete
	case visual && (k == "i" || k == "a"):
		return c, object(k)
	case !visual && (vimOperators[k] || k == "gu" || k == "gU" || k == "g~"):
		c.operator = k
		count()
		next, ok := key()
		switch {
		case !ok:
			return c, commandPartial
		case next == k || len(k) == 2 && next == k[1:]:
			c.motion = "line"
			return c, commandComplete
		case next == "i" || next == "a":
			return c, object(next)
		case next == "/" || next == "?":
			c.motion = next
			return c, commandComplete
		}
		return c, motion(next)
	}
	switch k {
	case "r", "m", "q", "@":
		c.command = k
		if !char() {
			return c, commandPartial
		}
		if c.char == 0 {
			return c, commandUnknown
		}
		return c, commandComplete
	}
	if !visual && vimCommands[k] {
		c.command = k
		return c, commandComplete
	}
	return c, motion(k)
}

// press takes a key of normal or visual mode, and of insert mode what leaves it. It reports
// false for a key of insert mode that the editor is to type.
func (v *vim) press(key string) bool {
	if v.mem.recording != 0 {
		v.mem.recorded = append(v.mem.recorded, key)
	}
	if v.line != nil {
		v.commandKey(key)
		return true
	}
	if v.inserts() {
		if key == "<Esc>" || key == "<C-[>" {
			v.leaveInsert()
			return true
		}
		return false
	}
	v.message = ""
	if key == "<Esc>" || key == "<C-[>" {
		if v.visual() {
			v.endVisual(v.head)
		}
		v.keys, v.highlight = nil, false
		return true
	}
	// q ends the recording that it began.
	if v.mem.recording != 0 && key == "q" && len(v.keys) == 0 && !v.visual() {
		recorded := v.mem.recorded[:len(v.mem.recorded)-1]
		v.mem.macros[v.mem.recording] = slices.Clone(recorded)
		v.mem.recording, v.mem.recorded = 0, nil
		return true
	}
	v.keys = append(v.keys, key)
	command, state := parseVim(v.keys, v.visual())
	switch state {
	case commandPartial:
		return true
	case commandUnknown:
		v.keys = nil
		return true
	}
	v.keys = nil
	v.run(command)
	return true
}

// endVisual goes back to normal mode with the cursor at a place.
func (v *vim) endVisual(at int) {
	v.lastMode, v.lastFrom, v.lastTo = v.mode, v.anchor, v.head
	v.mode = vimNormal
	v.setCursor(at)
}

// vimSpan is what a motion or a text object covers from the cursor.
type vimSpan struct {
	from, to  int
	lines     bool
	inclusive bool // the character at to is part of it
	target    int  // where the motion alone goes
}

// move is where a motion leads from at. count is 0 when none was typed.
func (v *vim) move(c vimCommand, at int, forOperator bool) (vimSpan, bool) {
	t := v.text()
	n, s := c.times(), vimSpan{from: at, target: at}
	vertical := func(by int) {
		if v.want < 0 {
			v.want = at - t.lineStart(at)
		}
		line := max(0, min(t.lineNumber(at)+by, t.lastLine()))
		start := t.lineAt(line)
		s.target, s.lines = min(start+v.want, max(t.lineEnd(start)-1, start)), true
		if forOperator && line == t.lineNumber(at) && by != 0 {
			s.target = -1 // there is no line to take with it
		}
	}
	repeat := func(step func(int) int) {
		for range n {
			s.target = step(s.target)
		}
	}
	switch c.motion {
	case "h", "<Left>":
		s.target = max(at-n, t.lineStart(at))
	case "<BS>":
		s.target = max(at-n, 0)
		if s.target > 0 && t[s.target] == '\n' && !t.emptyLine(s.target) {
			s.target--
		}
	case "l", "<Right>":
		s.target = min(at+n, t.lineEnd(at))
	case "<Space>":
		s.target = min(at+n, len(t))
	case "j", "<Down>":
		vertical(n)
	case "k", "<Up>":
		vertical(-n)
	case "+", "<CR>":
		vertical(n)
		if s.target >= 0 {
			s.target = t.firstOfLine(s.target)
		}
	case "-":
		vertical(-n)
		if s.target >= 0 {
			s.target = t.firstOfLine(s.target)
		}
	case "_":
		vertical(n - 1)
		s.target = t.firstOfLine(max(s.target, 0))
		if n == 1 {
			s.target, s.lines = t.firstOfLine(at), true
		}
	case "0", "<Home>":
		s.target = t.lineStart(at)
	case "^":
		s.target = t.firstOfLine(at)
	case "$", "<End>":
		end := t.lineAt(min(t.lineNumber(at)+n-1, t.lastLine()))
		s.target, s.inclusive = max(t.lineEnd(end)-1, t.lineStart(end)), true
		if t.lineEnd(end) == t.lineStart(end) {
			s.inclusive = false
		}
	case "g_":
		s.target, s.inclusive = t.lineEnd(at)-1, true
		for s.target > t.lineStart(at) && (t[s.target] == ' ' || t[s.target] == '\t') {
			s.target--
		}
		s.target = max(s.target, t.lineStart(at))
	case "|":
		s.target = min(t.lineStart(at)+n-1, t.lineEnd(at))
	case "w", "W":
		repeat(func(i int) int { return t.nextWord(i, c.motion == "W") })
	case "b", "B":
		repeat(func(i int) int { return t.previousWord(i, c.motion == "B") })
	case "e", "E":
		repeat(func(i int) int { return t.wordEnd(i, c.motion == "E") })
		s.inclusive = true
	case "ge", "gE":
		repeat(func(i int) int { return t.previousWordEnd(i, c.motion == "gE") })
		s.inclusive = true
	case "gg", "G":
		line := 0
		if c.motion == "G" {
			line = t.lastLine()
		}
		if c.count > 0 {
			line = min(c.count-1, t.lastLine())
		}
		s.target, s.lines = t.firstOfLine(t.lineAt(line)), true
	case "H", "M", "L":
		first, last := v.host.linesShown()
		line := first + n - 1
		switch c.motion {
		case "M":
			line = (first + last) / 2
		case "L":
			line = last - n + 1
		}
		s.target, s.lines = t.firstOfLine(t.lineAt(max(0, min(line, t.lastLine())))), true
	case "f", "F", "t", "T", ";", ",":
		command, char, again := c.motion, c.char, false
		if command == ";" || command == "," {
			command, char, again = v.findBy, v.findChar, true
			if c.motion == "," && command != "" {
				command = map[string]string{"f": "F", "F": "f", "t": "T", "T": "t"}[command]
			}
		} else {
			v.findBy, v.findChar = command, char
		}
		if command == "" {
			return s, false
		}
		if s.target = t.find(at, char, command, n, again); s.target < 0 {
			return s, false
		}
		s.inclusive = command == "f" || command == "t"
	case "%":
		if s.target = t.matching(at); s.target < 0 {
			return s, false
		}
		s.inclusive = true
	case "{", "}":
		repeat(func(i int) int { return t.paragraph(i, c.motion == "}") })
	case "'", "`":
		mark, ok := v.marks[c.char]
		if !ok {
			v.message = "Mark not set"
			return s, false
		}
		s.target = min(mark, len(t))
		if c.motion == "'" {
			s.target, s.lines = t.firstOfLine(s.target), true
		}
	case "n", "N", "*", "#":
		pattern, backwards := v.mem.search, v.mem.backwards
		if c.motion == "*" || c.motion == "#" {
			word := t.wordUnder(at)
			if word == "" {
				return s, false
			}
			pattern, backwards = `\<`+word+`\>`, c.motion == "#"
			v.mem.search, v.mem.backwards = pattern, backwards
		}
		if c.motion == "N" {
			backwards = !backwards
		}
		if pattern == "" {
			return s, false
		}
		found, ok := t.searchFrom(vimPattern(pattern), at, backwards, n)
		if !ok {
			v.message = "Pattern not found: " + pattern
			return s, false
		}
		s.target, v.highlight = found, true
	default:
		return s, false
	}
	if s.target < 0 {
		return s, false
	}
	if c.motion != "j" && c.motion != "k" && c.motion != "<Up>" && c.motion != "<Down>" {
		v.want = -1
		if c.motion == "$" || c.motion == "<End>" {
			v.want = 1 << 30 // it stays at the ends of the lines
		}
	}
	s.to = s.target
	return s, true
}

// operatorSpan is the range [from, to) that an operator acts on.
func (v *vim) operatorSpan(c vimCommand) (from, to int, lines, ok bool) {
	t, at := v.text(), v.cursor()
	switch {
	case c.motion == "line":
		last := t.lineAt(min(t.lineNumber(at)+c.times()-1, t.lastLine()))
		return t.lineStart(at), t.lineEnd(last), true, true
	case len(c.motion) > 1 && (c.motion[0] == 'i' || c.motion[0] == 'a'):
		of, _ := utf8.DecodeRuneInString(c.motion[1:])
		return t.object(at, c.motion[0] == 'a', of, c.times())
	}
	// cw changes to the end of the word, not the space after it.
	if c.operator == "c" && (c.motion == "w" || c.motion == "W") && at < len(t) && vimClass(t[at], false) != 0 {
		end := at
		for n := range c.times() {
			if n == 0 && (end+1 >= len(t) || vimClass(t[end+1], c.motion == "W") != vimClass(t[end], c.motion == "W")) {
				continue // it is on the last character of the word
			}
			end = t.wordEnd(end, c.motion == "W")
		}
		return at, min(end+1, len(t)), false, true
	}
	s, found := v.move(c, at, true)
	if !found {
		return 0, 0, false, false
	}
	from, to = min(at, s.to), max(at, s.to)
	switch {
	case s.lines:
		return t.lineStart(from), t.lineEnd(to), true, true
	case s.inclusive:
		return from, min(to+1, len(t)), false, true
	}
	// A word motion does not take the line break after the last word.
	if (c.motion == "w" || c.motion == "W") && to > from {
		last := to
		for last > from && vimClass(t[last-1], false) == 0 {
			last--
		}
		if i := slices.Index(t[last:to], '\n'); i >= 0 {
			to = last + i
			if to == from && t.emptyLine(from) {
				to++ // dw takes an empty line away
			}
		}
	}
	// A motion that stops at the start of a line stays out of that line.
	if to > from && to <= len(t) && to == t.lineStart(to) && (c.motion == "}" || c.motion == "{") {
		if from <= t.firstOfLine(from) {
			return t.lineStart(from), max(to-1, from), true, true
		}
		to--
	}
	return from, to, false, true
}

// store keeps text in a register, and in the ones that go with it.
func (v *vim) store(register rune, text string, lines, yanked bool) {
	if register == '_' {
		return
	}
	if lines && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	entry := vimRegister{text, lines}
	switch {
	case register >= 'A' && register <= 'Z':
		register = unicode.ToLower(register)
		was := v.mem.registers[register]
		entry = vimRegister{was.text + text, was.lines || lines}
		v.mem.registers[register] = entry
	case register == '+' || register == '*':
		v.host.setClipboard(text)
	case register != 0:
		v.mem.registers[register] = entry
	case yanked:
		v.mem.registers['0'] = entry
	case !lines && !strings.Contains(text, "\n"):
		v.mem.registers['-'] = entry
	}
	v.mem.registers['"'] = entry
	if v.mem.clipboard && register == 0 {
		v.host.setClipboard(text)
	}
}

// read is what a register holds.
func (v *vim) read(register rune) vimRegister {
	if register == '+' || register == '*' || register == 0 && v.mem.clipboard {
		text := v.host.clipboard()
		if was := v.mem.registers['"']; was.text == text {
			return was
		}
		return vimRegister{text, strings.HasSuffix(text, "\n")}
	}
	if register == 0 {
		register = '"'
	}
	return v.mem.registers[unicode.ToLower(register)]
}

// step makes what f does one change that u takes back.
func (v *vim) step(f func()) {
	v.doc.BreakUndoGroup()
	before := v.hash()
	f()
	if v.inserting != nil {
		v.inserting.opened = before // the change goes on while it is typed
		return
	}
	v.stepped(before)
}

func (v *vim) stepped(before uint64) {
	v.doc.BreakUndoGroup()
	if after := v.hash(); after != before {
		v.undone, v.redone = append(v.undone, vimStep{before, after}), v.redone[:0]
		if len(v.undone) > 200 {
			v.undone = slices.Delete(v.undone, 0, len(v.undone)-200)
		}
	}
}

// undo takes back one change of Vim, which the document may keep in several steps. After
// another edit it takes back one step.
func (v *vim) undo(redo bool) {
	from, to := &v.undone, &v.redone
	act, can := v.doc.Undo, v.doc.CanUndo
	if redo {
		from, to, act, can = &v.redone, &v.undone, v.doc.Redo, v.doc.CanRedo
	}
	was, now := v.text(), v.hash()
	if n := len(*from); n > 0 {
		step := (*from)[n-1]
		here, there := step.after, step.before
		if redo {
			here, there = step.before, step.after
		}
		if now == here {
			*from, *to = (*from)[:n-1], append(*to, step)
			for can() && v.hash() != there {
				act()
			}
			v.setCursor(changedAt(was, v.text()))
			return
		}
	}
	if !act() {
		v.message = "Already at oldest change"
		if redo {
			v.message = "Already at newest change"
		}
		return
	}
	v.setCursor(changedAt(was, v.text()))
}

// changedAt is where Vim puts the cursor after an undo: on the first character that it
// changed, and at the start of the line when lines came or went.
func changedAt(before, after vimText) int {
	i := 0
	for i < len(before) && i < len(after) && before[i] == after[i] {
		i++
	}
	if before.lastLine() != after.lastLine() {
		return after.firstOfLine(i)
	}
	return i
}

func (v *vim) replaceRange(from, to int, text string) {
	v.doc.ReplaceRange(textedit.Range{Start: from, End: to}, text)
}

// linesWith changes each line between from and to.
func (v *vim) linesWith(from, to int, change func(line string) string) {
	t := v.text()
	from, to = t.lineStart(from), t.lineEnd(to)
	lines := strings.Split(string(t[from:to]), "\n")
	for i, line := range lines {
		lines[i] = change(line)
	}
	if text := strings.Join(lines, "\n"); text != string(t[from:to]) {
		v.replaceRange(from, to, text)
	}
}

func (v *vim) shift(from, to int, right bool, times int) {
	unit := strings.Repeat(" ", v.tab)
	v.linesWith(from, to, func(line string) string {
		for range times {
			switch {
			case right && strings.TrimSpace(line) != "":
				line = unit + line
			case !right && strings.HasPrefix(line, "\t"):
				line = line[1:]
			case !right:
				line = line[min(len(line)-len(strings.TrimLeft(line, " ")), v.tab):]
			}
		}
		return line
	})
}

func swapCase(r rune) rune {
	if unicode.IsUpper(r) {
		return unicode.ToLower(r)
	}
	return unicode.ToUpper(r)
}

// operate applies an operator to [from, to).
func (v *vim) operate(operator string, from, to int, lines bool, register rune, times int) {
	t := v.text()
	taken := string(t[from:to])
	switch operator {
	case "y":
		v.store(register, taken, lines, true)
		// The cursor stays, or goes up to where the text begins.
		at := v.cursor()
		switch {
		case !lines:
			at = from
		case from < t.lineStart(at):
			at = min(from+at-t.lineStart(at), t.lineEnd(from))
		}
		v.setCursor(at)
	case "d":
		v.store(register, taken, lines, false)
		if !lines {
			v.replaceRange(from, to, "")
			v.setCursor(from)
			return
		}
		switch {
		case to < len(t):
			to++
		case from > 0:
			from--
		}
		v.replaceRange(from, to, "")
		after := v.text()
		v.setCursor(after.firstOfLine(min(from, len(after))))
	case "c":
		v.store(register, taken, lines, false)
		if lines {
			from = t.firstOfLine(from) // the indent stays
		}
		v.replaceRange(from, to, "")
		v.doc.SetSelection(textedit.Range{Start: from, End: from})
		v.startInsert("c", 1)
	case ">", "<":
		if !lines && to > from {
			to-- // the line after a range that ends at its start stays
		}
		v.shift(from, to, operator == ">", times)
		v.setCursor(v.text().firstOfLine(from))
	case "gu", "gU", "g~":
		change := map[string]func(rune) rune{"gu": unicode.ToLower, "gU": unicode.ToUpper, "g~": swapCase}[operator]
		if text := strings.Map(change, taken); text != taken {
			v.replaceRange(from, to, text)
		}
		v.setCursor(from)
	}
}

// startInsert enters insert mode at the cursor.
func (v *vim) startInsert(by string, count int) {
	v.mode, v.keys = vimInsert, nil
	v.shown = v.doc.Selection()
	if v.inserting == nil {
		v.inserting = &vimInserting{start: v.cursor(), before: []rune(v.doc.String()), opened: v.hash(), count: count, by: by}
	}
}

// insertedEdit is what was typed since the insert began: a replacement near its start.
func (in *vimInserting) insertedEdit(after []rune) (offset, removed int, text string) {
	prefix := 0
	for prefix < len(in.before) && prefix < len(after) && in.before[prefix] == after[prefix] {
		prefix++
	}
	prefix = min(prefix, in.start) // "aa" typed before "a" began where the insert did
	suffix := 0
	for suffix < len(in.before)-prefix && suffix < len(after)-prefix && in.before[len(in.before)-1-suffix] == after[len(after)-1-suffix] {
		suffix++
	}
	return prefix - in.start, len(in.before) - prefix - suffix, string(after[prefix : len(after)-suffix])
}

func (v *vim) leaveInsert() {
	v.mode = vimNormal
	v.doc.SetOverwrite(false)
	in := v.inserting
	v.inserting = nil
	if in == nil {
		v.setCursor(v.cursor() - 1)
		return
	}
	offset, removed, text := in.insertedEdit([]rune(v.doc.String()))
	// 3iab types it three times, 3o opens three lines.
	if in.count > 1 && text != "" {
		again := text
		if in.by == "o" || in.by == "O" {
			t := v.text()
			at := t.lineStart(v.cursor())
			again = "\n" + string(t[at:t.firstOfLine(v.cursor())]) + strings.TrimLeft(text, " \t")
		}
		v.doc.Paste(strings.Repeat(again, min(in.count-1, 1000)))
	}
	if v.change != nil && !v.repeating {
		v.change.offset, v.change.removed, v.change.text = offset, removed, text
	}
	t, at := v.text(), v.cursor()
	if at > t.lineStart(at) {
		at--
	}
	v.setCursor(at)
	v.stepped(in.opened)
}

// typeKey does what a key of insert mode does, for a macro or a mapping.
func (v *vim) typeKey(key string) {
	t, at := v.text(), v.cursor()
	switch key {
	case "<CR>":
		v.doc.NewLine()
	case "<BS>":
		v.doc.Backspace()
	case "<Del>":
		if at < len(t) {
			v.replaceRange(at, at+1, "")
		}
	case "<Tab>":
		v.doc.Tab()
	case "<Left>", "<Right>", "<Home>", "<End>":
		switch key {
		case "<Left>":
			at = max(at-1, t.lineStart(at))
		case "<Right>":
			at = min(at+1, t.lineEnd(at))
		case "<Home>":
			at = t.lineStart(at)
		default:
			at = t.lineEnd(at)
		}
		v.doc.SetSelection(textedit.Range{Start: at, End: at})
	default:
		if key == "<Space>" {
			key = " "
		}
		if utf8.RuneCountInString(key) == 1 {
			v.doc.Type(key)
		}
	}
	v.shown = v.doc.Selection()
}

// play types keys as they were typed once.
func (v *vim) play(keys []string) {
	if v.depth >= 20 {
		return
	}
	v.depth++
	was := v.repeating
	v.repeating = true
	recording := v.mem.recording
	v.mem.recording = 0 // what a macro plays is not recorded over again
	for _, key := range keys {
		if !v.press(key) {
			v.typeKey(key)
		}
	}
	v.mem.recording, v.repeating = recording, was
	v.depth--
}

// repeat is the . command.
func (v *vim) repeat(count int) {
	change := v.change
	if change == nil {
		return
	}
	command := change.command
	if count > 0 {
		command.count = count
	}
	if command.motion == "/" || command.motion == "?" {
		command.motion = "n" // to the next place of what was searched for
	}
	v.repeating = true
	defer func() { v.repeating = false }()
	v.run(command)
	if !v.inserts() {
		return
	}
	at := v.cursor()
	from := max(0, min(at+change.offset, v.doc.RuneCount()))
	v.replaceRange(from, min(from+change.removed, v.doc.RuneCount()), change.text)
	end := from + utf8.RuneCountInString(change.text)
	v.doc.SetSelection(textedit.Range{Start: end, End: end})
	v.leaveInsert()
}

// changes reports a command that . repeats.
func (c vimCommand) changes() bool {
	switch c.operator {
	case "d", "c", ">", "<", "gu", "gU", "g~":
		return true
	}
	switch c.command {
	case "i", "a", "I", "A", "o", "O", "x", "X", "s", "S", "R", "C", "D", "p", "P", "J", "gJ", "~", "r", "<Del>":
		return true
	}
	return false
}

func (v *vim) run(c vimCommand) {
	if !v.repeating && c.changes() && !v.visual() {
		v.change = &vimChange{command: c}
	}
	switch {
	case v.visual() && c.command != "":
		v.runVisual(c)
	case v.visual() && c.motion != "" && (c.motion[0] == 'i' || c.motion[0] == 'a') && len(c.motion) > 1:
		t := v.text()
		of, _ := utf8.DecodeRuneInString(c.motion[1:])
		if from, to, lines, ok := t.object(v.head, c.motion[0] == 'a', of, c.times()); ok && to > from {
			v.anchor, v.head = from, to-1
			if lines {
				v.mode = vimVisualLine
			}
			v.showVisual()
		}
	case c.operator != "":
		if c.motion == "/" || c.motion == "?" {
			v.line = &vimCommandLine{prompt: c.motion, operator: &c}
			return
		}
		v.step(func() {
			if from, to, lines, ok := v.operatorSpan(c); ok {
				v.operate(c.operator, from, to, lines, c.register, 1)
			}
		})
	case c.motion != "":
		from := v.cursor()
		if v.visual() {
			from = v.head
		}
		s, ok := v.move(c, from, false)
		switch {
		case !ok:
		case v.visual():
			v.head = s.target
			v.showVisual()
		default:
			v.setCursor(s.target)
		}
	default:
		v.runCommand(c)
	}
}

func (v *vim) runCommand(c vimCommand) {
	t, at, n := v.text(), v.cursor(), c.times()
	at = min(at, len(t))
	insertAt := func(by string, place int) {
		v.doc.BreakUndoGroup()
		v.doc.SetSelection(textedit.Range{Start: place, End: place})
		v.startInsert(by, n)
	}
	cut := func(from, to int) {
		if to > from {
			v.operate("d", from, to, false, c.register, 1)
		}
	}
	switch c.command {
	case "i":
		insertAt("i", at)
	case "a":
		insertAt("a", min(at+1, t.lineEnd(at)))
	case "I":
		insertAt("I", t.firstOfLine(at))
	case "A":
		insertAt("A", t.lineEnd(at))
	case "o", "O":
		v.step(func() {
			indent := string(t[t.lineStart(at):t.firstOfLine(at)])
			place := t.lineEnd(at)
			text := "\n" + indent
			if c.command == "O" {
				place, text = t.lineStart(at), indent+"\n"
			}
			v.replaceRange(place, place, text)
			end := place + utf8.RuneCountInString(text)
			if c.command == "O" {
				end--
			}
			v.doc.SetSelection(textedit.Range{Start: end, End: end})
			v.startInsert(c.command, n)
		})
	case "R":
		insertAt("R", at)
		v.mode = vimReplace
		v.doc.SetOverwrite(true)
	case "x", "<Del>":
		v.step(func() { cut(at, min(at+n, t.lineEnd(at))) })
	case "X":
		v.step(func() { cut(max(at-n, t.lineStart(at)), at) })
	case "s":
		v.step(func() {
			to := min(at+n, t.lineEnd(at))
			v.store(c.register, string(t[at:to]), false, false)
			v.replaceRange(at, to, "")
			v.doc.SetSelection(textedit.Range{Start: at, End: at})
			v.startInsert("s", 1)
		})
	case "S":
		v.step(func() {
			c.operator, c.motion = "c", "line"
			if from, to, lines, ok := v.operatorSpan(c); ok {
				v.operate("c", from, to, lines, c.register, 1)
			}
		})
	case "C", "D":
		v.step(func() {
			end := t.lineEnd(t.lineAt(min(t.lineNumber(at)+n-1, t.lastLine())))
			v.operate(strings.ToLower(c.command), at, end, false, c.register, 1)
		})
	case "Y":
		c.operator, c.motion = "y", "line"
		if from, to, lines, ok := v.operatorSpan(c); ok {
			v.operate("y", from, to, lines, c.register, 1)
		}
	case "p", "P":
		v.step(func() { v.put(c.register, c.command == "p", n) })
	case "J", "gJ":
		v.step(func() { v.join(at, max(n, 2)-1, c.command == "J") })
	case "r":
		if at+n <= t.lineEnd(at) {
			v.step(func() {
				v.replaceRange(at, at+n, strings.Repeat(string(c.char), n))
				v.setCursor(at + n - 1)
			})
		}
	case "~":
		v.step(func() {
			if to := min(at+n, t.lineEnd(at)); to > at {
				v.replaceRange(at, to, strings.Map(swapCase, string(t[at:to])))
				v.setCursor(to)
			}
		})
	case "u", "<C-r>":
		for range n {
			v.undo(c.command == "<C-r>")
		}
	case ".":
		v.repeat(c.count)
	case "v", "V":
		v.mode, v.anchor, v.head = vimVisual, at, at
		if c.command == "V" {
			v.mode = vimVisualLine
		}
		v.showVisual()
	case "gv":
		if v.lastMode == vimVisual || v.lastMode == vimVisualLine {
			v.mode, v.anchor, v.head = v.lastMode, v.lastFrom, v.lastTo
			v.showVisual()
		}
	case "m":
		if v.marks == nil {
			v.marks = map[rune]int{}
		}
		v.marks[c.char] = at
	case "q":
		if c.char >= 'a' && c.char <= 'z' || c.char >= '0' && c.char <= '9' {
			v.mem.recording, v.mem.recorded = c.char, nil
		}
	case "@":
		register := c.char
		if register == '@' {
			register = v.mem.lastMacro
		}
		keys := v.mem.macros[register]
		v.mem.lastMacro = register
		for range min(n, 1000) {
			v.play(keys)
		}
	case ":":
		line := &vimCommandLine{prompt: ":"}
		if c.count > 0 {
			line.text = ".,.+" + strconv.Itoa(c.count-1)
		}
		v.line = line
	case "/", "?":
		v.line = &vimCommandLine{prompt: c.command}
	case "<C-d>", "<C-u>", "<C-f>", "<C-b>":
		first, last := v.host.linesShown()
		by := max((last-first+1)/2, 1)
		if c.command == "<C-f>" || c.command == "<C-b>" {
			by = max(last-first-1, 1)
		}
		if c.command == "<C-u>" || c.command == "<C-b>" {
			by = -by
		}
		line := max(0, min(t.lineNumber(at)+by*n, t.lastLine()))
		v.setCursor(t.firstOfLine(t.lineAt(line)))
		if last-first < t.lastLine() { // a script that is all in view stays where it is
			v.host.showLine(max(0, min(first+by*n, t.lastLine())), 't')
		}
	case "zz", "zt", "zb":
		v.host.showLine(t.lineNumber(at), rune(c.command[1]))
	}
}

// put is p and P.
func (v *vim) put(register rune, after bool, count int) {
	entry := v.read(register)
	if entry.text == "" {
		return
	}
	t, at := v.text(), v.cursor()
	text := strings.Repeat(entry.text, min(count, 1000))
	if entry.lines {
		if !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		place := t.lineStart(at)
		if after {
			place = t.lineEnd(at) + 1
			if place > len(t) {
				place, text = len(t), "\n"+strings.TrimSuffix(text, "\n")
			}
		}
		v.replaceRange(place, place, text)
		next := v.text()
		if strings.HasPrefix(text, "\n") {
			place++
		}
		v.setCursor(next.firstOfLine(place))
		return
	}
	place := at
	if after && at < t.lineEnd(at) {
		place++
	}
	v.replaceRange(place, place, text)
	if strings.Contains(text, "\n") {
		v.setCursor(place)
	} else {
		v.setCursor(place + utf8.RuneCountInString(text) - 1)
	}
}

// join is J: it joins lines with the one of at, with a space between them.
func (v *vim) join(at, lines int, spaced bool) {
	for range lines {
		t := v.text()
		end := t.lineEnd(at)
		if end == len(t) {
			return
		}
		next, glue := end+1, ""
		if spaced {
			for next < len(t) && (t[next] == ' ' || t[next] == '\t') {
				next++
			}
			if end > t.lineStart(at) && t[end-1] != ' ' && next < len(t) && t[next] != ')' && t[next] != '\n' {
				glue = " "
			}
		}
		v.replaceRange(end, next, glue)
		v.setCursor(end)
	}
}

// visualSpan is the range [from, to) of the visual selection.
func (v *vim) visualSpan() (from, to int, lines bool) {
	t := v.text()
	from, to = min(v.anchor, v.head), max(v.anchor, v.head)
	if v.mode == vimVisualLine {
		return t.lineStart(from), t.lineEnd(to), true
	}
	return from, min(to+1, len(t)), false
}

func (v *vim) runVisual(c vimCommand) {
	from, to, lines := v.visualSpan()
	t := v.text()
	done := func(operator string, lines bool) {
		if lines {
			from, to = t.lineStart(from), t.lineEnd(max(from, to-1))
			if v.mode == vimVisualLine {
				_, to, _ = v.visualSpan()
			}
		}
		v.lastMode, v.lastFrom, v.lastTo = v.mode, v.anchor, v.head
		v.mode = vimNormal
		v.doc.SetSelection(textedit.Range{Start: from, End: from})
		v.step(func() { v.operate(operator, from, to, lines, c.register, c.times()) })
	}
	mark := func(r rune, at int) {
		if v.marks == nil {
			v.marks = map[rune]int{}
		}
		v.marks[r] = at
	}
	switch c.command {
	case "o", "O":
		v.anchor, v.head = v.head, v.anchor
		v.showVisual()
	case "v", "V":
		mode := vimVisual
		if c.command == "V" {
			mode = vimVisualLine
		}
		if v.mode == mode {
			v.endVisual(v.head)
		} else {
			v.mode = mode
			v.showVisual()
		}
	case "d", "x", "<Del>":
		done("d", lines)
	case "D", "X":
		done("d", true)
	case "c", "s":
		done("c", lines)
	case "C", "S", "R":
		done("c", true)
	case "y":
		done("y", lines)
		v.setCursor(from)
	case "Y":
		done("y", true)
		v.setCursor(from)
	case ">", "<":
		done(c.command, true)
	case "u", "gu":
		done("gu", false)
	case "U", "gU":
		done("gU", false)
	case "~", "g~":
		done("g~", false)
	case "J", "gJ":
		count := max(t.lineNumber(max(from, to-1))-t.lineNumber(from), 1)
		v.endVisual(from)
		v.step(func() { v.join(from, count, c.command == "J") })
	case "p", "P":
		entry := v.read(c.register)
		v.lastMode, v.lastFrom, v.lastTo = v.mode, v.anchor, v.head
		v.mode = vimNormal
		v.step(func() {
			v.store(0, string(t[from:to]), lines, false)
			text := entry.text
			if lines {
				text = strings.TrimSuffix(text, "\n")
			}
			v.replaceRange(from, to, text)
			v.setCursor(from + max(utf8.RuneCountInString(text)-1, 0))
		})
	case "r":
		v.endVisual(from)
		v.step(func() {
			text := strings.Map(func(r rune) rune {
				if r == '\n' {
					return r
				}
				return c.char
			}, string(t[from:to]))
			v.replaceRange(from, to, text)
			v.setCursor(from)
		})
	case ":":
		first, last := t.lineNumber(from), t.lineNumber(max(from, to-1))
		mark('<', t.lineAt(first))
		mark('>', t.lineAt(last))
		v.endVisual(from)
		v.line = &vimCommandLine{prompt: ":", text: "'<,'>"}
	default:
		v.runCommand(c) // q, m, @, / and ?
	}
}

// reselect selects again what was selected in the visual mode that a command left.
func (v *vim) reselect() {
	if v.lastMode != vimVisual && v.lastMode != vimVisualLine {
		return
	}
	mode := v.mode
	v.mode, v.anchor, v.head = v.lastMode, v.lastFrom, v.lastTo
	v.showVisual()
	v.mode = mode
}

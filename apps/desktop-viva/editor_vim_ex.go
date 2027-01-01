package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	textedit "github.com/vivaui/viva/text"
)

// The line that : / and ? are typed into, the Ex commands, the mappings and ~/.dbx/vimrc.

type vimCommandLine struct {
	prompt   string
	text     string
	operator *vimCommand // that the search is the motion of
	back     int         // how far up the history
}

// commandKey types into the line.
func (v *vim) commandKey(key string) {
	line := v.line
	switch key {
	case "<Esc>", "<C-[>":
		v.line = nil
	case "<CR>":
		v.line = nil
		if line.text != "" {
			v.mem.history = append(v.mem.history, line.prompt+line.text)
		}
		if line.prompt == ":" {
			v.ex(line.text)
		} else {
			v.search(line)
		}
	case "<BS>":
		if line.text == "" {
			v.line = nil
			return
		}
		_, size := utf8.DecodeLastRuneInString(line.text)
		line.text = line.text[:len(line.text)-size]
	case "<Up>", "<Down>":
		// The lines that were typed with the same prompt.
		var typed []string
		for _, entry := range v.mem.history {
			if strings.HasPrefix(entry, line.prompt) {
				typed = append(typed, entry[len(line.prompt):])
			}
		}
		if key == "<Up>" {
			line.back = min(line.back+1, len(typed))
		} else {
			line.back = max(line.back-1, 0)
		}
		line.text = ""
		if line.back > 0 {
			line.text = typed[len(typed)-line.back]
		}
	case "<Space>":
		line.text += " "
	case "<Tab>":
		line.text += "\t"
	default:
		if utf8.RuneCountInString(key) == 1 {
			line.text += key
		}
	}
}

// search goes to what / or ? asks for, or applies the operator that waits for it.
func (v *vim) search(line *vimCommandLine) {
	if line.text != "" {
		v.mem.search = line.text
	}
	v.mem.backwards = line.prompt == "?"
	if v.mem.search == "" {
		return
	}
	at := v.cursor()
	if v.visual() {
		at = v.head
	}
	found, ok := v.text().searchFrom(vimPattern(v.mem.search), at, v.mem.backwards, 1)
	if !ok {
		v.message = "Pattern not found: " + v.mem.search
		return
	}
	v.highlight = true
	switch {
	case line.operator != nil:
		c := *line.operator
		v.step(func() { v.operate(c.operator, min(at, found), max(at, found), false, c.register, 1) })
	case v.visual():
		v.head = found
		v.showVisual()
	default:
		v.setCursor(found)
	}
}

var exRange = regexp.MustCompile(`^\s*(%|(?:\.|\$|'.|\d+)(?:[+-]\d+)?(?:\s*,\s*(?:\.|\$|'.|\d+)(?:[+-]\d+)?)?)?\s*(.*)$`)

// exLine is the line, counted from zero, that an address of a range names.
func (v *vim) exLine(address string) (int, bool) {
	t := v.text()
	address = strings.TrimSpace(address)
	offset := 0
	if i := strings.LastIndexAny(address, "+-"); i > 0 {
		offset, _ = strconv.Atoi(address[i:])
		address = address[:i]
	}
	line := 0
	switch {
	case address == ".":
		line = t.lineNumber(v.cursor())
	case address == "$":
		line = t.lastLine()
	case strings.HasPrefix(address, "'"):
		mark, _ := utf8.DecodeRuneInString(address[1:])
		at, ok := v.marks[mark]
		if !ok {
			return 0, false
		}
		line = t.lineNumber(at)
	default:
		n, err := strconv.Atoi(address)
		if err != nil {
			return 0, false
		}
		line = n - 1
	}
	return max(0, min(line+offset, t.lastLine())), true
}

// ex runs a command of the : line.
func (v *vim) ex(input string) {
	parts := exRange.FindStringSubmatch(input)
	span, command := parts[1], strings.TrimSpace(parts[2])
	first, last, ranged := 0, 0, span != ""
	switch {
	case span == "%":
		last = v.text().lastLine()
	case ranged:
		from, to, both := strings.Cut(span, ",")
		var ok bool
		if first, ok = v.exLine(from); !ok {
			v.message = "Mark not set"
			return
		}
		last = first
		if both {
			if last, ok = v.exLine(to); !ok {
				v.message = "Mark not set"
				return
			}
		}
	default:
		first = v.text().lineNumber(v.cursor())
		last = first
	}
	name, rest := command, ""
	if i := strings.IndexFunc(command, func(r rune) bool { return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') }); i >= 0 {
		name, rest = command[:i], command[i:]
	}
	args := strings.Fields(rest)
	// An action of DBX on the lines of a visual selection acts on the selection.
	act := func(name string) bool {
		if !strings.HasPrefix(span, "'<") {
			return v.host.runAction(name)
		}
		v.reselect()
		done := v.host.runAction(name)
		v.setCursor(v.doc.Selection().Start) // it was of the visual mode, which is left
		return done
	}
	switch {
	case command == "" && ranged:
		t := v.text()
		v.setCursor(t.firstOfLine(t.lineAt(last)))
	case name == "w" || name == "write":
		v.host.saveScript()
	case name == "noh" || name == "nohlsearch":
		v.highlight = false
	case name == "s" || name == "substitute":
		v.substitute(min(first, last), max(first, last), rest)
	case name == "set" || name == "se":
		for _, option := range args {
			key, value, _ := strings.Cut(option, "=")
			if key == "clipboard" || key == "cb" {
				v.mem.clipboard = strings.Contains(value, "unnamed")
			}
		}
	case v.mapCommand(name, strings.TrimSpace(rest)):
	case name == "dbx":
		if len(args) == 0 {
			v.message = "Usage: :dbx <action>"
		} else if !act(args[0]) {
			v.message = "Unknown DBX action: " + args[0]
		}
	case strings.HasPrefix(name, "Dbx") && len(name) > 3 && act(strings.ToLower(name[3:4])+name[4:]):
	case command == "":
	default:
		v.message = "Not an editor command \":" + input + "\""
	}
}

// substitute is :s/pattern/replacement/flags over the lines from first to last.
func (v *vim) substitute(first, last int, rest string) {
	if rest == "" {
		return
	}
	delimiter, size := utf8.DecodeRuneInString(rest)
	var fields []string
	var field strings.Builder
	escaped := false
	for _, r := range rest[size:] {
		switch {
		case escaped:
			if r != delimiter {
				field.WriteRune('\\')
			}
			field.WriteRune(r)
			escaped = false
		case r == '\\':
			escaped = true
		case r == delimiter:
			fields = append(fields, field.String())
			field.Reset()
		default:
			field.WriteRune(r)
		}
	}
	fields = append(fields, field.String())
	for len(fields) < 3 {
		fields = append(fields, "")
	}
	pattern, replacement, flags := fields[0], fields[1], fields[2]
	if pattern == "" {
		pattern = v.mem.search
	}
	if pattern == "" {
		return
	}
	v.mem.search = pattern
	found := vimPattern(pattern)
	if strings.Contains(flags, "i") {
		found = regexp.MustCompile("(?i)" + found.String())
	}
	var with strings.Builder // in the form of Go: ${1} for \1 and ${0} for &
	for i := 0; i < len(replacement); i++ {
		switch c := replacement[i]; {
		case c == '$':
			with.WriteString("$$")
		case c == '&':
			with.WriteString("${0}")
		case c == '\\' && i+1 < len(replacement):
			i++
			switch next := replacement[i]; {
			case next >= '0' && next <= '9':
				with.WriteString("${" + string(next) + "}")
			case next == 'n' || next == 'r':
				with.WriteByte('\n')
			case next == 't':
				with.WriteByte('\t')
			default:
				with.WriteByte(next)
			}
		default:
			with.WriteByte(c)
		}
	}
	t := v.text()
	from, to := t.lineAt(first), t.lineEnd(t.lineAt(last))
	lines := strings.Split(string(t[from:to]), "\n")
	changed, at := 0, 0
	for i, line := range lines {
		var next string
		if strings.Contains(flags, "g") {
			next = found.ReplaceAllString(line, with.String())
		} else if m := found.FindStringSubmatchIndex(line); m != nil {
			next = line[:m[0]] + string(found.ExpandString(nil, with.String(), line, m)) + line[m[1]:]
		} else {
			continue
		}
		if next != line {
			lines[i], changed, at = next, changed+1, i
		}
	}
	if changed == 0 {
		v.message = "Pattern not found: " + pattern
		return
	}
	v.step(func() {
		text := strings.Join(lines, "\n")
		v.replaceRange(from, to, text)
		next := v.text()
		v.setCursor(next.firstOfLine(next.lineAt(first + strings.Count(strings.Join(lines[:at], "\n"), "\n") + min(at, 1))))
	})
}

// vimMapping is keys that stand for others, in some modes.
type vimMapping struct {
	modes    string // of "n", "v", "i"
	from, to []string
	again    bool // what it stands for is mapped too
}

var vimKeyName = regexp.MustCompile(`^<(?i:(C-.|CR|Enter|Return|Esc|BS|Backspace|Tab|Space|Del|Up|Down|Left|Right|Home|End|lt|Bar|Leader))>`)

// vimKeys splits the notation of a mapping into keys.
func vimKeys(notation string) []string {
	var keys []string
	for notation != "" {
		if name := vimKeyName.FindString(notation); name != "" {
			notation = notation[len(name):]
			switch inner := strings.ToLower(name[1 : len(name)-1]); inner {
			case "cr", "enter", "return":
				keys = append(keys, "<CR>")
			case "esc":
				keys = append(keys, "<Esc>")
			case "bs", "backspace":
				keys = append(keys, "<BS>")
			case "tab":
				keys = append(keys, "<Tab>")
			case "space":
				keys = append(keys, "<Space>")
			case "del":
				keys = append(keys, "<Del>")
			case "lt":
				keys = append(keys, "<")
			case "bar":
				keys = append(keys, "|")
			case "leader":
				keys = append(keys, `\`)
			default:
				if strings.HasPrefix(inner, "c-") {
					keys = append(keys, "<C-"+inner[2:]+">")
				} else {
					keys = append(keys, "<"+strings.ToUpper(inner[:1])+inner[1:]+">")
				}
			}
			continue
		}
		r, size := utf8.DecodeRuneInString(notation)
		key := string(r)
		if r == ' ' {
			key = "<Space>"
		}
		keys, notation = append(keys, key), notation[size:]
	}
	return keys
}

// mapCommand is :map and its like. It reports false for a command that is none of them.
func (v *vim) mapCommand(name, rest string) bool {
	modes, kind := "nv", name
	if name != "noremap" && len(name) > 1 && strings.ContainsRune("niv", rune(name[0])) {
		modes, kind = name[:1], name[1:] // nmap, inoremap, vunmap and their like
	}
	again := kind == "map"
	switch kind {
	case "map", "noremap":
		lhs, rhs, _ := strings.Cut(rest, " ")
		if rhs = strings.TrimSpace(rhs); lhs == "" || rhs == "" {
			return true
		}
		from := vimKeys(lhs)
		v.unmap(modes, from)
		v.mem.maps = append(v.mem.maps, vimMapping{modes: modes, from: from, to: vimKeys(rhs), again: again})
	case "unmap":
		v.unmap(modes, vimKeys(strings.TrimSpace(rest)))
	case "mapclear":
		v.unmap(modes, nil)
	default:
		return false
	}
	return true
}

// unmap takes the modes away from the mappings of some keys, or of all.
func (v *vim) unmap(modes string, from []string) {
	kept := v.mem.maps[:0:0]
	for _, m := range v.mem.maps {
		if from == nil || strings.Join(m.from, "\x00") == strings.Join(from, "\x00") {
			m.modes = strings.Map(func(r rune) rune {
				if strings.ContainsRune(modes, r) {
					return -1
				}
				return r
			}, m.modes)
		}
		if m.modes != "" {
			kept = append(kept, m)
		}
	}
	v.mem.maps = kept
}

// input takes a key that the user typed in normal or visual mode, through the mappings.
func (v *vim) input(key string) {
	if v.line != nil || len(v.keys) > 0 && v.awaitsCharacter() {
		v.press(key)
		return
	}
	mode := "n"
	if v.visual() {
		mode = "v"
	}
	v.typed = append(v.typed, key)
	var exact *vimMapping
	longer := false
	for i := range v.mem.maps {
		m := &v.mem.maps[i]
		if !strings.Contains(m.modes, mode) || len(m.from) < len(v.typed) || !slicesHavePrefix(m.from, v.typed) {
			continue
		}
		if len(m.from) == len(v.typed) {
			exact = m
		} else {
			longer = true
		}
	}
	if longer {
		return // the next key decides
	}
	typed := v.typed
	v.typed = nil
	switch {
	case exact != nil:
		v.mapped(exact)
	case len(typed) == 1:
		if !v.press(typed[0]) {
			v.typeKey(typed[0])
		}
	default: // the start of a mapping, and then something else
		for _, key := range typed[:len(typed)-1] {
			if !v.press(key) {
				v.typeKey(key)
			}
		}
		v.input(typed[len(typed)-1])
	}
}

// awaitsCharacter reports a command that takes the next key as a character, as f does.
func (v *vim) awaitsCharacter() bool {
	switch v.keys[len(v.keys)-1] {
	case "f", "F", "t", "T", "r", "m", "q", "@", "'", "`", `"`:
		return true
	}
	return false
}

func slicesHavePrefix(keys, prefix []string) bool {
	for i, key := range prefix {
		if keys[i] != key {
			return false
		}
	}
	return true
}

func (v *vim) mapped(m *vimMapping) {
	if v.depth >= 20 {
		return
	}
	v.depth++
	for _, key := range m.to {
		if m.again && len(m.from) > 0 && key != m.from[0] && !v.inserts() {
			v.input(key)
		} else if !v.press(key) {
			v.typeKey(key)
		}
	}
	v.depth--
}

// insertKey takes a key typed in insert mode. It reports false for one that the editor is
// to type.
func (v *vim) insertKey(key string, soon bool) bool {
	switch {
	case key == "<Esc>" || key == "<C-[>":
		v.press(key)
	case v.insertMapping(key, soon):
	default:
		if v.mem.recording != 0 {
			v.mem.recorded = append(v.mem.recorded, key)
		}
		return false
	}
	return true
}

// insertMapping does a mapping of insert mode that key completes: what of it is typed
// already is taken back. soon tells that the key before was typed just now, without which
// jj is two j. It reports whether it did.
func (v *vim) insertMapping(key string, soon bool) bool {
	text, at := v.text(), v.cursor()
	for i := range v.mem.maps {
		m := &v.mem.maps[i]
		if !strings.Contains(m.modes, "i") || len(m.from) == 0 || m.from[len(m.from)-1] != key || len(m.from) > 1 && !soon {
			continue
		}
		before := strings.Join(m.from[:len(m.from)-1], "")
		n := utf8.RuneCountInString(before)
		if n > at || string(text[at-n:at]) != before {
			continue
		}
		v.doc.ReplaceRange(textedit.Range{Start: at - n, End: at}, "")
		if v.mem.recording != 0 { // a macro has what the mapping stands for
			v.mem.recorded = v.mem.recorded[:max(len(v.mem.recorded)-n, 0)]
		}
		v.mapped(m)
		return true
	}
	return false
}

// configure runs the commands of ~/.dbx/vimrc, as vimConfig.ts reads them. A line that
// Vim does not know is left out.
func (v *vim) configure(config string) {
	for line := range strings.SplitSeq(config, "\n") {
		line = strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if line == "" || strings.HasPrefix(line, `"`) {
			continue
		}
		v.ex(strings.TrimPrefix(line, ":"))
	}
	v.message = ""
}

// vimrc is the text of the user's ~/.dbx/vimrc, or "".
func vimrc() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	config, err := os.ReadFile(filepath.Join(home, ".dbx", "vimrc"))
	if err != nil {
		return ""
	}
	return string(config)
}

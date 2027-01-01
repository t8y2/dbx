package main

import (
	"strings"
	"testing"

	textedit "github.com/vivaui/viva/text"
)

type vimTestHost struct {
	copied   string
	saved    int
	actions  []string
	shown    [2]int
	doc      *textedit.Editor
	selected textedit.Range // when the last action ran
}

func (h *vimTestHost) clipboard() string        { return h.copied }
func (h *vimTestHost) setClipboard(text string) { h.copied = text }
func (h *vimTestHost) saveScript()              { h.saved++ }
func (h *vimTestHost) linesShown() (int, int)   { return h.shown[0], h.shown[1] }
func (h *vimTestHost) showLine(int, rune)       {}
func (h *vimTestHost) runAction(name string) bool {
	if name == "nothing" {
		return false
	}
	h.actions = append(h.actions, name)
	h.selected = h.doc.Selection()
	return true
}

// newTestVim is Vim on a text that has | where the cursor is.
func newTestVim(marked string) (*vim, *vimTestHost) {
	before, after, _ := strings.Cut(marked, "|")
	doc := textedit.NewEditor(before + after)
	doc.SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: true, LineComment: "--"})
	host := &vimTestHost{shown: [2]int{0, 20}, doc: doc}
	v := &vim{doc: doc, mem: newVimMemory(), host: host, tab: 2, want: -1}
	v.setCursor(len([]rune(before)))
	return v, host
}

// feed types keys as the editor passes them on.
func feed(v *vim, keys string) {
	for _, key := range vimKeys(keys) {
		switch {
		case !v.inserts() || v.line != nil:
			v.input(key)
		case !v.insertKey(key, true):
			v.typeKey(key)
		}
	}
}

func marked(v *vim) string {
	text, at := []rune(v.doc.String()), v.doc.Caret()
	return string(text[:at]) + "|" + string(text[at:])
}

func TestVimKeys(t *testing.T) {
	const script = "select id, name\n  from users\n where id = 1;\n\nselect 2;"
	for _, test := range []struct{ name, before, keys, after string }{
		{"words", "|select id, name", "ww", "select id|, name"},
		{"big words", "|a.b(c) next", "W", "a.b(c) |next"},
		{"back and end", "select id|", "be", "select i|d"},
		{"word ends", "|select id from", "2e", "select i|d from"},
		{"line ends", "  sel|ect 1", "0", "|  select 1"},
		{"first character", "  select| 1", "^", "  |select 1"},
		{"to the last", "|select 1", "$", "select |1"},
		{"down keeps the column", "abcd|e\nab\nabcdef", "jj", "abcde\nab\nabcd|ef"},
		{"down at the ends of the lines", "|abc\nabcdef", "$j", "abc\nabcde|f"},
		{"first and last line", "a\n|b\n  c", "G", "a\nb\n  |c"},
		{"a line by number", "a\nb\n|c", "2G", "a\n|b\nc"},
		{"find on the line", "|a = 'x', b = 'y'", "2f'", "a = 'x|', b = 'y'"},
		{"again and back", "|a.b.c.d", "f.;,", "a|.b.c.d"},
		{"bracket", "|f(a, (b), c) x", "%", "f(a, (b), c|) x"},
		{"paragraph", "|select 1\nfrom t\n\nselect 2", "}", "select 1\nfrom t\n|\nselect 2"},

		{"delete a word", "select |id, name", "dw", "select |, name"},
		{"delete words by count", "|one two three four", "2d2w", "|"},
		{"delete the last word of a line", "a |bb\ncc", "dw", "a| \ncc"},
		{"delete an empty line", "a\n|\nb", "dw", "a\n|b"},
		{"delete a line", "a\n|bb\nc", "dd", "a\n|c"},
		{"delete the last line", "a\n|b", "dd", "|a"},
		{"delete two lines down", "|a\nb\nc\nd", "dj", "|c\nd"},
		{"delete to the end", "select |1 from t", "D", "select| "},
		{"delete up to a character", "|where a = 1", "dt=", "|= 1"},
		{"delete to a match", "x|(a)y", "d%", "x|y"},
		{"change a word", "select |name from t", "cwid<Esc>", "select i|d from t"},
		{"change inside quotes", "where a = 'ol|d' and b", `ci'new<Esc>`, "where a = 'ne|w' and b"},
		{"delete around brackets", "count(|id) x", "da(", "count| x"},
		{"delete inside a word", "ab c|de fg", "diw", "ab | fg"},
		{"delete around a word", "ab c|de fg", "daw", "ab |fg"},
		{"change a line keeps the indent", "a\n  b|b\nc", "ccx<Esc>", "a\n  |x\nc"},
		{"delete a paragraph", "a\n|b\n\nc", "dap", "|c"},

		{"indent and back", "|a\nb", ">j", "  |a\n  b"},
		{"outdent", "    |a", "<<", "  |a"},
		{"upper case", "|select a", "gUiw", "|SELECT a"},
		{"lower case a line", "ABC|D", "guu", "|abcd"},
		{"switch the case", "|aB", "2~", "A|b"},
		{"replace characters", "|abcd", "3rx", "xx|xd"},
		{"join", "|a\n  b\nc", "J", "a| b\nc"},
		{"remove characters", "a|bcd", "2x", "a|d"},
		{"remove backwards", "abc|d", "2X", "a|d"},
		{"substitute", "|abc", "sX<Esc>", "|Xbc"},

		{"insert", "a|c", "ib<Esc>", "a|bc"},
		{"append", "|ac", "ab<Esc>", "a|bc"},
		{"append at the end", "|ab", "Acd<Esc>", "abc|d"},
		{"open below", "  a|\nc", "ob<Esc>", "  a\n  |b\nc"},
		{"open above", "  |c", "Ob<Esc>", "  |b\n  c"},
		{"insert with a count", "|", "3iab<Esc>", "ababa|b"},
		{"open with a count", "|x", "2oy<Esc>", "x\ny\n|y"},
		{"replace mode", "|abcd", "Rxy<Esc>", "x|ycd"},

		{"yank and put a word", "|ab cd", "yw$p", "ab cdab| "},
		{"yank and put a line", "|a\nb", "yyp", "a\n|a\nb"},
		{"put above", "a\n|b", "yyP", "a\n|b\nb"},
		{"put a line after the last", "x\n|y", "yyp", "x\ny\n|y"},
		{"swap characters", "|ab", "xp", "b|a"},
		{"a named register", "|one two", `"ayw$"ap`, "one twoone| "},
		{"what was yanked outlives a delete", "|ab cd", `ywwdw"0p`, "ab ab| "},
		{"no register", "|abc", `"_xP`, "|bc"},

		{"repeat a delete", "|a b c d", "dw.", "|c d"},
		{"repeat a change", "|aa bb", "cwx<Esc>w.", "x |x"},
		{"repeat an insert", "|a\nb", "I- <Esc>j.", "- a\n-| b"},
		{"repeat with another count", "|abcdef", "x3.", "|ef"},
		{"repeat a new line", "|a", "ob<Esc>.", "a\nb\n|b"},
		{"undo", "|abc", "xxu", "|bc"},
		{"undo and redo", "|abc", "xxuu<C-r>", "|bc"},
		{"undo a deleted line", "a\n|select b\nselect c", "ddu", "a\n|select b\nselect c"},
		{"redo leaves the cursor at the change", "select |2;", "cw42<Esc>u<C-r>", "select |42;"},
		{"undo an insert at once", "|c", "iab cd<Esc>u", "|c"},
		{"undo a change at once", "|old text", "cwnew<Esc>u", "|old text"},

		{"macro", "|a\nb\nc", "qqI> <Esc>jq2@q", "> a\n> b\n>| c"},
		{"the last macro again", "|abc", "qqxq@q@@", "|"},

		{"visual delete", "|abcd", "vld", "|cd"},
		{"visual backwards", "abc|d", "vhd", "a|b"},
		{"visual lines", "a\n|b\nc\nd", "Vjd", "a\n|d"},
		{"visual change", "|abc def", "wviwcX<Esc>", "abc |X"},
		{"visual upper case", "|abc def", "viwU", "|ABC def"},
		{"visual put", "|ab cd", "yiwwviwp", "ab a|b"},
		{"visual indent", "|a\nb\nc", "Vj>", "  |a\n  b\nc"},
		{"visual join", "|a\nb\nc", "VjJ", "a| b\nc"},
		{"visual object", "f(a, b|) x", "vibd", "f(|) x"},
		{"visual replace", "|abcd", "vlrz", "|zzcd"},
		{"visual again", "|abcd", "vl<Esc>$gvd", "|cd"},

		{"search", "|" + script, "/users<CR>", "select id, name\n  from |users\n where id = 1;\n\nselect 2;"},
		{"search again", "|" + script, "/select<CR>n", "|" + script},
		{"search backwards", script + "|", "?where<CR>", "select id, name\n  from users\n |where id = 1;\n\nselect 2;"},
		{"the word under the cursor", "|id = id2 or id = 1", "*", "id = id2 or |id = 1"},
		{"delete up to a search", "|select a from t", "d/from<CR>", "|from t"},

		{"go to a line", "|a\nb\nc", ":3<CR>", "a\nb\n|c"},
		{"substitute on a line", "|a a\na a", ":s/a/b/<CR>", "|b a\na a"},
		{"substitute everywhere", "|a a\na a", ":%s/a/b/g<CR>", "b b\n|b b"},
		{"substitute with groups", "|x = 1", `:s/(\w) = (\d)/\2 = \1 & $/<CR>`, "|1 = x x = 1 $"},
		{"substitute a selection", "|a\na\na", "Vj:s/a/b<CR>", "b\n|b\na"},
		{"undo a substitution", "|a a", ":s/a/b/g<CR>u", "|a a"},

		{"marks", "a\n|bc\nd", "maG`a", "a\n|bc\nd"},
		{"escape drops what was typed", "|abc def", "2d<Esc>w", "abc |def"},
		{"an unknown key drops the command", "|abc", "dQx", "|bc"},
	} {
		v, _ := newTestVim(test.before)
		feed(v, test.keys)
		if got := marked(v); got != test.after {
			t.Errorf("%s: %q on %q gives %q, want %q", test.name, test.keys, test.before, got, test.after)
		}
	}
}

func TestVimSystemClipboard(t *testing.T) {
	v, host := newTestVim("|one two")
	feed(v, `"+yw`)
	if host.copied != "one " {
		t.Errorf(`"+y copied %q`, host.copied)
	}
	host.copied = "new "
	feed(v, `"+P`)
	if got := v.doc.String(); got != "new one two" {
		t.Errorf(`"+P gives %q`, got)
	}
	host.copied = ""
	feed(v, "0yw")
	if host.copied != "" {
		t.Errorf("a yank went to the clipboard without being asked: %q", host.copied)
	}
	v.configure("\" comment\n\nset clipboard=unnamedplus\n")
	feed(v, "0yy")
	if host.copied != "new one two\n" {
		t.Errorf("unnamedplus copied %q", host.copied)
	}
}

func TestVimExAndMappings(t *testing.T) {
	v, host := newTestVim("|select 1")
	v.configure(strings.Join([]string{
		`" the user's mappings`,
		"nmap ,f :dbx formatSql<CR>",
		"vmap ,r :DbxExecuteSql<CR>",
		"imap jk <Esc>",
		"nnoremap Q dd",
		"noremap ; :",
		"nmap <C-e> $",
		"set unknown",
		"nonsense here",
	}, "\n"))
	if v.message != "" {
		t.Errorf("reading the vimrc says %q", v.message)
	}
	feed(v, ",f")
	feed(v, ":w<CR>")
	feed(v, "viw,r")
	if strings.Join(host.actions, " ") != "formatSql executeSql" || host.saved != 1 {
		t.Errorf("actions %v, saved %d", host.actions, host.saved)
	}
	if selection := host.selected; selection.Start != 0 || selection.End != 6 {
		t.Errorf("the action got the selection %v", selection)
	}
	if selection := v.doc.Selection(); selection.Start != selection.End {
		t.Errorf("the selection stays after the action: %v", selection)
	}
	feed(v, "0aXjk")
	if got := marked(v); got != "s|Xelect 1" || v.mode != vimNormal {
		t.Errorf("jk leaves insert: %q, mode %d", got, v.mode)
	}
	feed(v, ";noh<CR>")
	feed(v, "Q")
	if got := v.doc.String(); got != "" {
		t.Errorf("Q is dd: %q", got)
	}
	for input, message := range map[string]string{
		":dbx<CR>":         "Usage: :dbx <action>",
		":dbx nothing<CR>": "Unknown DBX action: nothing",
		":xyz<CR>":         `Not an editor command ":xyz"`,
		"/absent<CR>":      "Pattern not found: absent",
		"u":                "",
	} {
		v, _ := newTestVim("|a")
		feed(v, input)
		if input != "u" && v.message != message {
			t.Errorf("%s says %q, want %q", input, v.message, message)
		}
	}
	v.configure("nunmap ,f\niunmap jk")
	host.actions = nil
	feed(v, "ijk<Esc>,f")
	if got := v.doc.String(); got != "jk" || len(host.actions) != 0 {
		t.Errorf("after unmap: %q, %v", got, host.actions)
	}
}

func TestVimCommandLine(t *testing.T) {
	v, _ := newTestVim("|a b")
	feed(v, ":s/a/x")
	if v.line == nil || v.line.text != "s/a/x" {
		t.Fatalf("the line holds %+v", v.line)
	}
	feed(v, "<BS>y<CR>")
	feed(v, ":<Up>")
	if v.line.text != "s/a/y" {
		t.Errorf("the history gives %q", v.line.text)
	}
	feed(v, "<Esc>/<BS>")
	if v.line != nil {
		t.Error("Backspace on an empty line leaves it")
	}
	if got := v.doc.String(); got != "y b" {
		t.Errorf("text %q", got)
	}
}

// A selection that something else made, as with the mouse, is that of the visual mode.
func TestVimAdoptsSelections(t *testing.T) {
	v, _ := newTestVim("|abcdef")
	v.doc.SetSelection(textedit.Range{Start: 4, End: 1})
	v.adopt()
	if v.mode != vimVisual || v.anchor != 3 || v.head != 1 {
		t.Fatalf("mode %d, anchor %d, head %d", v.mode, v.anchor, v.head)
	}
	feed(v, "d")
	if got := marked(v); got != "a|ef" {
		t.Errorf("d gives %q", got)
	}
	v.doc.SetSelection(textedit.Range{Start: 3, End: 3})
	v.adopt()
	if got := marked(v); got != "ae|f" {
		t.Errorf("a click behind the line gives %q", got)
	}
}

func TestVimPatternsAndKeys(t *testing.T) {
	if !vimPattern("abc").MatchString("ABC") || vimPattern("Abc").MatchString("abc") {
		t.Error("only a pattern with a capital minds the case")
	}
	if !vimPattern("a(").MatchString("A(1)") {
		t.Error("what is no pattern is looked for as it is")
	}
	got := strings.Join(vimKeys(`,f<CR> <c-r><lt><leader>x<`), "|")
	if want := `,|f|<CR>|<Space>|<C-r>|<|\|x|<`; got != want {
		t.Errorf("keys %s, want %s", got, want)
	}
}

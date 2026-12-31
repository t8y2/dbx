package main

import (
	"cmp"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// edit replaces a part of a file.
type edit struct {
	from, to int
	text     string
	what     string // the expression it marks, for a report
	at       token.Position
}

// marking is what has to change in the files that were chosen.
type marking struct {
	*program
	files  map[string]bool
	edits  map[string][]edit
	marked map[ast.Expr]bool
	unsure []string // what a choice is named by and mark cannot change
}

// mark finds what is drawn and not marked.
func (p *program) mark(files map[string]bool) *marking {
	m := &marking{program: p, files: files, edits: map[string][]edit{}, marked: map[ast.Expr]bool{}}
	for _, one := range p.shown {
		m.draw(one.expr, one.file)
	}
	for _, one := range p.naming {
		m.name(one, map[types.Object]bool{})
	}
	return m
}

func (m *marking) add(file string, at ast.Expr, edits ...edit) {
	if !m.files[file] || m.marked[at] || m.isKept(file, at) {
		return
	}
	m.marked[at] = true
	for i := range edits {
		edits[i].at = m.fset.Position(at.Pos())
	}
	m.edits[file] = append(m.edits[file], edits...)
}

// isKept reports whether an expression has to stay English where it is: a variable outside
// functions is set before there is a language.
func (m *marking) isKept(file string, e ast.Expr) bool {
	for _, declaration := range m.program.files[file].Decls {
		if general, ok := declaration.(*ast.GenDecl); ok && general.Pos() <= e.Pos() && e.End() <= general.End() {
			return true
		}
	}
	if slices.Contains(m.kept, file+" "+types.ExprString(e)) {
		return true
	}
	if call, ok := e.(*ast.CallExpr); ok && len(call.Args) > 0 {
		e = call.Args[0]
	}
	text, ok := m.constantText(e)
	return ok && slices.Contains(m.kept, file+" "+text)
}

func (m *marking) offset(at token.Pos) int { return m.fset.Position(at).Offset }

// wrap puts tr around an expression.
func (m *marking) wrap(e ast.Expr, file, what string) {
	from, to := m.offset(e.Pos()), m.offset(e.End())
	m.add(file, e, edit{from: from, to: from, text: "tr(", what: what}, edit{from: to, to: to, text: ")"})
}

// draw marks an expression that is drawn: all of it when it can only be a text of the
// client, else what of it is.
func (m *marking) draw(e ast.Expr, file string) {
	if text, ok := m.constantText(e); ok {
		if hasWords(text) {
			m.wrap(e, file, strconv.Quote(text))
		}
		return
	}
	if from := m.place(e); from != nil && from.data == "" {
		if !m.translated(from) {
			m.wrap(e, file, from.name)
		}
		m.formats(from, map[*place]bool{})
		return
	}
	m.parts(e, file)
}

// name marks the texts a function gives to a choice. A function with a name is used for
// other things too, so it is only told of.
func (m *marking) name(by naming, seen map[types.Object]bool) {
	if seen[by.function] {
		return
	}
	seen[by.function] = true
	at := m.at(resultOf{returning(by.function), 0}, by.function.Name())
	if _, ok := by.function.(*types.Func); ok {
		if at.data == "" && !m.translated(at) && m.files[by.file] {
			position := m.fset.Position(by.at)
			m.unsure = append(m.unsure, fmt.Sprintf("%s:%d: %s names a choice without tr", filepath.Base(position.Filename), position.Line, by.function.Name()))
		}
		return
	}
	for _, from := range at.from {
		if from.place == nil {
			m.draw(from.expr, from.file)
		}
	}
	for _, function := range m.given[by.function] {
		m.name(naming{function, by.file, by.at}, seen)
	}
}

// translated reports whether everything that gets to a place is translated before.
func (m *marking) translated(at *place) bool {
	for _, from := range at.from {
		if from.place != nil {
			if !m.translated(from.place) {
				return false
			}
			continue
		}
		if text, ok := m.constantText(from.expr); ok && !hasWords(text) {
			continue
		}
		call, ok := ast.Unparen(from.expr).(*ast.CallExpr)
		if !ok {
			return false
		}
		if _, name := m.callee(call); name != "fmt.Sprintf" && name != "tr" && name != "trf" && name != "trIn" {
			return false
		}
	}
	return true
}

// formats marks what is formatted on its way to a place with nothing but texts.
func (m *marking) formats(at *place, seen map[*place]bool) {
	if seen[at] {
		return
	}
	seen[at] = true
	for _, from := range at.from {
		if from.place != nil {
			m.formats(from.place, seen)
			continue
		}
		ast.Inspect(from.expr, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if ok {
				if _, name := m.callee(call); name == "fmt.Sprintf" {
					m.format(call, from.file)
					return false
				}
			}
			return true
		})
		if next := m.place(from.expr); next != nil {
			m.formats(next, seen)
		}
	}
}

// parts marks the texts in an expression that has data too.
func (m *marking) parts(e ast.Expr, file string) {
	e = ast.Unparen(e)
	if text, ok := m.constantText(e); ok {
		if isSentence(text) {
			m.wrap(e, file, strconv.Quote(text))
		}
		return
	}
	switch e := e.(type) {
	case *ast.BinaryExpr:
		if e.Op == token.ADD {
			m.join(e, file)
		}
		return
	case *ast.CallExpr:
		switch o, name := m.callee(e); {
		case name == "tr": // a sentence that is put together before is not in the tables
			if from := m.place(e.Args[0]); from != nil {
				m.formats(from, map[*place]bool{})
			}
			return
		case name == "trf", name == "trIn":
			return
		case name == "fmt.Sprintf":
			m.format(e, file)
			return
		case name == "cmp.Or", name == "firstText":
			for _, one := range e.Args {
				m.parts(one, file)
			}
			return
		case name == "strings.ToUpper", name == "strings.ToLower":
			m.draw(e.Args[0], file)
			return
		case name == "strings.Join":
			if list, ok := ast.Unparen(e.Args[0]).(*ast.CompositeLit); ok {
				for _, one := range list.Elts {
					m.parts(one, file)
				}
			} else if list := m.items(e.Args[0]); list != nil && !list.seen {
				list.seen = true
				m.origins(list)
			}
			return
		case o == nil || o.Pkg() != m.pkg && !m.info.Types[e.Fun].IsType():
			return
		}
	}
	at := m.place(e)
	switch {
	case at == nil || at.seen || at.data != "" && at.compared:
	case at.data == "":
		if !m.translated(at) {
			m.wrap(e, file, at.name)
		}
		m.formats(at, map[*place]bool{})
	default:
		at.seen = true
		m.origins(at)
	}
}

// origins marks the texts that get to a place with data.
func (m *marking) origins(at *place) {
	for _, from := range at.from {
		if from.place == nil {
			m.parts(from.expr, from.file)
		} else if !from.place.seen && !from.place.compared {
			from.place.seen = true
			m.origins(from.place)
		}
	}
}

// format makes trf of fmt.Sprintf.
func (m *marking) format(call *ast.CallExpr, file string) {
	text, ok := m.constantText(call.Args[0])
	if !ok || !hasWords(verb.ReplaceAllString(text, "")) {
		return
	}
	m.add(file, call, edit{from: m.offset(call.Fun.Pos()), to: m.offset(call.Fun.End()), text: "trf", what: strconv.Quote(text)})
	for _, value := range call.Args[1:] {
		m.value(value, file)
	}
}

// value marks a value in a text that is a text itself.
func (m *marking) value(e ast.Expr, file string) {
	if at := m.place(e); isString(m.info.TypeOf(e)) && (at == nil || at.data == "") {
		m.parts(e, file)
	}
}

// join makes one text of what is put together with +, as other languages have another order.
func (m *marking) join(sum *ast.BinaryExpr, file string) {
	var all []ast.Expr
	var split func(e ast.Expr)
	split = func(e ast.Expr) {
		if inner, ok := ast.Unparen(e).(*ast.BinaryExpr); ok && inner.Op == token.ADD {
			if _, constant := m.constantText(inner); !constant {
				split(inner.X)
				split(inner.Y)
				return
			}
		}
		all = append(all, ast.Unparen(e))
	}
	split(sum)
	format, words := "", false
	var values []ast.Expr
	for _, e := range all {
		if text, ok := m.constantText(e); ok {
			format += strings.ReplaceAll(text, "%", "%%")
			words = words || hasWords(text)
		} else {
			format += "%s"
			values = append(values, e)
		}
	}
	if !words {
		for _, e := range all {
			m.parts(e, file)
		}
		return
	}
	var edits []edit
	last, text := m.offset(sum.Pos()), "trf("+strconv.Quote(format)
	for _, value := range values {
		edits = append(edits, edit{from: last, to: m.offset(value.Pos()), text: text + ", ", what: strconv.Quote(format)})
		last, text = m.offset(value.End()), ""
	}
	m.add(file, sum, append(edits, edit{from: last, to: m.offset(sum.End()), text: ")"})...)
	for _, value := range values {
		m.value(value, file)
	}
}

// apply makes the edits of a file.
func apply(source []byte, edits []edit) []byte {
	slices.SortStableFunc(edits, func(a, b edit) int { return cmp.Or(a.from-b.from, a.to-b.to) })
	var text []byte
	last := 0
	for _, e := range edits {
		text = append(append(text, source[last:max(e.from, last)]...), e.text...)
		last = max(last, e.to)
	}
	return append(text, source[last:]...)
}

// looksUpData finds tr around something that can be data.
func (p *program) looksUpData() []string {
	var found []string
	for name, file := range p.files {
		ast.Inspect(file, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok {
				if _, callee := p.callee(call); callee == "tr" || callee == "trf" {
					if why := p.dataIn(call.Args[0]); why != "" && why != "label: "+keptReason && !p.isSum(call.Args[0]) && name != "say.go" {
						found = append(found, fmt.Sprintf("%s:%d: %s", name, p.fset.Position(call.Pos()).Line, why))
					}
				}
			}
			return true
		})
	}
	slices.Sort(found)
	return found
}

// isSum reports whether a text is put together before it is looked up: tr("Drop " + kind).
func (p *program) isSum(e ast.Expr) bool {
	sum, ok := ast.Unparen(e).(*ast.BinaryExpr)
	if !ok {
		return false
	}
	for _, side := range []ast.Expr{sum.X, sum.Y} {
		if call, ok := side.(*ast.CallExpr); ok { // lowerFirst(kind), plural(count, "task")
			for _, value := range call.Args {
				if isString(p.info.TypeOf(value)) && p.dataIn(value) != "" {
					return false
				}
			}
		} else if p.dataIn(side) != "" && !p.isSum(side) {
			return false
		}
	}
	return true
}

var verb = regexp.MustCompile(`%[-+# 0-9.]*[a-zA-Z%]`)

var word = regexp.MustCompile(`\pL{2}`)

// code is what a user types as it is shown: an address, a path or a setting.
var code = regexp.MustCompile(`\S*(://|[_=@])\S*|(^|\s)~?/\S+|jdbc:\S+|\w+(/%\w)+\S*`)

func hasWords(text string) bool { return word.MatchString(code.ReplaceAllString(text, " ")) }

// isSentence tells the texts from names, SQL and types among constants that are drawn like
// data: it begins with a capital, or has several words.
func isSentence(text string) bool {
	letters := []rune(text)
	return len(letters) > 1 && strings.ContainsFunc(text, unicode.IsLower) && (unicode.IsUpper(letters[0]) || strings.Contains(strings.TrimSpace(text), " "))
}

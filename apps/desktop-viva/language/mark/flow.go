package main

import (
	"fmt"
	"go/ast"
	"go/constant"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// place is where a text can be: a variable, a field, what a function returns or what is in
// a slice or a map. Nothing tells apart the values of one variable, nor two structs of a type.
type place struct {
	name     string
	from     []origin
	data     string // why it can have something that is no text of the client, or nothing
	compared bool   // the code depends on what it is
	seen     bool
}

// origin is what gets to a place: an expression, or all that is in another place.
type origin struct {
	place *place
	expr  ast.Expr
	file  string
}

// The keys of places that are no variable of their own.
type (
	resultOf struct {
		function any // a types.Object, or the *ast.FuncType of a literal without a name
		index    int
	}
	inside struct{ container any }
	method string   // of an interface: what any method with the name returns
	nth    struct { // of an array, as {"Source", name} is a pair of a text and data
		array any
		index int64
	}
)

// shown is an expression that is drawn.
type shown struct {
	expr ast.Expr
	file string
}

const keptReason = "it is kept in English"

// naming is a function that gives the texts of a choice.
type naming struct {
	function types.Object
	file     string
	at       token.Pos
}

// program is the client with all its places.
type program struct {
	dir     string
	kept    []string
	fset    *token.FileSet
	files   map[string]*ast.File
	info    *types.Info
	pkg     *types.Package
	places  map[any]*place
	names   map[*ast.FuncType]types.Object // of the variables that hold function literals
	params  map[resultOf][]*types.Var      // and their parameters
	shown   []shown
	naming  []naming
	given   map[types.Object][]types.Object // the functions that are given for a parameter
	settled bool
}

// load reads the client in dir and finds where its texts go. kept are variables, fields and
// constants that stay English, as "file.go name".
func load(dir string, kept []string) (*program, error) {
	p := &program{
		dir: dir, kept: kept, fset: token.NewFileSet(), files: map[string]*ast.File{}, places: map[any]*place{},
		names: map[*ast.FuncType]types.Object{}, params: map[resultOf][]*types.Var{}, given: map[types.Object][]types.Object{},
		info: &types.Info{Types: map[ast.Expr]types.TypeAndValue{}, Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{}},
	}
	list := func(arguments ...string) ([]string, error) {
		command := exec.Command("go", append([]string{"list", "-tags", "vivagtk"}, arguments...)...)
		command.Dir, command.Stderr = dir, os.Stderr
		output, err := command.Output()
		return strings.Fields(string(output)), err
	}
	names, err := list("-f", `{{join .GoFiles "\n"}}`, ".")
	if err != nil {
		return nil, err
	}
	exports, err := list("-export", "-deps", "-f", "{{if .Export}}{{.ImportPath}} {{.Export}}{{end}}", ".")
	if err != nil {
		return nil, err
	}
	compiled := map[string]string{}
	for i := 0; i+1 < len(exports); i += 2 {
		compiled[exports[i]] = exports[i+1]
	}
	var files []*ast.File
	for _, name := range names {
		file, err := parser.ParseFile(p.fset, filepath.Join(dir, name), nil, parser.ParseComments)
		if err != nil {
			return nil, err
		}
		p.files[name] = file
		files = append(files, file)
	}
	config := types.Config{Importer: importer.ForCompiler(p.fset, "gc", func(path string) (io.ReadCloser, error) { return os.Open(compiled[path]) })}
	p.pkg = types.NewPackage("main", "main")
	if err := types.NewChecker(&config, p.fset, p.pkg, p.info).Files(files); err != nil {
		return nil, err
	}
	for _, name := range names {
		ast.Inspect(p.files[name], p.nameLiterals)
	}
	for _, name := range names {
		p.follow(name)
	}
	for _, object := range p.info.Defs {
		if object != nil {
			p.markJSON(object.Type(), map[types.Type]bool{})
		}
		if field, ok := object.(*types.Var); ok {
			for _, one := range kept {
				if one == filepath.Base(p.fset.Position(field.Pos()).Filename)+" "+field.Name() {
					*p.at(field, field.Name()) = place{name: field.Name(), data: keptReason, seen: true}
				}
			}
		}
	}
	p.settle()
	return p, nil
}

func (p *program) at(key any, name string) *place {
	found := p.places[key]
	if found == nil {
		found = &place{name: name}
		if p.settled {
			found.data = "nothing is known of it"
		}
		p.places[key] = found
	}
	return found
}

func isString(t types.Type) bool {
	if t == nil {
		return false
	}
	basic, ok := t.Underlying().(*types.Basic)
	return ok && basic.Info()&types.IsString != 0
}

// itemType is what is in a slice, an array or a map.
func itemType(t types.Type) types.Type {
	if t == nil {
		return nil
	}
	switch t := t.Underlying().(type) {
	case *types.Slice:
		return t.Elem()
	case *types.Array:
		return t.Elem()
	case *types.Map:
		return t.Elem()
	case *types.Pointer:
		return itemType(t.Elem())
	}
	return nil
}

func isArray(t types.Type) bool {
	_, ok := t.Underlying().(*types.Array)
	return ok
}

// constantText is the value of an expression that is a constant.
func (p *program) constantText(e ast.Expr) (string, bool) {
	value := p.info.Types[e].Value
	if value == nil || value.Kind() != constant.String {
		return "", false
	}
	return constant.StringVal(value), true
}

// object is what a name stands for. Those of generic functions and types are the generic
// ones.
func (p *program) object(e ast.Expr) types.Object {
	var found types.Object
	switch e := ast.Unparen(e).(type) {
	case *ast.Ident:
		if found = p.info.Uses[e]; found == nil {
			found = p.info.Defs[e]
		}
	case *ast.SelectorExpr:
		if selection := p.info.Selections[e]; selection != nil {
			found = selection.Obj()
		} else {
			found = p.info.Uses[e.Sel]
		}
	}
	switch o := found.(type) {
	case *types.Var:
		return o.Origin()
	case *types.Func:
		return o.Origin()
	}
	return found
}

// variable is a variable or a field of the client.
func (p *program) variable(e ast.Expr) *types.Var {
	if v, ok := p.object(e).(*types.Var); ok && v.Pkg() == p.pkg {
		return v
	}
	return nil
}

// callee is the function that is called, with its name: "tr", "fmt.Sprintf",
// "base.Box.Tooltip".
func (p *program) callee(call *ast.CallExpr) (types.Object, string) {
	function := ast.Unparen(call.Fun)
	if generic, ok := function.(*ast.IndexExpr); ok {
		function = generic.X
	}
	o := p.object(function)
	if o == nil {
		return nil, ""
	}
	name := o.Name()
	if f, ok := o.(*types.Func); ok {
		if receiver := f.Type().(*types.Signature).Recv(); receiver != nil {
			t := receiver.Type()
			if pointer, ok := t.(*types.Pointer); ok {
				t = pointer.Elem()
			}
			if named, ok := t.(*types.Named); ok {
				name = named.Obj().Name() + "." + name
			}
		}
	}
	if o.Pkg() != nil && o.Pkg() != p.pkg {
		return o, o.Pkg().Name() + "." + name
	}
	return o, name
}

// returning is the key of the results of a function.
func returning(o types.Object) any {
	if f, ok := o.(*types.Func); ok {
		if receiver := f.Type().(*types.Signature).Recv(); receiver != nil && types.IsInterface(receiver.Type()) {
			return method(f.Name())
		}
	}
	return o
}

// place is where the text of an expression comes from, or nil.
func (p *program) place(e ast.Expr) *place {
	switch e := ast.Unparen(e).(type) {
	case *ast.Ident, *ast.SelectorExpr:
		if v := p.variable(e); v != nil {
			return p.at(v, v.Name())
		}
	case *ast.CallExpr:
		if p.info.Types[e.Fun].IsType() && len(e.Args) == 1 { // string(kind)
			return p.place(e.Args[0])
		}
		if o, _ := p.callee(e); o != nil && o.Pkg() == p.pkg {
			return p.at(resultOf{returning(o), 0}, o.Name()+"()")
		}
	case *ast.IndexExpr:
		if v, index := p.variable(e.X), p.info.Types[e.Index].Value; v != nil && index != nil && isArray(v.Type()) {
			i, _ := constant.Int64Val(index)
			return p.at(nth{v, i}, fmt.Sprintf("%s[%d]", v.Name(), i))
		}
		return p.items(e.X)
	case *ast.StarExpr:
		return p.place(e.X)
	}
	return nil
}

// items is the place of everything in a slice or a map.
func (p *program) items(e ast.Expr) *place {
	switch e := ast.Unparen(e).(type) {
	case *ast.Ident, *ast.SelectorExpr:
		if v := p.variable(e); v != nil {
			return p.at(inside{v}, v.Name()+"[]")
		}
	case *ast.CompositeLit:
		return p.at(inside{e}, "{}[]")
	case *ast.CallExpr:
		if o, _ := p.callee(e); o != nil && o.Pkg() == p.pkg {
			return p.at(inside{resultOf{returning(o), 0}}, o.Name()+"()[]")
		}
	case *ast.SliceExpr:
		return p.items(e.X)
	}
	return nil
}

// nameLiterals finds the variables function literals are in, and their parameters.
func (p *program) nameLiterals(n ast.Node) bool {
	bind := func(o types.Object, value ast.Expr) {
		literal, ok := ast.Unparen(value).(*ast.FuncLit)
		if !ok || o == nil {
			return
		}
		if p.names[literal.Type] == nil {
			p.names[literal.Type] = o
		}
		i := 0
		for _, field := range literal.Type.Params.List {
			for _, name := range field.Names {
				if v, ok := p.info.Defs[name].(*types.Var); ok {
					p.params[resultOf{o, i}] = append(p.params[resultOf{o, i}], v)
				}
				i++
			}
		}
	}
	switch n := n.(type) {
	case *ast.AssignStmt:
		for i := range n.Lhs {
			if len(n.Lhs) == len(n.Rhs) {
				bind(p.object(n.Lhs[i]), n.Rhs[i])
			}
		}
	case *ast.ValueSpec:
		for i := range min(len(n.Names), len(n.Values)) {
			bind(p.object(n.Names[i]), n.Values[i])
		}
	case *ast.KeyValueExpr:
		if name, ok := n.Key.(*ast.Ident); ok {
			bind(p.object(name), n.Value)
		}
	case *ast.CallExpr: // a function that is given to another
		o, _ := p.callee(n)
		if o == nil || o.Pkg() != p.pkg {
			break
		}
		if signature, ok := o.Type().Underlying().(*types.Signature); ok {
			for i := range min(len(n.Args), signature.Params().Len()) {
				bind(signature.Params().At(i).Origin(), n.Args[i])
			}
		}
	}
	return true
}

// follow notes everything in a file that takes a text from one place to another.
func (p *program) follow(name string) {
	var functions []any // around the statement, the innermost last
	var visit func(ast.Node) bool
	enter := function(func(key any, body *ast.BlockStmt) {
		functions = append(functions, key)
		ast.Inspect(body, visit)
		functions = functions[:len(functions)-1]
	})
	visit = func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.FuncDecl:
			if n.Body != nil {
				enter(p.info.Defs[n.Name], n.Body)
			}
			return false
		case *ast.FuncLit:
			if o := p.names[n.Type]; o != nil {
				enter(o, n.Body)
			} else {
				enter(n.Type, n.Body)
			}
			return false
		case *ast.ReturnStmt:
			from := functions[len(functions)-1]
			for i, e := range n.Results {
				p.flow(resultOf{from, i}, "result", p.info.TypeOf(e), e, name)
				if f, ok := from.(*types.Func); ok && f.Type().(*types.Signature).Recv() != nil {
					p.flow(resultOf{method(f.Name()), i}, f.Name()+"()", p.info.TypeOf(e), e, name)
				}
			}
		case *ast.AssignStmt:
			p.assign(n, name)
		case *ast.ValueSpec:
			for i := range min(len(n.Names), len(n.Values)) {
				p.set(n.Names[i], n.Values[i], name)
			}
		case *ast.RangeStmt:
			p.loop(n, name)
		case *ast.CompositeLit:
			p.literal(n, name)
		case *ast.BinaryExpr:
			if n.Op == token.EQL || n.Op == token.NEQ {
				p.compare(n.X, n.Y)
				p.compare(n.Y, n.X)
			}
		case *ast.SwitchStmt:
			if n.Tag != nil {
				p.compare(n.Tag, nil)
			}
		case *ast.UnaryExpr:
			if n.Op == token.AND && isString(p.info.TypeOf(n.X)) {
				if to := p.place(n.X); to != nil {
					to.data = "it is written through a pointer"
				}
			}
		case *ast.CallExpr:
			p.call(n, name)
		}
		return true
	}
	for _, declaration := range p.files[name].Decls {
		ast.Inspect(declaration, visit)
	}
}

type function func(key any, body *ast.BlockStmt)

// flow takes a text, or a container of texts, to the place with a key.
func (p *program) flow(key any, name string, t types.Type, e ast.Expr, file string) {
	switch {
	case isString(t):
		to := p.at(key, name)
		to.from = append(to.from, origin{expr: e, file: file})
	case t != nil && isArray(t) && isString(itemType(t)):
		p.fill(key, name, e, file)
	case isPairs(t):
		p.pairs(inside{key}, name, e, file)
	case isString(itemType(t)):
		p.pour(p.at(inside{key}, name+"[]"), e, file)
	}
}

// isPairs is a list of arrays, such as [][2]string.
func isPairs(t types.Type) bool {
	item := itemType(t)
	return item != nil && isArray(item) && isString(itemType(item))
}

// pairs takes the arrays in a list to the places of another list.
func (p *program) pairs(key any, name string, e ast.Expr, file string) {
	switch e := ast.Unparen(e).(type) {
	case *ast.CompositeLit:
		for _, item := range e.Elts {
			if pair, ok := item.(*ast.KeyValueExpr); ok {
				item = pair.Value
			}
			p.fill(key, name, item, file)
		}
		return
	case *ast.CallExpr:
		switch o, function := p.callee(e); {
		case function == "append":
			p.pairs(key, name, e.Args[0], file)
			for _, item := range e.Args[1:] {
				if e.Ellipsis.IsValid() {
					p.pairs(key, name, item, file)
				} else {
					p.fill(key, name, item, file)
				}
			}
			return
		case function == "slices.DeleteFunc", function == "slices.Clone":
			p.pairs(key, name, e.Args[0], file)
			return
		case o != nil && o.Pkg() == p.pkg:
			p.same(key, inside{resultOf{returning(o), 0}}, name, p.info.TypeOf(e))
			return
		}
	case *ast.SliceExpr:
		p.pairs(key, name, e.X, file)
		return
	case *ast.Ident, *ast.SelectorExpr:
		if v := p.variable(e); v != nil {
			p.same(key, inside{v}, name, v.Type())
			return
		}
	}
	if array, ok := itemType(p.info.TypeOf(e)).(*types.Array); ok {
		for i := range array.Len() {
			p.at(nth{key, i}, name).data = "it is from " + types.ExprString(e)
		}
	}
}

// same takes the arrays of one list to another.
func (p *program) same(key, from any, name string, t types.Type) {
	for i := range itemType(t).Underlying().(*types.Array).Len() {
		if from != key {
			to := p.at(nth{key, i}, fmt.Sprintf("%s[%d]", name, i))
			to.from = append(to.from, origin{place: p.at(nth{from, i}, name)})
		}
	}
}

// fill takes what is in an array to the places of another, one by one.
func (p *program) fill(key any, name string, e ast.Expr, file string) {
	for i := range p.info.TypeOf(e).Underlying().(*types.Array).Len() {
		to := p.at(nth{key, i}, fmt.Sprintf("%s[%d]", name, i))
		if literal, ok := ast.Unparen(e).(*ast.CompositeLit); ok {
			if i < int64(len(literal.Elts)) {
				to.from = append(to.from, origin{expr: literal.Elts[i], file: file})
			}
		} else if v := p.variable(e); v != nil {
			to.from = append(to.from, origin{place: p.at(nth{v, i}, v.Name())})
		} else {
			to.data = "it is from " + types.ExprString(e)
		}
	}
}

// pour takes what is in a container to another.
func (p *program) pour(to *place, e ast.Expr, file string) {
	add := func(e ast.Expr) { to.from = append(to.from, origin{expr: e, file: file}) }
	switch e := ast.Unparen(e).(type) {
	case *ast.CompositeLit:
		for _, item := range e.Elts {
			if pair, ok := item.(*ast.KeyValueExpr); ok {
				item = pair.Value
			}
			add(item)
		}
		return
	case *ast.Ident:
		if e.Name == "nil" {
			return
		}
	case *ast.CallExpr:
		switch _, name := p.callee(e); name {
		case "make":
			return
		case "append":
			p.pour(to, e.Args[0], file)
			for _, item := range e.Args[1:] {
				if e.Ellipsis.IsValid() {
					p.pour(to, item, file)
				} else {
					add(item)
				}
			}
			return
		}
	}
	if from := p.items(e); from == nil {
		to.data = "it is filled by " + types.ExprString(e)
	} else if from != to {
		to.from = append(to.from, origin{place: from})
	}
}

// isDrawn is a field of another package that Viva draws: the name of a line in a chart.
func (p *program) isDrawn(field types.Object) bool {
	return field != nil && field.Pkg() != nil && field.Pkg().Name() == "plot" && field.Name() == "Name"
}

func (p *program) set(to, e ast.Expr, file string) {
	if p.isDrawn(p.object(to)) {
		p.shown = append(p.shown, shown{e, file})
		return
	}
	if item, ok := ast.Unparen(to).(*ast.IndexExpr); ok {
		if in := p.items(item.X); in != nil && isString(p.info.TypeOf(e)) {
			in.from = append(in.from, origin{expr: e, file: file})
		}
	} else if v := p.variable(to); v != nil {
		p.flow(v, v.Name(), v.Type(), e, file)
	}
}

func (p *program) assign(n *ast.AssignStmt, file string) {
	if len(n.Lhs) == len(n.Rhs) {
		for i := range n.Lhs {
			p.set(n.Lhs[i], n.Rhs[i], file)
		}
		return
	}
	call, _ := ast.Unparen(n.Rhs[0]).(*ast.CallExpr)
	for i, to := range n.Lhs {
		v := p.variable(to)
		if v == nil || !isString(v.Type()) {
			continue
		}
		at := p.at(v, v.Name())
		if call == nil { // text, ok := names[key]
			at.from = append(at.from, origin{expr: n.Rhs[0], file: file})
		} else if o, name := p.callee(call); o != nil && o.Pkg() == p.pkg {
			at.from = append(at.from, origin{place: p.at(resultOf{returning(o), i}, name+"()")})
		} else {
			at.data = "it is from " + name
		}
	}
}

func (p *program) loop(n *ast.RangeStmt, file string) {
	for i, e := range []ast.Expr{n.Key, n.Value} {
		if e == nil {
			continue
		}
		v := p.variable(e)
		if v != nil && i == 1 && isPairs(p.info.TypeOf(n.X)) {
			p.pairs(v, v.Name(), n.X, file)
			continue
		}
		if v == nil || !isString(v.Type()) {
			continue
		}
		to := p.at(v, v.Name())
		from := p.items(n.X)
		if i == 0 || from == nil {
			to.data = "it is a key or from " + types.ExprString(n.X)
			continue
		}
		if literal, ok := ast.Unparen(n.X).(*ast.CompositeLit); ok {
			p.pour(from, literal, file)
		}
		to.from = append(to.from, origin{place: from})
	}
}

func (p *program) literal(n *ast.CompositeLit, file string) {
	t := p.info.TypeOf(n)
	if t == nil {
		return
	}
	if pointer, ok := t.Underlying().(*types.Pointer); ok {
		t = pointer.Elem()
	}
	fields, ok := t.Underlying().(*types.Struct)
	if !ok {
		if isString(itemType(t)) {
			p.pour(p.at(inside{n}, "{}[]"), n, file)
		}
		return
	}
	for i, e := range n.Elts {
		var field *types.Var
		if pair, ok := e.(*ast.KeyValueExpr); ok {
			field, e = p.variable(pair.Key), pair.Value
			if p.isDrawn(p.object(pair.Key)) {
				p.shown = append(p.shown, shown{e, file})
			}
		} else if field = fields.Field(i).Origin(); field.Pkg() != p.pkg {
			continue
		}
		if field != nil {
			p.flow(field, field.Name(), field.Type(), e, file)
		}
	}
}

func (p *program) compare(e, with ast.Expr) {
	if with != nil {
		if text, ok := p.constantText(with); ok && text == "" {
			return // whether there is one
		}
	}
	if from := p.place(e); from != nil {
		from.compared = true
	}
}

// drawn has the arguments that are drawn, by function. The third of a choice is a function
// that names its values.
var drawn = map[string][]int{
	"ui.Text": {0}, "ui.Textf": {0}, "ui.Wrap": {0}, "ui.Label": {0}, "ui.Heading": {0}, "ui.Badge": {0},
	"ui.Button": {0}, "ui.ButtonBase": {0}, "ui.Checkbox": {1}, "ui.Switch": {1}, "ui.SwitchBase": {1}, "ui.Radio": {2},
	"ui.TextField": {1, 2}, "ui.TextFieldBase": {1, 2}, "ui.TextArea": {1, 2}, "ui.TextAreaBase": {1, 2},
	"base.Box.Tooltip": {0}, "base.Box.Hit": {1}, "base.Box.Label": {0},
	"base.MenuItems.Item": {0}, "base.MenuItems.Sub": {0}, "base.MenuItems.Label": {0},
	"base.Toaster.Show": {0, 1}, "base.Toaster.ShowAction": {0, 1, 3},
}

func (p *program) call(n *ast.CallExpr, file string) {
	o, name := p.callee(n)
	for _, i := range drawn[name] {
		if i < len(n.Args) {
			p.shown = append(p.shown, shown{n.Args[i], file})
		}
	}
	if strings.HasSuffix(name, ".Placeholder") && strings.HasPrefix(name, "base.") {
		p.shown = append(p.shown, shown{n.Args[0], file})
	}
	if name == "ui.Select" || name == "ui.Combobox" {
		names, ok := ast.Unparen(n.Args[2]).(*ast.FuncLit)
		if function := p.object(n.Args[2]); !ok && function != nil {
			p.naming = append(p.naming, naming{function, file, n.Args[2].Pos()})
		}
		if ok {
			ast.Inspect(names.Body, func(n ast.Node) bool {
				if result, ok := n.(*ast.ReturnStmt); ok && len(result.Results) == 1 {
					p.shown = append(p.shown, shown{result.Results[0], file})
				}
				return true
			})
		}
	}
	if o == nil || o.Pkg() != p.pkg {
		return
	}
	signature, ok := o.Type().Underlying().(*types.Signature)
	if !ok {
		return
	}
	last := signature.Params().Len() - 1
	for i, e := range n.Args {
		if function := p.object(e); function != nil && i <= last {
			if _, ok := function.Type().Underlying().(*types.Signature); ok {
				parameter := types.Object(signature.Params().At(i).Origin())
				p.given[parameter] = append(p.given[parameter], function)
			}
		}
		spread := signature.Variadic() && i >= last && !n.Ellipsis.IsValid()
		if spread {
			i = last
		}
		if i > last {
			return
		}
		// Of a function literal the names are those it has, not those of its type.
		for _, parameter := range append(p.params[resultOf{o, i}], signature.Params().At(i).Origin()) {
			if !spread {
				p.flow(parameter, name+" "+parameter.Name(), parameter.Type(), e, file)
			} else if isString(p.info.TypeOf(e)) {
				to := p.at(inside{parameter}, parameter.Name()+"[]")
				to.from = append(to.from, origin{expr: e, file: file})
			}
		}
	}
}

// markJSON says that the fields of a struct are data when it is read from JSON: they come
// from the core or from a file, whatever else is put there.
func (p *program) markJSON(t types.Type, seen map[types.Type]bool) {
	if t == nil || seen[t] {
		return
	}
	seen[t] = true
	switch t := t.(type) {
	case *types.Named:
		p.markJSON(t.Underlying(), seen)
	case *types.Pointer:
		p.markJSON(t.Elem(), seen)
	case *types.Slice:
		p.markJSON(t.Elem(), seen)
	case *types.Map:
		p.markJSON(t.Elem(), seen)
	case *types.Struct:
		tagged := false
		for i := range t.NumFields() {
			tagged = tagged || strings.Contains(t.Tag(i), "json:")
		}
		for i := range t.NumFields() {
			field := t.Field(i).Origin()
			p.markJSON(field.Type(), seen)
			if tagged && field.Pkg() == p.pkg {
				p.at(field, field.Name()).data = "it is read from JSON"
				p.at(inside{field}, field.Name()+"[]").data = "it is read from JSON"
			}
		}
	}
}

// settle finds the places data gets to.
func (p *program) settle() {
	for _, at := range p.places {
		if len(at.from) == 0 && at.data == "" {
			at.data = "nothing is known of it"
		}
	}
	p.settled = true
	for changed := true; changed; {
		changed = false
		// Asking for a place can add one, which is data then and needs no look.
		all := make([]*place, 0, len(p.places))
		for _, at := range p.places {
			all = append(all, at)
		}
		for _, at := range all {
			for _, from := range at.from {
				if at.data != "" {
					break
				}
				if from.place != nil {
					if from.place.data != "" {
						at.data = fmt.Sprintf("%s: %s", from.place.name, from.place.data)
					}
				} else {
					at.data = p.dataIn(from.expr)
				}
				changed = changed || at.data != ""
			}
		}
	}
}

// dataIn says why an expression can be something else than a text of the client.
func (p *program) dataIn(e ast.Expr) string {
	e = ast.Unparen(e)
	if _, ok := p.constantText(e); ok {
		return ""
	}
	if call, ok := e.(*ast.CallExpr); ok {
		switch _, name := p.callee(call); name {
		case "fmt.Sprintf", "tr", "trf", "trIn":
			return "" // it is translated where it is made
		case "cmp.Or", "firstText":
			for _, one := range call.Args {
				if why := p.dataIn(one); why != "" {
					return why
				}
			}
			return ""
		}
	}
	if from := p.place(e); from == nil {
		return "it can be " + types.ExprString(e)
	} else if from.data != "" {
		return from.name + ": " + from.data
	}
	return ""
}

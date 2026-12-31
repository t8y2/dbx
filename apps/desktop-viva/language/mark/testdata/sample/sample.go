package main

import (
	"fmt"

	"github.com/vivaui/viva/ui"
)

func main() {}

func tr(text string) string                 { return text }
func trf(text string, values ...any) string { return fmt.Sprintf(text, values...) }

type table struct {
	Name string `json:"name"`
}

type kind string

const views kind = "Views"

var titles = map[bool]string{true: "Tables", false: "Objects"}

func heading(text string) { ui.Text(text) }

func either(text string) { ui.Text(text) }

func each(draw func(label string)) { draw("From each") }

func sample(t table, count int, err error, of kind) {
	ui.Text("Fields")
	ui.Text(t.Name)
	heading("Columns")
	heading(titles[count > 1])
	either("Rows of")
	either(t.Name)
	ui.Text(fmt.Sprintf("%d rows in %s", count, t.Name))
	ui.Text("Failed: " + err.Error())
	title := "Details"
	if t.Name != "" {
		title = t.Name
	}
	ui.Text(title)
	if of == views { // what is compared stays as it is
		ui.Text(string(of))
	}
	for _, fact := range [][2]string{{"Table", t.Name}, {"Count", fmt.Sprint(count)}} {
		ui.Text(fact[0])
		ui.Text(fact[1])
	}
	each(func(label string) { ui.Text(label) })
	summary := fmt.Sprintf("%d of them", count)
	ui.Text(summary)
	ui.Text("SELECT 1")
	ui.Text("·")
}

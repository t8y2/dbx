package main

import (
	"cmp"
	"errors"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type eventTriggerInfo struct {
	Name     string   `json:"name"`
	Event    string   `json:"event"`
	Owner    string   `json:"owner"`
	Function string   `json:"function"`
	Enabled  string   `json:"enabled"`
	Tags     []string `json:"tags"`
	Comment  string   `json:"comment"`
	Source   string   `json:"source"`
}

// detail is a line of what is known about something.
type detail struct {
	name, value string
	mono        bool
}

// detailsDialog tells what is known about an extension or an event trigger. It follows
// ExtensionDetailsDialog.vue and EventTriggerDetailsDialog.vue.
type detailsDialog struct {
	open       bool
	title      string
	width      float32
	details    []detail
	definition string
	preview    sqlPreview
}

var triggerStates = map[string]string{"O": "Origin", "A": "Always", "R": "Replica", "D": "Disabled"}

// openDetails tells about the extension or event trigger of a node.
func (w *workspace) openDetails(n *treeNode) {
	at, name, trigger := n.at, n.label, n.kind == eventTriggerNode
	w.background.run(func() func() {
		dialog := detailsDialog{open: true, title: "Extension Details", width: 512}
		var err error
		if trigger {
			dialog.title, dialog.width = "Event Trigger Details", 672
			err = dialog.readTrigger(w.core, at, name)
		} else {
			err = dialog.readExtension(w.core, at, name)
		}
		return func() {
			if err != nil {
				w.reportOperation(err)
				return
			}
			w.admin.details = dialog
			w.admin.details.preview.show(dialectFor(w.databaseType(at)), dialog.definition)
		}
	})
}

func (d *detailsDialog) readExtension(core *coreSession, at target, name string) error {
	var extensions []extensionInfo
	if err := core.call("tree.extensions", at, &extensions); err != nil {
		return err
	}
	i := slices.IndexFunc(extensions, func(e extensionInfo) bool { return e.Name == name })
	if i < 0 {
		return errors.New("the extension no longer exists")
	}
	e := extensions[i]
	d.details = []detail{
		{name: tr("Extension name"), value: e.Name}, {name: tr("Version"), value: e.Version}, {name: tr("Schema"), value: e.Schema},
		{name: tr("Comment"), value: e.Comment},
	}
	return nil
}

func (d *detailsDialog) readTrigger(core *coreSession, at target, name string) error {
	var t eventTriggerInfo
	err := core.call("admin.eventTrigger", struct {
		target
		Name string `json:"name"`
	}{at, name}, &t)
	if err != nil {
		return err
	}
	d.definition = t.Source
	d.details = []detail{
		{name: tr("Name"), value: t.Name}, {name: tr("Event"), value: t.Event, mono: true}, {name: tr("Owner"), value: t.Owner},
		{name: tr("Function"), value: t.Function, mono: true}, {name: tr("Enabled"), value: cmp.Or(tr(triggerStates[t.Enabled]), t.Enabled)},
		{name: tr("Tags"), value: cmp.Or(strings.Join(t.Tags, ", "), "ALL")}, {name: tr("Comment"), value: t.Comment},
	}
	return nil
}

func (d *detailsDialog) declare() {
	if !d.open {
		return
	}
	closeID := dialogPart("details", "leave")
	leave := false
	dismissed, closed := dialog{title: tr(d.title), icon: &lucide.Package, tint: violet500, width: d.width, focus: closeID}.declare(func() {
		ui.Column().FillWidth().Radius(6).Border(1, hairline).Clip().Children(func() {
			for i, line := range d.details {
				ui.KeyInt(i)
				row := ui.Row().FillWidth().PadX(12).PadY(10).Items(ui.Start)
				if i < len(d.details)-1 {
					row.PadBottom(11).DrawOver(drawLowerEdge)
				}
				row.Children(func() {
					ui.Text(line.name).FontSize(14).LineHeight(20).Color(mutedInk).Width(112).Shrink(0)
					value := ui.Wrap(cmp.Or(line.value, "-")).FontSize(14).LineHeight(20).Color(ink).Basis(0).Grow(1)
					if i == 0 {
						value.Weight(gfx.WeightMedium)
					}
					if line.mono {
						value.FontSize(12).Mono()
					}
				})
			}
		})
		if d.definition != "" {
			ui.Text(tr("Definition")).FontSize(12).LineHeight(16).Color(mutedInk).MarginTop(8).MarginBottom(4)
			d.preview.declareText(true, 256)
		}
	}, func() {
		ui.Spacer()
		leave = textButton(tr("Close"), outlineButton, nil).Hit(closeID, tr("Close")).Clicked()
	})
	if leave || dismissed || closed {
		d.open = false
	}
}

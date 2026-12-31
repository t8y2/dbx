package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// virtualKey is the button for the columns that tell the rows of a table without a key
// apart. Only the user can know them.
type virtualKey struct {
	open   bool
	chosen []string
}

// rowKeyOf names a table in workspace.rowKeys.
func rowKeyOf(object objectRequest) string {
	key, _ := json.Marshal([]string{object.ConnectionID, object.Database, object.Schema, object.Name})
	return string(key)
}

// rowKeyFile is where they are kept. The web client has them in the browser's storage, so
// there is nothing of the core's to share.
func rowKeyFile(stateDir string) string { return filepath.Join(stateDir, "viva-row-keys.json") }

func readRowKeys(stateDir string) (map[string][]string, error) {
	keys := map[string][]string{}
	data, err := os.ReadFile(rowKeyFile(stateDir))
	if errors.Is(err, fs.ErrNotExist) {
		return keys, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &keys)
	}
	return keys, err
}

func (w *workspace) saveRowKeys() error {
	data, err := json.Marshal(w.rowKeys)
	if err == nil {
		err = os.WriteFile(rowKeyFile(filepath.Dir(w.panes.file.path)), data, 0o600)
	}
	return err
}

// set keeps the columns, or forgets them when there are none, and reads the rows again.
func (k *virtualKey) set(t *tablePage, columns []string) {
	w, title := t.tab.workspace, "Virtual unique key saved. Reloading the result."
	k.open = false
	if w.rowKeys == nil {
		w.rowKeys = map[string][]string{}
	}
	if w.rowKeys[rowKeyOf(t.object)] = columns; len(columns) == 0 {
		delete(w.rowKeys, rowKeyOf(t.object))
		title = "Virtual unique key cleared. Reloading the result."
	}
	if err := w.saveRowKeys(); err != nil {
		w.toaster.Show(tr("Could not save the virtual unique key."), err.Error(), ui.ToastError)
	} else {
		w.toaster.Show(tr(title), "", ui.ToastDefault)
	}
	t.stale = true
	t.refresh()
}

func (k *virtualKey) declare(t *tablePage) {
	if t.info == nil || !t.info.Unkeyed {
		return
	}
	pane := &t.tab.results
	named := t.info.Table.PrimaryKeys
	idle := !pane.loading && !pane.saving && pane.allPending() == 0
	color := cautionInk
	if len(named) > 0 {
		color = ink
	}
	button := pane.actionButton("Virtual Key", lucide.KeyRound, faint(color, idle)).Disabled(!idle)
	if len(named) > 0 {
		button.Background(accent)
	}
	if button.Clicked() {
		if k.open = !k.open; k.open {
			k.chosen = slices.Clone(named)
		}
	}
	ui.Popover(button, &k.open, ui.PopoverSpec{Width: 320, Align: ui.Start, NoPadding: true, Instant: true, Radius: 6, Offset: 4}, func() {
		ui.Column().FillWidth().Children(func() { k.declareColumns(t, named) }) // closer together than a popover sets its content
	})
	if t.info.Keyless {
		badge := ui.Row().Height(20).Shrink(0).PadX(6).Gap(4).Radius(6).Border(1, cautionLine).Background(cautionFill).Items(ui.Center)
		badge.Hit(ui.ID(), tr("No stable row identifier")).Tooltip(tr("Set a virtual unique key if suitable columns exist. Otherwise, updates and deletes use all original row values in the WHERE clause, and exact duplicate rows may be affected together."))
		badge.Children(func() {
			ui.Icon(lucide.KeyRound).Size(12, 12).Color(cautionInk)
			if !pane.tight {
				ui.Text(tr("No stable row identifier")).FontSize(12).Weight(gfx.WeightMedium).Color(cautionInk)
			}
		})
	}
}

func (k *virtualKey) declareColumns(t *tablePage, named []string) {
	ui.Column().FillWidth().PadX(12).PadY(10).Gap(4).Children(func() {
		ui.Text(tr("Virtual Unique Key")).FontSize(14).Weight(gfx.WeightSemibold)
		ui.Wrap(tr("Choose the columns DBX should use to identify one row.")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
	})
	rule()
	ui.Row().FillWidth().PadX(12).PadY(8).Gap(8).Background(cautionFill).Children(func() {
		ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(cautionInk)
		ui.Wrap(tr("DBX cannot verify this constraint. The selected columns must be unique and should not contain NULL values, or reads, updates, and deletes may affect the wrong rows.")).
			Basis(0).Grow(1).FontSize(12).LineHeight(16).Color(cautionInk)
	})
	rule()
	ui.Scroll().FillWidth().MaxHeight(256).Children(func() {
		ui.Column().FillWidth().Pad(6).Children(func() {
			for i, column := range t.info.Table.Columns {
				ui.KeyInt(i)
				at := slices.Index(k.chosen, column.Name)
				row := ui.ButtonBase(column.Name).FillWidth().Height(28).PadX(8).Gap(8).Radius(4).Items(ui.Center).Justify(ui.Start).Hover(ui.Look{}.Background(accent))
				row.Children(func() {
					checked := at >= 0
					ui.Checkbox(&checked, "").Size(14, 14).Unselectable()
					ui.Text(column.Name).FontSize(12).Mono().Ellipsis().Basis(0).Grow(1)
					if column.Nullable {
						ui.Text(tr("NULL")).FontSize(10).Color(mutedInk)
					}
				})
				switch {
				case !row.Clicked():
				case at >= 0:
					k.chosen = slices.Delete(k.chosen, at, at+1)
				default:
					k.chosen = append(k.chosen, column.Name)
				}
			}
		})
	})
	rule()
	ui.Row().FillWidth().PadX(12).PadY(8).Items(ui.Center).Children(func() {
		if len(named) > 0 && builderCommand("Clear", nil).Clicked() {
			ui.After(func() { k.set(t, nil) })
		}
		ui.Spacer()
		if builderApply("Apply and Reload", len(k.chosen) > 0).Clicked() {
			ui.After(func() { k.set(t, k.inOrder(t)) })
		}
	})
}

// inOrder are the chosen columns in the order of the table.
func (k *virtualKey) inOrder(t *tablePage) []string {
	var columns []string
	for _, column := range t.info.Table.Columns {
		if slices.Contains(k.chosen, column.Name) {
			columns = append(columns, column.Name)
		}
	}
	return columns
}

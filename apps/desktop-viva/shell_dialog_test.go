package main

import (
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

// The dialog that confirms opens with the keyboard on Cancel, also when the button that
// opened it has the same label as the one that confirms.
func TestAConfirmationOpensOnCancel(t *testing.T) {
	asking := false
	page := ui.NewPage(ui.PageConfig{View: func() {
		if !asking {
			dialog{title: "Privileges", width: 400}.declare(func() {}, func() {
				if textButton("Revoke", outlineButton, nil).Clicked() {
					ui.After(func() { asking = true })
				}
				textButton("Grant", primaryButton, nil)
			})
			return
		}
		cancelID := dialogPart("review", "cancel")
		dialog{title: "Review", width: 400, focus: cancelID}.declare(func() {}, func() {
			textButton("Cancel", outlineButton, nil).Hit(cancelID, "Cancel")
			textButton("Revoke", dangerButton, nil)
		})
	}})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 600, Height: 400, Invalidator: new(app.Invalidator)}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	for _, hit := range driver.Snapshot().Hits {
		if hit.Label == "Revoke" && hit.Role == gfx.RoleButton {
			if err := driver.Click(hit.Bounds.X+5, hit.Bounds.Y+5); err != nil {
				t.Fatal(err)
			}
			break
		}
	}
	after := driver.Snapshot()
	for _, hit := range after.Hits {
		if hit.ID == after.Focused && hit.Label != "Cancel" {
			t.Errorf("the confirmation opened with the keyboard on %q", hit.Label)
		}
	}
	if !asking || after.Focused.IsZero() {
		t.Errorf("asking %v, keyboard on %v", asking, after.Focused)
	}
}

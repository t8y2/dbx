package main

import "github.com/vivaui/viva/ui"

// chrome is the surface of the window's bars.
var chrome = ui.RGB(250, 250, 250)

// declareToolbar is the bar across the top of the window.
func (w *workspace) declareToolbar() {
	ui.Row().FillWidth().Height(40).Shrink(0).PadX(14).Items(ui.Center).Background(chrome).Children(func() {
		ui.Text("DBX").FontSize(14).Bold()
	})
}

// declareTabBar is the row of open tabs above the active one.
func (w *workspace) declareTabBar() {
	ui.Row().FillWidth().Height(36).Shrink(0).Gap(4).PadX(12).Items(ui.Center).Background(ui.RGB(240, 240, 240)).Children(func() {
		for index, tab := range w.tabs {
			ui.KeyInt(tab.id)
			if ui.Button(tab.title).Ghost().Small().Clicked() {
				w.active = index
			}
		}
	})
}

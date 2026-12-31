package main

import "github.com/vivaui/viva/ui"

// sidebar lists the connections and what is in them.
type sidebar struct{}

func (s *sidebar) declare(w *workspace) {
	ui.Column().Width(260).Shrink(0).FillHeight().Pad(12).Gap(10).Background(chrome).Children(func() {
		ui.Text("Connections").FontSize(13).Color(mutedInk)
		for _, connection := range w.connections {
			ui.Text(connection.Name).FontSize(13)
		}
	})
}

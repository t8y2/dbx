package main

import (
	"regexp"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// connectionRows is what the rows of connections in the sidebar have of their own.
type connectionRows struct {
	failed       string // the ID of the connection whose error is shown
	showsFailure bool
	selected     ui.TextSelectionState // of its text
	reconnecting *connection           // asked about
}

// connectionRoot is the row of a connection, or nil.
func (s *sidebar) connectionRoot(id string) *treeNode {
	if s.contents == nil {
		return nil
	}
	for _, root := range s.contents.roots {
		if root.at.ConnectionID == id {
			return root
		}
	}
	return nil
}

// noteFailure shows on the row of a connection why it did not open. No error clears that.
func (s *sidebar) noteFailure(id string, err error) {
	if root := s.connectionRoot(id); root != nil {
		root.failure = ""
		if err != nil && !isCancelled(err) {
			root.failure = err.Error()
		}
		s.stale = true
	}
}

// reportConnection tells that a connection failed, and offers more time if it took too long.
func (w *workspace) reportConnection(id string, err error) {
	if err == nil || isCancelled(err) {
		return
	}
	message := trf("Connection failed: %s", err.Error())
	if !connectionTimedOut(err.Error()) {
		w.toaster.Show(message, "", ui.ToastError)
		return
	}
	if w.sidebar.slow == nil {
		w.sidebar.slow = map[ui.ToastID]string{}
	}
	w.sidebar.slow[w.toaster.ShowAction(message, "", ui.ToastError, tr("Change connection timeout"))] = id
}

var (
	poolTimedOut  = regexp.MustCompile(`\btimeout occurred while creating a new object\b`)
	otherTimedOut = regexp.MustCompile(`\b(?:pool\s+checkout|checkout|metadata|loading|health check|cancel request)\b`)
	openTimedOut  = regexp.MustCompile(`(?s)\b(?:connection|connect|handshake)\b.{0,80}\b(?:timed out|timeout expired|timeout exceeded|time-out)\b|\b(?:timed out|timeout expired|timeout exceeded|time-out)\b.{0,80}\b(?:connection attempt|connect|handshake)\b`)
)

// connectionTimedOut tells a connection that did not open in time from a query that took too
// long (queryError.ts).
func connectionTimedOut(message string) bool {
	message = strings.ToLower(message)
	return poolTimedOut.MatchString(message) || !otherTimedOut.MatchString(message) && openTimedOut.MatchString(message)
}

// declareConnectionFailure is the sign that a connection did not open. It shows the error.
func (s *sidebar) declareConnectionFailure(n *treeNode) {
	id := n.at.ConnectionID
	ui.Key("failure of " + id)
	sign := ui.ButtonBase(tr("Connection error. Click to view details")).Size(16, 16).Shrink(0).Radius(4).
		Hover(ui.Look{}.Background(warning.WithAlpha(0.1))).Tooltip(tr("Connection error. Click to view details"))
	sign.Children(func() { ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(amber500) })
	if sign.Clicked() {
		s.rowState.failed, s.rowState.showsFailure = id, s.rowState.failed != id || !s.rowState.showsFailure
	}
	if s.rowState.failed != id {
		return
	}
	ui.Popover(sign, &s.rowState.showsFailure, ui.PopoverSpec{Side: ui.PopoverTop, Width: 384, Padding: 8}, func() {
		ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
			ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(4).Children(func() {
				ui.Text(tr("Connection error")).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
				ui.Scroll().FillWidth().Height(80).Radius(4).Border(1, hairline).Background(muted.WithAlpha(0.3)).Children(func() {
					ui.TextSelectionArea(&s.rowState.selected).FillWidth().Pad(8).Children(func() {
						ui.Wrap(n.failure).Mono().FontSize(11).LineHeight(16).Color(mutedInk).FillWidth()
					})
				})
			})
			clearing := ui.ButtonBase(tr("Clear connection error")).Height(20).PadX(6).Shrink(0).Items(ui.Center).Radius(4).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
			clearing.Children(func() { ui.Text(tr("Clear connection error")).FontSize(12).Color(mutedInk) })
			if clearing.Clicked() {
				ui.After(func() { s.noteFailure(id, nil) })
			}
		})
	})
}

func (w *workspace) askReconnect(id string) {
	if c := w.connection(id); c != nil {
		asked := *c
		w.sidebar.rowState.reconnecting = &asked
	}
}

func (w *workspace) reconnect(id string) {
	w.background.run(func() func() {
		err := w.core.explained(id, w.core.call("connections.reconnect", connectionRef{id}, new(any)))
		return func() {
			w.metadata.forget(id)
			w.noteOpenConnections()
			root := w.sidebar.connectionRoot(id)
			if err == nil && root != nil && root.loaded {
				w.sidebar.refresh(root)
			}
			w.sidebar.noteFailure(id, err)
			w.reportConnection(id, err)
		}
	})
}

func (w *workspace) declareReconnectQuestion() {
	asked := w.sidebar.rowState.reconnecting
	if asked == nil {
		return
	}
	ui.Key("reconnect")
	cancel, confirmed := false, false
	dismissed, closed := dialog{title: tr("Reconnect"), width: 448}.declare(func() {
		paragraph(trf("Reconnect %s? This replaces the database session and rolls back uncommitted transactions. Open query tabs and their SQL are kept.", asked.Name))
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		confirmed = textButton("Reconnect", dangerButton, nil).Clicked()
	})
	if confirmed {
		w.reconnect(asked.ID)
	}
	if confirmed || cancel || dismissed || closed {
		w.sidebar.rowState.reconnecting = nil
	}
}

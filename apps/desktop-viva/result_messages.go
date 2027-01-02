package main

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// The colors of the parts that say how a query went.
var errorFill, errorLine, errorInk, successFill, successLine, successInk gfx.Color

var _ = themed(func(pick shades) {
	errorFill, errorLine, errorInk = danger.WithAlpha(0.1).Over(paper), danger.WithAlpha(0.3).Over(paper), danger.WithAlpha(0.8)
	successInk = pick(gfx.RGB(0, 122, 85), gfx.RGB(94, 233, 181))
	successFill, successLine = successInk.WithAlpha(0.08).Over(paper), successInk.WithAlpha(0.3).Over(paper)
})

// declareError is why a query failed, in place of its result.
func (p *resultPane) declareError(message string) {
	ui.Column().Fill().PadX(24).Gap(8).Items(ui.Center).Justify(ui.Center).Children(func() {
		faded := danger
		faded.Alpha = 0.5
		ui.Icon(lucide.TriangleAlert).Size(32, 32).Color(faded)
		ui.Text(tr("Query Error")).FontSize(14).Weight(gfx.WeightMedium).Color(danger)
		ui.Scroll().MaxWidth(512).MaxHeight(240).Children(func() {
			ui.TextSelectionArea(&p.details).Children(func() {
				ui.Wrap(message).FontSize(12).Color(errorInk)
			})
		})
		at := p.tab.at
		if current := p.current(); current != nil {
			at = current.at
		}
		if code, hint := oracleHint(message); hint != "" && isOracle(p.tab.workspace.databaseType(at)) {
			ui.Column().MaxWidth(512).FillWidth().Pad(12).Gap(4).Radius(6).Border(1, hairline).Background(barFill).Children(func() {
				ui.Text(code).FontSize(12).Weight(gfx.WeightMedium)
				ui.Wrap(tr(hint)).FontSize(12).Color(mutedInk).FillWidth()
			})
		}
		page := ui.CurrentPage()
		ui.Row().Gap(8).Children(func() {
			if outlined(resultButton("Copy", lucide.Copy, ink)).Clicked() {
				_ = page.WriteClipboardText(message)
				p.say(tr("Copied"))
			}
			shown := -1
			if p.current() != nil {
				shown = p.shown
			}
			p.declareLocate(shown, func(label string, icon gfx.Icon, ink gfx.Color) ui.Box {
				return outlined(resultButton(label, icon, ink))
			})
			if outlined(resultButton("Fix with AI", lucide.Bot, ink)).Clicked() {
				ui.After(func() { p.fixWithAI(message) })
			}
		})
	})
}

// oracleErrors tell what to look at after a common error of Oracle.
var oracleErrors = map[string]string{
	"ORA-00955": "Another object uses this name. Check the current schema and object name.",
	"ORA-00942": "Table or view not found or inaccessible. Check the schema, name and permissions.",
	"ORA-00904": "Invalid identifier. Check column names, aliases and case inside double quotes.",
	"ORA-00001": "Unique constraint violated. Check for duplicate primary keys or unique column values.",
}

// oracleError is the error a message begins with. Codes further on can be of the statement
// or of where it was called from.
var oracleError = regexp.MustCompile(`^(?:Agent RPC error \(-?\d+\):\s*)?(?:java\.sql\.SQL\w*Exception:\s*)?(ORA-\d{5})[:：]`)

func oracleHint(message string) (code, hint string) {
	message = strings.TrimSpace(strings.TrimPrefix(message, "Database agent returned an unclassified error."))
	if found := oracleError.FindStringSubmatch(message); found != nil {
		code = found[1]
	}
	return code, oracleErrors[code]
}

// declareProblem is what went wrong with the result above it, until it is dismissed.
func (p *resultPane) declareProblem() {
	if p.problem.message == "" {
		return
	}
	page := ui.CurrentPage()
	ui.Row().FillWidth().Height(1).Shrink(0).Background(errorLine)
	ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(6).Background(errorFill).Children(func() {
		ui.Row().FillWidth().Height(24).Gap(6).Items(ui.Center).Children(func() {
			ui.Icon(lucide.TriangleAlert).Size(14, 14).Color(danger)
			ui.Text(tr(p.problem.title)).FontSize(12).Weight(gfx.WeightMedium).Color(danger)
			ui.Spacer()
			if resultButton("Copy", lucide.Copy, danger).Clicked() {
				_ = page.WriteClipboardText(p.problem.message)
				p.say(tr("Copied"))
			}
			if ui.ButtonBase(tr("Dismiss")).Size(24, 24).Radius(6).Items(ui.Center).Justify(ui.Center).
				Hover(ui.Look{}.Background(danger.WithAlpha(0.15))).Children(func() {
				ui.Icon(lucide.X).Size(14, 14).Color(danger)
			}).Clicked() {
				p.problem.message = ""
			}
		})
		ui.Scroll().FillWidth().MaxHeight(160).Children(func() {
			ui.TextSelectionArea(&p.details).FillWidth().Children(func() {
				ui.Wrap(p.problem.message).FontSize(12).Mono().LineHeight(19.5).Color(errorInk)
			})
		})
	})
}

// declareEmpty is over a grid with no rows to show, which a super table that was not read
// explains in its own words.
func declareEmpty(filtered, awaitsCondition bool) {
	icon, title, hint := lucide.Inbox, "No data", "This result set has no records."
	if awaitsCondition {
		hint = "Super tables are not scanned automatically. Enter a tag or time condition in the filter bar to query rows."
	}
	if filtered {
		icon, title, hint = lucide.SearchX, "No rows match the filter", "Adjust the search text or row status filter."
	}
	ui.Column().Absolute().Left(0).Right(0).Top(gridHeaderHeight).Bottom(0).Gap(8).Items(ui.Center).Justify(ui.Center).Children(func() {
		faded := mutedInk
		faded.Alpha = 0.5
		ui.Icon(icon).Size(32, 32).Color(faded)
		ui.Text(tr(title)).FontSize(14).Weight(gfx.WeightMedium)
		ui.Text(tr(hint)).FontSize(12).Color(mutedInk)
	})
}

// gridHeaderHeight is the height of the grid's header with a line for the type.
const gridHeaderHeight = 41.2

// declareSummary lists what each statement of the query did.
func (p *resultPane) declareSummary() {
	// A statement that failed has run too.
	finished := 0
	for _, result := range p.results {
		if result.ran || result.Error != "" {
			finished++
		}
	}
	percent := int(math.Round(float64(finished) * 100 / float64(max(len(p.results), 1))))
	ui.Column().Fill().Children(func() {
		ui.Column().FillWidth().Shrink(0).PadX(12).PadY(8).Gap(8).Children(func() {
			ui.Row().FillWidth().Gap(12).Items(ui.Center).Children(func() {
				ui.Text(tr("Execution finished")).FontSize(12).Weight(gfx.WeightMedium)
				ui.Text(fmt.Sprintf("%d / %d", finished, len(p.results))).FontSize(12).Color(mutedInk)
				ui.Spacer()
				ui.Text(fmt.Sprintf("%d%%", percent)).FontSize(12).Color(mutedInk)
			})
			ui.Row().FillWidth().Height(6).Radius(3).Background(accent).Children(func() {
				ui.Row().FillHeight().WidthPercent(float32(percent)).Radius(3).Background(primaryInk)
			})
		})
		rule()
		p.declareRecovery()
		summaryRow(33, func(cell func(width float32, end bool, text string)) {
			cell(64, false, trIn("executionSummary.statement", "Statement"))
			cell(0, false, trIn("executionSummary.sql", "SQL"))
			cell(110, false, trIn("executionSummary.status", "Status"))
			cell(110, true, trIn("executionSummary.rows", "Rows"))
			cell(90, true, trIn("executionSummary.time", "Time"))
		})
		rule()
		ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
			for i, result := range p.results {
				ui.KeyInt(i)
				p.declareStatement(i, result)
			}
		})
		ui.Text(tr("Click a row to preview its SQL; double-click to focus it in the editor.")).
			FontSize(11).Color(mutedInk).PadX(12).PadY(8).Shrink(0)
	})
}

func summaryRow(height float32, cells func(cell func(width float32, end bool, text string))) {
	ui.Row().FillWidth().Height(height).Shrink(0).PadX(12).Items(ui.Center).Children(func() {
		cells(func(width float32, end bool, text string) {
			box := ui.Text(text).FontSize(12).Weight(gfx.WeightMedium).Color(mutedInk)
			if width == 0 {
				box = box.Basis(0).Grow(1)
			} else {
				box = box.Width(width).Shrink(0)
			}
			if end {
				box.TextEnd()
			}
		})
	})
}

func (p *resultPane) declareStatement(index int, r *statementResult) {
	height := float32(36)
	if r.Error != "" {
		height = 54
	}
	row := ui.ButtonBase(r.SQL).FillWidth().Height(height).Shrink(0).PadX(12).Items(ui.Center).Justify(ui.Start).
		Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4))).Focus(focusLook())
	row.Children(func() {
		ui.Text("#" + strconv.Itoa(index+1)).FontSize(12).Color(mutedInk).Width(64).Shrink(0)
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(2).Children(func() {
			ui.Text(strings.Join(strings.Fields(r.SQL), " ")).FontSize(12).Mono().Ellipsis()
			if r.Error != "" {
				p.declareStatementError(index, r.summaryError())
			}
		})
		ui.Row().Width(110).Shrink(0).Children(func() {
			label, fill, line, text := trIn("executionSummary.statuses.success", "Success"), successFill, successLine, successInk
			icon := lucide.Check
			switch {
			case r.Error != "":
				label, fill, line, text = trIn("executionSummary.statuses.error", "Error"), errorFill, errorLine, danger
				icon = lucide.X
			case !r.ran:
				label, fill, line, text = trIn("executionSummary.statuses.skipped", "Not run"), accent, hairline, mutedInk
				icon = lucide.SquareDashed
			}
			ui.Row().Height(20).PadX(8).Gap(4).Radius(10).Border(1, line).Background(fill).Items(ui.Center).Children(func() {
				ui.Icon(icon).Size(12, 12).Color(text)
				ui.Text(label).FontSize(11).Weight(gfx.WeightMedium).Color(text)
			})
		})
		rows, took := "—", "—"
		if r.ran || r.Error != "" {
			rows, took = strconv.Itoa(r.rowCount()), tr(duration(r.result.ExecutionMS))
		}
		ui.Text(rows).FontSize(12).FontFace(gridFace).Width(110).Shrink(0).TextEnd()
		ui.Text(took).FontSize(12).FontFace(gridFace).Width(90).Shrink(0).TextEnd()
	})
	switch {
	case row.DoubleClicked():
		if at, _, _, ok := p.errorPlace(index); ok {
			p.tab.editor.goToError(at)
		} else {
			p.previewStatement(index, true)
		}
	case row.Clicked():
		p.previewStatement(index, false)
	}
}

// rowCount is what the summary counts of a statement that ran. The web client holds the
// message of a failed one as a row of its result, and counts that.
func (r *statementResult) rowCount() int {
	switch {
	case r.Error != "":
		return 1
	case r.hasRows():
		return len(r.result.Rows)
	}
	return int(r.result.AffectedRows)
}

// summaryError is what the summary says of a failed statement.
func (r *statementResult) summaryError() string {
	if r.ErrorStage == "" {
		return r.Error
	}
	return trf("Database returned an SQL error (stage: %s).", r.ErrorStage) + "\n\n" + r.Error
}

// declareStatementError is the line of a statement that failed: where the error is, what
// it says, and the ways to go there and to copy it.
func (p *resultPane) declareStatementError(index int, message string) {
	ui.Row().FillWidth().Gap(4).Items(ui.Center).Children(func() {
		if _, line, column, ok := p.errorPlace(index); ok {
			ui.Row().Height(16).PadX(4).Shrink(0).Radius(4).Border(1, danger.WithAlpha(0.3)).Background(danger.WithAlpha(0.05)).
				Items(ui.Center).Children(func() {
				ui.Text(trf("line %d, col %d", line, column)).FontSize(11).Color(danger)
			})
		}
		ui.Text(strings.Join(strings.Fields(message), " ")).FontSize(11).Color(danger).Ellipsis().Shrink(1).MinWidth(0)
		p.declareLocate(index, func(label string, icon gfx.Icon, _ gfx.Color) ui.Box { return iconButton(label, icon) })
		page := ui.CurrentPage()
		if iconButton("Copy", lucide.Copy).Clicked() {
			_ = page.WriteClipboardText(message)
			p.say(tr("Copied"))
		}
	})
}

// declareMessages lists what the server said while the statements ran.
func (p *resultPane) declareMessages() {
	ui.Scroll().Fill().Children(func() {
		ui.TextSelectionArea(&p.details).FillWidth().Pad(12).Gap(8).Children(func() {
			for i, result := range p.results {
				for j, message := range result.result.Messages {
					ui.KeyInt(i*1000 + j)
					ui.Row().FillWidth().Gap(8).Items(ui.Start).Children(func() {
						ui.Row().Height(18).PadX(8).Radius(9).Border(1, hairline).Items(ui.Center).Children(func() {
							ui.Text(message.Severity).FontSize(10).Mono().Color(mutedInk)
						})
						ui.Column().Basis(0).Grow(1).Gap(2).Children(func() {
							ui.Wrap(message.Message).FontSize(12).Mono()
							for _, more := range [][2]string{{"Detail", message.Detail}, {"Hint", message.Hint}, {"Code", message.Code}} {
								if more[1] != "" {
									ui.Key(more[0])
									ui.Wrap(tr(more[0]) + ": " + more[1]).FontSize(11).Mono().Color(mutedInk)
								}
							}
						})
					})
				}
			}
		})
	})
}

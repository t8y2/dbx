package main

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// declareScript shows the script in the editor of the review, where the user can change it.
func (e *sourceEditor) declareScript() {
	e.stored = e.text() // Mod+S of a source editor has nothing to save here
	e.declare()
}

// reviewed are the objects of the script in the order it has them.
func (r *schemaRun) reviewed() []*comparedObject {
	var objects []*comparedObject
	for _, object := range r.of(r.routines) {
		if selected, _ := tickState([]*comparedObject{object}); selected > 0 {
			objects = append(objects, object)
		}
	}
	order := []compareOperation{createObject, modifyObject, deleteObject}
	slices.SortStableFunc(objects, func(a, b *comparedObject) int {
		return cmp.Compare(slices.Index(order, a.Operation), slices.Index(order, b.Operation))
	})
	return objects
}

func operationName(operation compareOperation) string {
	switch operation {
	case createObject:
		return trIn("diff.create", "Create")
	case deleteObject:
		return trIn("diff.delete", "Delete")
	}
	return trIn("diff.modify", "Modify")
}

// declareCounts is how many objects are created, changed and dropped.
func (r *schemaRun) declareCounts(size float32) {
	counts := map[compareOperation]int{}
	for _, object := range r.chosen() {
		counts[object.Operation]++
	}
	count := func(operation compareOperation) {
		ui.Text(fmt.Sprintf("%s: %d", operationName(operation), counts[operation])).FontSize(size).Color(operationIcons[operation].color)
	}
	count(createObject)
	count(modifyObject)
	count(deleteObject)
}

func destructiveNote(count int) string {
	return trf("%d destructive operation(s) detected; explicit confirmation is required", count)
}

func (r *schemaRun) declareReview() {
	if sql := r.editor.text(); sql != r.checked {
		r.checked = sql
		r.findDestructive()
	}
	ui.Row().FillWidth().Height(32).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Text(tr("Deploy Review")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		chosen := len(r.chosen())
		smallText("(" + trf("%d selected of %d", chosen, chosen) + ")")
		alert := func(text string, tint gfx.Color) {
			ui.Row().Height(20).PadX(8).Gap(4).Radius(4).Items(ui.Center).Background(tint.WithAlpha(0.12)).MinWidth(0).Children(func() {
				ui.Icon(lucide.TriangleAlert).Size(12, 12).Color(tint)
				ui.Text(tr(text)).FontSize(10).Weight(gfx.WeightMedium).Color(tint).Ellipsis()
			})
		}
		if count := len(r.destructive); count > 0 {
			alert(destructiveNote(count), danger)
		} else if count := len(r.warnings()); count > 0 {
			alert(trf("Compatibility warnings: %d", count), warnInk)
		}
		ui.Spacer()
		ui.Row().Gap(12).Shrink(0).Children(func() { r.declareCounts(12) })
	})
	if r.plan.Rollback != "" {
		ui.Row().Shrink(0).Gap(4).Children(func() { r.declareDirection(tr("Deploy"), tr("Rollback")) })
	}
	r.declareIncomplete()
	if r.reviewSplit.Ratio == 0 {
		r.reviewSplit.Ratio = 0.3
	}
	ui.Row().FillWidth().Basis(0).Grow(1).MinHeight(0).Children(func() {
		ui.Scroll().Width(r.reviewSplit.Pos).Shrink(0).FillHeight().Pad(8).Gap(2).Lazy().Children(func() {
			for _, object := range r.reviewed() {
				ui.KeyInt(object.ID)
				r.declareReviewed(object)
			}
		})
		ui.SplitterBase(&r.reviewSplit).Mins(140, 240).Label(tr("Resize the script")).SplitterThickness(4).Draw(func(d *ui.DrawContext) {
			tint := hairline
			if d.State.Hovered || d.State.Pressed || d.State.Focused {
				tint = primaryInk
			}
			d.Canvas.Fill(gfx.Rect{X: d.Rect.X + 1, Y: d.Rect.Y, Width: 2, Height: d.Rect.Height}, tint)
		})
		ui.Column().Basis(0).Grow(1).MinWidth(0).FillHeight().Children(r.editor.declareScript)
	})
}

func (r *schemaRun) declareReviewed(object *comparedObject) {
	operation, kind := operationIcons[object.Operation], comparedIcons[object.Kind]
	ui.Row().FillWidth().Height(28).Shrink(0).PadX(8).Gap(8).Items(ui.Center).Children(func() {
		ui.Icon(*operation.icon).Size(14, 14).Shrink(0).Color(operation.color)
		ui.Icon(*kind.icon).Size(14, 14).Shrink(0).Color(kind.color)
		ui.Text(object.label(object.Name)).FontSize(12).Color(ink).Ellipsis()
		if len(object.parts) > 0 {
			selected, total := tickState([]*comparedObject{object})
			ui.Textf("%d/%d", selected, total).FontSize(10).Shrink(0).Color(mutedInk)
		}
		ui.Spacer()
		ui.Text(operationName(object.Operation)).FontSize(10).Shrink(0).Color(mutedInk)
	})
}

// declareQuestions are the last question before the script runs, and what came of it.
func (r *schemaRun) declareQuestions(w *workspace) {
	r.declareConfirm(w)
	r.declareOutcome()
}

func (r *schemaRun) declareConfirm(w *workspace) {
	if !r.confirming {
		return
	}
	cancelID := dialogPart("deploy question", "cancel")
	cancel, agreed := false, false
	alone := w.databaseType(r.target) == "clickhouse" // which has no transactions
	frame := dialog{name: "deploy question", title: tr("Final Confirmation"), icon: &lucide.TriangleAlert, danger: true, width: 520, focus: cancelID}
	dismissed, closed := frame.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(tr("You are about to deploy the following changes to the target database")).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			ui.Column().FillWidth().Pad(12).Gap(4).Radius(4).Background(muted).Children(func() {
				line := func(label, value string) {
					if value != "" {
						ui.Wrap(tr(label) + ": " + value).FontSize(12).LineHeight(16).Mono().Color(ink).FillWidth()
					}
				}
				if c := w.connection(r.target.ConnectionID); c != nil {
					line("Target Connection", c.Name)
					line("Target Server", fmt.Sprintf("%s:%d (%s)", cmp.Or(c.Host, "-"), c.Port, c.DatabaseType))
				}
				line("Database Version", cmp.Or(r.version, w.schemaCompare.to.version))
				line("Target Database", r.target.Database)
				line("Target Schema", cmp.Or(r.target.Schema, "-"))
			})
			ui.Row().Gap(16).Children(func() { r.declareCounts(14) })
			if alone {
				ui.Row().FillWidth().Pad(12).Radius(4).Border(1, cancelledFill.WithAlpha(0.4)).Background(cancelledFill.WithAlpha(0.08)).Children(func() {
					count := len(r.chosen())
					smallCheck(&r.agreedAlone, trf("Save %d pending change(s) one by one. If one fails, earlier successful changes will not be rolled back.", count))
				})
			}
			if len(r.destructive) > 0 {
				ui.Column().FillWidth().Pad(12).Gap(6).Radius(4).Border(1, danger.WithAlpha(0.4)).Background(danger.WithAlpha(0.06)).Children(func() {
					ui.Wrap(destructiveNote(len(r.destructive))).FontSize(12).LineHeight(16).Weight(gfx.WeightSemibold).Color(danger).FillWidth()
					ui.Scroll().FillWidth().MaxHeight(128).Gap(4).Lazy().Children(func() {
						for i, d := range r.destructive {
							ui.KeyInt(i)
							text := fmt.Sprintf("%s %s: %s", strings.ToUpper(d.Action), d.Object, strings.Join(strings.Fields(d.Statement), " "))
							ui.Text(text).FontSize(12).LineHeight(16).Shrink(0).Mono().Color(danger).Ellipsis().EllipsisTooltip(true)
						}
					})
				})
			}
			ui.Row().FillWidth().Pad(12).Gap(8).Radius(4).Border(1, cancelledFill.WithAlpha(0.4)).Background(cancelledFill.WithAlpha(0.08)).Items(ui.Start).Children(func() {
				box := ui.ToggleBase(&r.keepGoing, trIn("diff.continueOnError", "Continue on error")).Size(16, 16).Shrink(0).Center().Focus(focusLook())
				box.Children(func() { tickBox(r.keepGoing) })
				ui.Column().Basis(0).Grow(1).Gap(4).Children(func() {
					ui.Text(trIn("diff.continueOnError", "Continue on error")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(noticeInk)
					ui.Wrap(tr("Runs the script statement by statement: failed statements are skipped so later statements still run; already executed statements are not rolled back.")).
						FontSize(12).LineHeight(16).Color(noticeInk).FillWidth()
				})
			})
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Cancel"), outlineButton, nil).Hit(cancelID, tr("Cancel")).Clicked()
		agreed = enabled(textButton(tr("Confirm Deploy"), dangerButton, nil), !alone || r.agreedAlone).Clicked()
	})
	if agreed {
		ui.After(r.deploy)
	}
	if agreed || cancel || dismissed || closed {
		r.agreedAlone = false // the next time is another question
	}
	r.confirming = !agreed && !cancel && !dismissed && !closed
}

func (r *schemaRun) declareOutcome() {
	outcome := r.outcome
	if outcome == nil {
		return
	}
	done := outcome.Status == "committed"
	frame := dialog{name: "deploy outcome", title: tr("Deploy Failed"), icon: &lucide.TriangleAlert, danger: true, width: 480}
	message := tr("An error occurred during execution")
	switch outcome.Status {
	case "committed":
		frame.title, frame.icon, frame.danger, frame.tint = tr("Deploy Successful"), &lucide.CircleCheck, false, success
		message = tr("SQL script executed successfully on target database")
	case "completed_with_errors":
		frame.title = tr("Deploy finished with failed statements")
		message = trf("Executed %d statements; %d failed. Failed statements were skipped and later statements still ran.", outcome.Executed, len(outcome.Failures))
	case "mixed":
		frame.title = tr("Partially Deployed")
		message = trf("Deployment partially completed. Some statements may already be applied (%d/%d). DDL may not be transactional.", outcome.Executed, outcome.Statements)
	case "rolled_back":
		frame.title, message = tr("Rolled Back"), tr("All changes have been rolled back.")
	}
	cancel, again := false, false
	dismissed, closed := frame.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			ui.Wrap(message).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if done {
				ui.Column().FillWidth().Pad(12).Radius(4).Background(muted).Children(func() {
					ui.Text(trf("Affected Rows: %d", outcome.Rows)).FontSize(12).LineHeight(16).Mono().Color(ink)
					ui.Text(trf("Executed Statements: %d", outcome.Executed)).FontSize(12).LineHeight(16).Mono().Color(ink)
				})
			}
			if outcome.Status == "mixed" {
				warningBox(tr("Some statements may already be applied while others failed. The database may be in an inconsistent state. Review the transaction log and take manual corrective action before retrying."))
			}
			var errors []string
			if outcome.Error != "" {
				errors = append(errors, errorMarker.ReplaceAllString(outcome.Error, ""))
			}
			for _, failure := range outcome.Failures {
				errors = append(errors, trf("Statement %d", failure.Index+1)+"\n"+errorMarker.ReplaceAllString(failure.Error, ""))
			}
			if len(errors) > 0 {
				ui.Scroll().FillWidth().MaxHeight(224).Children(func() { failureLine(strings.Join(errors, "\n\n"), &r.outcomeText) })
			}
		})
	}, func() {
		ui.Spacer()
		cancel = textButton(tr("Close"), outlineButton, nil).Clicked()
		if done {
			again = textButton(tr("Compare again"), primaryButton, nil).Clicked()
		}
	})
	if again {
		ui.After(func() { r.workspace.schemaCompare.again(r.workspace) })
	}
	if again || cancel || dismissed || closed {
		r.outcome = nil
	}
}

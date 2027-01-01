package main

import (
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

type reviewStage uint8

const (
	noReview reviewStage = iota
	previewing
	ownersQuestion
	plainQuestion
	planQuestion
)

// transferReview is what the user agrees to before a transfer writes.
type transferReview struct {
	step    reviewStage
	count   int // tells a review from one the user gave up
	job     transferJob
	preview transferPreview
	sql     sqlPreview
}

const foreignKeyRisk = "The target database does not recheck existing rows when foreign key checks resume. Overwriting a parent table or omitting referenced keys can leave orphaned rows even if the transfer succeeds. DBX does not validate foreign keys after the transfer or warn about missing references."

const snapshotWarning = "This transfer does not share a source transaction snapshot across tables. If the source changes during transfer, tables or pages may reflect different commit times."

// start asks what there is to ask, and then moves the objects.
func (d *dataTransfer) start(w *workspace) {
	if !d.ready() {
		return
	}
	job := d.job()
	if busy := d.busyTables(&job); len(busy) > 0 {
		w.toaster.Show(trf("Another transfer is already writing target table(s): %s", strings.Join(busy, ", ")), "", ui.ToastError)
		return
	}
	w.gate.ask(w, d.to.at, "Data transfer", "", func() { d.look(w, job) })
}

// look has the core say what the transfer would do.
func (d *dataTransfer) look(w *workspace, job transferJob) {
	r := &d.review
	d.failure = ""
	r.count++
	*r = transferReview{step: previewing, count: r.count, job: job}
	count := r.count
	w.background.run(func() func() {
		var preview transferPreview
		err := w.core.call("transfer.preview", job.Request, &preview)
		return func() {
			if !d.open || r.step != previewing || r.count != count {
				return
			}
			if err != nil {
				r.step = noReview
				d.failure = err.Error() // a message may be too short for it
				w.toaster.Show(trf("Could not prepare the transfer: %s", err.Error()), "", ui.ToastError)
				return
			}
			r.preview = preview
			if len(preview.MissingOwners) > 0 {
				r.step = ownersQuestion
				return
			}
			r.confirm(w)
		}
	})
}

func (r *transferReview) summary(w *workspace) string {
	q := &r.job.Request
	name := func(id string) string {
		if c := w.connection(id); c != nil {
			return c.Name
		}
		return ""
	}
	from := endpoint(name(q.SourceConnection), q.SourceDatabase, q.SourceSchema)
	to := endpoint(name(q.TargetConnection), q.TargetDatabase, q.TargetSchema)
	summary := trf("Transfer %d selected objects from %s to %s. Start now?", q.count(), from, to)
	if q.OneTransaction {
		summary += " MySQL InnoDB append only, with foreign key checks enabled. Failure or cancellation rolls back writes to the current table. Committed tables and new structures remain."
	}
	return summary
}

func (r *transferReview) handling() string {
	return strategyLabel(r.job.Request.Content, r.job.Request.strategy())
}

// confirm asks for the last word: with the question about production where the target is
// one, and otherwise with a question of its own.
func (r *transferReview) confirm(w *workspace) {
	q := &r.job.Request
	sql, plan := r.preview.sql(), r.preview.plan(q)
	lines := []string{r.summary(w)}
	if sql == "" {
		lines = append(lines, trf("Target table handling: %s", tr(r.handling())))
		for _, selection := range q.Objects {
			lines = append(lines, strings.Join(selection.Names, ", "))
		}
	} else {
		lines = append([]string{tr(r.handling()), ""}, append(append(lines, plan...), "", sql)...)
	}
	if r.job.SkipChecks {
		lines = append([]string{tr("Temporarily disable foreign key checks on the target"), tr(foreignKeyRisk), ""}, lines...)
	}
	r.step = noReview
	at := target{ConnectionID: q.TargetConnection, Database: q.TargetDatabase, Schema: q.TargetSchema}
	w.gate.askOr(w, at, "Data Transfer", strings.Join(lines, "\n"), func() {
		if r.step = plainQuestion; sql != "" {
			r.step = planQuestion
			kind := ""
			if c := w.connection(q.TargetConnection); c != nil {
				kind = c.DatabaseType
			}
			r.sql.show(dialectFor(kind), sql)
		}
	}, func() { r.run(w) })
}

func (r *transferReview) run(w *workspace) {
	job := r.job
	r.step = noReview
	job.Request.RebuildConfirmed = job.Request.Rebuild
	w.dataTransfer.run(w, job)
}

func (r *transferReview) declare(w *workspace) {
	switch r.step {
	case ownersQuestion:
		r.declareOwners(w)
	case plainQuestion, planQuestion:
		r.declareQuestion(w)
	}
}

func (r *transferReview) declareOwners(w *workspace) {
	frame := dialog{title: tr("Confirm ownership"), width: 520, compact: true, foot: workFoot, focus: dialogPart("transfer owners", "cancel")}
	cancelled, policy := false, ""
	dismissed, closed := frame.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			text := trf("The target database is missing these owner users or roles: %s. Applying the original ownership may fail.", strings.Join(r.preview.MissingOwners, ", "))
			ui.Wrap(text).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			quietBox("Skip will not run object ownership change statements. Table data and other structure synchronization will continue.")
			quietBox(trf("Confirm will reassign objects with missing owners to the target connection user: %s.", r.preview.TargetOwner))
		})
	}, func() {
		ui.Spacer()
		cancelled = workButton("Cancel", outlineButton, nil).Hit(frame.focus, tr("Cancel")).Clicked()
		if workButton("Skip", outlineButton, nil).Clicked() {
			policy = "skip"
		}
		if workButton("Confirm", primaryButton, nil).Clicked() {
			policy = "reassignMissing"
		}
	})
	if policy != "" {
		r.job.Request.Ownership = policy
		r.confirm(w)
	} else if cancelled || dismissed || closed {
		r.step = noReview
	}
}

func quietBox(text string) {
	ui.Row().FillWidth().PadX(12).PadY(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
		ui.Wrap(tr(text)).FontSize(12).LineHeight(16).Color(mutedInk).Basis(0).Grow(1)
	})
}

func (r *transferReview) declareQuestion(w *workspace) {
	frame := dialog{title: trIn("transfer.startConfirmTitle", "Confirm transfer"), width: 420, compact: true, foot: workFoot, focus: dialogPart("transfer question", "cancel")}
	action := primaryButton
	planned := r.step == planQuestion
	if planned {
		frame.title, frame.width, frame.icon, frame.danger, action = tr("Structure transfer plan"), 560, &lucide.TriangleAlert, true, dangerButton
		if r.job.Request.Rebuild {
			frame.title = tr(r.handling())
		}
	}
	cancelled, agreed := false, false
	dismissed, closed := frame.declare(func() {
		ui.Column().FillWidth().Gap(16).Children(func() {
			if planned {
				message := "These are the structure statements this transfer is about to run on the target, shown read-only. DBX re-checks the current target structure when the transfer starts, so a target that changed in the meantime can change what finally runs."
				if r.job.Request.Rebuild {
					message = "Rebuilding replaces the selected target tables, their existing rows, and target-only metadata. Review the actual targets, backup names, and SQL. Once backups are cleaned up, they cannot be used for recovery."
				}
				ui.Wrap(tr(message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
				ui.Scroll().FillWidth().MaxHeight(160).Children(func() {
					ui.Wrap(strings.Join(append([]string{r.summary(w)}, r.preview.plan(&r.job.Request)...), "\n")).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
				})
				r.sql.declare()
			} else {
				ui.Wrap(tr(r.summary(w))).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
				smallText(trf("Target table handling: %s", tr(r.handling())))
			}
			if r.job.SkipChecks {
				warningLine(tr("Temporarily disable foreign key checks on the target") + ". " + tr(foreignKeyRisk))
			}
			if r.job.noSnapshot {
				warningBox(snapshotWarning)
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = workButton("Cancel", outlineButton, nil).Hit(frame.focus, tr("Cancel")).Clicked()
		agreed = workButton("Start Transfer", action, nil).Clicked()
	})
	if agreed {
		ui.After(func() { r.run(w) })
	} else if cancelled || dismissed || closed {
		r.step = noReview
	}
}

// warningBox is a warning without an icon.
func warningBox(text string) {
	ui.Row().FillWidth().PadX(12).PadY(8).Radius(6).Border(1, cancelledFill.WithAlpha(0.3)).Background(cancelledFill.WithAlpha(0.1)).Children(func() {
		ui.Wrap(tr(text)).FontSize(12).LineHeight(16).Color(noticeInk).Basis(0).Grow(1)
	})
}

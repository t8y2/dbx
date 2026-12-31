package main

import (
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// redisDialogs are the dialogs about Redis that belong to the window and not to a tab.
type redisDialogs struct {
	question redisQuestion
	alias    aliasDialog
	docs     map[string]*commandDocs // of each connection, for the editors
}

func (d *redisDialogs) declare(w *workspace) {
	d.question.declare()
	d.alias.declare(w)
}

// redisQuestion asks before a command that takes something away, and shows the command
// (DangerConfirmDialog.vue).
type redisQuestion struct {
	open           bool
	title, message string
	details        string // what it is about
	commands       string // what is sent
	action         string
	proceed        func()
	preview        sqlPreview
}

const (
	redisDeleteMessage  = "This delete operation may be irreversible. Continue?"
	redisCommandMessage = "This Redis command may modify data and cannot be undone automatically. Continue?"
)

func (q *redisQuestion) ask(question redisQuestion) {
	question.open = true
	question.title = firstText(question.title, "Dangerous Operation")
	*q = question
	q.preview.show(dialectFor(""), q.commands)
}

func (q *redisQuestion) declare() {
	if !q.open {
		return
	}
	cancelled, agreed := false, false
	agreeID := dialogPart("redis question", "agree")
	dismissed, closed := dialog{title: tr(q.title), icon: &lucide.TriangleAlert, danger: true, width: 480, focus: agreeID}.declare(func() {
		ui.Column().FillWidth().PadY(16).Gap(12).Children(func() {
			ui.Wrap(tr(q.message)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
			if q.details != "" {
				ui.Scroll().FillWidth().MaxHeight(160).Children(func() {
					ui.Wrap(q.details).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth().OverflowWrap(ui.OverflowWrapAnywhere)
				})
			}
			if q.commands != "" {
				q.preview.declare()
			}
		})
	}, func() {
		ui.Spacer()
		cancelled = textButton("Cancel", outlineButton, nil).Clicked()
		agreed = textButton(q.action, dangerButton, nil).Hit(agreeID, tr(q.action)).Clicked()
	})
	if agreed {
		ui.After(q.proceed)
	}
	if agreed || cancelled || dismissed || closed {
		q.open = false
	}
}

// redisInk is the color of a kind of key.
func redisInk(kind string) gfx.Color {
	switch kind {
	case "string":
		return green500
	case "list":
		return blue500
	case "set":
		return purple
	case "zset":
		return amber500
	case "hash":
		return primaryIndexInk
	case "stream":
		return teal500
	}
	return mutedInk
}

var teal500 = gfx.RGB(0, 187, 167)

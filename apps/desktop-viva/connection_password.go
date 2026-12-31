package main

import (
	"errors"
	"fmt"
	"slices"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// passwordQuestion asks for the password of a connection that lacks it. The call that
// needs the connection waits for the answer.
type passwordQuestion struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	Connection   string `json:"connection"`
	Username     string `json:"username"`
	Expired      bool   `json:"expired"`
	Saves        bool   `json:"saves"`

	draft *connectionDraft // of a test in the connection dialog, which waits in done
	done  func(password string, remember bool)
}

// passwordQuestions are the questions that wait for the user, the first of which shows.
type passwordQuestions struct {
	waiting   []passwordQuestion
	shown     string // the ID of the one the fields are for
	password  string
	confirmed string
	remember  bool
	failure   string
	changing  bool
	fields    fieldStates
}

type typedPassword struct {
	Password string `json:"password"`
	Remember bool   `json:"remember"`
}

// cancelledConnection is the error of a call whose question the user dismissed. It is
// CANCELLED in passwords.rs.
const cancelledConnection = "Connection attempt cancelled"

func isCancelled(err error) bool { return err != nil && err.Error() == cancelledConnection }

func (q *passwordQuestions) ask(question passwordQuestion) { q.waiting = append(q.waiting, question) }

// finish takes the first question away and answers it. No answer dismisses it.
func (w *workspace) finishPassword(answer *typedPassword) {
	q := &w.passwords
	question := q.waiting[0]
	q.waiting = slices.Delete(q.waiting, 0, 1)
	q.password, q.confirmed, q.shown = "", "", ""
	if question.done != nil {
		if answer != nil {
			question.done(answer.Password, answer.Remember)
		}
		return
	}
	w.background.run(func() func() {
		err := w.core.call("prompts.password", map[string]any{"id": question.ID, "answer": answer}, new(any))
		return func() {
			w.report(err)
			// What completion read without the password was nothing.
			w.metadata.forget(question.ConnectionID)
		}
	})
}

// changePassword gives the account its new password, and then goes on with it.
func (w *workspace) changePassword() {
	q := &w.passwords
	switch {
	case q.changing:
		return
	case q.password == "":
		q.failure = "Please enter a new password."
		return
	case q.password != q.confirmed:
		q.failure = "The two passwords do not match."
		return
	}
	q.failure, q.changing = "", true
	question, password := q.waiting[0], q.password
	w.background.run(func() func() {
		err := w.core.call("connections.changePassword", map[string]any{
			"connectionId": question.ConnectionID, "draft": question.draft, "newPassword": password,
		}, new(any))
		return func() {
			q.changing = false
			if err != nil {
				q.failure = err.Error()
				return
			}
			w.finishPassword(&typedPassword{password, q.remember})
		}
	})
}

func (w *workspace) declarePasswordQuestion() {
	q := &w.passwords
	if len(q.waiting) == 0 {
		return
	}
	question := q.waiting[0]
	if q.shown != question.ID {
		q.shown, q.password, q.confirmed, q.failure = question.ID, "", "", ""
		q.remember, q.changing = question.Expired && question.Saves, false
		q.fields = newFieldStates()
	}
	ui.Key("password " + question.ID)
	if question.Expired {
		w.declareExpired(question)
		return
	}
	submitted, cancel := false, false
	dismissed, closed := dialog{title: "Enter password", icon: &KeyRound, asks: true, width: 420}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			describe(fmt.Sprintf("Enter the password for connection “%s”. For an empty password, connect directly.", question.Connection))
			submitted = q.fields.secret(&q.password, "Password", "Password").AutoFocus().Submitted()
			q.declareRemember("Remember password")
		})
	}, func() {
		ui.Spacer()
		cancel = textButton("Cancel", outlineButton, nil).Clicked()
		submitted = textButton("Connect", primaryButton, nil).Clicked() || submitted
	})
	switch {
	case submitted:
		answer := typedPassword{q.password, q.remember}
		ui.After(func() { w.finishPassword(&answer) })
	case cancel, dismissed, closed:
		ui.After(func() { w.finishPassword(nil) })
	}
}

// describe is what a question is about, close under its title.
func describe(text string) {
	ui.Column().FillWidth().MarginSides(-9, 0, 9, 0).Children(func() { paragraph(text) })
}

func (q *passwordQuestions) declareRemember(label string) {
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		box := ui.Checkbox(&q.remember, label).Size(16, 16)
		ui.Text(label).FontSize(14).Color(ink).LabelFor(box.N().ID)
	})
}

func (w *workspace) declareExpired(question passwordQuestion) {
	q := &w.passwords
	submitted, cancel := false, false
	dismissed, closed := dialog{title: "Password expired", icon: &KeyRound, asks: true, width: 440}.declare(func() {
		ui.Column().FillWidth().Gap(12).Children(func() {
			about := fmt.Sprintf("The password for connection “%s” has expired. Set a new password to continue.", question.Connection)
			if question.Username != "" {
				about = fmt.Sprintf("The password for account “%s” on connection “%s” has expired. Set a new password to continue.", question.Username, question.Connection)
			}
			describe(about)
			field := func(value *string, label, placeholder string) ui.Box {
				var box ui.Box
				ui.Column().FillWidth().Gap(6).Children(func() {
					ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(ink)
					box = q.fields.secret(value, label, placeholder)
				})
				return box
			}
			submitted = field(&q.password, "New password", "Enter new password").AutoFocus().Submitted()
			submitted = field(&q.confirmed, "Confirm new password", "Re-enter new password").Submitted() || submitted
			q.declareRemember("Update saved connection password")
			if q.failure != "" {
				ui.Wrap(q.failure).FontSize(12).Color(danger).FillWidth().PadX(12).PadY(8).Radius(6).
					Background(danger.WithAlpha(0.1)).Border(1, danger.WithAlpha(0.3))
			}
		})
	}, func() {
		ui.Spacer()
		cancel = enabled(textButton("Cancel", outlineButton, nil), !q.changing).Clicked()
		label := "Update Password & Connect"
		if q.changing {
			label = "Updating password..."
		}
		submitted = enabled(textButton(label, primaryButton, nil), !q.changing).Clicked() || submitted
	})
	switch {
	case submitted:
		ui.After(w.changePassword)
	case (cancel || dismissed || closed) && !q.changing:
		ui.After(func() { w.finishPassword(nil) })
	}
}

// renewDraftPassword asks for a new password when a test found the one of the draft
// expired, and tests again with it.
func (w *workspace) renewDraftPassword(draft connectionDraft) {
	w.passwords.ask(passwordQuestion{
		ID: randomID(), Connection: draft.Config.Name, Username: draft.Config.Username, Expired: true, Saves: draft.Config.SavePassword, draft: &draft,
		done: func(password string, remember bool) {
			config := &w.dialog.config
			if !w.dialog.open || config.ID != draft.Config.ID {
				return
			}
			config.Password = password
			config.SavePassword = config.SavePassword || remember
			w.testConnection()
		},
	})
}

// explained is an error of a saved connection with what can be done about it.
func (core *coreSession) explained(id string, err error) error {
	if err == nil || isCancelled(err) {
		return err
	}
	saved, draftErr := core.connectionDraft(id)
	if draftErr != nil {
		return err
	}
	config, decodeErr := decodeConfig(saved.Config)
	if decodeErr != nil {
		return err
	}
	var profiles []transportLayer
	if len(config.Layers) > 0 {
		profiles, _ = core.tunnelProfiles()
	}
	return errors.New(config.failure(err.Error(), profiles))
}

// callTree is call for the tree of connections, which shows why one did not open.
func (core *coreSession) callTree(method string, params, result any) error {
	err := core.call(method, params, result)
	if at, ok := params.(target); ok && (method == "tree.databases" || method == "tree.schemas") {
		return core.explained(at.ConnectionID, err)
	}
	return err
}

// schemasInBackground are the schemas of a database for what the user did not ask for:
// it fails when the connection needs a password.
func (core *coreSession) schemasInBackground(at target) ([]string, error) {
	var schemas []treeSchema
	err := core.call("tree.schemas", struct {
		target
		Passive bool `json:"passive"`
	}{at, true}, &schemas)
	names := make([]string, len(schemas))
	for i, schema := range schemas {
		names[i] = schema.Name
	}
	return names, err
}

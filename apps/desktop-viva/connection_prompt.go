package main

import (
	"encoding/json"
	"slices"
	"sync"

	"github.com/vivaui/viva/ui"
)

// serverQuestion is what the core asks while it logs in to an SSH server.
type serverQuestion struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	KeyType  string `json:"key_type"`
	Key      string `json:"fingerprint"`
	KnownKey string `json:"previous_fingerprint"`
	Prompt   string `json:"prompt"`
	Echo     bool   `json:"echo"`
}

const (
	unknownHostKey = "HostKeyVerify"
	changedHostKey = "HostKeyChanged"
	workerUpload   = "WorkerUploadConsent"
)

type serverNotice struct {
	Kind string `json:"kind"`
	Host string `json:"host"`
	Port int    `json:"port"`
}

func (n serverNotice) text() string {
	text := "SSH host key verification failed for %s:%d."
	switch n.Kind {
	case "Changed":
		text = "Host key for %s:%d changed — this may indicate a man-in-the-middle attack. Remove the old entry and reconnect only if you expect this change."
	case "Rejected":
		text = "You rejected the host key for %s:%d; the connection was aborted and no credentials were sent."
	case "LearnFailed":
		text = "Could not save the host key for %s:%d — the host is trusted for this session only and you will be asked to verify it again next time."
	}
	return trf(text, n.Host, n.Port)
}

// serverQuestions are the questions that wait for the user, the first of which shows.
type serverQuestions struct {
	waiting  []serverQuestion
	remember bool
	code     string
	fields   fieldStates
	listener sync.WaitGroup
}

// listen takes the questions of the core as they come. The core can only be closed
// after hangUp.
func (w *workspace) listen() {
	w.questions.remember = true
	w.questions.fields = newFieldStates()
	w.questions.listener.Go(func() {
		for {
			var reply json.RawMessage
			var event struct {
				Question *serverQuestion   `json:"question"`
				Notice   *serverNotice     `json:"notice"`
				Password *passwordQuestion `json:"password"`
				Backup   *bool             `json:"backup"`
				Closed   *closedConnection `json:"closed"`
				MCP      *mcpEvent         `json:"mcp"`
			}
			if w.core.call("prompts.next", struct{}{}, &reply) != nil || json.Unmarshal(reply, &event) != nil {
				return // the end is a word and not an object
			}
			w.background.run(func() func() {
				return func() {
					if event.Question != nil {
						w.questions.waiting = append(w.questions.waiting, *event.Question)
					}
					if event.Password != nil {
						w.passwords.ask(*event.Password)
					}
					if event.Backup != nil {
						w.backups.busy = *event.Backup
						w.readBackups()
					}
					if event.Closed != nil {
						w.noteClosed(*event.Closed)
					}
					if event.MCP != nil {
						w.mcpEvent(*event.MCP)
					}
					if event.Notice != nil {
						w.toaster.Show(event.Notice.text(), "", ui.ToastWarning)
					}
				}
			})
		}
	})
}

func (w *workspace) hangUp() {
	for _, tab := range w.tabs {
		if page, ok := tab.(interface{ hangUp() }); ok {
			page.hangUp()
		}
	}
	_ = w.core.call("prompts.end", struct{}{}, new(any))
	w.questions.listener.Wait()
}

func (w *workspace) answer(question serverQuestion, answer any) {
	q := &w.questions
	q.waiting = slices.DeleteFunc(q.waiting, func(other serverQuestion) bool { return other.ID == question.ID })
	q.code, q.remember = "", true
	w.background.run(func() func() {
		err := w.core.call("prompts.answer", map[string]any{"id": question.ID, "answer": answer}, new(any))
		return func() { w.report(err) }
	})
}

type acceptance struct {
	Accept struct {
		Remember bool `json:"remember"`
	}
}

func accepted(remember bool) (answer acceptance) {
	answer.Accept.Remember = remember
	return answer
}

func (w *workspace) declareServerQuestion() {
	q := &w.questions
	if len(q.waiting) == 0 {
		return
	}
	question := q.waiting[0]
	ui.Key(question.ID)
	reject := false
	var dismissed, closed bool
	switch question.Kind {
	case unknownHostKey, changedHostKey:
		changed := question.Kind == changedHostKey
		title := "Confirm Unknown SSH Host Key"
		if changed {
			title = "Host fingerprint has changed"
		}
		dismissed, closed = dialog{title: tr(title), asks: true, width: 510}.declare(func() {
			ui.Column().FillWidth().Gap(12).Children(func() { q.declareKey(question, changed) })
		}, func() {
			ui.Spacer()
			if changed {
				reject = textButton("Close", outlineButton, nil).Clicked()
				if textButton("Continue", outlineButton, nil).Clicked() {
					w.answer(question, accepted(false))
				}
				if textButton("Update and Continue", dangerButton, nil).Clicked() {
					w.answer(question, accepted(true))
				}
				return
			}
			reject = textButton("Cancel", outlineButton, nil).Clicked()
			if textButton("Accept & Connect", primaryButton, nil).Clicked() {
				w.answer(question, accepted(q.remember))
			}
		})
	case workerUpload:
		dismissed, closed = dialog{title: tr("Upload SQLite Worker"), asks: true, width: 510}.declare(func() {
			ui.Column().FillWidth().Gap(12).Children(func() {
				paragraph(trf("DBX needs to copy a short-lived SQLite worker onto %s:%d. This is a privileged action. Review the destination path and digest before allowing the upload.", question.Host, question.Port))
				keyFrame(func() {
					keyLine(tr("Worker digest"), question.Key)
					keyLine(tr("Destination path"), question.Prompt)
				})
				q.declareRemember("Remember this file host and digest")
			})
		}, func() {
			ui.Spacer()
			reject = textButton("Cancel", outlineButton, nil).Clicked()
			if textButton("Upload", primaryButton, nil).Clicked() {
				w.answer(question, accepted(q.remember))
			}
		})
	default:
		dismissed, closed = dialog{title: tr("SSH Verification Required"), asks: true, width: 440}.declare(func() {
			ui.Column().FillWidth().Gap(12).Children(func() {
				paragraph(trf("The SSH server at %s:%d requires additional verification.", question.Host, question.Port))
				ui.Wrap(firstText(question.Prompt, tr("Enter the requested verification response."))).FontSize(14).Color(ink).FillWidth()
				answer := q.fields.secret(&q.code, "Verification code", "Enter verification code").AutoFocus()
				if answer.Submitted() && q.code != "" {
					w.answer(question, map[string]string{"Secret": q.code})
				}
			})
		}, func() {
			ui.Spacer()
			reject = textButton("Cancel", outlineButton, nil).Clicked()
			if enabled(textButton("Verify", primaryButton, nil), q.code != "").Clicked() {
				w.answer(question, map[string]string{"Secret": q.code})
			}
		})
	}
	if reject || dismissed || closed {
		w.answer(question, "Reject")
	}
}

func paragraph(text string) {
	ui.Wrap(tr(text)).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
}

func keyLine(label, value string) {
	ui.Column().FillWidth().Gap(4).Children(func() {
		ui.Text(label).FontSize(12).Color(mutedInk)
		ui.Wrap(value).FontSize(12).Mono().Color(ink).FillWidth()
	})
}

func keyFrame(content func()) {
	ui.Column().FillWidth().Pad(12).Gap(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(content)
}

func (q *serverQuestions) declareRemember(label string) {
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		box := ui.Checkbox(&q.remember, tr(label)).Size(16, 16)
		ui.Text(tr(label)).FontSize(14).Color(ink).LabelFor(box.N().ID)
	})
}

func (q *serverQuestions) declareKey(question serverQuestion, changed bool) {
	if changed {
		paragraph(trf("The saved fingerprint for %s does not match the current server.", question.Host))
		keyFrame(func() {
			keyLine(trf("%s fingerprint is SHA256:", question.KeyType), question.Key)
			keyLine(tr("Saved fingerprint"), question.KnownKey)
		})
		paragraph("Continue only if you are sure this host has actually changed.")
		return
	}
	paragraph(trf("The authenticity of host '%s:%d' could not be established. To protect against man-in-the-middle attacks, verify the host key fingerprint with your server administrator before continuing.", question.Host, question.Port))
	keyFrame(func() {
		keyLine(tr("Key type"), question.KeyType)
		keyLine(tr("Fingerprint"), question.Key)
	})
	q.declareRemember("Trust this host (remember this key for future connections)")
}

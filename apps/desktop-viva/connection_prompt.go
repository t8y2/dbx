package main

import (
	"encoding/json"
	"fmt"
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
)

type serverNotice struct {
	Kind string `json:"kind"`
	Host string `json:"host"`
	Port int    `json:"port"`
}

func (n serverNotice) text() string {
	at := fmt.Sprintf("%s:%d", n.Host, n.Port)
	switch n.Kind {
	case "Changed":
		return "Host key for " + at + " changed — this may indicate a man-in-the-middle attack. Remove the old entry and reconnect only if you expect this change."
	case "Rejected":
		return "You rejected the host key for " + at + "; the connection was aborted and no credentials were sent."
	case "LearnFailed":
		return "Could not save the host key for " + at + " — the host is trusted for this session only and you will be asked to verify it again next time."
	}
	return "SSH host key verification failed for " + at + "."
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
					if event.Notice != nil {
						w.toaster.Show(event.Notice.text(), "", ui.ToastWarning)
					}
				}
			})
		}
	})
}

func (w *workspace) hangUp() {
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
		dismissed, closed = dialog{title: title, asks: true, width: 510}.declare(func() {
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
	default:
		dismissed, closed = dialog{title: "SSH Verification Required", asks: true, width: 440}.declare(func() {
			ui.Column().FillWidth().Gap(12).Children(func() {
				paragraph(fmt.Sprintf("The SSH server at %s:%d requires additional verification.", question.Host, question.Port))
				ui.Wrap(firstText(question.Prompt, "Enter the requested verification response.")).FontSize(14).Color(ink).FillWidth()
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
	ui.Wrap(text).FontSize(14).LineHeight(20).Color(mutedInk).FillWidth()
}

func (q *serverQuestions) declareKey(question serverQuestion, changed bool) {
	key := func(label, value string) {
		ui.Column().FillWidth().Gap(4).Children(func() {
			ui.Text(label).FontSize(12).Color(mutedInk)
			ui.Wrap(value).FontSize(12).Mono().Color(ink).FillWidth()
		})
	}
	frame := func(content func()) {
		ui.Column().FillWidth().Pad(12).Gap(8).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.4)).Children(content)
	}
	if changed {
		paragraph(fmt.Sprintf("The saved fingerprint for %s does not match the current server.", question.Host))
		frame(func() {
			key(question.KeyType+" fingerprint is SHA256:", question.Key)
			key("Saved fingerprint", question.KnownKey)
		})
		paragraph("Continue only if you are sure this host has actually changed.")
		return
	}
	paragraph(fmt.Sprintf("The authenticity of host '%s:%d' could not be established. To protect against man-in-the-middle attacks, verify the host key fingerprint with your server administrator before continuing.", question.Host, question.Port))
	frame(func() {
		key("Key type", question.KeyType)
		key("Fingerprint", question.Key)
	})
	ui.Row().Gap(8).Items(ui.Center).Children(func() {
		box := ui.Checkbox(&q.remember, "Trust this host (remember this key for future connections)").Size(16, 16)
		ui.Text("Trust this host (remember this key for future connections)").FontSize(14).Color(ink).LabelFor(box.N().ID)
	})
}

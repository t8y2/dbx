package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// meiliTasks are the tasks of a server or of one of its indexes, as MeilisearchTasksPage.vue.
type meiliTasks struct {
	workspace    *workspace
	connectionID string
	index        string // the one it is about, or "" for all
	gone         bool   // its tab is closed

	uids, of, state string // what is asked for
	applied         map[string]any

	rows    []meiliTask
	total   int64
	next    *uint64
	starts  []*uint64 // where the pages up to this one begin; the first has none
	asked   bool
	loading bool
	loads   int
	failure string
	list    ui.ListState
	columns bool // the list of them is open

	indexes []string
	detail  string // the task that is shown, as JSON
	number  uint64 // of that task

	counting bool
	waits    *uint64 // the task that cancels or deletes others
	late     *uint64 // one that has taken too long
}

type meiliTask struct {
	UID      uint64          `json:"uid"`
	Index    string          `json:"indexUid"`
	State    string          `json:"status"`
	Type     string          `json:"type"`
	Details  json.RawMessage `json:"details"`
	Duration string          `json:"duration"`
	Enqueued string          `json:"enqueuedAt"`
	Started  string          `json:"startedAt"`
	Finished string          `json:"finishedAt"`
}

func (t *meiliTask) active() bool { return t.State == "enqueued" || t.State == "processing" }

const (
	meiliTaskPage = 20
	taskPatience  = time.Minute
)

var taskStates = map[string]string{"succeeded": "Succeeded", "processing": "Processing", "failed": "Failed", "enqueued": "Enqueued", "canceled": "Canceled"}

var meiliTaskColumns = []meiliColumn{
	{"uid", "UID", 0.65}, {"index", "Index", 0.8}, {"type", "Type", 1.5}, {"status", "Status", 1.1}, {"details", "Details", 2.2},
	{"enqueuedAt", "Enqueued at", 1.35}, {"startedAt", "Started at", 1.35}, {"finishedAt", "Finished at", 1.35}, {"duration", "Duration", 0.75},
}

func (t *meiliTasks) init(w *workspace, connectionID, index string) {
	t.workspace, t.connectionID, t.index = w, connectionID, index
	t.starts, t.list.Passive = []*uint64{nil}, true
}

// typed are the tasks that are asked for. What is no number is left out.
func (t *meiliTasks) typed() map[string]any {
	selector := map[string]any{}
	var uids []uint64
	for part := range strings.SplitSeq(t.uids, ",") {
		if uid, err := strconv.ParseUint(strings.TrimSpace(part), 10, 64); err == nil {
			uids = append(uids, uid)
		}
	}
	if len(uids) > 0 {
		selector["uids"] = uids
	}
	if t.of != "" {
		selector["indexUids"] = []string{t.of}
	}
	if t.state != "" {
		selector["statuses"] = []string{t.state}
	}
	return selector
}

// of adds the index the page is about to what is asked for.
func (t *meiliTasks) within(selector map[string]any) map[string]any {
	with := map[string]any{}
	for name, value := range selector {
		with[name] = value
	}
	if t.index != "" {
		with["indexUids"] = []string{t.index}
	}
	return with
}

func (t *meiliTasks) apply() {
	t.applied, t.starts = t.typed(), []*uint64{nil}
	t.load()
}

type meiliTaskReply struct {
	Results []meiliTask `json:"results"`
	Total   int64       `json:"total"`
	Next    *uint64     `json:"next"`
}

func (t *meiliTasks) load() {
	t.loads++
	t.asked, t.loading, t.failure = true, true, ""
	load := t.loads
	with := map[string]any{"selector": t.within(t.applied), "from": t.starts[len(t.starts)-1], "limit": meiliTaskPage}
	askMeili(t.workspace, t.connectionID, "tasks", with, func(page meiliTaskReply, err error) {
		if t.loads != load {
			return
		}
		if t.loading = false; err != nil {
			t.failure = err.Error()
			return
		}
		t.rows, t.total, t.next = page.Results, page.Total, page.Next
	})
}

func (t *meiliTasks) refresh() {
	t.late = nil
	t.load()
	if t.index != "" {
		return
	}
	askMeili(t.workspace, t.connectionID, "indexes", nil, func(names []string, err error) {
		if err == nil { // all of them can always be asked for
			t.indexes = names
		}
	})
}

func (t *meiliTasks) show(task *meiliTask) {
	with := map[string]any{"uid": task.UID}
	if t.index != "" {
		with["index"] = t.index
	}
	askMeili(t.workspace, t.connectionID, "task", with, func(found json.RawMessage, err error) {
		if err != nil {
			t.workspace.report(err)
			return
		}
		t.number, t.detail = task.UID, indentedJSON(string(found))
	})
}

// busy reports whether other tasks are being cancelled or deleted.
func (t *meiliTasks) busy() bool { return t.counting || t.waits != nil || t.late != nil }

// request asks before a task is cancelled, or what is known of one is deleted. By then it
// may have another state, so it is counted how many are meant.
func (t *meiliTasks) request(task *meiliTask, cancels bool) {
	w := t.workspace
	statuses := []string{"succeeded", "failed", "canceled"}
	question := mongoQuestion{title: "Delete task history", action: "Delete task history", language: "json"}
	action, message := "deleteTasks", "Delete completed task history matching this selector (%d current matches)?"
	if cancels {
		statuses = []string{"enqueued", "processing"}
		question.title, question.action = "Cancel tasks", "Cancel tasks"
		action, message = "cancelTasks", "Cancel active tasks matching this selector (%d current matches)?"
	}
	// The question shows it, in the order of the web client.
	selector := requestBody{{"uids", []uint64{task.UID}}}
	if t.index != "" {
		selector = append(selector, requestMember{"indexUids", []string{t.index}})
	}
	selector = append(selector, requestMember{"statuses", statuses})
	t.counting = true
	askMeili(w, t.connectionID, "tasks", map[string]any{"selector": selector, "limit": 1}, func(page meiliTaskReply, err error) {
		if t.counting = false; err != nil {
			w.report(err)
			return
		}
		shown, _ := json.MarshalIndent(selector, "", "  ")
		question.message, question.shell = trf(message, page.Total), string(shown)
		question.agreed = func() {
			type summary struct {
				Task uint64 `json:"taskUid"`
			}
			changeMeili(w, t.connectionID, action, map[string]any{"selector": selector}, func(made summary, err error) {
				if err != nil {
					w.reportOperation(err)
					return
				}
				t.waits = &made.Task
				t.follow(made.Task, time.Now().Add(taskPatience))
			})
		}
		w.mongo.question.ask(question)
	})
}

// follow waits for a task that cancels or deletes others.
func (t *meiliTasks) follow(uid uint64, until time.Time) {
	w, id := t.workspace, t.connectionID
	w.background.run(func() func() {
		time.Sleep(time.Second)
		task, err := callMeili[meiliTask](w.core, id, "task", map[string]any{"uid": uid})
		return func() {
			switch {
			case t.gone:
			case err == nil && !task.active(): // right after it was made it can be missing for a moment
				t.waits = nil
				if task.State == "succeeded" {
					w.toast("Task operation completed")
				} else {
					w.toast(trf("Task operation finished with status %s", task.State))
				}
				t.starts = []*uint64{nil}
				t.load()
			case time.Now().After(until):
				t.waits, t.late = nil, &uid
			default:
				t.follow(uid, until)
			}
		}
	})
}

func (t *meiliTasks) declare() {
	if !t.asked {
		t.refresh()
	}
	w := t.workspace
	writes := !w.readOnlyNow(t.connectionID)
	shown := prefs.MeiliTaskColumns
	if shown == "" && ui.PageBounds().Width < 1100 {
		shown = "uid,type,status,finishedAt,duration" // there is no room for all
	}
	columns := append(slices.Clone(shownColumns(meiliTaskColumns, shown)), meiliColumn{"", "", 88})
	title := tr("Tasks")
	if t.index != "" {
		title = trf("Tasks · %s", t.index)
	}
	ui.Column().Fill().Pad(16).Children(func() {
		meiliHeading(title, "Inspect asynchronous operations, cancel active tasks, and clean completed history.", func() {
			if enabled(workButton("Refresh", outlineButton, &lucide.RefreshCcw), !t.loading).Clicked() {
				ui.After(t.refresh)
			}
		})
		t.declareFilters()
		t.declareNotes(writes)
		if t.failure != "" {
			meiliFailure(t.failure)
		}
		ui.Column().FillWidth().Basis(0).Grow(1).Radius(8).Border(1, hairline).Pad(1).Clip().Children(func() {
			if t.loading && len(t.rows) == 0 {
				meiliLoading()
				return
			}
			meiliRow(columns, 33, true, func(i int) {
				if columns[i].id != "" {
					ui.Text(columns[i].name()).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).Ellipsis()
					return
				}
				ui.Text(tr("Actions")).FontSize(12).Weight(gfx.WeightSemibold).Color(ink).MarginRight(4)
				chooseColumns(&t.columns, meiliTaskColumns, shown, func(shown string) { w.keepPreferences(func(p *preferences) { p.MeiliTaskColumns = shown }) })
			})
			if len(t.rows) == 0 {
				ui.Column().FillWidth().Pad(40).Center().Children(func() { ui.Text(tr("No tasks found")).FontSize(12).Color(mutedInk) })
				return
			}
			ui.List(&t.list, len(t.rows), func(row ui.ListRow) {
				task := &t.rows[row.Index]
				row.Element.Children(func() {
					meiliRow(columns, 41, false, func(i int) { t.declareCell(task, columns[i].id, writes) })
				})
			}).Label(tr("Tasks")).FillWidth().Basis(0).Grow(1)
		})
		meiliPager(trf("%d matching tasks", t.total), len(t.starts) > 1 && !t.loading, t.next != nil && !t.loading, func(by int) {
			if by < 0 {
				t.starts = t.starts[:len(t.starts)-1]
			} else {
				t.starts = append(t.starts, t.next)
			}
			t.load()
		})
	})
	t.declareDetail()
}

func (t *meiliTasks) declareFilters() {
	ui.Row().FillWidth().Shrink(0).Pad(8).Gap(8).MarginBottom(12).Radius(8).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.2)).Items(ui.Center).Children(func() {
		apply := ui.TextField(&t.uids, tr("UID filter"), tr("Search UID")).Icon(lucide.Search).Basis(0).Grow(1).MinWidth(0).Height(32).Submitted()
		of, state := t.of, t.state
		if t.index == "" {
			ui.Select(&of, append([]string{""}, t.indexes...), func(name string) string { return firstText(name, tr("All indexes")) }).Label(tr("Index")).Width(180).Height(32)
		}
		ui.Select(&state, []string{"", "succeeded", "processing", "failed", "enqueued", "canceled"}, func(state string) string { return tr(firstText(taskStates[state], "All statuses")) }).Label(tr("Status")).Width(160).Height(32)
		reset := workButton("Reset filters", quietButton, nil).Clicked()
		switch {
		case reset:
			ui.After(func() { t.uids, t.of, t.state = "", "", ""; t.apply() })
		case apply || of != t.of || state != t.state:
			ui.After(func() { t.of, t.state = of, state; t.apply() })
		}
	})
}

// declareNotes tells what is going on with other tasks.
func (t *meiliTasks) declareNotes(writes bool) {
	if !t.busy() && writes {
		return
	}
	note := func(text string, busy bool) {
		ui.Row().Gap(4).Items(ui.Center).Children(func() {
			if busy {
				ui.Spinner().Size(14, 14)
			}
			ui.Text(text).FontSize(12).Color(mutedInk)
		})
	}
	ui.Flow().FillWidth().Shrink(0).Gap(8).MarginBottom(12).Children(func() {
		if t.counting {
			note(tr("Counting matching tasks..."), true)
		}
		if t.waits != nil {
			note(trf("Waiting for management task #%d", *t.waits), true)
		}
		if t.late != nil {
			note(trf("Task #%d is still pending after 60 seconds. Refresh manually to check it.", *t.late), false)
		}
		if !writes {
			note(tr("This connection is read-only; management actions are disabled."), false)
		}
	})
}

// taskDetails are the facts about a task on one line.
func taskDetails(details json.RawMessage) string {
	names := map[string]string{"receivedDocuments": tr("Received documents"), "indexedDocuments": tr("Indexed documents")}
	var parts []string
	for _, field := range jsonFields(string(details)) {
		parts = append(parts, firstText(names[field.name], field.name)+": "+firstText(field.value, "null"))
	}
	return firstText(strings.Join(parts, " · "), "-")
}

func (t *meiliTasks) declareCell(task *meiliTask, column string, writes bool) {
	text := func(text string) ui.Box {
		return ui.Text(text).FontSize(12).LineHeight(16).Color(ink).Ellipsis().EllipsisTooltip(true)
	}
	switch column {
	case "uid":
		text(strconv.FormatUint(task.UID, 10)).Mono()
	case "index":
		text(firstText(task.Index, "-")).Mono()
	case "type":
		text(task.Type)
	case "status":
		t.declareState(task.State)
	case "details":
		text(taskDetails(task.Details)).Mono()
	case "enqueuedAt":
		text(localMoment(task.Enqueued))
	case "startedAt":
		text(localMoment(task.Started))
	case "finishedAt":
		text(localMoment(task.Finished))
	case "duration":
		text(taskDuration(task.Duration))
	default:
		if meiliIcon("View", lucide.Eye, 24, ink).Clicked() {
			ui.After(func() { t.show(task) })
		}
		if task.active() {
			if enabled(meiliIcon("Cancel task", lucide.Ban, 24, ink), writes && !t.busy()).Clicked() {
				ui.After(func() { t.request(task, true) })
			}
		} else if enabled(meiliIcon("Delete task history", lucide.Trash2, 24, danger), writes && !t.busy()).Clicked() {
			ui.After(func() { t.request(task, false) })
		}
	}
}

// declareState names a state behind a sign for it.
func (t *meiliTasks) declareState(state string) {
	sign, tint := lucide.Clock, mutedInk
	switch state {
	case "succeeded":
		sign, tint = lucide.CircleCheck, emerald
	case "processing":
		sign, tint = lucide.Zap, amberStrong
	case "failed":
		sign, tint = lucide.CircleX, danger
	case "canceled":
		sign = lucide.Ban
	}
	ui.Row().MinWidth(0).Gap(6).Items(ui.Center).Children(func() {
		ui.Icon(sign).Size(14, 14).Color(tint).Shrink(0)
		name, known := taskStates[state]
		if known {
			state = tr(name)
		}
		ui.Text(state).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
	})
}

func (t *meiliTasks) declareDetail() {
	if t.detail == "" {
		return
	}
	ended := false
	dismissed, closed := dialog{title: fmt.Sprintf("%s #%d", tr("Task details"), t.number), width: 768}.declare(func() {
		ui.Scroll().FillWidth().MaxHeight(ui.PageBounds().Height*0.65).MarginY(12).Pad(12).Radius(6).Border(1, hairline).Background(muted.WithAlpha(muted.Alpha * 0.3)).Children(func() {
			ui.Wrap(t.detail).FontSize(12).LineHeight(18).Mono().Color(ink).OverflowWrap(ui.OverflowWrapAnywhere).FillWidth()
		})
	}, func() {
		ui.Spacer()
		ended = textButton("Close", outlineButton, nil).Clicked()
	})
	if ended || dismissed || closed {
		t.detail = ""
	}
}

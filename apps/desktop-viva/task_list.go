package main

import (
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// taskList is the operations that run in the background, and those that did. Its button
// in the toolbar shows them.
type taskList struct {
	tasks []*backgroundTask // the oldest first
	next  int
	open  bool
	all   bool // also those beyond the newest few

	reveals map[ui.ToastID]string // the files of the messages with a button to show them
}

const tasksShown = 5

// taskTick is how often the time a task has taken is shown again.
const taskTick = time.Second

func (l *taskList) add(task *backgroundTask) {
	l.next++
	task.id = l.next
	l.tasks = append(l.tasks, task)
}

// stop cancels all that runs, as the window closes.
func (l *taskList) stop() {
	for _, task := range l.tasks {
		if task.running() && !task.outlives {
			task.cancel()
		}
	}
}

func (l *taskList) count(state taskState) int {
	count := 0
	for _, task := range l.tasks {
		if task.state == state {
			count++
		}
	}
	return count
}

func (l *taskList) remove(gone func(*backgroundTask) bool) {
	l.tasks = slices.DeleteFunc(l.tasks, gone)
	l.open = l.open && len(l.tasks) > 0
}

// say tells the end of a task that wrote a file, with a button to show the file.
func (l *taskList) say(w *workspace, message, path string) {
	if l.reveals == nil {
		l.reveals = map[ui.ToastID]string{}
	}
	l.reveals[w.toaster.ShowAction(tr(message), "", ui.ToastDefault, tr("Open containing folder"))] = path
}

// answerToasts shows the file of a message whose button was pressed.
func (l *taskList) answerToasts(w *workspace) {
	id, ok := w.toaster.Acted()
	switch {
	case !ok:
	case l.reveals[id] != "":
		w.reveal(l.reveals[id])
	case w.sidebar.slow[id] != "":
		w.fillDialogThen(w.sidebar.slow[id], func() { w.dialog.tab = advancedTab })
	}
}

// reveal shows a file in the system's file manager.
func (w *workspace) reveal(path string) {
	if err := app.RevealPath(path); err != nil {
		w.toaster.Show(trf("Failed to open folder: %s", err.Error()), "", ui.ToastError)
	}
}

// declareTasks is the button of the list, once there is a task.
func (w *workspace) declareTasks(labeled bool) {
	l := &w.tasks
	if len(l.tasks) == 0 {
		return
	}
	failed, running := l.count(taskFailed), l.count(taskRunning)
	button := toolbarButton("Background Tasks").MinWidth(32).PadX(6).Gap(4)
	tint := ink
	switch {
	case failed > 0:
		tint = danger
		button.Background(danger.WithAlpha(0.1)).Hover(ui.Look{}.Background(danger.WithAlpha(0.15)))
		button.Tooltip(trf("%d background "+plural(failed, "task")+" failed", failed))
	case running > 0:
		tint = primaryInk
		button.Background(accent).Tooltip(tr("Background Tasks"))
	default:
		button.Tooltip(tr("Background Tasks"))
	}
	button.Children(func() {
		ui.Icon(lucide.FileDown).Size(16, 16).Color(tint)
		if labeled {
			ui.Text(tr("Background Tasks")).FontSize(12).Weight(gfx.WeightMedium).Color(tint)
		}
		if failed > 0 {
			ui.Slot().Absolute().Right(2).Top(2).Size(10, 10).Draw(func(d *ui.DrawContext) {
				r := d.Rect
				d.Canvas.Rounded(gfx.Rect{X: r.X - 2, Y: r.Y - 2, Width: 14, Height: 14}, 7, paper)
				d.Canvas.Rounded(r, 5, danger)
			})
		} else if running > 0 {
			count := strconv.Itoa(running)
			if running > 9 {
				count = "9+"
			}
			ui.Row().Absolute().Right(-2).Top(-2).Height(16).MinWidth(16).PadX(4).Radius(8).Background(primaryInk).Center().Children(func() {
				ui.Text(count).FontSize(10).Weight(gfx.WeightMedium).Color(onPrimary)
			})
		}
	})
	if button.Clicked() {
		l.open = !l.open
	}
	ui.Popover(button, &l.open, ui.PopoverSpec{Align: ui.Start, Width: 480, Offset: 8, NoPadding: true, KeepOpenOnAnchor: true}, func() { l.declare(w) })
}

func plural(count int, word string) string {
	if count == 1 {
		return word
	}
	return word + "s"
}

func (l *taskList) declare(w *workspace) {
	if l.count(taskRunning) > 0 {
		ui.Canvas().RequestFrameIn(taskTick)
	}
	ui.Column().FillWidth().Children(func() {
		band := muted.WithAlpha(muted.Alpha * 0.4)
		ui.Row().FillWidth().Height(44).PadX(16).Items(ui.Center).Background(band).Children(func() {
			ui.Text(tr("Background Tasks")).FontSize(14).Weight(gfx.WeightSemibold).Color(ink)
		})
		rule()
		ui.Scroll().FillWidth().MaxHeight(384).Children(func() {
			shown := slices.Clone(l.tasks)
			slices.Reverse(shown)
			if !l.all {
				shown = shown[:min(len(shown), tasksShown)]
			}
			for i, task := range shown {
				ui.KeyInt(task.id)
				if i > 0 {
					rule()
				}
				l.declareTask(w, task)
			}
		})
		if more := len(l.tasks) - tasksShown; more > 0 {
			label := trf("Show %d more", more)
			if l.all {
				label = "Show less"
			}
			if listFooter(label) {
				l.all = !l.all
			}
		}
		if l.count(taskRunning) < len(l.tasks) && listFooter("Clear finished") {
			ui.After(func() { l.remove(func(task *backgroundTask) bool { return !task.running() }) })
		}
	})
}

func listFooter(label string) bool {
	rule()
	button := ui.ButtonBase(tr(label)).FillWidth().Height(28).Center().Background(muted.WithAlpha(muted.Alpha * 0.3)).Focus(focusLook())
	button.Children(func() {
		text := ui.Text(tr(label)).FontSize(12).Color(mutedInk)
		if button.State().Hovered {
			text.Color(ink)
		}
	})
	return button.Clicked()
}

// look is the icon of a task's state and its color.
func (t *backgroundTask) look() (gfx.Icon, gfx.Color) {
	switch t.state {
	case taskDone:
		return lucide.CircleCheck, doneFill
	case taskFailed:
		return lucide.CircleX, danger
	case taskCancelled:
		return lucide.CircleAlert, cancelledFill
	}
	return t.icon, primaryInk
}

func (l *taskList) declareTask(w *workspace, task *backgroundTask) {
	ui.Row().FillWidth().PadX(16).PadY(12).Gap(12).Children(func() {
		ui.Column().Basis(0).Grow(1).MinWidth(0).Gap(6).Children(func() {
			icon, tint := task.look()
			ui.Row().Height(16).Gap(6).Items(ui.Center).Children(func() {
				if task.running() && (task.spins || task.cancelling) {
					turning(14, tint)
				} else {
					ui.Icon(icon).Size(14, 14).Color(tint)
				}
				ui.Text(task.title).FontSize(12).Weight(gfx.WeightMedium).Color(ink).Ellipsis()
			})
			switch {
			case task.running():
				progressBar(task.share, primaryInk, 6)
			case task.state == taskDone:
				progressBar(1, doneFill, 6)
			}
			if task.running() && task.object != "" {
				smallText(task.object).Ellipsis()
			}
			ui.Row().Gap(4).Children(func() {
				if task.counts != "" {
					smallText(task.counts)
				}
				smallText(trf("Elapsed: %s", taskTime(task.took())))
				if task.running() && task.cancelling {
					ui.Text(tr("Cancelling...")).FontSize(12).LineHeight(16).Weight(gfx.WeightMedium).Color(primaryInk)
				}
			})
			if task.state == taskFailed && task.failure != "" {
				ui.Wrap(said(task.failure)).FontSize(12).LineHeight(16).Color(danger).FillWidth()
			}
			if task.detail != nil {
				task.detail()
			}
		})
		ui.Row().Shrink(0).PadTop(16).Children(func() {
			if task.state == taskDone && task.path != "" && taskButton("Open containing folder", lucide.FolderOpen).Clicked() {
				w.reveal(task.path)
			}
			if task.show != nil && taskButton("Open task", lucide.ChevronRight).Clicked() {
				l.open = false
				task.show()
			}
			if !task.running() {
				if taskButton(trIn("exportProgress.delete", "Remove"), lucide.X).Clicked() {
					ui.After(func() { l.remove(func(other *backgroundTask) bool { return other == task }) })
				}
				return
			}
			if task.cancelling {
				ui.Row().Size(24, 24).Center().Children(func() { turning(14, primaryInk) })
			} else if taskButton("Cancel", lucide.X).Clicked() {
				task.cancel()
			}
		})
	})
}

func taskButton(label string, icon gfx.Icon) ui.Box {
	button := ui.ButtonBase(tr(label)).Size(24, 24).Radius(6).Center().Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr(label))
	return button.Children(func() { ui.Icon(icon).Size(14, 14).Color(mutedInk) })
}

// The colors of a bar that is full and of one that stopped, as Tailwind has them.
var (
	doneFill      = gfx.RGB(0, 201, 80)
	cancelledFill = gfx.RGB(240, 177, 0)
)

// progressBar shows share of the way, or a piece that runs along when share is negative.
func progressBar(share float32, fill gfx.Color, height float32) {
	ui.Slot().FillWidth().Height(height).Shrink(0).Draw(func(d *ui.DrawContext) {
		r, radius := d.Rect, height/2
		d.Canvas.Rounded(r, radius, muted)
		if share >= 0 {
			if width := r.Width * min(share, 1); width > 0 {
				d.Canvas.Rounded(gfx.Rect{X: r.X, Y: r.Y, Width: max(width, height), Height: height}, radius, fill)
			}
			return
		}
		// It takes 1.15 seconds from before the start to beyond the end.
		const period = 1150 * time.Millisecond
		width := r.Width * 0.42
		at, from, by := 2*float32(d.Canvas.Now()%period)/float32(period), float32(-1.1), float32(1.8)
		if at > 1 {
			at, from = at-1, 0.7
		}
		left := r.X + width*(from+by*at*at*(3-2*at))
		start, end := max(left, r.X), min(left+width, r.X+r.Width)
		if end > start {
			d.Canvas.Rounded(gfx.Rect{X: start, Y: r.Y, Width: end - start, Height: height}, radius, fill)
		}
		d.Canvas.RequestFrame()
	})
}

func smallText(text string) ui.Box {
	return ui.Text(text).FontSize(12).LineHeight(16).Color(mutedInk)
}

// taskTime is a time in the words of the web client's formatQueryDuration.
func taskTime(took time.Duration) string {
	took = max(took.Round(time.Millisecond), 0)
	seconds := int(took / time.Second)
	switch {
	case took < time.Second:
		return trf("%d ms", took.Milliseconds())
	case took < time.Minute:
		return trf("%.1f s", float64(took/(100*time.Millisecond))/10)
	case took < time.Hour:
		return trf("%dm %ds", seconds/60, seconds%60)
	}
	return trf("%dh %dm %ds", seconds/3600, seconds/60%60, seconds%60)
}

// turning is the web client's sign of something that goes on: an arc that turns once in a
// second.
func turning(size float32, color gfx.Color) {
	ui.Slot().Size(size, size).Shrink(0).Draw(func(d *ui.DrawContext) {
		turn := float32(d.Canvas.Now()%time.Second) / float32(time.Second)
		d.Canvas.DrawIconTransformed(lucide.LoaderCircle, d.Rect, color, gfx.IconTransform{Rotate: turn * 2 * math.Pi})
		d.Canvas.RequestFrame()
	})
}

package main

import (
	"context"
	"time"

	"github.com/vivaui/viva/gfx"
)

// taskState is what the core says of a long operation; see tasks.rs.
type taskState string

const (
	taskRunning   taskState = "running"
	taskDone      taskState = "done"
	taskCancelled taskState = "cancelled"
	taskFailed    taskState = "failed"
)

// taskNews is what a task reported since it was last asked.
type taskNews[P any] struct {
	Updates []P       `json:"updates"`
	State   taskState `json:"state"`
	Error   string    `json:"error"`
}

// taskPause is how long a task is left alone after its news.
const taskPause = 50 * time.Millisecond

// followTask starts a long operation with one of the core's methods and waits for its
// end. It passes on what it hears before that. Cancelling the context asks the operation
// to stop; it ends when it has.
func followTask[P any](ctx context.Context, call treeCaller, method string, params any, hear func([]P)) taskNews[P] {
	var task struct {
		ID string `json:"id"`
	}
	if err := call(method, params, &task.ID); err != nil {
		return taskNews[P]{State: taskFailed, Error: err.Error()}
	}
	told := make(chan struct{})
	forget := context.AfterFunc(ctx, func() {
		defer close(told)
		_ = call("task.cancel", task, new(any)) // a task that is over has no need of it
	})
	defer func() {
		if !forget() {
			<-told // the core may be closed after this
		}
	}()
	for {
		var news taskNews[P]
		if err := call("task.follow", task, &news); err != nil {
			return taskNews[P]{State: taskFailed, Error: err.Error()}
		}
		if news.State != taskRunning {
			return news
		}
		hear(news.Updates)
		time.Sleep(taskPause)
	}
}

// backgroundTask is a long operation as the list of background tasks shows it, and the
// dialog that started it.
type backgroundTask struct {
	id    int
	icon  gfx.Icon // while it runs
	spins bool     // the icon turns
	// outlives: it does not end with the window, or ends in its own way.
	outlives bool
	title    string
	path     string // what it writes, for the button that shows its folder

	state             taskState
	failure           string
	cancelling        bool
	started, finished time.Time
	stop              context.CancelFunc

	// What the updates of the task said, for the list.
	share  float32 // how much of it is done, from 0 to 1; negative while that is not known
	object string  // what it works on
	counts string
	detail func() // more, below the rest
	show   func() // opens a dialog about it, where there is one
}

func (t *backgroundTask) running() bool { return t.state == taskRunning }

func (t *backgroundTask) cancel() {
	t.cancelling = true
	t.stop()
}

// took is how long the task has been going, or was.
func (t *backgroundTask) took() time.Duration {
	if t.running() {
		return time.Since(t.started)
	}
	return t.finished.Sub(t.started)
}

// runTask starts a long operation and lists it. hear takes in each of its updates, and
// finish its end; both are called on the UI thread.
func runTask[P any](w *workspace, task *backgroundTask, method string, params any, hear func(P), finish func()) {
	ctx, stop := context.WithCancel(context.Background())
	task.state, task.started, task.stop, task.share = taskRunning, time.Now(), stop, -1
	w.tasks.add(task)
	tell := func(updates []P) {
		for _, update := range updates {
			hear(update)
		}
	}
	w.background.run(func() func() {
		news := followTask(ctx, w.core.call, method, params, func(updates []P) {
			w.background.post(func() { tell(updates) })
		})
		finished := time.Now()
		stop()
		return func() {
			tell(news.Updates)
			task.state, task.failure, task.finished = news.State, news.Error, finished
			finish()
		}
	})
}

package main

import (
	"sync"

	"github.com/vivaui/viva/app"
)

// background runs work off the UI thread and hands what it found back to it.
type background struct {
	invalidate app.Invalidator
	pending    sync.WaitGroup
	mutex      sync.Mutex
	finished   []func()
}

// run calls work on a goroutine of its own. The function work returns is called on
// the UI thread before the next paint; only it may change the model.
func (b *background) run(work func() (apply func())) {
	b.pending.Go(func() {
		b.post(work())
	})
}

// post hands apply to the UI thread while work goes on.
func (b *background) post(apply func()) {
	b.mutex.Lock()
	b.finished = append(b.finished, apply)
	b.mutex.Unlock()
	b.invalidate.Invalidate()
}

// apply takes in what has finished since the last paint.
func (b *background) apply() {
	b.mutex.Lock()
	finished := b.finished
	b.finished = nil
	b.mutex.Unlock()
	for _, apply := range finished {
		apply()
	}
}

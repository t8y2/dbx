package main

import (
	"context"
	"encoding/json"
	"math/rand/v2"
	"strconv"
	"strings"
)

// consulWait is how long the server holds a request for what changes before it says that
// nothing did, in seconds.
const consulWait = 60

// consulFollower hears what changes at a Consul while it runs.
type consulFollower struct {
	stop  context.CancelFunc // nil when it does not run
	index string             // the state that was heard of last
}

func (f *consulFollower) running() bool { return f.stop != nil }

func (f *consulFollower) end() {
	if f.stop != nil {
		f.stop()
		f.stop = nil
	}
}

// follow asks again and again for what fields name, by method, until it is ended. hear gets
// each answer that is another one than before, and failed why there are no more.
func (f *consulFollower) follow(w *workspace, connectionID, method string, fields map[string]any, hear func(reply json.RawMessage), failed func(problem string)) {
	f.end()
	ctx, stop := context.WithCancel(context.Background())
	f.stop, f.index = stop, ""
	id := "viva-" + strconv.FormatUint(rand.Uint64(), 36)
	settings := w.consulSettings(connectionID)
	scope := settings.scope()
	context.AfterFunc(ctx, func() {
		_, _ = callConsul[bool](w.core, "cancelWatch", connectionID, []any{scope, 0, id}) // it may have answered by now
	})
	request := map[string]any{"operationId": id, "waitSeconds": consulWait}
	for name, value := range fields {
		request[name] = value
	}
	w.background.run(func() func() {
		known := ""
		for ctx.Err() == nil {
			reply, err := callConsul[json.RawMessage](w.core, method, connectionID, request)
			if ctx.Err() != nil {
				break
			}
			if err != nil {
				return func() {
					if ctx.Err() == nil {
						f.end()
						failed(err.Error())
					}
				}
			}
			var news struct {
				Changed bool `json:"changed"`
				Reset   bool `json:"indexReset"`
				Meta    struct {
					Index string `json:"index"`
				} `json:"metadata"`
			}
			_ = json.Unmarshal(reply, &news)
			index := nextConsulIndex(known, news.Meta.Index)
			known, request["index"] = index, index
			w.background.post(func() {
				if ctx.Err() != nil {
					return
				}
				if f.index = index; news.Changed || news.Reset {
					hear(reply)
				}
			})
		}
		return func() {}
	})
}

// nextConsulIndex is the state to wait for a change of. When the server counts from the start
// again, so does this (watchState.ts).
func nextConsulIndex(now, next string) string {
	before, _ := strconv.ParseUint(strings.TrimSpace(now), 10, 64)
	after, err := strconv.ParseUint(strings.TrimSpace(next), 10, 64)
	if err != nil || after == 0 || after < before {
		return "1"
	}
	return next
}

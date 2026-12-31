package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"
)

// core answers the methods of a task with what a test wants to be heard.
func taskCore(t *testing.T, news []string, cancelled chan<- struct{}) treeCaller {
	return func(method string, _, result any) error {
		reply := `"7"`
		switch method {
		case "start":
		case "task.cancel":
			close(cancelled)
			return nil
		case "task.follow":
			if len(news) == 0 {
				t.Fatal("followed a task that had ended")
			}
			reply, news = news[0], news[1:]
		default:
			return errors.New("unknown method " + method)
		}
		return json.Unmarshal([]byte(reply), result)
	}
}

func TestFollowTaskPassesOnWhatItHearsUntilTheEnd(t *testing.T) {
	core := taskCore(t, []string{`{"updates":[1,2],"state":"running"}`, `{"updates":[3],"state":"failed","error":"no room"}`}, nil)
	var heard []int
	end := followTask(context.Background(), core, "start", nil, func(updates []int) { heard = append(heard, updates...) })
	if !slices.Equal(heard, []int{1, 2}) || !slices.Equal(end.Updates, []int{3}) || end.State != taskFailed || end.Error != "no room" {
		t.Errorf("heard %v and then %+v", heard, end)
	}
	if end := followTask(context.Background(), core, "other", nil, func([]int) {}); end.State != taskFailed {
		t.Errorf("a task that did not start ended as %+v", end)
	}
}

func TestFollowTaskAsksACancelledTaskToStop(t *testing.T) {
	cancelled := make(chan struct{})
	core := taskCore(t, []string{`{"updates":[],"state":"cancelled","error":"Export cancelled"}`}, cancelled)
	ctx, stop := context.WithCancel(context.Background())
	stop()
	end := followTask(ctx, core, "start", nil, func([]int) {})
	select {
	case <-cancelled: // and before followTask returned
	default:
		t.Error("the task was not told to stop")
	}
	if end.State != taskCancelled {
		t.Errorf("it ended as %+v", end)
	}
}

func TestTaskTime(t *testing.T) {
	for took, want := range map[time.Duration]string{
		26 * time.Millisecond: "26 ms", 4390 * time.Millisecond: "4.3 s", 60 * time.Second: "1m 0s", 3725 * time.Second: "1h 2m 5s",
	} {
		if got := taskTime(took); got != want {
			t.Errorf("taskTime(%v) = %q, want %q", took, got, want)
		}
	}
}

func TestNameFilter(t *testing.T) {
	names := []string{"users", "User_roles", "orders", "orders_bak"}
	for filter, want := range map[string][]string{
		"":                   names,
		" USER ":             {"users", "User_roles"},
		"roles, bak":         {"User_roles", "orders_bak"},
		"roles，bak":          {"User_roles", "orders_bak"},
		"/^user/, bak":       {"users", "User_roles", "orders_bak"},
		"/^(users|x{1,2})$/": {"users"},
		"/s$/":               {"users", "User_roles", "orders"},
		"/(/":                nil,
		",":                  names,
	} {
		shown := nameFilter(filter)
		got := slices.DeleteFunc(slices.Clone(names), func(name string) bool { return !shown(name) })
		if !slices.Equal(got, want) {
			t.Errorf("nameFilter(%q) shows %q, want %q", filter, got, want)
		}
	}
}

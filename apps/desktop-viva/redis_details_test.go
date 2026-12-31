package main

import "testing"

func TestRedisDetails(t *testing.T) {
	var d redisDetails
	is := func(step, selected, want string) {
		t.Helper()
		if got := d.follow(selected); got != want {
			t.Errorf("%s: %q shows, want %q", step, got, want)
		}
	}
	is("nothing", "", "")
	is("a choice", "a", "a")
	d.open("a", "a")
	d.open("b", "b")
	is("a new tab", "a", "b")
	is("the list was read again", "", "b")
	is("a key without a tab", "c", "c")
	is("a key with a tab", "a", "a")
	d.rename("a", "x")
	is("a new name", "a", "x")
	d.rename("x", "b") // over the key of another tab
	if is("a name that another tab had", "a", "b"); len(d.tabs) != 1 {
		t.Error(d.tabs)
	}
	d.open("c", "c")
	d.close(func(tab redisDetail) bool { return tab.Raw == "c" })
	is("the tab that showed is closed", "a", "b")
	d.close(func(redisDetail) bool { return true })
	is("no tab is left", "a", "a")
}

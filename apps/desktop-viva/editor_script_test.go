package main

import "testing"

func TestOnlyTheLastCallIsWaitedFor(t *testing.T) {
	var c scriptCall
	first := c.start()
	second := c.start()
	if first == second || c.finish(first) || !c.running() {
		t.Error("the reply of a call that was replaced was taken")
	}
	if !c.finish(second) || c.running() || c.finish(second) {
		t.Error("the call did not finish once")
	}
}

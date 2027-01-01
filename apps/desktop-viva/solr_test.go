package main

import (
	"testing"
	"time"
)

func TestSolrTellsTimesAndSizes(t *testing.T) {
	now := time.Date(2026, 5, 10, 12, 0, 0, 0, time.UTC)
	for text, want := range map[string]string{
		"": "-", "never": "never", "2026-05-10T11:59:30Z": "just now", "2026-05-10T12:00:09.5Z": "just now", "2026-05-10T11:01:00Z": "about 59 minutes ago",
		"2026-05-08T12:30:00.123Z": "about 47 hours ago", "2026-05-08T12:00:00Z": "about 2 days ago",
	} {
		if got := solrAgo(text, now); got != want {
			t.Errorf("%q: got %q, want %q", text, got, want)
		}
	}
	for ms, want := range map[float64]string{900: "0s", 61_000: "1m 1s", 3_660_000: "1h 1m", 90_000_000: "1d 1h"} {
		if got := solrDuration(&ms); got != want {
			t.Errorf("%v: got %q, want %q", ms, got, want)
		}
	}
	for bytes, want := range map[float64]string{-1: "-", 69: "69 B", 36_147: "35.3 KB", 1 << 41: "2.0 TB", 1 << 51: "2048.0 TB"} {
		if got := solrSize(&bytes); got != want {
			t.Errorf("%v: got %q, want %q", bytes, got, want)
		}
	}
}

func TestSolrCommands(t *testing.T) {
	for _, test := range []struct {
		action      solrAction
		other, want string
	}{
		{solrReload, "x", "/admin/cores?action=RELOAD&core=a%2Fb+c"}, {solrSwap, "d&e", "/admin/cores?action=SWAP&core=a%2Fb+c&other=d%26e"},
		{solrDisable, "", "/a%2Fb%20c/replication?command=disablereplication"},
	} {
		if got := solrCommand(test.action, "a/b c", test.other); got != test.want {
			t.Errorf("got %q, want %q", got, test.want)
		}
	}
}

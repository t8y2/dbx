package gokb

import (
	"encoding/hex"
	"testing"
)

func TestChooseSCRAMMechanismPrefersSM3(t *testing.T) {
	r := readBuf([]byte("SCRAM-SHA-256\x00SCRAM-SM3\x00\x00"))
	mechanism, newHash := chooseSCRAMMechanism(&r)
	if mechanism != "SCRAM-SM3" {
		t.Fatalf("mechanism = %q, want SCRAM-SM3", mechanism)
	}
	h := newHash()
	_, _ = h.Write([]byte("dbx"))
	if got := hex.EncodeToString(h.Sum(nil)); got != "19f16f7294f1e89263c44f446c805a4f3e9192af4041b18fefeff90674f6cfee" {
		t.Fatalf("SM3 digest = %s", got)
	}
}

func TestChooseSCRAMMechanismKeepsSHA256Fallback(t *testing.T) {
	r := readBuf([]byte("SCRAM-SHA-256\x00\x00"))
	mechanism, newHash := chooseSCRAMMechanism(&r)
	if mechanism != "SCRAM-SHA-256" {
		t.Fatalf("mechanism = %q, want SCRAM-SHA-256", mechanism)
	}
	h := newHash()
	_, _ = h.Write([]byte("dbx"))
	if got := hex.EncodeToString(h.Sum(nil)); got != "e4a49ac91ae97a25f60bbe2fa6e25809af94df975aa42d3db29edc17e44e6989" {
		t.Fatalf("SHA-256 digest = %s", got)
	}
}

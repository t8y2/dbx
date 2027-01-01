package main

import "testing"

func TestWhatTheCoreSaysIsInTheLanguageInUse(t *testing.T) {
	if err := speak("zh-CN"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = speak("en") })
	for _, message := range []string{
		"SOCKS proxy authentication failed", "Oracle driver is not installed. Please install it from the Driver Manager.",
		"JRE 21 is in use by drivers: oracle, db2. Uninstall them first.",
	} {
		if said(message) == message {
			t.Errorf("%q stays English", message)
		}
	}
	if message := "ERROR: relation \"a\" does not exist"; said(message) != message {
		t.Error("what a server says stays", said(message))
	}
}

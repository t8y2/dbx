package main

import (
	"regexp"
	"strings"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// coreMessages are what the core says with a value in it that the web client has in every
// language (backend-errors.ts). Those without one are found as they are.
var coreMessages = []string{
	"%s driver is not installed. Please install it from the Driver Manager.",
	"JRE %s runtime is not installed. Please install it from the Driver Manager.",
	"JRE %s is in use by drivers: %s. Uninstall them first.",
	"Failed to remove the old JRE directory: %s (original error: %s)",
	"HTTP CONNECT proxy connection successful (%s)",
	"Proxy connection timed out (%s)",
	"Failed to connect to proxy: %s",
	"Proxy handshake timed out (%s)",
	"HTTP proxy CONNECT failed: %s",
	"Invalid SOCKS proxy version: %s",
	"SOCKS proxy selected unsupported auth method: %s",
	"SOCKS proxy connect rejected (code %s)",
	"Unsupported SOCKS bound address type: %s",
}

var corePatterns = func() []*regexp.Regexp {
	patterns := make([]*regexp.Regexp, len(coreMessages))
	for i, message := range coreMessages {
		patterns[i] = regexp.MustCompile("^" + strings.ReplaceAll(regexp.QuoteMeta(message), "%s", "(.+)") + "$")
	}
	return patterns
}()

// said is what the core says, in the language in use where there is a text for it. It is for
// what the user reads: what is looked for in a message is looked for in English.
func said(message string) string {
	if text := language.Text(message); text != message { // it has no values
		return text
	}
	for i, pattern := range corePatterns {
		if found := pattern.FindStringSubmatch(message); found != nil {
			values := make([]any, len(found)-1)
			for at, value := range found[1:] {
				values[at] = value
			}
			return trf(coreMessages[i], values...)
		}
	}
	return message
}

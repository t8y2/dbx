package main

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

var deniedWithoutPassword = regexp.MustCompile(`(?is)access denied for user.*using password:\s*no`)

// passwordExpired reports whether a MySQL server wants a new password before anything
// else, as connectionErrorHints.ts.
func passwordExpired(databaseType, message string) bool {
	text := strings.ToLower(message)
	return databaseType == "mysql" && slices.ContainsFunc([]string{
		"error 1862", "(1862)", "error 1820", "(1820)", "er_must_change_password", "your password has expired",
		"you must reset your password using alter user", "you must set password before executing this statement",
	}, func(sign string) bool { return strings.Contains(text, sign) })
}

// failure is the message of a failed connection with what can be done about it,
// and the way it took.
func (c *connectionConfig) failure(message string, profiles []transportLayer) string {
	parts := []string{c.explain(message)}
	if route := c.routeHint(profiles); route != "" {
		parts = append(parts, route)
	}
	return strings.Join(parts, "\n\n")
}

func (c *connectionConfig) explain(message string) string {
	if c.DatabaseType == "mongodb" {
		if advice := mongoAdvice(message); advice != "" {
			return message + "\n\n" + advice
		}
	}
	if c.DatabaseType != "mysql" {
		return message
	}
	text := strings.ToLower(message)
	mode := c.mysqlTLS()
	hint := ""
	switch {
	case passwordExpired(c.DatabaseType, message):
		hint = "This MySQL account's password has expired. Set a new password when prompted or update it on the server."
	case c.Password == "" && deniedWithoutPassword.MatchString(message):
		return "No database password was sent. Enter the password and try again."
	case mode == "disabled" && strings.Contains(text, "1045") && strings.Contains(text, "access denied for user"):
		hint = "With TLS disabled, 1045 may mean the account requires SSL, not only an incorrect password or grants. From a working administrator session, check the account's SHOW GRANTS. SSH alone does not satisfy REQUIRE SSL."
	case mode == "disabled":
	case strings.Contains(text, "unsupportedcertversion"):
		hint = "Strict verification does not support this server certificate version. Replace it with an X.509 v3 certificate, or use Required mode only on a trusted network."
	case slices.ContainsFunc([]string{"tls", "ssl", "handshake", "certificate", "unknown ca", "self signed"}, func(sign string) bool { return strings.Contains(text, sign) }):
		hint = "If the MySQL server does not require TLS, edit the connection, set TLS Mode to Disabled, and try again."
	}
	if hint == "" {
		return message
	}
	return message + "\n\n" + hint
}

// routeHint tells which way a connection took, when it has layers. A driver only names
// the address it dialled.
func (c *connectionConfig) routeHint(profiles []transportLayer) string {
	off := 0
	for _, layer := range c.Layers {
		if !layer.Enabled {
			off++
		}
	}
	path := strings.Join(c.route(profiles), " › ")
	switch {
	case len(c.Layers) == 0:
		return ""
	case off == len(c.Layers):
		return fmt.Sprintf("This attempt connected directly — %d configured transport layer(s) are disabled.", off)
	case off > 0:
		return fmt.Sprintf("Route: %s — %d configured layer(s) are disabled.", path, off)
	}
	return "Route: " + path
}

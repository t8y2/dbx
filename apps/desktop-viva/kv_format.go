package main

import (
	"encoding/json"
	"encoding/xml"
	"io"
	"regexp"
	"strings"
)

var (
	looksLikeShell      = regexp.MustCompile(`(?m)^#!\s*/(?:usr/)?(?:bin/)?(?:env\s+)?(?:ba|z|k)?sh\b`)
	looksLikeDockerfile = regexp.MustCompile(`(?im)^(?:#\s*syntax=\S+\s*)?(?:FROM|ARG)\s+\S+`)
	looksLikeNginx      = regexp.MustCompile(`(?m)^\s*(?:events|http|server|upstream|location)\b[^{;]*\{`)
	hasAPIVersion       = regexp.MustCompile(`(?m)^\s*apiVersion\s*:\s*\S+`)
	hasKind             = regexp.MustCompile(`(?m)^\s*kind\s*:\s*\S+`)
	looksLikeSQL        = regexp.MustCompile(`(?im)^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|WITH|GRANT|REVOKE)\b`)
	looksLikeProperties = regexp.MustCompile(`(?m)^(?:[#!].*\n)*\s*[A-Za-z0-9_.-]+\s*=\s*\S`)
	looksLikeYAML       = regexp.MustCompile(`(?m)^(---\s*$|[A-Za-z0-9_.-]+\s*:)`)
)

// keyFormat is the language a value seems to be in, in the order of kvValueFormat.ts.
func keyFormat(value *keyValue) string {
	if value.binary() {
		return kvBinary
	}
	text := ""
	if value != nil {
		text = value.Data
	}
	trimmed := strings.TrimSpace(text)
	switch {
	case trimmed == "":
		return kvPlain
	case strings.ContainsAny(trimmed[:1], "{[") && json.Valid([]byte(text)):
		return kvJSON
	case trimmed[0] == '<' && validXML(text):
		return "xml"
	case looksLikeShell.MatchString(text):
		return "shell"
	case looksLikeDockerfile.MatchString(text):
		return "dockerfile"
	case looksLikeNginx.MatchString(text):
		return "nginx"
	case hasAPIVersion.MatchString(text) && hasKind.MatchString(text):
		return "kubernetes"
	case looksLikeSQL.MatchString(text):
		return "sql"
	case looksLikeProperties.MatchString(text):
		return "properties"
	case looksLikeYAML.MatchString(text):
		return "yaml"
	}
	return kvPlain
}

func validXML(text string) bool {
	reader := xml.NewDecoder(strings.NewReader(text))
	reader.CharsetReader = func(_ string, input io.Reader) (io.Reader, error) { return input, nil }
	found := false
	for {
		token, err := reader.Token()
		if err == io.EOF {
			return found
		}
		if err != nil {
			return false
		}
		if _, ok := token.(xml.StartElement); ok {
			found = true
		}
	}
}

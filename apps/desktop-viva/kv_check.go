package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// keyFormats are the languages of a value that the editor knows.
var keyFormats = options{
	{kvPlain, "Text"}, {kvBinary, "Blob (Base64)"}, {kvJSON, "JSON"}, {"yaml", "YAML"}, {"xml", "XML"}, {"sql", "SQL"}, {"properties", "Properties"},
	{"shell", "Shell"}, {"dockerfile", "Dockerfile"}, {"nginx", "Nginx"}, {"kubernetes", "Kubernetes"},
}

// formatsOf are the formats for a server, with the first in the language of the user.
func formatsOf(server *keyServer) options {
	formats := slices.Clone(keyFormats)
	formats[0].name = tr("Text")
	if !server.binary {
		formats = slices.Delete(formats, 1, 2)
	}
	return formats
}

// keyGrammar is what the code editor calls a format.
func keyGrammar(format string) string {
	switch format {
	case "kubernetes":
		return "yaml"
	case kvBinary:
		return "text"
	}
	return format
}

var dockerfileWords = strings.Fields("ADD ARG CMD COPY ENTRYPOINT ENV EXPOSE FROM HEALTHCHECK LABEL MAINTAINER ONBUILD RUN SHELL STOPSIGNAL USER VOLUME WORKDIR")

var (
	betweenDocuments = regexp.MustCompile(`(?m)^---\s*$`)
	nginxComment     = regexp.MustCompile(`#[^\r\n]*`)
)

// valueProblem is what is wrong with a text in a format, by the rules of validateKvValue. YAML
// is checked by the core; see keyEditor.
func valueProblem(text, format string) string {
	switch format {
	case kvJSON:
		if !json.Valid([]byte(text)) {
			return tr("Invalid JSON")
		}
	case kvBinary:
		if _, _, ok := (&keyValue{"base64", text}).readable(); !ok {
			return tr("Invalid Base64 data")
		}
	case "xml":
		if !validXML(text) {
			return tr("Invalid XML syntax")
		}
	case "kubernetes":
		for _, document := range betweenDocuments.Split(text, -1) {
			if strings.TrimSpace(document) != "" && (!hasAPIVersion.MatchString(document) || !hasKind.MatchString(document)) {
				return tr("Each Kubernetes document must contain apiVersion and kind")
			}
		}
	case "properties":
		return lineProblem(text, "#!", func(line string) string {
			if strings.ContainsAny(line, "=:") || strings.HasSuffix(line, `\`) {
				return ""
			}
			return trf("Invalid Properties entry: %s", line)
		}, "Invalid Properties entry: unfinished continuation")
	case "dockerfile":
		return lineProblem(text, "#", func(line string) string {
			word := strings.Fields(line)[0]
			if slices.Contains(dockerfileWords, strings.ToUpper(word)) {
				return ""
			}
			return trf("Unknown Dockerfile instruction: %s", word)
		}, "Invalid Dockerfile: unfinished line continuation")
	case "nginx":
		depth := 0
		for _, letter := range nginxComment.ReplaceAllString(text, "") {
			switch letter {
			case '{':
				depth++
			case '}':
				depth--
			}
			if depth < 0 {
				return tr("Invalid Nginx configuration: unexpected closing brace")
			}
		}
		if depth != 0 {
			return tr("Invalid Nginx configuration: unbalanced braces")
		}
	}
	return ""
}

// lineProblem looks at each line that is no comment and does not continue the one before. A
// backslash at its end continues a line.
func lineProblem(text, comments string, wrong func(line string) string, unfinished string) string {
	continues := false
	for line := range strings.Lines(text) {
		line = strings.TrimSpace(line)
		if line == "" || strings.ContainsAny(line[:1], comments) {
			continue
		}
		before := continues
		continues = strings.HasSuffix(line, `\`)
		if before {
			continue
		}
		if problem := wrong(line); problem != "" {
			return problem
		}
	}
	if continues {
		return tr(unfinished)
	}
	return ""
}

// yamlProblem asks the core whether a text is YAML.
func (core *coreSession) yamlProblem(text string) (string, error) {
	var problem *string
	if err := core.call("kv.yaml", text, &problem); err != nil || problem == nil {
		return "", err
	}
	return fmt.Sprintf("%s: %s", tr("Invalid YAML syntax"), *problem), nil
}

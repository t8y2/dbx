package main

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

// A query tab on Elasticsearch takes requests, as the console of Kibana does, and SQL.

func (tab *queryTab) speaksElastic() bool { return speaksElastic(tab.databaseType()) }

// takesRequests reports whether a server of the type is asked with requests.
func takesRequests(databaseType string) bool {
	return speaksElastic(databaseType) || databaseType == couchStore || databaseType == solrStore
}

// requests reports whether the text of the tab is requests. Anything else is SQL.
func (tab *queryTab) requests() bool {
	return takesRequests(tab.databaseType()) && isRequest(tab.editor.text())
}

var (
	requestLine = regexp.MustCompile(`(?i)^(GET|POST|PUT|PATCH|DELETE|HEAD)[ \t]+\S+`)
	beginsQuery = regexp.MustCompile(`(?i)(?:^|;)\s*(?:select|with)\b[^;]*$`)
)

// languageOf is the dialect of a text for a type of database.
func languageOf(text, databaseType string) *dialect {
	if takesRequests(databaseType) && isRequest(text) {
		return dialectFor(requestLanguage)
	}
	return dialectFor(databaseType)
}

func isRequest(text string) bool { return requestLine.MatchString(text[commentsEnd(text):]) }

// commentsEnd is where the blank lines and comments that a text begins with end.
func commentsEnd(text string) int {
	at := 0
	for {
		at += len(text[at:]) - len(strings.TrimLeft(text[at:], " \t\r\n"))
		end := 0
		switch rest := text[at:]; {
		case strings.HasPrefix(rest, "#"), strings.HasPrefix(rest, "//"):
			end = strings.IndexByte(rest, '\n')
		case strings.HasPrefix(rest, "/*"):
			if end = strings.Index(rest, "*/"); end >= 0 {
				end += 2
			}
		default:
			return at
		}
		if end < 0 {
			return len(text)
		}
		at += end
	}
}

// completesRequest reports whether what is typed at the caret is part of a request, or may
// become one.
func (e *sqlEditor) completesRequest() bool {
	return e.tab != nil && e.tab.speaksElastic() && (e.tab.requests() || !beginsQuery.MatchString(e.text()[:e.caret()]))
}

// requestTokens colors the methods of requests, the JSON after them and the comments before.
func requestTokens(text string) (tokens []token, inks []codeInk) {
	add := func(start, end int, ink codeInk) {
		tokens, inks = append(tokens, token{Start: start, End: end}), append(inks, ink)
	}
	for at := 0; at < len(text); {
		end := at + lineEnd(text[at:], 0)
		line := text[at:end]
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		switch code := line[indent:]; {
		case strings.HasPrefix(code, "#"), strings.HasPrefix(code, "//"):
			add(at+indent, end, noteInk)
		case strings.HasPrefix(code, "/*"):
			closed := strings.Index(text[at:], "*/")
			if end = len(text); closed >= 0 {
				end = at + closed + 2
			}
			add(at+indent, end, noteInk)
			at = end
			continue
		case requestLine.MatchString(code):
			path := len(requestLine.FindString(code))
			add(at+indent, at+indent+strings.IndexAny(code, " \t"), keywordInk)
			for _, run := range jsonRuns(code[path:]) {
				add(at+indent+path+run.start, at+indent+path+run.end, run.ink)
			}
		default:
			for _, run := range jsonRuns(line) {
				add(at+run.start, at+run.end, run.ink)
			}
		}
		at = end + 1
	}
	return tokens, inks
}

// compressRequests writes the JSON of each request on one line, below the line that says what
// is asked. The web client joins all lines, and what is left is no request any more.
func compressRequests(text string) string {
	var lines, body []string
	flush := func() {
		whole := strings.Join(body, "\n")
		var compact bytes.Buffer
		if json.Compact(&compact, []byte(whole)) == nil {
			whole = compact.String()
		}
		if len(body) > 0 {
			lines = append(lines, whole)
		}
		body = nil
	}
	for line := range strings.Lines(text) {
		switch code := strings.TrimSpace(line); {
		case requestLine.MatchString(code), strings.HasPrefix(code, "#"), strings.HasPrefix(code, "//"):
			flush()
			lines = append(lines, code)
		case code != "":
			body = append(body, strings.TrimRight(line, " \t\r\n"))
		}
	}
	flush()
	return strings.Join(lines, "\n")
}

// elasticRun is what a page of a SELECT has for the pages after it; see ElasticRun in
// elastic_editor.rs.
type elasticRun struct {
	Cursors   []string `json:"cursors"`
	Restarted bool     `json:"restarted"`
	// Items is set for DynamoDB, which goes from page to page as well but reads all rows at
	// once when it is asked to.
	Items bool `json:"items"`
}

// goesOn reports whether there is a page after this one, of a result that tells.
func (r *statementResult) goesOn() bool { return r.pageNumber() <= len(r.cursors) }

// readAfter keeps where the pages begin that were on the way to the one that was read, which
// is where the next ones are found from.
func (r *statementResult) readAfter(known []string) {
	if r.Restarted {
		known = nil
	}
	r.cursors = append(slices.Clone(known), r.Cursors...)
}

// from is how a page of a SELECT on Elasticsearch is found: from the nearest one before it
// whose beginning is known. Another size or order makes other pages.
func (r *statementResult) from(page resultPage) (resultPage, []string) {
	if r.Cursors == nil {
		return page, nil
	}
	number := page.Offset / page.Size
	known := min(number, len(r.cursors))
	if page.Size != r.page.Size || page.by != r.page.by || number == 0 {
		known = 0
	}
	if page.Steps = number - known; known > 0 {
		page.Cursor = r.cursors[known-1]
	}
	return page, r.cursors[:known]
}

// forget lets go of what the server keeps for the pages of the results. It does so itself
// after a while, and the way to a page then begins at the first one again.
func (p *resultPane) forget(results []*statementResult) {
	core := p.tab.workspace.core
	for _, r := range results {
		if len(r.cursors) == 0 || r.Items {
			continue
		}
		request := map[string]string{"connectionId": r.at.ConnectionID, "database": r.at.Database, "cursor": r.cursors[len(r.cursors)-1]}
		p.tab.workspace.background.run(func() func() {
			_ = core.call("elastic.release", request, new(any))
			return func() {}
		})
	}
}

// manyRequests is how many requests a way to a page may take without a question.
const manyRequests = 100

// walks asks before a page is read that takes many requests to get to.
func (p *resultPane) walks(page resultPage, read func()) {
	if at, _ := p.current().from(page); at.Steps+1 >= manyRequests {
		p.dialog.confirmWalk(page.Offset/page.Size+1, at.Steps+1, read)
		return
	}
	read()
}

func (d *resultDialog) confirmWalk(page, requests int, proceed func()) {
	*d = resultDialog{
		open: true, title: "Confirm deep Elasticsearch page jump", action: "Continue", proceed: proceed,
		message: trf("Elasticsearch search_after cannot jump directly to a page. DBX must fetch missing cursors in order, and backward navigation restarts from page 1. Jumping to page %d is expected to send %d queries. This may take a long time and increase cluster load. Continue?", page, requests),
	}
}

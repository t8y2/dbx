package main

import (
	"slices"
	"strings"

	textedit "github.com/vivaui/viva/text"
)

// queryLanguage is a language of a server that is no SQL: what the editor colors and
// completes of it.
type queryLanguage interface {
	tokenize(text string) []token
	// place is what can be completed at the caret, or nil.
	place(text string, caret int) *languagePlace
}

// languagePlace is a word that is being completed.
type languagePlace struct {
	typed textedit.Span // the word, also behind the caret
	word  string        // as far as it is typed
	opens bool          // completions come up without being asked for
	items func(s *languageSuggester)
}

// languageSuggester gathers the completions of a place.
type languageSuggester struct {
	workspace *workspace
	at        target
	index     *databaseIndex
	place     *languagePlace
	replaced  string // all of the word
	lowerCase bool
	items     []completion
}

// languagePlace is what of a language other than SQL is completed at the caret. It reports
// false for SQL.
func (e *sqlEditor) languagePlace() (*languagePlace, bool) {
	if e.dialect == nil || e.dialect.language == nil {
		return nil, false
	}
	return e.dialect.language.place(e.text(), e.caret()), true
}

func (e *sqlEditor) fillLanguage(place *languagePlace) {
	w, list := e.tab.workspace, &e.completion
	s := &languageSuggester{
		workspace: w, at: e.tab.at, index: w.metadata.database(w, e.tab.at), place: place, lowerCase: prefs.lowerCase(),
		replaced: strings.TrimSuffix(e.text()[place.typed.Start:place.typed.End], "`"),
	}
	place.items(s)
	list.items, list.version = s.sorted(), w.metadata.version
	for i := range list.items {
		list.items[i].over += place.typed.End - e.caret()
	}
}

// add takes up what starts as the user typed. A boost puts it before others; among equal ones
// the word itself comes first, then those in the same letters.
func (s *languageSuggester) add(item completion, boost float64) {
	s.addAs(item, item.label, boost)
}

func (s *languageSuggester) addAs(item completion, by string, boost float64) {
	typed := s.place.word
	if len(by) < len(typed) || !strings.HasPrefix(strings.ToLower(by), strings.ToLower(typed)) {
		return
	}
	if slices.ContainsFunc(s.items, func(known completion) bool { return known.kind == item.kind && known.label == item.label }) {
		return
	}
	item.score = boost
	if !strings.HasPrefix(by, typed) {
		item.score -= 200
	}
	if len(by) != len(typed) {
		item.score -= 100
	}
	if len(s.replaced) > len(typed) { // the rest of the word is typed already
		switch word := strings.ToLower(s.replaced); {
		case by == s.replaced:
			item.score += 30000
		case strings.ToLower(by) == word:
			item.score += 20000
		case strings.HasPrefix(strings.ToLower(by), word):
			item.score += 10000
		}
	}
	s.items = append(s.items, item)
}

func (s *languageSuggester) sorted() []completion {
	slices.SortStableFunc(s.items, func(a, b completion) int {
		switch {
		case a.score > b.score:
			return -1
		case a.score < b.score:
			return 1
		}
		return strings.Compare(strings.ToLower(a.label), strings.ToLower(b.label))
	})
	return s.items[:min(len(s.items), maxCompletions)]
}

func (s *languageSuggester) keyword(word, detail string, boost float64) {
	if s.lowerCase {
		word = strings.ToLower(word)
	}
	s.add(completion{kind: keywordCompletion, label: word, detail: detail, apply: word + " "}, boost)
}

// snippets are the ones of the user. Those the client came with are SQL.
func (s *languageSuggester) snippets() {
	if s.place.word == "" {
		return
	}
	for _, snippet := range prefs.Snippets.list() {
		if !snippet.on() || strings.HasPrefix(snippet.ID, "builtin-") {
			continue
		}
		detail := strings.ReplaceAll(placeholder.ReplaceAllString(snippet.Body, "$1"), "\n", " ")
		s.addAs(completion{kind: snippetCompletion, label: snippet.Label, detail: detail, apply: snippet.Body}, snippet.Prefix, 4000)
	}
}

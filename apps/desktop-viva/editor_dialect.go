package main

import (
	_ "embed"
	"encoding/json"
	"strings"
	"sync"
)

// dialectData is written by dialects.mjs from the web client's word lists.
//
//go:embed dialects.json
var dialectData []byte

// wordClass is what a dialect takes an unquoted word for.
type wordClass uint8

const (
	plainWord wordClass = iota
	keywordWord
	typeWord
)

// dialect is the vocabulary and the lexical rules of a database's SQL.
type dialect struct {
	Keywords         string            `json:"keywords"`
	Types            string            `json:"types"`
	Builtins         string            `json:"builtins"`
	IdentifierQuotes string            `json:"identifierQuotes"`
	BackslashEscapes bool              `json:"backslashEscapes"`
	HashComments     bool              `json:"hashComments"`
	Complete         []string          `json:"complete"`  // keywords offered while typing
	Functions        map[string]string `json:"functions"` // names and the parameters they are completed with

	slashComments bool          // // begins a comment, and -- does not
	language      queryLanguage // what it is instead of SQL, or nil
	requests      bool          // it is no SQL but requests to Elasticsearch

	words    map[string]wordClass
	builtins map[string]bool
}

// vocabulary is what the dialects share.
type vocabulary struct {
	ByType          map[string]int    `json:"types"`
	Dialects        []dialect         `json:"dialects"`
	DataTypes       []string          `json:"dataTypes"`
	Frequent        []string          `json:"frequent"`
	DDL             []string          `json:"ddl"`
	FunctionDetails map[string]string `json:"functionDetails"`
}

// requestLanguage is the name of what is no SQL in the editor of an Elasticsearch connection.
const requestLanguage = "requests"

var loadVocabulary = sync.OnceValue(func() *vocabulary {
	v := new(vocabulary)
	if err := json.Unmarshal(dialectData, v); err != nil {
		panic("dialects.json: " + err.Error())
	}
	for i := range v.Dialects {
		d := &v.Dialects[i]
		d.words, d.builtins = make(map[string]wordClass), make(map[string]bool)
		for word := range strings.FieldsSeq(d.Builtins) {
			d.builtins[word] = true
		}
		// The web client colors the functions a dialect builds in as keywords.
		for _, class := range []struct {
			words string
			class wordClass
		}{{"true false null", keywordWord}, {d.Keywords, keywordWord}, {d.Types, typeWord}, {d.Builtins, keywordWord}} {
			for word := range strings.FieldsSeq(class.words) {
				d.words[word] = class.class
			}
		}
	}
	// The web client colors the MongoDB shell as SQL, but for the comments.
	shell := v.Dialects[v.ByType["jdbc"]]
	shell.slashComments = true
	v.ByType["mongodb"] = len(v.Dialects)
	v.ByType[requestLanguage] = len(v.Dialects) + 1
	v.Dialects = append(v.Dialects, shell, dialect{requests: true})
	for name, language := range loadGraphLanguages() {
		v.ByType[name] = len(v.Dialects)
		v.Dialects = append(v.Dialects, language.dialect())
	}
	v.ByType["victoriametrics"] = len(v.Dialects)
	v.Dialects = append(v.Dialects, metricLanguage{}.dialect())
	return v
})

// dialectFor is the SQL of a database type, and generic SQL for one without a
// dialect of its own.
func dialectFor(databaseType string) *dialect {
	v := loadVocabulary()
	index, ok := v.ByType[databaseType]
	if !ok {
		index = v.ByType["jdbc"]
	}
	return &v.Dialects[index]
}

func (d *dialect) classify(word string) wordClass { return d.words[strings.ToLower(word)] }

// builtin reports a function that is colored as a keyword and is not one.
func (d *dialect) builtin(word string) bool { return d.builtins[strings.ToLower(word)] }

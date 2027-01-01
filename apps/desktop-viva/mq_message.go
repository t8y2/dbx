package main

import (
	"encoding/base64"
	"encoding/json"
	"maps"
	"slices"
	"strings"
)

// mqMessage is a message that was read and left where it is.
type mqMessage struct {
	Position    int               `json:"position"`
	ID          string            `json:"messageId"`
	Key         string            `json:"key"`
	Published   string            `json:"publishTime"`
	Exchange    string            `json:"exchange"`
	Redelivered *bool             `json:"redelivered"`
	Properties  map[string]string `json:"properties"`
	Headers     map[string]string `json:"headers"`
	Base64      string            `json:"payloadBase64"`
	Text        *string           `json:"payloadText"`

	content []byte // of the payload, once it was asked for
	search  string
}

type mqMessages struct {
	Messages   []mqMessage `json:"messages"`
	Incomplete bool        `json:"incomplete"`
	Scanned    *int        `json:"scannedCount"`
}

func (m *mqMessage) bytes() []byte {
	if m.content == nil {
		m.content, _ = base64.StdEncoding.DecodeString(m.Base64)
		if len(m.content) == 0 && m.Text != nil {
			m.content = []byte(*m.Text)
		}
	}
	return m.content
}

// payload is the content as text. decode reads Thrift, which is none.
func (m *mqMessage) payload(decode bool) string {
	if decode && !mqPlain(m.bytes()) {
		if value, ok := decodeThrift(m.bytes()); ok {
			return docJSON(value)
		}
	}
	if m.Text != nil {
		return *m.Text
	}
	return m.Base64
}

// identity tells a message from the others. Kafka counts in each partition on its own.
func (m *mqMessage) identity() string {
	return m.Properties["partition"] + ":" + firstText(m.ID, string(rune(m.Position)))
}

// contains reports whether a word, in lower case, is anywhere in the message.
func (m *mqMessage) contains(word string) bool {
	if m.search == "" {
		parts := []string{m.ID, m.Key, m.Properties["partition"], m.Published, mqTime(m.Published), m.payload(false)}
		for _, name := range slices.Sorted(maps.Keys(m.Headers)) {
			parts = append(parts, name, m.Headers[name])
		}
		m.search = strings.ToLower(strings.Join(parts, "\n"))
	}
	return strings.Contains(m.search, word)
}

// mqFields are headers or properties as JSON, for the clipboard.
func mqFields(fields map[string]string) string {
	text, _ := json.MarshalIndent(fields, "", "  ") // its keys are in order
	return string(text)
}

// preview is the start of a text on one line.
func mqPreview(text string) string {
	if text == "" {
		return "—"
	}
	letters := []rune(text[:min(len(text), 4*180)])
	short := len(letters) <= 180 && len(text) <= 4*180
	if !short {
		letters = letters[:min(len(letters), 180)]
	}
	shown := strings.Join(strings.Fields(string(letters)), " ")
	if !short {
		shown += "…"
	}
	return shown
}

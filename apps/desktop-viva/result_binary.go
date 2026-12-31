package main

import (
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// How bytes are shown and edited, as in binaryCellDownload.ts of the web client. A driver
// gives them as "0x" and hexadecimal digits.

var (
	fixedBinary = regexp.MustCompile(`(?i)^binary\b`)
	anyBinary   = regexp.MustCompile(`(?i)^(?:binary|varbinary)\b`)
	rawBinary   = regexp.MustCompile(`(?i)^raw(?:\s*\(\s*\d+\s*\))?$`)
	blobType    = regexp.MustCompile(`(?i)^(?:tiny|medium|long)?blob\b`)
	byteaType   = regexp.MustCompile(`(?i)^(?:\w+\.)?bytea$`)
)

// bytesOf reads the bytes of a value, and is false for another value and for bytes of which
// only the start was read.
func bytesOf(v value) ([]byte, bool) {
	text := strings.TrimSpace(v.text)
	if v.kind != textValue || len(text) < 2 || text[:2] != "0x" && text[:2] != "0X" && text[:2] != `\x` {
		return nil, false
	}
	data, err := hex.DecodeString(text[2:])
	return data, err == nil
}

func hexValue(data []byte) value {
	return value{kind: textValue, text: "0x" + hex.EncodeToString(data)}
}

// printable is UTF-8 without control characters, which bytes of a picture hardly ever are.
func printable(data []byte) (string, bool) {
	text := string(data)
	return text, utf8.ValidString(text) && !strings.HasPrefix(text, "\ufeff") && !strings.ContainsFunc(text, func(r rune) bool {
		return unicode.IsControl(r) && r != '\t' && r != '\n' && r != '\r'
	})
}

func isOracle(databaseType string) bool {
	return databaseType == "oracle" || databaseType == "oceanbase-oracle"
}

// editsText reports whether readable bytes of a column are edited as text whatever they are.
func editsText(typeName, databaseType string) bool {
	typeName = strings.TrimSpace(typeName)
	return databaseType == "postgres" && byteaType.MatchString(typeName) ||
		(databaseType == "mysql" || isOracle(databaseType)) && blobType.MatchString(typeName)
}

// binaryText is what a cell of bytes shows: the text they are, or how many they are.
func binaryText(typeName, databaseType string) valueFormat {
	typeName = strings.TrimSpace(typeName)
	label := "BLOB"
	if !strings.Contains(strings.ToLower(typeBase(typeName)), "blob") {
		label = strings.ToUpper(typeBase(typeName))
	}
	return func(v value) (string, bool) {
		data, ok := bytesOf(v)
		if !ok {
			start, short := strings.CutSuffix(strings.TrimSpace(v.text), "...")
			_, ok = bytesOf(value{kind: v.kind, text: start})
			return label + " [...]", short && ok
		}
		if databaseType == "oracle" && rawBinary.MatchString(typeName) && len(data) > 0 && len(data) <= 16 {
			return hexValue(data).text, true // a GUID
		}
		if anyBinary.MatchString(typeName) || editsText(typeName, databaseType) {
			shown := data
			if fixedBinary.MatchString(typeName) {
				shown = []byte(strings.TrimRight(string(data), "\x00"))
			}
			if text, ok := printable(shown); ok {
				return text, true
			}
		}
		return fmt.Sprintf("%s [%s]", label, byteSize(len(data))), true
	}
}

func byteSize(size int) string {
	scaled := func(unit int, name string) (string, bool) {
		decimals := 0
		if size < 10*unit {
			decimals = 1
		}
		text := fmt.Sprintf("%.*f", decimals, float64(size)/float64(unit))
		return text + " " + name, text != "1024"
	}
	if size < 1024 {
		return fmt.Sprintf("%d bytes", size)
	}
	if text, ok := scaled(1<<10, "KB"); ok && size < 1<<20 {
		return text
	}
	text, _ := scaled(1<<20, "MB")
	return text
}

// asText is the text that the bytes in a column are edited as, when the same bytes can be
// made of it again. The bytes of a column with a format of its own are edited as they are.
func (view *resultGrid) asText(place int, v value) (string, bool) {
	typeName := view.set.typeName(place)
	edited := editsText(typeName, view.databaseType)
	if !edited && (view.databaseType != "mysql" || !anyBinary.MatchString(typeName) || view.formatted(place)) {
		return "", false
	}
	data, ok := bytesOf(v)
	if !ok {
		return "", false
	}
	text, ok := printable(data)
	return text, ok && (edited || !strings.Contains(text, "\r"))
}

// The formats of a column of bytes.
const (
	hexFormat         formatKind = "binary-hex"
	textFormat        formatKind = "binary-text"
	uuidFormat        formatKind = "binary-uuid"
	swappedUUIDFormat formatKind = "binary-uuid-swapped"
)

func formatsBytes(typeName string) bool {
	typeName = strings.TrimSpace(typeName)
	return anyBinary.MatchString(typeName) || rawBinary.MatchString(typeName)
}

func (kind formatKind) bytesFormat() valueFormat {
	return func(v value) (string, bool) {
		data, ok := bytesOf(v)
		if !ok {
			return "", false
		}
		digits := hex.EncodeToString(data)
		switch {
		case kind == textFormat:
			if text, ok := printable(data); ok {
				return text, true
			}
		case kind == hexFormat || len(data) != 16:
		default:
			if kind == swappedUUIDFormat { // UUID_TO_BIN(uuid, 1) of MySQL puts the high part of the time first
				digits = digits[8:16] + digits[4:8] + digits[:4] + digits[16:]
			}
			return strings.Join([]string{digits[:8], digits[8:12], digits[12:16], digits[16:20], digits[20:]}, "-"), true
		}
		return "0x" + digits, true
	}
}

package main

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// valueKind separates values that show the same text: SQL NULL and the word NULL,
// the number 7 and the text a driver returns for it. DBX compares cells by both, so
// a draft that only changes the kind is still a change.
type valueKind uint8

const (
	nullValue valueKind = iota
	textValue
	numberValue
	boolValue
	jsonValue  // an object or an array, as compact JSON
	arrayValue // a PostgreSQL array edited in the grid, as its literal
)

type value struct {
	kind valueKind
	text string
	json string // of an arrayValue, for DBX core
	// shown is what the grid shows for the value when that is not its text.
	shown string
}

func (v value) String() string {
	if v.kind == nullValue {
		return "NULL"
	}
	return v.text
}

// MarshalJSON writes a cell for DBX core.
func (v value) MarshalJSON() ([]byte, error) {
	switch v.kind {
	case nullValue:
		return []byte("null"), nil
	case textValue:
		return json.Marshal(v.text)
	case arrayValue:
		return []byte(v.json), nil
	}
	return []byte(v.text), nil
}

// UnmarshalJSON reads one cell of a DBX QueryResult.
func (v *value) UnmarshalJSON(data []byte) error {
	switch data[0] {
	case 'n':
		*v = value{}
	case '"':
		v.kind = textValue
		return json.Unmarshal(data, &v.text)
	case 't', 'f':
		*v = value{kind: boolValue, text: string(data)}
	case '{', '[':
		var compact bytes.Buffer
		if err := json.Compact(&compact, data); err != nil {
			return err
		}
		*v = value{kind: jsonValue, text: compact.String()}
	default:
		*v = value{kind: numberValue, text: string(data)}
	}
	return nil
}

// inputMode is how an empty input is read, which depends on where it came from.
type inputMode uint8

const (
	typedInput  inputMode = iota // the cell editor
	pastedInput                  // an empty field is an empty string where the column has one
	bulkInput                    // an empty edit of several cells sets them to NULL
)

// coerce reads text as a value of a column, following coerceDataGridCellValue of the
// web grid (apps/desktop/src/lib/dataGrid/dataGridCellCoercion.ts). original is what
// the database returned, and typeName the column's type in the table's metadata.
func coerce(input string, original value, typeName string, mode inputMode) value {
	kind := typeKindOf(typeName)
	if input == "" && (mode == bulkInput || original.kind == nullValue && !(mode == pastedInput && kind == stringType)) {
		return value{}
	}
	switch {
	case isUUID(typeName):
		if input == original.text && original.kind == textValue {
			return original
		}
		if input = strings.TrimSpace(input); input == "" {
			return value{}
		}
		return value{kind: textValue, text: input}
	case isArray(typeName):
		if elements, ok := arrayElements(input, typeName); ok {
			if data, err := json.Marshal(elements); err == nil {
				return value{kind: arrayValue, text: formatArray(elements), json: string(data)}
			}
		}
	}
	numeric := isNumeric(typeName) || typeName == "" && original.kind == numberValue
	if numeric && strings.TrimSpace(input) == "" {
		return value{}
	}
	if numeric {
		input = ungroupNumber(input)
	}
	if kind == booleanType || typeName == "" && original.kind == boolValue {
		switch strings.ToLower(strings.TrimSpace(input)) {
		case "true", "1":
			return value{kind: boolValue, text: "true"}
		case "false", "0":
			return value{kind: boolValue, text: "false"}
		}
	}
	if numeric {
		if number, ok := parseNumber(input); ok {
			trimmed := strings.TrimSpace(input)
			if keepsNumberText(typeName, trimmed, number) {
				if original.kind != nullValue && trimmed == original.text {
					return original
				}
				return value{kind: textValue, text: trimmed}
			}
			return value{kind: numberValue, text: formatNumber(number)}
		}
	}
	return value{kind: textValue, text: straightenJSON(input)}
}

var (
	numberText   = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$`)
	integerText  = regexp.MustCompile(`^[+-]?\d+$`)
	groupedText  = regexp.MustCompile(`^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:[eE][+-]?\d+)?$`)
	exactDecimal = regexp.MustCompile(`\b(?:decimal|numeric|number|dec|money|smallmoney|bigdecimal|bignumeric|big_numeric|fixed)\b`)
	largeInteger = regexp.MustCompile(`\b(?:bigint|int8|int64|uint64|u64|bigserial|serial8|int128|uint128|int256|uint256)\b`)
)

// maxSafeInteger is the largest integer DBX stores as a number; the web client reads
// numbers as doubles.
const maxSafeInteger = 1<<53 - 1

func parseNumber(input string) (float64, bool) {
	input = strings.TrimSpace(input)
	if !numberText.MatchString(input) {
		if len(input) > 2 && input[0] == '0' && strings.ContainsRune("xXoObB", rune(input[1])) {
			if n, err := strconv.ParseUint(input, 0, 64); err == nil && !strings.Contains(input, "_") {
				return float64(n), true
			}
		}
		return 0, false
	}
	n, err := strconv.ParseFloat(input, 64)
	return n, err == nil
}

// keepsNumberText reports whether a number has digits a double would lose.
func keepsNumberText(typeName, input string, n float64) bool {
	if !numberText.MatchString(input) {
		return false
	}
	typeName = strings.ToLower(typeName)
	unsafe := n != math.Trunc(n) || math.Abs(n) > maxSafeInteger
	switch {
	case exactDecimal.MatchString(typeName):
		return true
	case largeInteger.MatchString(typeName), integerText.MatchString(input):
		return unsafe
	}
	mantissa, _, _ := strings.Cut(strings.ToLower(strings.TrimLeft(input, "+-")), "e")
	return len(strings.TrimLeft(strings.Replace(mantissa, ".", "", 1), "0")) > 15
}

// formatNumber writes a number as JavaScript does.
func formatNumber(n float64) string {
	if n == 0 {
		return "0"
	}
	if a := math.Abs(n); a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(n, 'f', -1, 64)
	}
	mantissa, exponent, _ := strings.Cut(strconv.FormatFloat(n, 'e', -1, 64), "e")
	return mantissa + "e" + exponent[:1] + strings.TrimLeft(exponent[1:], "0")
}

// ungroupNumber drops the thousands separators of a number pasted from a spreadsheet.
func ungroupNumber(input string) string {
	if trimmed := strings.TrimSpace(input); groupedText.MatchString(trimmed) {
		return strings.ReplaceAll(trimmed, ",", "")
	}
	return input
}

var smartQuotes = strings.NewReplacer("“", `"`, "”", `"`, "„", `"`, "‟", `"`, "＂", `"`)

// straightenJSON repairs JSON whose quotes an input method made typographic.
func straightenJSON(input string) string {
	trimmed := strings.TrimSpace(input)
	if !strings.HasPrefix(trimmed, "{") && !strings.HasPrefix(trimmed, "[") || json.Valid([]byte(input)) {
		return input
	}
	if straight := smartQuotes.Replace(input); json.Valid([]byte(straight)) {
		return straight
	}
	return input
}

// arrayElements reads a PostgreSQL array literal or a JSON array; false leaves the
// input to be stored as it is.
func arrayElements(input, typeName string) ([]any, bool) {
	input = strings.TrimSpace(input)
	if strings.HasPrefix(input, "[") {
		decoder := json.NewDecoder(strings.NewReader(straightenJSON(input)))
		decoder.UseNumber()
		var elements []any
		if decoder.Decode(&elements) != nil || decoder.More() {
			return nil, false
		}
		return elements, true
	}
	if !strings.HasPrefix(input, "{") || !strings.HasSuffix(input, "}") {
		return nil, false
	}
	element := strings.TrimPrefix(strings.TrimSpace(strings.TrimSuffix(strings.ToLower(strings.TrimSpace(typeName)), "[]")), "_")
	return parseArray(input[1:len(input)-1], element), true
}

func parseArray(inner, element string) []any {
	elements := []any{}
	for i := 0; i < len(inner); {
		for i < len(inner) && inner[i] == ' ' {
			i++
		}
		if i >= len(inner) {
			break
		}
		switch inner[i] {
		case '"':
			var text strings.Builder
			for i++; i < len(inner) && inner[i] != '"'; i++ {
				if inner[i] == '\\' && i+1 < len(inner) {
					i++
				}
				text.WriteByte(inner[i])
			}
			i++
			elements = append(elements, text.String())
		case '{':
			start, depth := i, 0
			for ; i < len(inner); i++ {
				if inner[i] == '{' {
					depth++
				} else if inner[i] == '}' {
					if depth--; depth == 0 {
						i++
						break
					}
				}
			}
			elements = append(elements, parseArray(strings.TrimSuffix(inner[start+1:i], "}"), element))
		default:
			start := i
			for i < len(inner) && inner[i] != ',' && inner[i] != '}' {
				i++
			}
			elements = append(elements, arrayElement(strings.TrimSpace(inner[start:i]), element))
		}
		for i < len(inner) && inner[i] == ' ' {
			i++
		}
		if i < len(inner) && inner[i] == ',' {
			i++
		}
	}
	return elements
}

func arrayElement(token, typeName string) any {
	switch strings.ToLower(token) {
	case "null":
		return nil
	case "true":
		return true
	case "false":
		return false
	}
	if n, ok := parseNumber(token); ok && numberText.MatchString(token) && !strings.HasPrefix(token, "+") &&
		!keepsNumberText(typeName, token, n) {
		return json.Number(formatNumber(n))
	}
	return token
}

func formatArray(elements []any) string {
	var b strings.Builder
	b.WriteByte('{')
	for i, element := range elements {
		if i > 0 {
			b.WriteByte(',')
		}
		switch element := element.(type) {
		case nil:
			b.WriteString("NULL")
		case []any:
			b.WriteString(formatArray(element))
		case bool:
			b.WriteString(strconv.FormatBool(element))
		case json.Number:
			b.WriteString(element.String())
		case string:
			writeArrayText(&b, element)
		default:
			text, _ := json.Marshal(element)
			writeArrayText(&b, string(text))
		}
	}
	b.WriteByte('}')
	return b.String()
}

func writeArrayText(b *strings.Builder, text string) {
	if text != "" && !strings.ContainsAny(text, " \t\r\n\f\v,\"{}\\") && !strings.EqualFold(text, "NULL") {
		b.WriteString(text)
		return
	}
	b.WriteByte('"')
	b.WriteString(strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(text))
	b.WriteByte('"')
}

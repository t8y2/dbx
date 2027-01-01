package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// transformKind is what a value is made into for reading: cellValueTransform.ts.
type transformKind string

const (
	timestampTransform  transformKind = "timestamp"
	jsonTransform       transformKind = "json"
	compactTransform    transformKind = "jsonCompact"
	stripTransform      transformKind = "stripControls"
	xmlTransform        transformKind = "xml"
	encode64Transform   transformKind = "base64Encode"
	decode64Transform   transformKind = "base64Decode"
	image64Transform    transformKind = "base64Image"
	file64Transform     transformKind = "base64File"
	encodeURLTransform  transformKind = "urlEncode"
	decodeURLTransform  transformKind = "urlDecode"
	unicodeTransform    transformKind = "unicodeEscape"
	radixTransform      transformKind = "radix"
	flatLinesTransform  transformKind = "flattenLines"
	mostTransformed                   = 50_000 // characters
	mostTransformedFile               = 10_000_000
	mostTransformResult               = 200_000
	mostTransformDigits               = 4_096
)

var transformKinds = []transformKind{
	timestampTransform, jsonTransform, compactTransform, stripTransform, xmlTransform, encode64Transform, decode64Transform, image64Transform,
	file64Transform, encodeURLTransform, decodeURLTransform, unicodeTransform, radixTransform, flatLinesTransform,
}

var transformNames = map[transformKind]string{
	timestampTransform: "Timestamp → date/time", jsonTransform: "Format JSON", compactTransform: "Compact JSON",
	stripTransform: "Remove control characters", xmlTransform: "Format XML", encode64Transform: "Text → Base64 (UTF-8)",
	decode64Transform: "Base64 → text (UTF-8)", image64Transform: "Base64 → image", file64Transform: "Base64 → file (any format)",
	encodeURLTransform: "URL component encode", decodeURLTransform: "URL component decode", unicodeTransform: "Text → Unicode escapes",
	radixTransform: "Integer base conversion", flatLinesTransform: "Collapse lines to one",
	pluginTransform: "Plugin decode",
}

// pluginTransform has a plugin decode the value. It is offered once one can.
const pluginTransform transformKind = "plugin"

func (k transformKind) makesFile() bool { return k == image64Transform || k == file64Transform }

func (k transformKind) limit() int {
	if k.makesFile() {
		return mostTransformedFile
	}
	if k == pluginTransform {
		return mostPluginValue
	}
	return mostTransformed
}

// transformOptions are what the user chose for a transform.
type transformOptions struct {
	kind     transformKind
	clean    bool   // the JSON without control characters is laid out
	unit     string // of a timestamp: "auto", "seconds" or "milliseconds"
	zone     string
	pattern  string
	from, to int    // the bases of a number
	codec    string // the key of the plugin's
}

// transformed is what came of a value: text, or bytes that were not text.
type transformed struct {
	text string
	unit string // the one that was found out
	file *decodedFile
}

// transformError is why a value cannot be transformed, in English.
type transformError string

func (e transformError) Error() string { return string(e) }

const (
	errTransform     transformError = "Unable to convert. Check the input format and conversion options."
	errTransformSize transformError = "the limits" // problem has the numbers
	errTimestamp     transformError = "Enter an integer timestamp within the supported date range."
	errTimestampUnit transformError = "Cannot determine the timestamp unit. Select seconds or milliseconds explicitly."
	errInteger       transformError = "Enter an integer with digits valid for the selected source base, without a base prefix."
	errBase64        transformError = "Enter valid Base64 whose decoded bytes form valid UTF-8 text."
	errBase64Bytes   transformError = "Invalid Base64 content: the data may be truncated or contain characters outside the Base64 alphabet."
)

// transformProblem is an error of transform in the language of the user.
func transformProblem(err error, kind transformKind) string {
	switch err {
	case errTransformSize:
		return trf("Conversion limit exceeded: %s input characters, %s output characters, or %s integer characters.",
			grouped(kind.limit()), grouped(mostTransformResult), grouped(mostTransformDigits))
	case errTimestamp:
		return tr(string(errTimestamp))
	case errTimestampUnit:
		return tr(string(errTimestampUnit))
	case errInteger:
		return tr(string(errInteger))
	case errBase64:
		return tr(string(errBase64))
	case errBase64Bytes:
		return tr(string(errBase64Bytes))
	}
	return tr(string(errTransform))
}

func characters(text string) int { return len(utf16.Encode([]rune(text))) } // as JavaScript counts

// transform makes something else of a value for the user to read. It never goes back into the
// cell.
func transform(source string, options transformOptions) (result transformed, err error) {
	if len(source) > options.kind.limit() && characters(source) > options.kind.limit() {
		return result, errTransformSize
	}
	if options.kind.makesFile() {
		data, mime, ok := decodeBase64(source)
		if !ok {
			return result, errBase64Bytes
		}
		file := recognize(data, mime)
		return transformed{file: &file}, nil
	}
	switch options.kind {
	case timestampTransform:
		result.text, result.unit, err = transformTimestamp(source, options)
	case jsonTransform:
		result.text, err = layOutJSON(source, "  ")
	case compactTransform:
		result.text, err = layOutJSON(source, "")
	case stripTransform:
		if options.clean {
			var cleaned string
			if cleaned, err = cleanJSON(source); err == nil {
				result.text, err = layOutJSON(cleaned, "  ")
			}
		} else {
			result.text = withoutControls(source)
		}
	case xmlTransform:
		result.text, err = layOutXML(source)
	case encode64Transform:
		result.text = base64.StdEncoding.EncodeToString([]byte(source))
	case decode64Transform:
		data, _, ok := decodeBase64(source)
		if result.text = string(data); !ok || !utf8.Valid(data) {
			err = errBase64
		}
	case encodeURLTransform:
		result.text = encodeURLPart(source)
	case decodeURLTransform:
		if result.text, err = url.PathUnescape(source); err != nil || !utf8.ValidString(result.text) {
			err = errTransform
		}
	case unicodeTransform:
		var escaped strings.Builder
		for _, unit := range utf16.Encode([]rune(source)) {
			if unit < 0x80 {
				escaped.WriteByte(byte(unit))
			} else {
				fmt.Fprintf(&escaped, `\u%04X`, unit)
			}
		}
		result.text = escaped.String()
	case radixTransform:
		result.text, err = transformRadix(source, options)
	case flatLinesTransform:
		var lines []string
		for _, line := range strings.FieldsFunc(source, func(r rune) bool { return r == '\n' || r == '\r' }) {
			if line = strings.TrimSpace(line); line != "" {
				lines = append(lines, line)
			}
		}
		result.text = strings.Join(lines, " ")
	default:
		err = errTransform
	}
	if err == nil && len(result.text) > mostTransformResult && characters(result.text) > mostTransformResult {
		err = errTransformSize
	}
	if err != nil {
		return transformed{}, err
	}
	return result, nil
}

var timestampDigits = regexp.MustCompile(`^[+-]?\d+$`)

func transformTimestamp(source string, options transformOptions) (text, unit string, err error) {
	input := strings.TrimSpace(source)
	if !timestampDigits.MatchString(input) {
		return "", "", errTimestamp
	}
	unit = options.unit
	if unit != "seconds" && unit != "milliseconds" {
		switch len(strings.TrimLeft(input, "+-")) {
		case 10:
			unit = "seconds"
		case 13:
			unit = "milliseconds"
		default:
			return "", "", errTimestampUnit
		}
	}
	const last = 8_640_000_000_000_000 // what a date of JavaScript can be
	number, _ := new(big.Int).SetString(strings.TrimPrefix(input, "+"), 10)
	if unit == "seconds" {
		number.Mul(number, big.NewInt(1000))
	}
	if !number.IsInt64() || number.Int64() > last || number.Int64() < -last {
		return "", "", errTimestamp
	}
	zone, err := time.LoadLocation(strings.TrimSpace(options.zone))
	if err != nil || strings.TrimSpace(options.zone) == "" {
		return "", "", errTransform
	}
	return formatMoment(time.UnixMilli(number.Int64()).In(zone), options.pattern), unit, nil
}

var signedDigits = regexp.MustCompile(`^[+-]?[0-9a-zA-Z]+$`)

// transformRadix writes a whole number of any size in another base.
func transformRadix(source string, options transformOptions) (string, error) {
	input := strings.TrimSpace(source)
	if len(input) > mostTransformDigits {
		return "", errTransformSize
	}
	if !signedDigits.MatchString(input) {
		return "", errInteger
	}
	number, ok := new(big.Int).SetString(strings.TrimLeft(input, "+-"), options.from)
	if !ok {
		return "", errInteger
	}
	if strings.HasPrefix(input, "-") {
		number.Neg(number)
	}
	return number.Text(options.to), nil
}

// layOutJSON changes nothing but the space between the parts: names that come twice, the way
// numbers are written and escapes stay.
func layOutJSON(source, indent string) (string, error) {
	var laid bytes.Buffer
	err := json.Compact(&laid, []byte(source))
	if err == nil && indent != "" {
		laid.Reset()
		err = json.Indent(&laid, []byte(strings.TrimSpace(source)), "", indent)
	}
	if err != nil {
		return "", errTransform
	}
	return laid.String(), nil
}

func withoutControls(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, text)
}

// cleanJSON takes control characters out of the strings of JSON, where they make it invalid.
// Between the parts they are space, so that 1 and 2 do not become 12.
func cleanJSON(source string) (string, error) {
	var cleaned strings.Builder
	inside, escaped := false, false
	for _, r := range source {
		control := unicode.IsControl(r)
		switch {
		case escaped && control:
			return "", errTransform // half an escape is not to be made another one
		case !inside && control:
			r = ' '
		case inside && control:
			continue
		case escaped:
			escaped = false
		case inside && r == '\\':
			escaped = true
		case r == '"':
			inside = !inside
		}
		cleaned.WriteRune(r)
	}
	return cleaned.String(), nil
}

// encodeURLPart is encodeURIComponent.
func encodeURLPart(text string) string {
	var encoded strings.Builder
	for i := range len(text) {
		if c := text[i]; c < utf8.RuneSelf && (unicode.IsLetter(rune(c)) || unicode.IsDigit(rune(c)) || strings.IndexByte("-_.!~*'()", c) >= 0) {
			encoded.WriteByte(c)
		} else {
			fmt.Fprintf(&encoded, "%%%02X", c)
		}
	}
	return encoded.String()
}

var dataURI = regexp.MustCompile(`(?i)^data:([^,]*);base64,`)

// decodeBase64 takes Base64 as it comes in cells: as a data URI, in lines, in the alphabet of
// URLs, without its padding, or cut off in the middle of a byte. It returns the type a URI
// names as well.
func decodeBase64(source string) (data []byte, mime string, ok bool) {
	source = strings.TrimSpace(source)
	if match := dataURI.FindStringSubmatch(source); match != nil {
		mime, _, _ = strings.Cut(strings.ToLower(match[1]), ";")
		mime, source = strings.TrimSpace(mime), source[len(match[0]):]
	}
	source = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r):
			return -1
		case r == '-':
			return '+'
		case r == '_':
			return '/'
		}
		return r
	}, source)
	bare := strings.TrimRight(source, "=")
	if len(source)-len(bare) > 2 {
		return nil, mime, false
	}
	if len(bare)%4 == 1 {
		bare = bare[:len(bare)-1]
	}
	data, err := base64.RawStdEncoding.Strict().DecodeString(bare)
	return data, mime, err == nil
}

// decodedFile is bytes with what they are.
type decodedFile struct {
	data  []byte
	kind  fileKind
	known bool // it was recognized; else the user can say what it is
}

type fileKind struct {
	mime, extension string
	starts          string // the first bytes of such a file
	then            string // and those from the ninth on
}

func (k fileKind) image() bool { return strings.HasPrefix(k.mime, "image/") }

var fileKinds = []fileKind{
	{"image/png", "png", "\x89PNG\r\n\x1a\n", ""}, {"image/jpeg", "jpg", "\xff\xd8\xff", ""}, {"image/gif", "gif", "GIF8", ""},
	{"image/webp", "webp", "RIFF", "WEBP"}, {"image/bmp", "bmp", "BM", ""}, {"image/x-icon", "ico", "\x00\x00\x01\x00", ""},
	{"application/pdf", "pdf", "%PDF", ""}, {"application/zip", "zip", "PK\x03\x04", ""}, {"application/gzip", "gz", "\x1f\x8b", ""},
	{"text/plain", "txt", "", ""}, anyFile,
}

var anyFile = fileKind{mime: "application/octet-stream", extension: "bin"}

func recognize(data []byte, mime string) decodedFile {
	for _, kind := range fileKinds {
		if kind.starts != "" && bytes.HasPrefix(data, []byte(kind.starts)) && (kind.then == "" || len(data) > 8 && bytes.HasPrefix(data[8:], []byte(kind.then))) {
			return decodedFile{data, kind, true}
		}
	}
	for _, kind := range fileKinds {
		if kind.starts != "" && kind.mime == mime {
			return decodedFile{data, kind, true}
		}
	}
	return decodedFile{data: data, kind: anyFile}
}

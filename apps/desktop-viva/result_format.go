package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // for systems without a time zone database

	"github.com/vivaui/viva/gfx"
)

// columnFormats is how the columns of tables are shown, in every DBX client. It belongs
// to the UI thread, as prefs does. The values stay as they are for everything else.
type columnFormats struct {
	Columns   map[string]*columnFormat  `json:"columnFormatters"`
	Templates map[string]formatTemplate `json:"customColumnFormatters"`
}

var formats columnFormats

type formatKind string

// The kinds of columnFormatter.ts that are supported here. A column with another one is
// shown as it is.
const (
	dateFormat     formatKind = "datetime"
	jsonPathFormat formatKind = "json-path"
	maskFormat     formatKind = "mask"
	numberFormat   formatKind = "number"
	enumFormat     formatKind = "enum-mapping"
	templateFormat formatKind = "custom-template"
	savedFormat    formatKind = "custom-ref"
)

type columnFormat struct {
	Kind formatKind `json:"kind"`

	Unit     string `json:"unit,omitempty"`
	Pattern  string `json:"pattern,omitempty"`
	Timezone string `json:"timezone,omitempty"`

	Path     string            `json:"path,omitempty"`
	Prefix   *int              `json:"prefix,omitempty"`
	Suffix   *int              `json:"suffix,omitempty"`
	Grouping *bool             `json:"useGrouping,omitempty"`
	Places   *int              `json:"decimalPlaces,omitempty"`
	Labels   map[string]string `json:"labels,omitempty"`
	Template string            `json:"template,omitempty"`
	SavedID  string            `json:"formatterId,omitempty"`
}

type formatTemplate struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Template string `json:"template"`
}

// valueFormat is the text for a value, and false for one it does not apply to.
type valueFormat func(v value) (string, bool)

// formatKeys are the names under which the format of a column can be stored, and first
// the one to store it under: columnFormatterKeys of columnFormatter.ts. A column that is
// not of a table has none.
func (view *resultGrid) formatKeys(place int) []string {
	set := &view.set
	column := set.described(place)
	if column == nil || set.source == nil {
		return nil
	}
	database := set.source.Database
	if database == "" {
		database = view.at.Database
	}
	var keys []string
	add := func(database, schema string) {
		key := strings.Join([]string{view.at.ConnectionID, database, schema, set.source.Name, column.Name}, "::")
		if !slices.Contains(keys, key) {
			keys = append(keys, key)
		}
	}
	if view.databaseType == "mysql" {
		add(database, "")
	}
	for _, database := range []string{database, view.at.Database} {
		for _, schema := range []string{set.source.Schema, view.at.Schema, ""} {
			add(database, schema)
		}
	}
	return keys
}

func (view *resultGrid) savedFormat(place int) *columnFormat {
	for _, key := range view.formatKeys(place) {
		if format := formats.Columns[key]; format != nil {
			return format
		}
	}
	return nil
}

func (view *resultGrid) formatted(place int) bool {
	return place < len(view.formats) && view.formats[place] != nil
}

// compile prepares a format for many values. It is nil for one that cannot be used.
func (f *columnFormat) compile() valueFormat {
	if f == nil {
		return nil
	}
	switch f.Kind {
	case dateFormat:
		if f.Unit != "auto" && f.Unit != "seconds" && f.Unit != "milliseconds" {
			return nil
		}
		zone, err := time.LoadLocation(f.Timezone)
		if err != nil || f.Timezone == "" {
			zone = time.Local
		}
		return func(v value) (string, bool) {
			moment, ok := momentOf(v, f.Unit)
			if !ok {
				return "", false
			}
			return formatMoment(moment.In(zone), f.Pattern), true
		}
	case jsonPathFormat:
		path, err := parseJSONPath(f.Path)
		if err != nil {
			return nil
		}
		return func(v value) (string, bool) { return followJSONPath(v, path) }
	case maskFormat:
		if f.Prefix == nil || f.Suffix == nil || *f.Prefix < 0 || *f.Suffix < 0 {
			return nil
		}
		return func(v value) (string, bool) { return mask(v.text, *f.Prefix, *f.Suffix), v.kind != nullValue }
	case numberFormat:
		if f.Grouping == nil || f.Places != nil && (*f.Places < 0 || *f.Places > 20) {
			return nil
		}
		return func(v value) (string, bool) {
			if v.kind != numberValue && v.kind != textValue {
				return "", false
			}
			return plainNumber(v.text, *f.Grouping, f.Places)
		}
	case hexFormat, textFormat, uuidFormat, swappedUUIDFormat:
		return f.Kind.bytesFormat()
	case enumFormat:
		if len(f.Labels) == 0 {
			return nil
		}
		for _, label := range f.Labels {
			if strings.TrimSpace(label) == "" {
				return nil
			}
		}
		return func(v value) (string, bool) {
			label, ok := f.Labels[v.text]
			return fmt.Sprintf("%s (%s)", v.text, label), ok && (v.kind == numberValue || v.kind == textValue)
		}
	case savedFormat:
		return (&columnFormat{Kind: templateFormat, Template: formats.Templates[f.SavedID].Template}).compile()
	case templateFormat:
		if strings.TrimSpace(f.Template) == "" {
			return nil
		}
		return func(v value) (string, bool) {
			text := v.String()
			return strings.NewReplacer("${value}", text, "${upper}", strings.ToUpper(text), "${lower}", strings.ToLower(text),
				"${length}", strconv.Itoa(len([]rune(text)))).Replace(f.Template), true
		}
	}
	return nil
}

func mask(text string, prefix, suffix int) string {
	letters := []rune(text)
	if len(letters) <= prefix+suffix {
		return strings.Repeat("*", len(letters))
	}
	hidden := len(letters) - prefix - suffix
	return string(letters[:prefix]) + strings.Repeat("*", hidden) + string(letters[prefix+hidden:])
}

var numberParts = regexp.MustCompile(`^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$`)

// plainNumber writes a number in plain digits. It works on the text: a decimal can have
// more digits than a float keeps.
func plainNumber(text string, grouping bool, places *int) (string, bool) {
	text = strings.TrimSpace(text)
	parts := numberParts.FindStringSubmatch(text)
	if len(text) > 1000 || parts == nil || parts[2] == "" && parts[3] == "" {
		return "", false
	}
	exponent := 0
	if parts[4] != "" {
		var err error
		if exponent, err = strconv.Atoi(parts[4]); err != nil || exponent > 1000 || exponent < -1000 {
			return "", false
		}
	}
	digits, point := parts[2]+parts[3], len(parts[2])+exponent
	if point < 0 {
		digits, point = strings.Repeat("0", -point)+digits, 0
	}
	digits += strings.Repeat("0", max(point-len(digits), 0))
	whole, fraction := digits[:point], digits[point:]
	if places != nil {
		padded := fraction + strings.Repeat("0", *places+1)
		rounded, _ := new(big.Int).SetString("0"+whole+padded[:*places], 10)
		if padded[*places] >= '5' {
			rounded.Add(rounded, big.NewInt(1))
		}
		all := rounded.String()
		all = strings.Repeat("0", max(*places+1-len(all), 0)) + all
		whole, fraction = all[:len(all)-*places], all[len(all)-*places:]
	}
	if whole = strings.TrimLeft(whole, "0"); whole == "" {
		whole = "0"
	}
	if grouping {
		for i := len(whole) - 3; i > 0; i -= 3 {
			whole = whole[:i] + "," + whole[i:]
		}
	}
	if parts[1] == "-" {
		whole = "-" + whole
	}
	if fraction != "" {
		whole += "." + fraction
	}
	return whole, true
}

var (
	jsonPathStep = regexp.MustCompile(`^(?:\.([A-Za-z_$][\w$]*)|\[(\d+)\])`)
	errJSONPath  = errors.New("invalid JSON path")
)

// parseJSONPath reads a path such as $.user.names[0] as names and indexes.
func parseJSONPath(path string) ([]any, error) {
	rest, ok := strings.CutPrefix(path, "$")
	if !ok {
		return nil, errJSONPath
	}
	steps := []any{}
	for rest != "" {
		step := jsonPathStep.FindStringSubmatch(rest)
		if step == nil {
			return nil, errJSONPath
		}
		if rest = rest[len(step[0]):]; step[1] != "" {
			steps = append(steps, step[1])
		} else if index, err := strconv.Atoi(step[2]); err == nil {
			steps = append(steps, index)
		} else {
			return nil, errJSONPath
		}
	}
	return steps, nil
}

// followJSONPath is what a text of JSON has at a path, as text; "" for nothing.
func followJSONPath(v value, path []any) (string, bool) {
	at := json.RawMessage(v.text)
	if v.kind != textValue || !json.Valid(at) {
		return "", false
	}
	for _, step := range path {
		var next json.RawMessage
		switch step := step.(type) {
		case string:
			var object map[string]json.RawMessage
			_ = json.Unmarshal(at, &object) // another value has nothing under a name
			next = object[step]
		case int:
			var array []json.RawMessage
			if _ = json.Unmarshal(at, &array); step < len(array) {
				next = array[step]
			}
		}
		if next == nil {
			return "", true
		}
		at = next
	}
	var found value
	if found.UnmarshalJSON(bytes.TrimSpace(at)) != nil {
		return "", false
	}
	return found.String(), true
}

var (
	wholeText     = regexp.MustCompile(`^-?\d+$`)
	momentInput   = regexp.MustCompile(`^\d{4}([-/])\d{1,2}([-/])\d{1,2}(?:([ T])\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?)?$`)
	mongoDateText = regexp.MustCompile(`^(?:ISODate|new Date)\(\s*["'](.+)["']\s*\)$`)
)

// momentOf reads a timestamp or a date as formatDateTime of columnFormatter.ts does. A
// date without a zone is one of this computer's.
func momentOf(v value, unit string) (time.Time, bool) {
	if v.kind != numberValue && v.kind != textValue {
		return time.Time{}, false
	}
	text := strings.TrimSpace(v.text)
	if number, err := strconv.ParseFloat(text, 64); err == nil && number == math.Trunc(number) {
		seconds := unit == "seconds"
		if unit == "auto" {
			// A number that is no likely timestamp is left alone.
			digits := len(strings.TrimPrefix(text, "-"))
			if !wholeText.MatchString(text) || digits != 10 && digits != 13 {
				return time.Time{}, false
			}
			seconds = math.Abs(number) < 100_000_000_000
		}
		if seconds {
			number *= 1000
		}
		if math.Abs(number) > 8.64e15 { // the most a Date of JavaScript holds
			return time.Time{}, false
		}
		moment := time.UnixMilli(int64(number))
		year := moment.Year()
		return moment, unit != "auto" || year >= 1970 && year <= 2100
	}
	if date := mongoDateText.FindStringSubmatch(text); date != nil {
		text = date[1]
	}
	parts := momentInput.FindStringSubmatch(text)
	if parts == nil || parts[1] != parts[2] || parts[4] != "" && parts[3] != "T" {
		return time.Time{}, false
	}
	layout := "2006" + parts[1] + "1" + parts[1] + "2"
	if parts[3] != "" {
		layout += parts[3] + "15:4:5"
	}
	if parts[4] != "" {
		layout += "Z07:00"
	}
	moment, err := time.ParseInLocation(layout, text, time.Local)
	return moment, err == nil
}

// momentToken is what stands for a part of a date in a pattern of Day.js.
var momentToken = regexp.MustCompile(`\[([^\]]+)]|YYYY|YY|M{1,4}|D{1,2}|d{1,4}|H{1,2}|h{1,2}|a|A|m{1,2}|s{1,2}|Z{1,2}|SSS`)

// momentLayouts are the tokens with a layout of the time package of their own.
var momentLayouts = map[string]string{
	"YYYY": "2006", "YY": "06", "M": "1", "MM": "01", "MMM": "Jan", "MMMM": "January", "D": "2", "DD": "02",
	"ddd": "Mon", "dddd": "Monday", "HH": "15", "h": "3", "hh": "03", "a": "pm", "A": "PM",
	"m": "4", "mm": "04", "s": "5", "ss": "05", "Z": "-07:00", "ZZ": "-0700",
}

func formatMoment(moment time.Time, pattern string) string {
	if strings.TrimSpace(pattern) == "" {
		pattern = momentPatterns[6]
	}
	return momentToken.ReplaceAllStringFunc(pattern, func(token string) string {
		switch token {
		case "H":
			return strconv.Itoa(moment.Hour())
		case "d":
			return strconv.Itoa(int(moment.Weekday()))
		case "dd":
			return moment.Weekday().String()[:2]
		case "SSS":
			return fmt.Sprintf("%03d", moment.Nanosecond()/1e6)
		}
		if token[0] == '[' {
			return token[1 : len(token)-1]
		}
		return moment.Format(momentLayouts[token])
	})
}

// momentPatterns are the patterns on offer: DataGridDateTimePatterns.
var momentPatterns = []string{
	"YYYY-MM-DD", "YYYY/MM/DD", "YYYY/M/D", "DD/MM/YYYY", "HH:mm:ss", "HH:mm:ss.SSS", "YYYY-MM-DD HH:mm:ss",
	"YYYY-MM-DD HH:mm:ss.SSS", "YYYY/MM/DD HH:mm:ss", "YYYY/MM/DD HH:mm:ss.SSS", "YYYY/M/D HH:mm:ss", "DD/MM/YYYY HH:mm:ss",
	"YYYY-MM-DDTHH:mm:ssZ", "YYYY-MM-DDTHH:mm:ss.SSSZ", "YYYY/MM/DDTHH:mm:ssZ", "YYYY/MM/DDTHH:mm:ss.SSSZ", "YYYY-MM-DD hh:mm:ss A",
}

// formatChanges is what to store by its key; nil removes it.
type formatChanges struct {
	Columns   map[string]*columnFormat   `json:"columns,omitempty"`
	Templates map[string]*formatTemplate `json:"templates,omitempty"`
}

// changeFormats stores formats and shows every grid with them.
func (w *workspace) changeFormats(changes formatChanges) {
	w.background.run(func() func() {
		var stored columnFormats
		err := w.core.call("formats.change", changes, &stored)
		return func() {
			if err != nil {
				w.report(err)
				return
			}
			formats = stored
			themeRevision++ // the columns of every grid are laid out again
		}
	})
}

type timeZones struct {
	Local string   `json:"local"`
	Names []string `json:"names"`
}

func (core *coreSession) timeZones() (zones timeZones, err error) {
	return zones, core.call("formats.timezones", struct{}{}, &zones)
}

// formattedBadge is the F in the heading of a column with a format.
var formattedBadge = gfx.Icon{ViewBox: 24, Layers: []gfx.IconLayer{
	{Fill: gfx.RGB(127, 34, 254), Commands: roundedSquare(24, 6)},
	{Fill: gfx.RGB(255, 255, 255), Commands: []gfx.PathCommand{
		gfx.MoveTo(8, 5), gfx.LineTo(17, 5), gfx.LineTo(17, 7.8), gfx.LineTo(11.2, 7.8), gfx.LineTo(11.2, 10.8),
		gfx.LineTo(16, 10.8), gfx.LineTo(16, 13.6), gfx.LineTo(11.2, 13.6), gfx.LineTo(11.2, 19), gfx.LineTo(8, 19), gfx.ClosePath(),
	}},
}}

func roundedSquare(size, radius float32) []gfx.PathCommand {
	return []gfx.PathCommand{
		gfx.MoveTo(radius, 0), gfx.LineTo(size-radius, 0), gfx.QuadTo(size, 0, size, radius),
		gfx.LineTo(size, size-radius), gfx.QuadTo(size, size, size-radius, size),
		gfx.LineTo(radius, size), gfx.QuadTo(0, size, 0, size-radius),
		gfx.LineTo(0, radius), gfx.QuadTo(0, 0, radius, 0), gfx.ClosePath(),
	}
}

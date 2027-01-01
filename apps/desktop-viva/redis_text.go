package main

import (
	"encoding/base64"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/components"
	"github.com/vivaui/viva/gfx"
	textedit "github.com/vivaui/viva/text"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/codeeditor"
	"github.com/vivaui/viva/window"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// valueCodec is how the bytes of a value are decoded before they are shown.
type valueCodec string

const (
	noCodec       valueCodec = "none"
	gzipCodec     valueCodec = "gzip"
	zlibCodec     valueCodec = "zlib"
	deflateCodec  valueCodec = "deflate"
	base64Codec   valueCodec = "base64"
	msgpackCodec  valueCodec = "msgpack"
	pickleCodec   valueCodec = "pickle"
	phpCodec      valueCodec = "phpserialize"
	javaCodec     valueCodec = "javaserialize"
	protobufCodec valueCodec = "protobuf"
)

var valueCodecs = options{
	{string(noCodec), "None"}, {string(gzipCodec), "GZip"}, {string(zlibCodec), "Zlib"}, {string(deflateCodec), "Deflate"}, {string(base64Codec), "Base64"},
	{string(msgpackCodec), "Msgpack"}, {string(pickleCodec), "Pickle"}, {string(phpCodec), "PHP Serialize"}, {string(javaCodec), "Java Serialized"}, {string(protobufCodec), "Protobuf"},
}

// ofPlugin reports whether a plugin decodes it. The user says so for each value, as the value
// goes to the plugin.
func (c valueCodec) ofPlugin() bool { return strings.HasPrefix(string(c), pluginCodecPrefix) }

func (c valueCodec) compressed() bool { return c == gzipCodec || c == zlibCodec || c == deflateCodec }

// redisFormat is how a value is written out.
type redisFormat string

const (
	utf8Format     redisFormat = "utf8"
	asciiFormat    redisFormat = "ascii"
	binaryFormat   redisFormat = "binary"
	jsonFormat     redisFormat = "json"
	unicodeFormat  redisFormat = "unicodejson"
	yamlFormat     redisFormat = "yaml"
	xmlFormat      redisFormat = "xml"
	redisHexFormat redisFormat = "hex"
	base64Format   redisFormat = "base64"
)

var textFormats = options{
	{string(utf8Format), "UTF-8"}, {string(asciiFormat), "ASCII"}, {string(binaryFormat), "Binary"}, {string(jsonFormat), "JSON view"}, {string(unicodeFormat), "Unicode JSON"},
	{string(yamlFormat), "YAML"}, {string(xmlFormat), "XML"}, {string(redisHexFormat), "Hex"}, {string(base64Format), "Base64"},
}

func (f redisFormat) structured() bool {
	return f == jsonFormat || f == unicodeFormat || f == yamlFormat || f == xmlFormat
}

// valuePrefs is how the user last looked at values. Without a format or a codec, what is
// found in a value decides.
type valuePrefs struct {
	Format  redisFormat `json:"format,omitempty"`
	Codec   valueCodec  `json:"codec,omitempty"`
	NoWrap  bool        `json:"noWrap,omitempty"`
	Escapes bool        `json:"escapes,omitempty"` // JSON shows the \u escapes it is stored with
	Every   int         `json:"refreshSeconds,omitempty"`
	Refresh bool        `json:"refresh,omitempty"`
}

// decodeStructured reads one of the formats that hold more than text.
func decodeStructured(data []byte, codec valueCodec) (any, bool) {
	switch codec {
	case msgpackCodec:
		return decodeMsgpackValue(data)
	case pickleCodec:
		return decodePickleValue(data)
	case phpCodec:
		return decodePHPValue(data)
	case javaCodec:
		return decodeJavaValue(data)
	case protobufCodec:
		return decodeProtobufValue(data)
	}
	return nil, false
}

// valueFacts is what is found in the bytes of a value.
type valueFacts struct {
	data  []byte
	text  bool // it is UTF-8
	json  *jsonDetail
	loose string     // laid out, when it only has the form of JSON
	found valueCodec // that reads it, noCodec for none
	label string     // of what was found
}

// examine looks for the formats that tell themselves apart. It can take a while.
func examine(data []byte, structured bool) *valueFacts {
	f := &valueFacts{data: data, text: utf8.Valid(data), found: noCodec}
	if !structured {
		return f
	}
	if f.text {
		if f.json = parseJSONDetail(string(data)); f.json == nil {
			f.loose, _ = looseJSON(string(data))
		}
	}
	for _, format := range []struct {
		codec valueCodec
		label string
	}{{javaCodec, "Java serialized"}, {pickleCodec, "Pickle serialized"}, {msgpackCodec, "Msgpack serialized"}, {phpCodec, "PHP serialized"}} {
		if format.codec == pickleCodec && !isPickle(data) {
			continue
		}
		value, ok := decodeStructured(data, format.codec)
		if !ok || format.codec == msgpackCodec && !isContainer(value) { // any letter is MessagePack too
			continue
		}
		f.found, f.label = format.codec, format.label
		return f
	}
	if f.json != nil && isContainer(f.json.value) {
		f.label = "JSON"
	}
	return f
}

// plain is the format in which the bytes themselves read best.
func (f *valueFacts) plain() redisFormat {
	if f.text {
		return utf8Format
	}
	return redisHexFormat
}

func (f *valueFacts) in(format redisFormat) string {
	switch format {
	case utf8Format:
		return strings.ToValidUTF8(string(f.data), "�")
	case asciiFormat:
		var out strings.Builder
		for _, b := range f.data {
			if b >= ' ' && b <= '~' || b == '\n' || b == '\r' || b == '\t' {
				out.WriteByte(b)
			} else {
				fmt.Fprintf(&out, `\x%02x`, b)
			}
		}
		return out.String()
	case binaryFormat:
		out := make([]byte, 0, 8*len(f.data))
		for _, b := range f.data {
			for bit := 7; bit >= 0; bit-- {
				out = append(out, '0'+b>>bit&1)
			}
		}
		return string(out)
	case redisHexFormat:
		const digits = "0123456789ABCDEF"
		out := make([]byte, 0, 3*len(f.data))
		for i, b := range f.data {
			if i > 0 {
				out = append(out, map[bool]byte{true: '\n', false: ' '}[i%16 == 0])
			}
			out = append(out, digits[b>>4], digits[b&15])
		}
		return string(out)
	case base64Format:
		return base64.StdEncoding.EncodeToString(f.data)
	}
	if f.json != nil {
		return docIn(f.json.value, f.json.formatted, format)
	}
	if format == jsonFormat && f.loose != "" {
		return f.loose
	}
	return string(f.data)
}

// docIn is a value in one of the formats for structured ones.
func docIn(value any, formatted string, format redisFormat) string {
	switch format {
	case unicodeFormat:
		return withoutEscapes(formatted)
	case yamlFormat:
		return docYAML(value)
	case xmlFormat:
		return docXML(value)
	}
	return formatted
}

// decodedView is what a codec made of a value.
type decodedView struct {
	codec     valueCodec
	ok        bool
	value     any
	formatted string // JSON, or the text itself
	doc       bool   // it has more than text in it
	failure   string
	limit     bool
}

func decodeView(data []byte, codec valueCodec) decodedView {
	d := decodedView{codec: codec}
	fromText := func(text string) {
		d.ok, d.formatted = true, text
		if detail := parseJSONDetail(text); detail != nil {
			d.value, d.formatted, d.doc = detail.value, detail.formatted, true
		}
	}
	switch {
	case codec.compressed():
		text, err := decompress(data, codec)
		if err != nil {
			d.failure, d.limit = tr("Unable to decompress with the selected format"), err == errDecompressed
			if d.limit {
				d.failure = err.Error()
			}
			return d
		}
		fromText(strings.ToValidUTF8(string(text), "�"))
		return d
	case codec == base64Codec:
		if text, ok := decodeBase64Value(data); ok {
			fromText(strings.ToValidUTF8(text, "�"))
			return d
		}
	default:
		if value, ok := decodeStructured(data, codec); ok {
			d.ok, d.value, d.formatted, d.doc = true, value, docJSON(value), true
			if text, isText := value.(string); isText {
				// A string of PHP can hold JSON.
				if d.formatted = text; codec == phpCodec && strings.ContainsAny(strings.TrimSpace(text)[:min(1, len(strings.TrimSpace(text)))], "{[") {
					fromText(text)
				}
			}
			return d
		}
	}
	d.failure = tr("Unable to decode with the selected codec; showing the original content")
	return d
}

// redisAbout is what a plugin is told of the value it decodes.
type redisAbout struct {
	DB   int    `json:"db"`
	Key  string `json:"keyRaw"`
	Type string `json:"redisType"`
}

// valueText shows one value as text in the format the user wants, and lets it be edited as
// text or as JSON.
type valueText struct {
	workspace *workspace
	about     redisAbout
	facts     *valueFacts
	writable  bool
	part      bool // only the start was read
	document  bool // it is JSON by its type, and nothing else

	codec   valueCodec
	format  redisFormat
	decoded *decodedView // nil until it is there
	runs    int

	draft  string // what is edited, as it was when the editor last had another text
	asJSON bool   // the draft is JSON in lines
	made   string // what the text in the editor was made with
	edits  bool   // the text in the editor is the draft

	view  codeeditor.Editor
	input window.TextInput
	read  sqlView
	style components.CodeEditorStyle

	find    textFind
	focused bool // the text has the keyboard
}

func (t *valueText) prefs() *valuePrefs { return &t.workspace.panes.layout.RedisValues }

func (t *valueText) keepPrefs(change func(*valuePrefs)) {
	t.workspace.keepLayout(func(l *layout) { change(&l.RedisValues) })
}

// show takes a value that was examined. Edits of the one before are gone.
func (t *valueText) show(facts *valueFacts, writable, part, document bool) {
	*t = valueText{workspace: t.workspace, about: t.about, facts: facts, writable: writable, part: part, document: document, codec: noCodec, format: facts.plain(), runs: t.runs + 1, find: t.find}
	t.find.keys, t.find.replaceKeys = nil, nil
	p := t.prefs()
	switch {
	case document:
		t.format = jsonFormat
	case p.Format == "" && (facts.json != nil && isContainer(facts.json.value) || facts.loose != ""):
		t.format = jsonFormat
	case p.Format != "" && (!facts.text || p.Format == utf8Format || p.Format == jsonFormat):
		t.format = p.Format
	}
	if !part && !document {
		if t.codec = p.Codec; t.codec == "" {
			if t.codec = facts.found; t.codec != noCodec && p.Format == "" {
				t.format = jsonFormat // what was found shows decoded
			}
		}
	}
	t.draft, t.asJSON = t.stored(t.format == jsonFormat && facts.json != nil), t.format == jsonFormat && facts.json != nil
	t.decode()
}

// saved takes the value that the draft became. The editor stays as it is when it shows that.
func (t *valueText) saved(facts *valueFacts) {
	before := t.facts
	if t.facts = facts; t.text() != t.stored(t.asJSON) || t.asJSON && facts.json == nil {
		t.facts = before
		t.show(facts, t.writable, t.part, t.document)
	}
}

// stored is the text of the value as it is on the server, or as its JSON is shown.
func (t *valueText) stored(asJSON bool) string {
	switch {
	case !asJSON || t.facts.json == nil:
		return normalLines(string(t.facts.data))
	case t.prefs().Escapes:
		return t.facts.json.formatted
	}
	return withoutEscapes(t.facts.json.formatted)
}

// normalLines are the ends of lines as the editor keeps them.
func normalLines(text string) string {
	return strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(text)
}

// decode runs the codec of the view, beside the UI.
func (t *valueText) decode() {
	t.runs++
	if t.decoded = nil; t.codec == noCodec {
		return
	}
	run, data, codec, about, core := t.runs, t.facts.data, t.codec, t.about, t.workspace.core
	t.workspace.background.run(func() func() {
		var view decodedView
		if codec.ofPlugin() {
			view = core.decodeRedis(data, codec, about)
		} else {
			view = decodeView(data, codec)
		}
		return func() {
			if t.runs == run {
				t.decoded = &view
			}
		}
	})
}

// decodeRedis has a plugin decode a value.
func (core *coreSession) decodeRedis(data []byte, codec valueCodec, about redisAbout) decodedView {
	view := decodedView{codec: codec}
	if len(data) > mostPluginValue {
		view.failure = tr("The value exceeds the 2 MiB plugin decoding limit.")
		return view
	}
	decoded, err := core.decodeValue(redisSurface, string(codec), data, about)
	if err != nil {
		view.failure = trf("Plugin decoding failed: %s", err.Error())
		return view
	}
	view.ok, view.formatted = true, decoded.Text
	if detail := parseJSONDetail(decoded.Text); decoded.JSON && detail != nil {
		view.value, view.formatted, view.doc = detail.value, detail.formatted, true
	}
	return view
}

func (t *valueText) editable() bool {
	return t.writable && !t.part && t.codec == noCodec && t.facts.text && (t.format == utf8Format || t.format == jsonFormat && t.facts.json != nil)
}

func (t *valueText) text() string {
	if t.edits {
		return t.view.Document.String()
	}
	return t.draft
}

func (t *valueText) changed() bool {
	return t.facts != nil && t.writable && !t.part && t.facts.text && t.text() != t.stored(t.asJSON)
}

func (t *valueText) discard() {
	t.asJSON = t.format == jsonFormat && t.facts.json != nil
	t.draft, t.edits, t.made = t.stored(t.asJSON), false, ""
}

// result is what is stored for the draft, or why it cannot be.
func (t *valueText) result() (string, error) {
	text := t.text()
	if !t.asJSON {
		// The editor has one kind of line end. A value that had the other keeps it.
		if stored := string(t.facts.data); strings.Contains(stored, "\r\n") && !strings.Contains(strings.ReplaceAll(stored, "\r\n", ""), "\n") {
			text = strings.ReplaceAll(text, "\n", "\r\n")
		}
		return text, nil
	}
	wrapped := 0
	if d := t.facts.json; d != nil {
		if wrapped = d.wrapped; !t.prefs().Escapes {
			text = withEscapes(d.formatted, text)
		}
	}
	compact, ok := compactJSON(text, wrapped)
	if !ok {
		return "", errInvalidJSON
	}
	return compact, nil
}

// leave takes the draft out of the editor before something else is shown.
func (t *valueText) leave() {
	if t.edits {
		t.draft, t.edits = t.view.Document.String(), false
	}
	t.made = ""
}

func (t *valueText) useFormat(format redisFormat) {
	t.leave()
	clean := t.draft == t.stored(t.asJSON)
	if t.facts.json != nil || format != jsonFormat {
		switch {
		case format == jsonFormat && !t.asJSON:
			if clean {
				t.draft = t.stored(true)
			} else if detail := parseJSONDetail(t.draft); detail != nil {
				t.draft = detail.formatted
				if !t.prefs().Escapes {
					t.draft = withoutEscapes(t.draft)
				}
			}
			t.asJSON = true
		case format != jsonFormat && t.asJSON && clean:
			// JSON that was edited stays JSON, so that it is stored without the lines.
			t.draft, t.asJSON = t.stored(false), false
		}
	}
	t.format = format
	t.keepPrefs(func(p *valuePrefs) { p.Format = format })
}

func (t *valueText) useCodec(codec valueCodec) {
	t.leave()
	switch t.codec = codec; {
	case t.prefs().Format != "":
	case codec == noCodec:
		t.format = t.facts.plain()
	case t.format == redisHexFormat: // which nobody asked for
		t.format = utf8Format
	}
	if !codec.ofPlugin() {
		t.keepPrefs(func(p *valuePrefs) { p.Codec = codec })
	}
	t.decode()
}

func (t *valueText) useEscapes(escapes bool) {
	if t.prefs().Escapes == escapes {
		return
	}
	t.leave()
	if t.asJSON && t.facts.json != nil {
		if escapes {
			t.draft = withEscapes(t.facts.json.formatted, t.draft)
		} else {
			t.draft = withoutEscapes(t.draft)
		}
	}
	t.keepPrefs(func(p *valuePrefs) { p.Escapes = escapes })
}

// offers reports whether the value can be shown in a format.
func (t *valueText) offers(format redisFormat) bool {
	if !format.structured() || t.facts.json != nil || format == jsonFormat && t.codec == noCodec && t.facts.loose != "" {
		return true
	}
	return t.codec != noCodec && t.decoded != nil && t.decoded.doc
}

// shown is the text of the view, whether it is JSON, and what there is to say about it.
func (t *valueText) shown() (text string, asJSON bool, notice string) {
	raw := t.format == redisHexFormat || t.format == base64Format
	switch {
	case t.codec == noCodec:
		if t.format == jsonFormat && t.facts.json == nil && t.facts.loose != "" {
			return t.facts.loose, true, tr("Not standard JSON. Shown indented only and read-only here; switch to UTF-8 to edit.")
		}
		return t.facts.in(t.format), (t.format == jsonFormat || t.format == unicodeFormat) && t.facts.json != nil, ""
	case t.decoded != nil && !t.decoded.ok && !(raw && t.codec.compressed()):
		return t.facts.in(t.facts.plain()), false, t.decoded.failure
	case raw:
		return t.facts.in(t.format), false, ""
	case t.decoded == nil:
		return "", false, ""
	case t.decoded.doc && t.format.structured():
		return docIn(t.decoded.value, t.decoded.formatted, t.format), t.format == jsonFormat || t.format == unicodeFormat, ""
	}
	return t.decoded.formatted, t.decoded.doc, ""
}

// copied is the text for the clipboard: what a codec shows, or the value itself.
func (t *valueText) copied() string {
	if t.codec != noCodec && t.decoded != nil && t.decoded.ok {
		text, _, _ := t.shown()
		return text
	}
	return printableText(t.facts.in(t.format))
}

// printableText writes the marks that end a text elsewhere as escapes.
func printableText(text string) string {
	if !strings.ContainsFunc(text, isControl) {
		return text
	}
	var out strings.Builder
	for _, r := range text {
		if isControl(r) {
			fmt.Fprintf(&out, `\x%02x`, r)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}

func isControl(r rune) bool {
	return r < ' ' && r != '\n' && r != '\r' && r != '\t' || r >= 0x7f && r < 0xa0
}

// declareTools are the rows with the codecs and the formats.
func (t *valueText) declareTools(inset float32) {
	p := t.prefs()
	row := func(label string, content func()) {
		ui.Row().FillWidth().Height(36).Shrink(0).PadX(inset).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
			if label == "" {
				ui.Spacer()
			} else {
				ui.Text(tr(label)).FontSize(12).Color(mutedInk).Shrink(0)
			}
			content()
		})
	}
	choices := func(all options, current string, on func(value string) bool, use func(value string)) {
		ui.Scroll().Sideways().Basis(0).Grow(1).MinWidth(0).Height(24).Children(func() {
			ui.Row().Gap(2).Children(func() {
				for _, option := range all {
					name := option.name // but for these two they are called so in every language
					switch option.value {
					case string(noCodec):
						name = trIn("redis.codecNone", "None")
					case string(jsonFormat):
						name = tr("JSON view")
					}
					button := ui.ButtonBase(name).Height(24).PadX(8).Shrink(0).Center().Radius(5).Hover(ui.Look{}.Background(muted)).Focus(focusLook())
					if option.value == current {
						button.Background(paper).Shadow(gfx.ShadowSM).Border(1, hairline)
					}
					button.Children(func() { ui.Text(name).FontSize(12).Weight(gfx.WeightMedium).Color(ink) })
					if enabled(button, on(option.value)).Clicked() && option.value != current {
						ui.After(func() { use(option.value) })
					}
				}
			})
		})
	}
	wrap := func() {
		ui.Row().Shrink(0).Gap(6).Items(ui.Center).Children(func() {
			ui.Icon(EditorWrapText).Size(14, 14).Color(mutedInk)
			ui.Text(tr("Word wrap")).FontSize(12).Color(mutedInk)
			on := !p.NoWrap
			if settingSwitch("Word wrap", &on, 24, 14).Changed() {
				ui.After(func() { t.keepPrefs(func(p *valuePrefs) { p.NoWrap = !on }) })
			}
		})
	}
	escapes := func() {
		ui.Row().Height(28).Shrink(0).Pad(2).Radius(6).Border(1, hairline).Children(func() {
			for _, mode := range []struct {
				label   string
				escapes bool
			}{{"Raw", true}, {"Decoded", false}} {
				if searchModeButton(mode.label, p.Escapes == mode.escapes).Clicked() {
					ui.After(func() { t.useEscapes(mode.escapes) })
				}
			}
		})
	}
	if t.document {
		row("", func() {
			escapes()
			wrap()
		})
		return
	}
	row("Decode", func() {
		codecs := valueCodecs
		for _, codec := range t.workspace.plugins.codecs(redisSurface) {
			codecs = append(codecs[:len(codecs):len(codecs)], struct{ value, name string }{codec.key(), codec.label})
		}
		choices(codecs, string(t.codec), func(value string) bool { return !t.part || value == string(noCodec) }, func(value string) { t.useCodec(valueCodec(value)) })
		if t.facts.label != "" {
			ui.Row().Height(20).PadX(8).Radius(10).Border(1, hairline).Items(ui.Center).Shrink(0).Children(func() { badgeText(tr(t.facts.label)) })
		}
		if isGzip(t.facts.data) && t.codec == noCodec && !t.part {
			badge := ui.ButtonBase(tr("Gzip compressed — click to view decompressed content")).Size(20, 20).Shrink(0).Radius(4).Center().Hover(ui.Look{}.Background(muted)).
				Tooltip(tr("Gzip compressed — click to view decompressed content"))
			badge.Children(func() { ui.Icon(lucide.FileArchive).Size(14, 14).Color(mutedInk) })
			if badge.Clicked() {
				ui.After(func() { t.useCodec(gzipCodec) })
			}
		}
		wrap()
	})
	row("View", func() {
		choices(textFormats, string(t.format), func(value string) bool { return t.offers(redisFormat(value)) }, func(value string) { t.useFormat(redisFormat(value)) })
		if t.format == jsonFormat && t.facts.json != nil && t.codec == noCodec {
			escapes()
		}
	})
}

// declare shows the value below its tools. save is what the shortcut for it does.
func (t *valueText) declare(size float32, save func()) {
	if t.codec != noCodec && t.decoded == nil {
		ui.Row().FillWidth().Basis(0).Grow(1).Gap(8).Center().Children(func() {
			ui.Spinner().Size(16, 16)
			ui.Text(tr("Decompressing…")).FontSize(14).Color(mutedInk)
		})
		return
	}
	t.style = codeStyle
	t.style.ScrollPastEnd, t.style.GutterBorder, t.style.CurrentLine, t.style.Background = false, ui.Color{}, ui.Color{}, paper
	wrap := !t.prefs().NoWrap
	pane := func() ui.Box { return ui.Column().FillWidth().Basis(0).Grow(1).MinHeight(0).PadY(8) }
	if t.editable() {
		if t.made != "edit" {
			t.edit()
		}
		t.edits = true
		snapshot := &t.view.Snapshot
		snapshot.FontSize, snapshot.Wrap, snapshot.CaretColor = size, wrap, caretInk
		t.dress(snapshot, t.asJSON)
		t.find.declareFind(&t.view, t.view.Document, true)
		pane().Children(func() {
			box := codeeditor.View("Value", &t.view).Fill()
			if box.Shortcut(ui.Primary, "s") && save != nil {
				ui.After(save)
			}
			t.keyboard(box)
		})
		return
	}
	text, asJSON, notice := t.shown()
	if t.read.document == nil || t.read.sql != text {
		t.read.fill(text) // before it is searched
	}
	t.find.declareFind(&t.read.view, t.read.document, false)
	pane().Children(func() {
		box := t.read.show("Value", text, components.CodeEditorSnapshot{TabWidth: 2, Style: &t.style, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown})
		snapshot := &t.read.view.Snapshot
		snapshot.FontSize, snapshot.Wrap = size, wrap
		t.dress(snapshot, asJSON)
		t.keyboard(box.Fill())
	})
	if notice == "" {
		return
	}
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(8).Gap(8).Items(ui.Center).DrawOver(drawUpperEdge).Children(func() {
		ui.Wrap(notice).FontSize(12).Color(mutedInk).Shrink(1)
		if t.codec.compressed() && t.codec != deflateCodec && t.decoded != nil && !t.decoded.limit && xsButton("Retry as DEFLATE", nil).Clicked() {
			ui.After(func() {
				t.codec = deflateCodec
				t.decode()
			})
		}
	})
}

// keyboard follows whether the text has the keyboard, and what it finds with that.
func (t *valueText) keyboard(box ui.Box) {
	t.focused = box.State().Focused
	if box.Shortcut(ui.Primary, "f") {
		t.find.openFind()
	}
	if t.find.refocus {
		t.find.refocus = false
		box.RequestFocus()
	}
}

// dress gives JSON its colors, the numbers of its lines and the marks to fold it.
func (t *valueText) dress(snapshot *components.CodeEditorSnapshot, asJSON bool) {
	snapshot.LineNumbers, snapshot.FoldGutter, snapshot.HighlightLine, snapshot.Gutter = asJSON, asJSON, nil, &components.CodeEditorGutter{}
	t.style.TextInset = 16
	if asJSON {
		snapshot.HighlightLine, snapshot.Gutter = highlightJSON, &jsonGutter
		t.style.TextInset = codeStyle.TextInset
	}
}

func (t *valueText) edit() {
	document := textedit.NewEditor(t.draft)
	document.SetSelection(textedit.Range{})
	document.SetCode(textedit.CodeOptions{TabWidth: 2, AutoIndent: t.asJSON, AutoClose: t.asJSON && prefs.AutoClose})
	t.view.Document, t.made = document, "edit"
	t.view.Key, t.input.OnEvent = t.key, t.textEvent
	t.view.Text = func(window.TextInputContext) *window.TextInput {
		t.input.State = app.TextStateOf(t.view.Document)
		return &t.input
	}
	t.view.Snapshot = components.CodeEditorSnapshot{Style: &t.style, TabWidth: 2, MatchBrackets: t.asJSON, ShowCaret: true, ScrollbarID: codeeditor.Shown, HorizontalScrollbarID: codeeditor.Shown}
}

func (t *valueText) textEvent(event window.TextEvent) (window.TextState, error) {
	event.Apply(t.view.Document)
	return app.TextStateOf(t.view.Document), nil
}

func (t *valueText) key(event gfx.KeyEvent) gfx.EventResult {
	if event.Release || event.Key.IsModifier() {
		return gfx.EventResult{}
	}
	document := t.view.Document
	if command, ok := components.CodeEditorCommandForKey(event); ok {
		command.Apply(document)
		return gfx.EventResult{Handled: true, Repaint: true}
	}
	movement, extend := components.TextareaMovementForKey(event.Key, event.Modifiers)
	if movement == components.TextareaMoveNone {
		return gfx.EventResult{}
	}
	to := t.view.Code.Move(document.String(), document.ByteOffset(document.Caret()), movement)
	document.MoveTo(document.RuneIndex(to), extend)
	return gfx.EventResult{Handled: true, Repaint: true}
}

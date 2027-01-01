package main

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// mqRecords are the messages that were read, and below them what is in the one the user
// has chosen (KafkaMessageResults.vue). The decoders and formats of a value are those of
// the viewer of Redis.
type mqRecords struct {
	browser *mqBrowser
	table   mqTable
	split   ui.SplitterState
	chosen  string // the identity of a message
	part    string // of it: its key, its value or its headers
	value   valueText
	seen    string // what the viewer was last given
	schema  *protoSchema
}

// protoSchema is a description of messages in Protocol Buffers that the user picked.
type protoSchema struct {
	name    string
	text    string
	types   []string
	kind    string // the type of the message
	request mqRequest
	shown   string
	problem string
}

func newMqRecords(b *mqBrowser) mqRecords {
	name := "records"
	if b.brief {
		name = "records in brief"
	}
	return mqRecords{browser: b, table: mqTable{name: name}, part: "value", value: valueText{workspace: b.page.workspace}}
}

func (r *mqRecords) clear() {
	r.chosen, r.seen = "", ""
	r.table.list.ScrollIntoView(0)
}

// again shows the message anew, as after a change of how it is decoded.
func (r *mqRecords) again() { r.seen = "" }

// choose selects a message by its place in the list.
func (r *mqRecords) choose(i int) {
	if b := r.browser; i < len(b.shown) {
		r.chosen = b.found.Messages[b.shown[i]].identity()
		r.again()
	}
}

func (r *mqRecords) message() *mqMessage {
	b := r.browser
	for _, i := range b.shown {
		if b.found.Messages[i].identity() == r.chosen {
			return &b.found.Messages[i]
		}
	}
	return &b.found.Messages[b.shown[0]]
}

func (r *mqRecords) declare() {
	mqPanes(&r.split, 0.38, r.declareList, r.declareMessage)
}

func (r *mqRecords) declareList() {
	b := r.browser
	chosen := r.message().identity()
	first := mqColumn{name: "Partition", width: 80, least: 50}
	rabbit := b.page.is(rabbitQueue)
	if rabbit {
		first = mqColumn{name: "#", said: "#", width: 50, least: 40}
	}
	r.table.columns = []mqColumn{
		first, {name: "Offset", width: 100, least: 60}, {name: "Key", width: 160, least: 80, grows: 1},
		{name: "Value", width: 260, least: 120, grows: 3}, {name: "Timestamp", width: 160, least: 90},
	}
	r.table.declare(b.page.workspace, tr("Messages"), len(b.shown), 32, func(i int, row ui.ListRow) {
		row.Element.Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.4)))
		if b.found.Messages[b.shown[i]].identity() == chosen {
			row.Element.Background(primaryInk.WithAlpha(0.08))
		}
		if row.Element.Clicked() {
			r.choose(i)
			ui.Canvas().RequestFrame()
		}
	}, func(i, column int) {
		m := &b.found.Messages[b.shown[i]]
		text := ""
		switch column {
		case 0:
			if text = firstText(m.Properties["partition"], "—"); rabbit {
				text = strconv.Itoa(m.Position)
			}
		case 1:
			text = firstText(m.ID, "—")
		case 2:
			text = mqPreview(m.Key)
		case 3:
			text = mqPreview(m.payload(false))
		case 4:
			text = mqTime(m.Published)
		}
		ui.Text(text).FontSize(12).Color(ink).Mono().Ellipsis()
	})
}

func (r *mqRecords) declareMessage() {
	m, w := r.message(), r.browser.page.workspace
	if identity := m.identity(); identity != r.seen {
		r.seen = identity
		data := m.bytes()
		if r.browser.decode && !mqPlain(data) {
			if value, ok := decodeThrift(data); ok {
				data = []byte(docJSON(value))
			}
		}
		r.value.show(examine(data, true), false, false, false)
		r.ask()
	}
	copied := ""
	ui.Row().FillWidth().Height(38).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		ui.Row().Height(28).Pad(2).Gap(2).Radius(6).Background(muted).Children(func() {
			parts := []struct{ name, label string }{{"key", "Key"}, {"value", "Value"}, {"headers", "Headers"}}
			if r.browser.page.is(rabbitQueue) {
				parts = append(parts, struct{ name, label string }{"properties", "Properties"})
			}
			for _, part := range parts {
				ui.Key(part.name)
				label, tint := tr(part.label), mutedInk
				switch part.name {
				case "headers":
					label += " " + strconv.Itoa(len(m.Headers))
				case "properties":
					label += " " + strconv.Itoa(len(m.Properties))
				}
				button := ui.TabBase(&r.part, part.name, label).Height(24).PadX(10).Items(ui.Center).Radius(4).Focus(focusLook())
				if r.part == part.name {
					tint = ink
					button.Background(paper).Shadow(gfx.ShadowSM)
				}
				button.Children(func() { ui.Text(label).FontSize(12).Weight(gfx.WeightMedium).Color(tint) })
			}
		})
		ui.Spacer()
		if r.part == "value" {
			about := tr("Select a local .proto file to preview the value")
			if r.schema != nil {
				about = tr("Raw")
			}
			button := ui.ButtonBase("Protobuf").Height(26).PadX(8).Radius(6).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(about)
			if r.schema != nil {
				button.Background(accent)
			}
			button.Children(func() { ui.Text("Protobuf").FontSize(12).Color(ink) })
			if button.Clicked() {
				if r.schema != nil {
					r.schema = nil
				} else {
					r.pickSchema()
				}
			}
		}
		switch {
		case r.part == "key":
			copied = m.Key
		case r.part == "headers" && len(m.Headers) > 0:
			copied = mqFields(m.Headers)
		case r.part == "properties" && len(m.Properties) > 0:
			copied = mqFields(m.Properties)
		case r.part == "value" && r.schema != nil:
			copied = r.schema.shown
		case r.part == "value":
			copied = r.value.copied()
		}
		if enabled(pageButton("Copy", &lucide.Copy, outlineButton), copied != "").Clicked() {
			w.copyText(copied)
		}
	})
	switch r.part {
	case "value":
		if r.schema != nil {
			r.declareSchema()
			return
		}
		r.value.declareTools(12)
		r.value.declare(12, nil)
	case "key":
		r.declarePlain(m.Key)
	case "headers":
		declareMqFields(m.Headers)
	case "properties":
		declareMqFields(m.Properties)
	}
}

func (r *mqRecords) declarePlain(text string) {
	if text == "" {
		mqNotice("—")
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		if len(text) > mqMostShown {
			text = text[:mqMostShown] + "…"
		}
		ui.Wrap(text).FontSize(12).LineHeight(18).Mono().Color(ink).FillWidth().Pad(12).OverflowWrap(ui.OverflowWrapAnywhere)
	})
}

func declareMqFields(fields map[string]string) {
	if len(fields) == 0 {
		mqNotice("—")
		return
	}
	ui.Scroll().FillWidth().Basis(0).Grow(1).Children(func() {
		ui.Column().FillWidth().PadY(4).Children(func() {
			for _, name := range slices.Sorted(maps.Keys(fields)) {
				ui.Key(name)
				ui.Row().FillWidth().PadX(12).PadY(6).Gap(12).Items(ui.Start).DrawOver(drawLowerEdge).Children(func() {
					ui.Wrap(name).FontSize(12).LineHeight(18).Weight(gfx.WeightMedium).Color(ink).Width(200).Shrink(0).OverflowWrap(ui.OverflowWrapAnywhere)
					ui.Wrap(fields[name]).FontSize(12).LineHeight(18).Mono().Color(ink).Basis(0).Grow(1).MinWidth(0).OverflowWrap(ui.OverflowWrapAnywhere)
				})
			}
		})
	})
}

const mostSchema = 256 << 10

func (r *mqRecords) pickSchema() {
	w := r.browser.page.workspace
	err := desktop.OpenFiles(desktop.OpenFileOptions{Title: tr("Select a local .proto file to preview the value")}, func(files []gfx.FileDropFile, err error) {
		if err != nil || len(files) == 0 {
			return
		}
		path := ui.FilePath(files[0])
		info, err := os.Stat(path)
		if err != nil {
			w.report(err)
			return
		}
		schema := &protoSchema{name: filepath.Base(path)}
		r.schema = schema
		if info.Size() > mostSchema {
			schema.problem = "limit"
			return
		}
		text, err := os.ReadFile(path)
		if err != nil {
			w.report(err)
			return
		}
		schema.text = string(text)
		r.ask()
	})
	if err != nil {
		w.report(err)
	}
}

// protoProblems are what can be wrong with a schema or a message, by the names mq.ts has
// for them.
var protoProblems = map[string]string{
	"invalid":  "Cannot read the schema. Choose a single .proto file with message definitions and no imports.",
	"mismatch": "No fields could be decoded. Check the message type and raw value.",
	"limit":    "Preview size or time limit exceeded. Maximum schema size is 256 KiB and maximum message size is 1 MiB.",
}

// ask decodes the message with the schema.
func (r *mqRecords) ask() {
	s := r.schema
	if s == nil || s.text == "" || len(r.browser.shown) == 0 {
		return
	}
	s.shown, s.problem = "", ""
	fields := map[string]any{"text": s.text, "payloadBase64": r.message().Base64}
	if s.kind != "" {
		fields["messageType"] = s.kind
	}
	mqRead(r.browser.page, &s.request, "mq.protobuf", fields, func(answer struct {
		Types []string `json:"types"`
		Text  string   `json:"text"`
		Error string   `json:"error"`
	}) {
		s.types, s.shown, s.problem = answer.Types, answer.Text, answer.Error
		if s.kind == "" && len(s.types) == 1 {
			s.kind = s.types[0]
		}
	})
}

func (r *mqRecords) declareSchema() {
	s := r.schema
	ui.Row().FillWidth().Height(38).Shrink(0).PadX(12).Gap(8).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
		file := ui.ButtonBase(s.name).Height(28).MinWidth(0).PadX(8).Radius(6).Border(1, hairline).Items(ui.Center).Hover(ui.Look{}.Background(muted)).Focus(focusLook()).Tooltip(tr("Select a local .proto file to preview the value"))
		file.Children(func() { ui.Text(s.name).FontSize(12).Color(ink).Ellipsis() })
		if file.Clicked() {
			r.pickSchema()
		}
		if len(s.types) > 0 {
			before := s.kind
			ui.Select(&s.kind, s.types, func(name string) string { return name }).Label(tr("Choose a message type")).Placeholder(tr("Choose a message type")).MinWidth(200).Height(28).FontSize(12)
			if s.kind != before {
				ui.After(r.ask)
			}
		}
	})
	switch {
	case s.request.failure != "" || s.problem != "":
		mqFailure(tr(firstText(protoProblems[s.problem], protoProblems["invalid"])))
	case s.request.busy:
		mqNotice(tr("Loading..."))
	case s.shown != "":
		r.declarePlain(s.shown)
	}
}

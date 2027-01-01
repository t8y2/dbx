package main

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// mqBrowser reads messages of a topic without taking them (MessageBrowser.vue). For Kafka
// it says where to start, and what to look for on the way.
type mqBrowser struct {
	page    *mqPage
	brief   bool // below the numbers of a topic: it only reads the last messages
	topic   *mqTopicRef
	request mqRequest

	count     string
	decode    bool
	from      string // the kind of a start position
	since     mqMoment
	until     mqMoment
	oldest    bool // come first
	partition string
	offset    string
	keyword   string
	search    string
	problem   string

	found   mqMessages
	applied string // the word the server looked for
	shown   []int
	records mqRecords
}

// kafkaStarts are where reading can begin.
var kafkaStarts = words{{"latest", "Recent N messages (default)"}, {"earliest", "Earliest messages"}, {"offset", "From offset"}, {"timestamp", "From time"}}

func newMqBrowser(p *mqPage, brief bool) *mqBrowser {
	b := &mqBrowser{page: p, brief: brief, count: "20", from: "latest", since: newMqMoment(), until: newMqMoment()}
	if p.topic != nil {
		ref := p.ref(p.topic)
		b.topic = &ref
	}
	b.records = newMqRecords(b)
	return b
}

// open goes to another topic. What was asked of the last one does not count.
func (b *mqBrowser) open(ref *mqTopicRef) {
	if b.topic != nil && ref != nil && b.topic.Topic == ref.Topic && b.topic.mqPlace == ref.mqPlace {
		b.topic = ref
		return
	}
	b.topic = ref
	b.partition, b.offset, b.keyword, b.search = "", "", "", ""
	b.records.schema = nil
	b.forget()
}

// forget drops what was read.
func (b *mqBrowser) forget() {
	b.request = mqRequest{turn: b.request.turn + 1}
	b.found, b.applied, b.shown, b.problem = mqMessages{}, "", nil, ""
	b.records.clear()
}

// wholeNumberOf reads a number that is not below zero and that JavaScript can hold.
func mqWhole(text string) (int64, bool) {
	n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
	return n, err == nil && n >= 0 && n <= safeInteger
}

// options are the parameters of what is asked, or what is wrong with them.
func (b *mqBrowser) options() (options map[string]any, problem string) {
	options = map[string]any{}
	kafka := b.page.is(kafkaQueue)
	if text := strings.TrimSpace(b.partition); text != "" {
		partition, ok := mqWhole(text)
		if !ok || partition > math.MaxInt32 {
			return nil, tr("Partition must be an integer ≥ 0; leave empty for all partitions")
		}
		options["partition"] = partition
	}
	if !kafka {
		if text := strings.TrimSpace(b.offset); text != "" {
			offset, ok := mqWhole(text)
			if !ok {
				return nil, tr("Offset must be an integer ≥ 0; leave empty for earliest")
			}
			options["offset"] = offset
		}
		return options, ""
	}
	options["startPosition"] = b.from
	if word := strings.TrimSpace(b.keyword); word != "" {
		options["keyword"] = word
	}
	switch b.from {
	case "offset":
		if strings.TrimSpace(b.offset) == "" {
			return nil, tr("An offset is required when reading from a specific offset")
		}
		offset, ok := mqWhole(b.offset)
		if !ok {
			return nil, tr("Offset must be an integer ≥ 0")
		}
		options["offset"] = offset
	case "timestamp":
		since, ok := b.since.value()
		if !ok {
			return nil, tr("Choose a start time, or pick another start position.")
		}
		options["timestamp"] = since
		if until, ok := b.until.value(); ok {
			if until < since {
				return nil, tr("End time must not be earlier than the start time.")
			}
			options["endTimestamp"] = until
		}
		// In a span of time the order is the one in which the server reads too.
		options["sortOrder"] = b.order()
	}
	return options, ""
}

func (b *mqBrowser) order() string {
	if b.oldest {
		return "oldest"
	}
	return "newest"
}

func (b *mqBrowser) load() {
	p := b.page
	if b.topic == nil || b.request.busy {
		return
	}
	count, err := strconv.Atoi(strings.TrimSpace(b.count))
	if err != nil {
		count = 20
	}
	count = min(max(count, 1), 100)
	b.count = strconv.Itoa(count)
	options, problem := b.options()
	if b.problem = problem; problem != "" {
		return
	}
	group := "__dbx_kafka_viewer__"
	if p.is(rocketQueue) {
		group = "__dbx_rocketmq_viewer__"
	}
	word, _ := options["keyword"].(string)
	fields := map[string]any{"topic": b.topic, "sub": group, "count": count, "options": options}
	mqRead(p, &b.request, "mq.peek", fields, func(found mqMessages) {
		b.found, b.applied = found, word
		b.arrange()
		b.records.choose(0)
	})
}

// arrange puts the messages that the search finds in order. Those without a time come
// last.
func (b *mqBrowser) arrange() {
	word := strings.ToLower(strings.TrimSpace(b.search))
	b.shown = b.shown[:0]
	for i := range b.found.Messages {
		if word == "" || b.found.Messages[i].contains(word) {
			b.shown = append(b.shown, i)
		}
	}
	if !b.page.is(kafkaQueue) {
		return
	}
	moment := func(i int) (float64, bool) {
		ms, err := strconv.ParseFloat(strings.TrimSpace(b.found.Messages[i].Published), 64)
		return ms, err == nil
	}
	slices.SortStableFunc(b.shown, func(a, c int) int {
		left, known := moment(a)
		right, also := moment(c)
		switch {
		case known != also:
			if known {
				return -1
			}
			return 1
		case left == right:
			return 0
		case (left < right) == b.oldest:
			return -1
		}
		return 1
	})
}

func (b *mqBrowser) declare() {
	if b.topic == nil {
		return
	}
	ui.Column().Fill().Children(func() {
		if ui.Shortcut(ui.Primary, "r") && !b.brief {
			ui.After(b.load)
		}
		b.declareControls()
		if b.found.Incomplete {
			b.line(tr("The message results are incomplete because the broker did not finish the snapshot."), amber500)
		}
		if b.applied != "" && b.request.done {
			text := trf("Keyword \"%s\": %d matched", b.applied, len(b.found.Messages))
			if b.found.Scanned != nil {
				text = trf("Keyword \"%s\": scanned %d messages, %d matched", b.applied, *b.found.Scanned, len(b.found.Messages))
			}
			b.line(text, mutedInk)
		}
		if len(b.found.Messages) > 0 {
			ui.Row().FillWidth().Height(42).Shrink(0).PadX(16).Gap(10).Items(ui.Center).DrawOver(drawLowerEdge).Children(func() {
				if mqSearch(&b.search, "Filter loaded messages").Width(280).Changed() {
					b.arrange()
					b.records.choose(0)
					ui.Canvas().RequestFrame()
				}
				ui.Text(fmt.Sprintf("%d / %d", len(b.shown), len(b.found.Messages))).FontSize(13).Color(mutedInk)
			})
		}
		switch {
		case b.problem != "" || b.request.failure != "":
			mqFailure(firstText(b.problem, b.request.failure))
		case b.request.busy:
			ui.Row().FillWidth().Basis(0).Grow(1).Gap(8).Center().Children(func() {
				ui.Spinner().Size(16, 16)
				ui.Text(tr("Loading messages...")).FontSize(14).Color(mutedInk)
			})
		case len(b.found.Messages) == 0:
			b.declareEmpty()
		case len(b.shown) == 0:
			mqNotice(tr("No loaded messages match this filter"))
		default:
			b.records.declare()
		}
	})
}

func (b *mqBrowser) line(text string, tint gfx.Color) {
	ui.Row().FillWidth().Shrink(0).PadX(16).PadY(6).Children(func() {
		ui.Wrap(text).FontSize(12).LineHeight(18).Color(tint).FillWidth()
	})
}

// declareEmpty is a button as large as the place where the messages would be.
func (b *mqBrowser) declareEmpty() {
	about := ""
	switch {
	case b.request.done && b.applied != "":
		about = trf("No messages matched \"%s\"", b.applied)
	case b.request.done:
		about = tr("No messages")
	}
	button := ui.ButtonBase(tr("Load messages")).FillWidth().Basis(0).Grow(1).Column().Gap(8).Center().Hover(ui.Look{}.Background(muted.WithAlpha(muted.Alpha * 0.3))).Focus(focusLook())
	button.Children(func() {
		if about != "" {
			ui.Text(about).FontSize(13).Color(mutedInk)
		}
		ui.Text(tr("Load messages")).FontSize(14).Weight(gfx.WeightMedium).Color(ink)
		if !b.brief {
			ui.Kbd(keyCaps("Mod+R")...)
		}
	})
	if button.Clicked() {
		ui.After(b.load)
	}
}

func (b *mqBrowser) declareControls() {
	kafka, busy := b.page.is(kafkaQueue), b.request.busy
	hints := map[string]string{
		"latest":    "Reads up to N candidates from each partition, then selects the newest N by timestamp across the topic.",
		"earliest":  "Reads from the earliest available message in each selected partition.",
		"offset":    "Reads from the specified offset in the chosen partition, or every partition when left empty.",
		"timestamp": "Reads from the start time up to the end time (inclusive); leave the end time empty to read to the latest message.",
	}
	about := "Without a partition, reads all partitions from earliest."
	if kafka {
		about = hints[b.from]
	}
	field := func(label string, control func()) {
		ui.Key(label)
		ui.Row().Gap(6).Shrink(0).Items(ui.Center).Children(func() {
			ui.Text(tr(label)).FontSize(12).Color(mutedInk)
			control()
		})
	}
	text := func(value *string, label, placeholder string, width float32) ui.Box {
		return ui.TextField(value, tr(label), tr(placeholder)).Width(width).Height(30).FontSize(12).Disabled(busy)
	}
	submitted := false
	ui.Column().FillWidth().Shrink(0).PadX(16).PadY(10).Gap(8).DrawOver(drawLowerEdge).Children(func() {
		ui.Wrap(tr(about)).FontSize(12).LineHeight(16).Color(mutedInk).FillWidth()
		ui.Row().FillWidth().Gap(12).Items(ui.End).Children(func() {
			ui.Flow().Basis(0).Grow(1).MinWidth(0).Gap(12).Items(ui.Center).Children(func() {
				field("Count", func() { submitted = text(&b.count, "Count", "20", 64).Submitted() || submitted })
				if mqCheck(&b.decode, "Decode").Changed() {
					b.records.again()
				}
				if kafka && !b.brief {
					field("Start position", func() {
						from, box := choose("Start position", b.from, kafkaStarts.options())
						enabled(box.Height(30).FontSize(12), !busy)
						if from != b.from {
							b.from = from
							b.forget()
							ui.Canvas().RequestFrame()
						}
					})
					if b.from == "timestamp" {
						field("Start time", func() { b.since.declare("Start time", busy) })
						field("End time", func() { b.until.declare("End time", busy) })
					}
				}
				if kafka {
					field("Time order", func() {
						order, box := choose("Time order", b.order(), words{{"newest", "Newest first"}, {"oldest", "Oldest first"}}.options())
						box.Height(30).FontSize(12)
						if order != b.order() {
							b.oldest = order == "oldest"
							b.arrange()
							ui.Canvas().RequestFrame()
						}
					})
				}
				field("Partition", func() { submitted = text(&b.partition, "Partition", "Empty = all", 104).Submitted() || submitted })
				if b.from == "offset" && !b.brief || !kafka {
					placeholder := "Empty = earliest"
					if kafka {
						placeholder = "Required"
					}
					field("Offset", func() { submitted = text(&b.offset, "Offset", placeholder, 120).Submitted() || submitted })
				}
				if kafka {
					field("Keyword", func() {
						submitted = text(&b.keyword, "Keyword", "Filter by key, payload, or headers", 230).Submitted() || submitted
					})
				}
			})
			label := "Load messages"
			if busy {
				label = "Loading..."
			}
			if enabled(pageButton(label, nil, primaryButton).Height(30), !busy).Clicked() || submitted {
				ui.After(b.load)
			}
		})
	})
}

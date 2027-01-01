package main

import (
	"strconv"
	"strings"
)

// Reads what RocketMQ writes down about the way of a message, as rocketmqTraceUtils.ts does.

// rocketStep is a part of that way. Without a kind it could not be read, and raw is all
// there is.
type rocketStep struct {
	kind    string
	at      int64 // in milliseconds, or 0
	success *bool
	fields  []string // names and values
	raw     string
	queue   *int64
	headers map[string]string
}

// rocketLayout says where the fields of a kind are, with the time and the success among
// them, or -1. least is how many parts there have to be.
type rocketLayout struct {
	least, at, success int
	fields             []rocketPart
}

type rocketPart struct {
	name string
	at   int
}

func (l *rocketLayout) with(parts ...rocketPart) rocketLayout {
	layout := *l
	layout.fields = append(append([]rocketPart{}, l.fields...), parts...)
	return layout
}

var (
	rocketPub = rocketLayout{14, 1, 13, []rocketPart{{"Region", 2}, {"Group", 3}, {"Topic", 4}, {"MsgId", 5}, {"Tags", 6}, {"Keys", 7}, {"Store host", 8}, {"Body length", 9}, {"Cost", 10}, {"Msg type", 11}, {"Offset MsgId", 12}}}
	rocketSub = rocketLayout{8, 1, -1, []rocketPart{{"Region", 2}, {"Group", 3}, {"Request ID", 4}, {"MsgId", 5}, {"Retry", 6}, {"Keys", 7}}}
	rocketEnd = rocketLayout{9, 1, -1, []rocketPart{{"Region", 2}, {"Group", 3}, {"Topic", 4}, {"MsgId", 5}, {"Tags", 6}, {"Keys", 7}, {"Store host", 8}, {"Msg type", 9}}}
	rocketHad = rocketLayout{7, -1, 4, []rocketPart{{"Request ID", 1}, {"MsgId", 2}, {"Cost", 3}, {"Keys", 5}, {"Context code", 6}}}
)

// rocketLayoutOf is where the fields are in a record of n parts. Newer clients write more.
func rocketLayoutOf(kind string, n int) *rocketLayout {
	layout := rocketLayout{}
	switch kind {
	case "Pub":
		if layout = rocketPub; n >= 15 {
			layout = layout.with(rocketPart{"Client host", 14})
		}
	case "SubBefore":
		if layout = rocketSub; n >= 10 {
			layout = layout.with(rocketPart{"Store host", 8}, rocketPart{"Client host", 9})
		} else if n == 9 {
			layout = layout.with(rocketPart{"Client host", 8})
		}
	case "SubAfter":
		if layout = rocketHad; n >= 8 {
			layout.at = 7
		}
		if n >= 9 {
			layout = layout.with(rocketPart{"Group", 8})
		}
	case "EndTransaction":
		if layout = rocketEnd; n >= 11 {
			layout = layout.with(rocketPart{"Client host", 10})
		}
	default:
		return nil
	}
	if n < layout.least {
		return nil
	}
	return &layout
}

const rocketFieldEnd, rocketRecordEnd = "\x01", "\x02"

// rocketSteps reads a trace. What cannot be read is kept as text.
func rocketSteps(text string) (steps []rocketStep) {
	for record := range strings.SplitSeq(text, rocketRecordEnd) {
		if record = strings.TrimSpace(record); record != "" {
			steps = append(steps, rocketStepOf(record))
		}
	}
	if len(steps) == 0 {
		steps = []rocketStep{{raw: text}}
	}
	return steps
}

func rocketStepOf(record string) rocketStep {
	step := rocketStep{raw: record}
	parts := strings.Split(record, rocketFieldEnd)
	if kind, rest, found := strings.Cut(parts[0], "@"); found && rocketLayoutOf(kind, 99) != nil { // some write the kind like this
		parts = append([]string{kind, rest}, parts[1:]...)
	}
	kind := strings.TrimSpace(parts[0])
	layout := rocketLayoutOf(kind, len(parts))
	if layout == nil {
		return step
	}
	value := func(at int) string {
		if at < 0 || at >= len(parts) {
			return ""
		}
		if text := strings.TrimSpace(parts[at]); text != "null" {
			return text
		}
		return ""
	}
	step.kind = kind
	if at, err := strconv.ParseFloat(value(layout.at), 64); err == nil {
		step.at = int64(at)
	}
	if success, err := strconv.ParseBool(strings.ToLower(value(layout.success))); err == nil {
		step.success = &success
	}
	for _, part := range layout.fields {
		text := value(part.at)
		if part.name == "Cost" && text != "" {
			if _, err := strconv.ParseFloat(text, 64); err == nil {
				text += " ms"
			}
		}
		if text == "" && part.name != "Tags" && part.name != "Keys" && part.name != "Retry" {
			continue // these are always shown, so that the steps look alike
		}
		step.fields = append(step.fields, rocketFieldText(part.name), text)
	}
	return step
}

func rocketFieldText(name string) string {
	switch name {
	case "Region":
		return trIn("mqTrace.fieldRegionId", "Region")
	case "Group":
		return trIn("mqTrace.fieldGroup", "Group")
	case "Topic":
		return trIn("mqTrace.fieldTopic", "Topic")
	case "MsgId":
		return trIn("mqTrace.fieldMsgId", "MsgId")
	case "Tags":
		return trIn("mqTrace.fieldTags", "Tags")
	case "Keys":
		return trIn("mqTrace.fieldKeys", "Keys")
	case "Store host":
		return trIn("mqTrace.fieldStoreHost", "Store host")
	case "Client host":
		return trIn("mqTrace.fieldClientHost", "Client host")
	case "Body length":
		return trIn("mqTrace.fieldBodyLength", "Body length")
	case "Cost":
		return trIn("mqTrace.fieldCostTime", "Cost")
	case "Msg type":
		return trIn("mqTrace.fieldMsgType", "Msg type")
	case "Offset MsgId":
		return trIn("mqTrace.fieldOffsetMsgId", "Offset MsgId")
	case "Request ID":
		return trIn("mqTrace.fieldRequestId", "Request ID")
	case "Retry":
		return trIn("mqTrace.fieldRetryTimes", "Retry")
	}
	return trIn("mqTrace.fieldContextCode", "Context code")
}

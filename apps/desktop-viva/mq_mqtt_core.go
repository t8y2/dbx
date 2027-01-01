package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// What mqtt.rs answers about an MQTT broker. The names are those of types/mqtt.ts.

type mqttInfo struct {
	Broker    string `json:"brokerUrl"`
	Connected bool   `json:"connected"`
	Version   string `json:"protocolVersion"`
}

// mqttTopic is a subscription the connection keeps.
type mqttTopic struct {
	Topic   string `json:"topic"`
	Alias   string `json:"alias"`
	QoS     string `json:"qos"`
	NoLocal bool   `json:"noLocal"`
	Enabled bool   `json:"enabled"`
}

type mqttStatus struct {
	Info       mqttInfo    `json:"info"`
	Subscribed [][2]string `json:"subscribed"` // a filter and its quality
	Saved      []mqttTopic `json:"saved"`
}

type mqttNews struct {
	Status   mqttStatus     `json:"status"`
	Version  string         `json:"version"`
	Messages []*mqttMessage `json:"messages"` // nil when they are those of the version that is known
}

const (
	mqttSent     = "sent"
	mqttReceived = "received"
)

// mqttMessage is sent back as it came when it is deleted.
type mqttMessage struct {
	Topic     string  `json:"topic"`
	Base64    string  `json:"payloadBase64"`
	Text      *string `json:"payloadText"`
	QoS       int     `json:"qos"`
	Retain    bool    `json:"retain"`
	At        int64   `json:"receivedAtMs"`
	Direction string  `json:"direction"`

	mqttMessageView
}

var mqttQualities = []string{"atmostonce", "atleastonce", "exactlyonce"}

func mqttQuality(name string) int { return max(slices.Index(mqttQualities, name), 0) }

// The formats of a payload (mqttPayloadCodec.ts).
const (
	mqttPlain   = "plaintext"
	mqttJSON    = "json"
	mqttBase64  = "base64"
	mqttHex     = "hex"
	mqttCBOR    = "cbor"
	mqttMsgpack = "msgpack"
)

var mqttFormats = options{{mqttPlain, "Plaintext"}, {mqttJSON, "JSON"}, {mqttBase64, "Base64"}, {mqttHex, "Hex"}, {mqttCBOR, "CBOR"}, {mqttMsgpack, "MsgPack"}}

// decodeMqtt is a payload as text, which is the plain one when it is not of the format.
func decodeMqtt(payload, format string) string {
	data, err := base64.StdEncoding.DecodeString(payload)
	if err != nil {
		return payload
	}
	switch format {
	case mqttJSON:
		if text, ok := indented(string(data)); ok {
			return text
		}
	case mqttBase64:
		return payload
	case mqttHex:
		return fmt.Sprintf("% x", data)
	case mqttCBOR:
		if value, ok := decodeCBOR(data); ok {
			return mqttValueText(value)
		}
	case mqttMsgpack:
		if value, ok := decodeMsgpackValue(data); ok {
			return mqttValueText(value)
		}
	}
	return string([]rune(string(data))) // what is no text becomes a mark for that
}

func mqttValueText(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	return docJSON(value)
}

// encodeMqtt is the payload for what was typed.
func encodeMqtt(text, format string) (payload string, err error) {
	var data []byte
	switch format {
	case mqttBase64:
		clean := strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) {
				return -1
			}
			return r
		}, text)
		data, err = base64.RawStdEncoding.DecodeString(strings.TrimRight(clean, "="))
	case mqttHex:
		data, err = hex.DecodeString(strings.Join(strings.Fields(text), ""))
	case mqttJSON, mqttCBOR, mqttMsgpack:
		if text == "" {
			return "", nil
		}
		if !json.Valid([]byte(text)) {
			err = json.Unmarshal([]byte(text), new(any)) // which says where it is wrong
			break
		}
		var value any
		if value, err = readDoc(text); err != nil {
			break
		}
		switch format {
		case mqttCBOR:
			data = packMqtt(nil, value, cborForm{})
		case mqttMsgpack:
			data = packMqtt(nil, value, msgpackForm{})
		default:
			compact := new(strings.Builder)
			writeCompact(compact, value)
			data = []byte(compact.String())
		}
	default:
		data = []byte(text)
	}
	if err != nil {
		return "", fmt.Errorf("%s: %w", mqttFormats.name(format), err)
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

// writeCompact writes JSON without spaces. Numbers stay as they were typed.
func writeCompact(out *strings.Builder, value any) {
	switch v := value.(type) {
	case []any:
		out.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				out.WriteByte(',')
			}
			writeCompact(out, item)
		}
		out.WriteByte(']')
	case *docMap:
		out.WriteByte('{')
		for i, name := range v.names {
			if i > 0 {
				out.WriteByte(',')
			}
			out.WriteString(quoteDoc(name) + ":")
			writeCompact(out, v.values[name])
		}
		out.WriteByte('}')
	default:
		out.WriteString(docJSON(value))
	}
}

// binaryForm is how a format writes the parts of a value.
type binaryForm interface {
	null(to []byte) []byte
	boolean(to []byte, on bool) []byte
	// integer writes a whole number: n, or -1-n when it is below zero.
	integer(to []byte, n uint64, below bool) []byte
	float(to []byte, f float64) []byte
	text(to []byte, length int) []byte
	list(to []byte, length int) []byte
	fields(to []byte, length int) []byte
}

// packMqtt writes a value that was read from JSON.
func packMqtt(to []byte, value any, form binaryForm) []byte {
	switch v := value.(type) {
	case bool:
		return form.boolean(to, v)
	case json.Number:
		if n, err := strconv.ParseUint(v.String(), 10, 64); err == nil {
			return form.integer(to, n, false)
		}
		if n, err := strconv.ParseInt(v.String(), 10, 64); err == nil && n < 0 {
			return form.integer(to, uint64(-1-n), true)
		}
		f, _ := v.Float64() // one that is too large becomes infinite
		switch whole := math.Trunc(f) == f && math.Abs(f) <= safeInteger; {
		case whole && f >= 0: // 1.0 and 1e3, as in JavaScript
			return form.integer(to, uint64(f), false)
		case whole:
			return form.integer(to, uint64(-1-int64(f)), true)
		}
		return form.float(to, f)
	case string:
		return append(form.text(to, len(v)), v...)
	case []any:
		to = form.list(to, len(v))
		for _, item := range v {
			to = packMqtt(to, item, form)
		}
		return to
	case *docMap:
		to = form.fields(to, len(v.names))
		for _, name := range v.names {
			to = packMqtt(append(form.text(to, len(name)), name...), v.values[name], form)
		}
		return to
	}
	return form.null(to)
}

// cborForm is https://www.rfc-editor.org/rfc/rfc8949.
type cborForm struct{}

func (cborForm) head(to []byte, major byte, n uint64) []byte {
	major <<= 5
	switch {
	case n < 24:
		return append(to, major|byte(n))
	case n <= math.MaxUint8:
		return append(to, major|24, byte(n))
	case n <= math.MaxUint16:
		return binary.BigEndian.AppendUint16(append(to, major|25), uint16(n))
	case n <= math.MaxUint32:
		return binary.BigEndian.AppendUint32(append(to, major|26), uint32(n))
	}
	return binary.BigEndian.AppendUint64(append(to, major|27), n)
}

func (cborForm) null(to []byte) []byte { return append(to, 0xf6) }
func (cborForm) boolean(to []byte, on bool) []byte {
	if on {
		return append(to, 0xf5)
	}
	return append(to, 0xf4)
}
func (c cborForm) integer(to []byte, n uint64, below bool) []byte {
	if below {
		return c.head(to, 1, n)
	}
	return c.head(to, 0, n)
}
func (cborForm) float(to []byte, f float64) []byte {
	return binary.BigEndian.AppendUint64(append(to, 0xfb), math.Float64bits(f))
}
func (c cborForm) text(to []byte, length int) []byte   { return c.head(to, 3, uint64(length)) }
func (c cborForm) list(to []byte, length int) []byte   { return c.head(to, 4, uint64(length)) }
func (c cborForm) fields(to []byte, length int) []byte { return c.head(to, 5, uint64(length)) }

// msgpackForm is https://github.com/msgpack/msgpack/blob/master/spec.md.
type msgpackForm struct{}

func (msgpackForm) null(to []byte) []byte { return append(to, 0xc0) }
func (msgpackForm) boolean(to []byte, on bool) []byte {
	if on {
		return append(to, 0xc3)
	}
	return append(to, 0xc2)
}
func (msgpackForm) integer(to []byte, n uint64, below bool) []byte {
	signed := ^n // the number below zero in two's complement
	switch {
	case !below && n < 128:
		return append(to, byte(n))
	case !below && n <= math.MaxUint8:
		return append(to, 0xcc, byte(n))
	case !below && n <= math.MaxUint16:
		return binary.BigEndian.AppendUint16(append(to, 0xcd), uint16(n))
	case !below && n <= math.MaxUint32:
		return binary.BigEndian.AppendUint32(append(to, 0xce), uint32(n))
	case !below:
		return binary.BigEndian.AppendUint64(append(to, 0xcf), n)
	case n < 32:
		return append(to, byte(signed))
	case n <= math.MaxInt8:
		return append(to, 0xd0, byte(signed))
	case n <= math.MaxInt16:
		return binary.BigEndian.AppendUint16(append(to, 0xd1), uint16(signed))
	case n <= math.MaxInt32:
		return binary.BigEndian.AppendUint32(append(to, 0xd2), uint32(signed))
	}
	return binary.BigEndian.AppendUint64(append(to, 0xd3), signed)
}
func (msgpackForm) float(to []byte, f float64) []byte {
	return binary.BigEndian.AppendUint64(append(to, 0xcb), math.Float64bits(f))
}
func (msgpackForm) text(to []byte, length int) []byte {
	switch {
	case length < 32:
		return append(to, 0xa0|byte(length))
	case length <= math.MaxUint8:
		return append(to, 0xd9, byte(length))
	}
	return msgpackSize(to, length, 0xda)
}
func (msgpackForm) list(to []byte, length int) []byte {
	if length < 16 {
		return append(to, 0x90|byte(length))
	}
	return msgpackSize(to, length, 0xdc)
}
func (msgpackForm) fields(to []byte, length int) []byte {
	if length < 16 {
		return append(to, 0x80|byte(length))
	}
	return msgpackSize(to, length, 0xde)
}

// msgpackSize writes a length in two bytes after a mark, or in four after the next one.
func msgpackSize(to []byte, length int, mark byte) []byte {
	if length <= math.MaxUint16 {
		return binary.BigEndian.AppendUint16(append(to, mark), uint16(length))
	}
	return binary.BigEndian.AppendUint32(append(to, mark+1), uint32(length))
}

func decodeCBOR(data []byte) (any, bool) {
	return decoded(func() any {
		r := &docReader{data: data}
		value := r.cbor(0)
		if _, end := value.(cborBreak); end || r.at != len(data) {
			panic(errDecode)
		}
		return value
	})
}

// cborBreak ends what has no length.
type cborBreak struct{}

func (r *docReader) cbor(depth int) any {
	checkDepth(depth)
	first := r.byte()
	major, low := first>>5, first&31
	var n uint64
	endless := low == 31
	switch {
	case low < 24:
		n = uint64(low)
	case low < 28:
		n = r.big(1 << (low - 24))
	case !endless || major < 2 || major == 6:
		panic(errDecode)
	}
	// whole is a value inside another one, which cannot be the end.
	whole := func() any {
		value := r.cbor(depth + 1)
		if _, end := value.(cborBreak); end {
			panic(errDecode)
		}
		return value
	}
	switch major {
	case 0:
		return docBig(new(big.Int).SetUint64(n))
	case 1:
		return docBig(new(big.Int).Not(new(big.Int).SetUint64(n))) // -1-n
	case 2, 3:
		var text []byte
		if endless {
			for {
				mark := r.byte()
				if mark == 0xff {
					break
				}
				if mark>>5 != major || mark&31 == 31 {
					panic(errDecode)
				}
				r.at--
				from := r.at
				r.cbor(depth + 1)
				text = append(text, cborBody(r.data[from:r.at])...)
			}
		} else {
			text = r.take(r.fitting(n))
		}
		if major == 3 {
			return string(text)
		}
		return docBytes(text)
	case 4:
		items := []any{}
		for i := uint64(0); endless || i < n; i++ {
			item := r.cbor(depth + 1)
			if _, end := item.(cborBreak); end {
				if !endless {
					panic(errDecode)
				}
				break
			}
			items = append(items, item)
		}
		return items
	case 5:
		fields := newDocMap()
		for i := uint64(0); endless || i < n; i++ {
			name := r.cbor(depth + 1)
			if _, end := name.(cborBreak); end {
				if !endless {
					panic(errDecode)
				}
				break
			}
			fields.set(mqttValueText(name), whole())
		}
		return fields
	case 6:
		return whole() // what the tag says of it, such as that it is a time, is not shown
	}
	switch low {
	case 20, 21:
		return low == 21
	case 22, 23:
		return nil
	case 25:
		return docFloat(halfFloat(uint16(n)))
	case 26:
		return docFloat(float64(math.Float32frombits(uint32(n))))
	case 27:
		return docFloat(math.Float64frombits(n))
	case 31:
		return cborBreak{}
	}
	panic(errDecode)
}

// fitting is a length, which cannot be more than what is left.
func (r *docReader) fitting(n uint64) int {
	if n > uint64(len(r.data)-r.at) {
		panic(errDecode)
	}
	return int(n)
}

// cborBody is a text of CBOR without its length.
func cborBody(part []byte) []byte {
	if low := part[0] & 31; low >= 24 {
		return part[1+1<<(low-24):]
	}
	return part[1:]
}

func halfFloat(bits uint16) float64 {
	exponent, fraction := int(bits>>10&31), float64(bits&1023)
	value := 0.0
	switch exponent {
	case 0:
		value = math.Ldexp(fraction, -24)
	case 31:
		if value = math.Inf(1); fraction != 0 {
			value = math.NaN()
		}
	default:
		value = math.Ldexp(fraction+1024, exponent-25)
	}
	if bits>>15 == 1 {
		return -value
	}
	return value
}

// validMqttFilter reports whether a broker takes a filter: + is a whole level, and # the
// last one.
func validMqttFilter(filter string) bool {
	levels := strings.Split(filter, "/")
	for i, level := range levels {
		switch {
		case level == "#":
			if i != len(levels)-1 {
				return false
			}
		case strings.Contains(level, "#"), strings.Contains(level, "+") && level != "+":
			return false
		}
	}
	return filter != ""
}

// mqttLevel is a level of the topics there are.
type mqttLevel struct {
	name, path string
	children   []*mqttLevel
	topic      bool
	count      int // of messages, or -1
	saved      *mqttTopic
}

const mqttMostLevels = 16

// mqttTree arranges topics by their levels. counts is nil for subscriptions. What comes in
// can have any number of levels, so the last ones are then one.
func mqttTree(topics []string, counts map[string]int) []*mqttLevel {
	root, known := &mqttLevel{}, map[string]*mqttLevel{}
	for _, topic := range topics {
		levels := strings.Split(topic, "/")
		if counts != nil && len(levels) > mqttMostLevels {
			levels = append(levels[:mqttMostLevels-1:mqttMostLevels-1], strings.Join(levels[mqttMostLevels-1:], "/"))
		}
		at := root
		for i, name := range levels {
			path := strings.Join(levels[:i+1], "/")
			level := known[path]
			if level == nil {
				level = &mqttLevel{name: name, path: path, count: -1}
				known[path] = level
				at.children = append(at.children, level)
			}
			at = level
		}
		at.topic = true
		if counts != nil {
			at.count = counts[topic]
		}
	}
	var sort func(level *mqttLevel)
	sort = func(level *mqttLevel) {
		slices.SortStableFunc(level.children, func(a, b *mqttLevel) int { return compareLocale(a.name, b.name) })
		for _, child := range level.children {
			sort(child)
		}
	}
	sort(root)
	return root.children
}

// has reports whether a search finds the level or one inside it.
func (l *mqttLevel) has(query string) bool {
	return query == "" || strings.Contains(strings.ToLower(l.path), query) ||
		l.saved != nil && strings.Contains(strings.ToLower(l.saved.Alias), query) ||
		slices.ContainsFunc(l.children, func(child *mqttLevel) bool { return child.has(query) })
}

const (
	mqttMostFields  = 128
	mqttMostMeasure = 64 << 10
)

// mqttField is a number in a payload, by its JSON Pointer.
type mqttField struct {
	path  string
	value float64
}

// mqttFields are the numbers in a payload of JSON. The work is limited, as it is done for
// each message that comes.
func mqttFields(text string) (fields []mqttField) {
	if len(text) > mqttMostMeasure || !json.Valid([]byte(text)) {
		return nil
	}
	value, err := readDoc(text)
	if err != nil {
		return nil
	}
	escape := strings.NewReplacer("~", "~0", "/", "~1")
	var visit func(value any, path string, depth int)
	visit = func(value any, path string, depth int) {
		switch v := value.(type) {
		case json.Number:
			if f, err := v.Float64(); err == nil {
				fields = append(fields, mqttField{firstText(path, "$"), f})
			}
		case []any:
			for i := 0; i < len(v) && depth < 8 && len(fields) < mqttMostFields; i++ {
				visit(v[i], path+"/"+strconv.Itoa(i), depth+1)
			}
		case *docMap:
			for i := 0; i < len(v.names) && depth < 8 && len(fields) < mqttMostFields; i++ {
				visit(v.values[v.names[i]], path+"/"+escape.Replace(v.names[i]), depth+1)
			}
		}
	}
	visit(value, "", 0)
	return fields
}

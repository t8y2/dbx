package main

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The decoders of the web client (lib/redis/codec), for values that are read and not
// changed.

const decompressedMost = 50 << 20

var errDecompressed = errors.New("Decompressed result exceeds the 50 MiB limit")

// decompress inflates data in one of the formats, but no more than decompressedMost.
func decompress(data []byte, codec valueCodec) ([]byte, error) {
	var from io.Reader
	var err error
	switch in := bytes.NewReader(data); codec {
	case gzipCodec:
		from, err = gzip.NewReader(in)
	case zlibCodec:
		from, err = zlib.NewReader(in)
	default:
		from = flate.NewReader(in)
	}
	if err != nil {
		return nil, err
	}
	out, err := io.ReadAll(io.LimitReader(from, decompressedMost+1))
	if len(out) > decompressedMost {
		return nil, errDecompressed
	}
	return out, err
}

func isGzip(data []byte) bool { return len(data) > 1 && data[0] == 0x1f && data[1] == 0x8b }

var base64Text = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)

func decodeBase64Value(data []byte) (string, bool) {
	text := strings.NewReplacer("\r", "", "\n", "").Replace(string(data))
	if len(text)%4 == 1 || !base64Text.MatchString(text) {
		return "", false
	}
	decoded, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(text, "="))
	return string(decoded), err == nil
}

// docBytes are bytes in a value: text when they are text.
func docBytes(data []byte) any {
	if utf8.Valid(data) {
		return string(data)
	}
	return newDocMap("$bytes", base64.StdEncoding.EncodeToString(data))
}

var errDecode = errors.New("the bytes are of another format")

// docReader reads the bytes of a value. What is not there ends the decoder.
type docReader struct {
	data []byte
	at   int
}

func (r *docReader) take(count int) []byte {
	if count < 0 || count > len(r.data)-r.at {
		panic(errDecode)
	}
	r.at += count
	return r.data[r.at-count : r.at]
}

func (r *docReader) byte() byte { return r.take(1)[0] }

// big reads a number whose first byte counts most.
func (r *docReader) big(size int) (n uint64) {
	for _, b := range r.take(size) {
		n = n<<8 | uint64(b)
	}
	return n
}

func (r *docReader) little(size int) (n uint64) {
	for i, b := range r.take(size) {
		n |= uint64(b) << (8 * i)
	}
	return n
}

func (r *docReader) length(size int) int {
	n := r.little(size)
	if n > uint64(len(r.data)) {
		panic(errDecode)
	}
	return int(n)
}

// until takes what is before a byte, and the byte.
func (r *docReader) until(end byte) string {
	i := bytes.IndexByte(r.data[r.at:], end)
	if i < 0 {
		panic(errDecode)
	}
	text := string(r.take(i))
	r.at++
	return text
}

func (r *docReader) expect(text string) {
	if string(r.take(len(text))) != text {
		panic(errDecode)
	}
}

// decoded runs a decoder, which panics with errDecode when the bytes are not for it.
func decoded(decode func() any) (value any, ok bool) {
	defer func() {
		if r := recover(); r == errDecode {
			value, ok = nil, false
		} else if r != nil {
			panic(r)
		}
	}()
	return decode(), true
}

const docDepth = 200

func checkDepth(depth int) {
	if depth > docDepth {
		panic(errDecode)
	}
}

func decodeMsgpackValue(data []byte) (any, bool) {
	return decoded(func() any {
		r := &docReader{data: data}
		value := r.msgpack(0)
		if r.at != len(data) {
			panic(errDecode)
		}
		return value
	})
}

func (r *docReader) msgpack(depth int) any {
	checkDepth(depth)
	list := func(count int) any {
		items := []any{}
		for range count {
			items = append(items, r.msgpack(depth+1))
		}
		return items
	}
	fields := func(count int) any {
		m := newDocMap()
		for range count {
			name := r.msgpack(depth + 1)
			switch name.(type) {
			case string, json.Number:
			default:
				panic(errDecode)
			}
			m.set(fmt.Sprint(name), r.msgpack(depth+1))
		}
		return m
	}
	signed := func(size int) any {
		shift := 64 - 8*size
		return docInteger(int64(r.big(size)<<shift) >> shift)
	}
	switch code := r.byte(); {
	case code < 0x80:
		return docInteger(int64(code))
	case code >= 0xe0:
		return docInteger(int64(int8(code)))
	case code < 0x90:
		return fields(int(code & 0x0f))
	case code < 0xa0:
		return list(int(code & 0x0f))
	case code < 0xc0:
		return string(r.take(int(code & 0x1f)))
	case code == 0xc0:
		return nil
	case code == 0xc2, code == 0xc3:
		return code == 0xc3
	case code >= 0xc4 && code <= 0xc6:
		return docBytes(r.take(int(r.big(1 << (code - 0xc4)))))
	case code >= 0xc7 && code <= 0xc9:
		return r.msgpackExtension(int(r.big(1 << (code - 0xc7))))
	case code == 0xca:
		return docFloat(float64(math.Float32frombits(uint32(r.big(4)))))
	case code == 0xcb:
		return docFloat(math.Float64frombits(r.big(8)))
	case code >= 0xcc && code <= 0xcf:
		n := r.big(1 << (code - 0xcc))
		if n > safeInteger {
			return strconv.FormatUint(n, 10)
		}
		return docInteger(int64(n))
	case code >= 0xd0 && code <= 0xd3:
		return signed(1 << (code - 0xd0))
	case code >= 0xd4 && code <= 0xd8:
		return r.msgpackExtension(1 << (code - 0xd4))
	case code >= 0xd9 && code <= 0xdb:
		return string(r.take(int(r.big(1 << (code - 0xd9)))))
	case code == 0xdc, code == 0xdd:
		return list(int(r.big(2 << (code - 0xdc))))
	case code == 0xde, code == 0xdf:
		return fields(int(r.big(2 << (code - 0xde))))
	}
	panic(errDecode)
}

func (r *docReader) msgpackExtension(size int) any {
	kind := int8(r.byte())
	return newDocMap("type", docInteger(int64(kind)), "data", docBytes(r.take(size)))
}

var phpNumber = regexp.MustCompile(`^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$`)

func decodePHPValue(data []byte) (any, bool) {
	if len(data) < 2 || !strings.ContainsRune("aObidsN", rune(data[0])) || data[1] != ':' && data[1] != ';' {
		return nil, false
	}
	return decoded(func() any {
		r := &docReader{data: data}
		value := r.php(0)
		if r.at != len(data) {
			panic(errDecode)
		}
		return value
	})
}

func (r *docReader) phpInteger(end byte) int64 {
	n, err := strconv.ParseInt(r.until(end), 10, 64)
	if err != nil {
		panic(errDecode)
	}
	return n
}

// phpText reads a length in bytes and as many bytes in quotes.
func (r *docReader) phpText() string {
	size := r.phpInteger(':')
	r.expect(`"`)
	text := strings.ToValidUTF8(string(r.take(int(min(max(size, -1), math.MaxInt32)))), "�")
	r.expect(`"`)
	return text
}

func (r *docReader) php(depth int) any {
	checkDepth(depth)
	switch kind := r.byte(); kind {
	case 'N':
		r.expect(";")
		return nil
	case 'b':
		r.expect(":")
		return r.phpInteger(';') == 1
	case 'i':
		r.expect(":")
		n, ok := new(big.Int).SetString(r.until(';'), 10)
		if !ok {
			panic(errDecode)
		}
		float, _ := n.Float64()
		return docFloat(float)
	case 'd':
		r.expect(":")
		text := r.until(';')
		if text == "INF" || text == "-INF" || text == "NAN" {
			return nil
		}
		n, err := strconv.ParseFloat(text, 64)
		if err != nil || !phpNumber.MatchString(text) {
			panic(errDecode)
		}
		return docFloat(n)
	case 's':
		r.expect(":")
		text := r.phpText()
		r.expect(";")
		return text
	case 'a':
		r.expect(":")
		count := r.phpInteger(':')
		r.expect("{")
		fields, items := newDocMap(), []any{}
		for i := range count {
			name := r.php(depth + 1)
			value := r.php(depth + 1)
			if items != nil && name == json.Number(strconv.FormatInt(i, 10)) {
				items = append(items, value)
			} else {
				items = nil
			}
			fields.set(fmt.Sprint(name), value)
		}
		r.expect("}")
		if items != nil {
			return items
		}
		return fields
	case 'O':
		r.expect(":")
		object := newDocMap("$class", r.phpText())
		r.expect(":")
		count := r.phpInteger(':')
		r.expect("{")
		for range count {
			name, ok := r.php(depth + 1).(string)
			if !ok {
				panic(errDecode)
			}
			object.set(name, r.php(depth+1))
		}
		r.expect("}")
		return object
	}
	panic(errDecode)
}

// decodeProtobufValue reads the wire format without its schema, so that fields go by their
// numbers. Many other bytes read as that too, so it is only for a user who asks.
func decodeProtobufValue(data []byte) (any, bool) {
	if len(data) == 0 {
		return nil, false
	}
	return decoded(func() any { return protobufMessage(data, 0) })
}

func (r *docReader) varint() uint64 {
	n, size := binary.Uvarint(r.data[r.at:])
	if size <= 0 {
		panic(errDecode)
	}
	r.at += size
	return n
}

func protobufMessage(data []byte, depth int) *docMap {
	checkDepth(depth)
	r, fields, many := &docReader{data: data}, newDocMap(), map[string]bool{}
	for r.at < len(data) {
		tag := r.varint()
		if tag > math.MaxUint32 || tag>>3 == 0 {
			panic(errDecode)
		}
		var value any
		switch tag & 7 {
		case 0:
			if n := r.varint(); n > safeInteger {
				value = strconv.FormatUint(n, 10)
			} else {
				value = docInteger(int64(n))
			}
		case 1:
			value = hex.EncodeToString(r.take(8))
		case 2:
			size := r.varint()
			value = protobufPart(r.take(int(min(size, math.MaxInt32))), depth)
		case 5:
			value = hex.EncodeToString(r.take(4))
		default:
			panic(errDecode)
		}
		name := strconv.FormatUint(tag>>3, 10)
		before, known := fields.values[name]
		switch {
		case !known:
			fields.set(name, value)
		case many[name]:
			fields.set(name, append(before.([]any), value))
		default:
			fields.set(name, []any{before, value})
			many[name] = true
		}
	}
	return fields
}

func protobufPart(data []byte, depth int) any {
	if len(data) > 0 {
		if message, ok := decoded(func() any { return protobufMessage(data, depth+1) }); ok {
			return message
		}
	}
	control := func(r rune) bool { return r < ' ' && r != '\t' && r != '\n' && r != '\r' }
	if text := string(data); utf8.ValidString(text) && !strings.ContainsFunc(text, control) {
		return text
	}
	return newDocMap("$bytes", hex.EncodeToString(data))
}

// The objects that are met while a pickle is read. A list and a map are kept by reference,
// as they are filled after they were remembered.
type (
	pickleList     struct{ items []any }
	pickleGlobal   string
	pickleInstance struct {
		class string
		args  any
		state any
	}
	pickleBytes []byte
)

var pickleEscapes = regexp.MustCompile(`\\u[0-9a-fA-F]{4}`)

func isPickle(data []byte) bool {
	return len(data) >= 3 && data[0] == 0x80 && data[1] <= 5 && data[len(data)-1] == '.'
}

func decodePickleValue(data []byte) (any, bool) {
	return decoded(func() any {
		p := &unpickler{docReader: docReader{data: data}, memo: map[uint64]any{}}
		return pickled(p.load(), map[*docMap]bool{}, 0)
	})
}

type unpickler struct {
	docReader
	stack []any
	marks [][]any
	memo  map[uint64]any
}

func (p *unpickler) push(value any) { p.stack = append(p.stack, value) }

func (p *unpickler) top() any {
	if len(p.stack) == 0 {
		panic(errDecode)
	}
	return p.stack[len(p.stack)-1]
}

func (p *unpickler) pop() any {
	value := p.top()
	p.stack = p.stack[:len(p.stack)-1]
	return value
}

// marked takes what is on the stack since the last mark.
func (p *unpickler) marked() []any {
	if len(p.marks) == 0 {
		panic(errDecode)
	}
	items := p.stack
	p.stack = p.marks[len(p.marks)-1]
	p.marks = p.marks[:len(p.marks)-1]
	return items
}

func (p *unpickler) recall(id uint64) {
	value, known := p.memo[id]
	if !known {
		panic(errDecode)
	}
	p.push(value)
}

func (p *unpickler) text(size int) {
	data := p.take(size)
	if !utf8.Valid(data) {
		panic(errDecode)
	}
	p.push(string(data))
}

func (p *unpickler) long(size int) {
	data := p.take(size)
	n := new(big.Int)
	for i := len(data) - 1; i >= 0; i-- {
		n.Or(n.Lsh(n, 8), big.NewInt(int64(data[i])))
	}
	if size > 0 && data[size-1]&0x80 != 0 {
		n.Sub(n, new(big.Int).Lsh(big.NewInt(1), uint(8*size)))
	}
	p.push(docBig(n))
}

func docBig(n *big.Int) any {
	if n.IsInt64() {
		return docInteger(n.Int64())
	}
	return n.String()
}

func (p *unpickler) add(items ...any) {
	list, ok := p.top().(*pickleList)
	if !ok {
		panic(errDecode)
	}
	list.items = append(list.items, items...)
}

func (p *unpickler) setItems(items ...any) {
	fields, ok := p.top().(*docMap)
	if !ok {
		panic(errDecode)
	}
	for i := 0; i+1 < len(items); i += 2 {
		fields.set(pickleName(items[i]), items[i+1])
	}
}

// line reads a line, whose bytes are letters of Latin-1.
func (p *unpickler) line() string { return latin1([]byte(p.until('\n'))) }

func latin1(data []byte) string {
	var out strings.Builder
	for _, b := range data {
		out.WriteRune(rune(b))
	}
	return out.String()
}

func latin1Bytes(text string) pickleBytes {
	var data pickleBytes
	for _, r := range text {
		data = append(data, byte(r))
	}
	return data
}

func (p *unpickler) load() any {
	for ops := 0; p.at < len(p.data); ops++ {
		if ops > 1_000_000 {
			panic(errDecode)
		}
		op := p.byte()
		if op == '.' {
			break
		}
		p.run(op)
	}
	return p.top()
}

func (p *unpickler) run(op byte) {
	switch op {
	case 0x80:
		if p.byte() > 5 {
			panic(errDecode)
		}
	case 0x95: // FRAME
		p.take(8)
	case 'N':
		p.push(nil)
	case 0x88, 0x89:
		p.push(op == 0x88)
	case 'I':
		switch text := p.line(); text {
		case "01", "00":
			p.push(text == "01")
		default:
			p.number(text)
		}
	case 'J':
		p.push(docInteger(int64(int32(p.little(4)))))
	case 'K':
		p.push(docInteger(int64(p.byte())))
	case 'M':
		p.push(docInteger(int64(p.little(2))))
	case 'L':
		n, ok := new(big.Int).SetString(firstText(strings.TrimSuffix(p.line(), "L"), "0"), 10)
		if !ok {
			panic(errDecode)
		}
		p.push(docBig(n))
	case 0x8a:
		p.long(int(p.byte()))
	case 0x8b:
		p.long(int(int32(p.little(4))))
	case 'F':
		p.number(p.line())
	case 'G':
		p.push(docFloat(math.Float64frombits(p.big(8))))
	case 'X':
		p.text(p.length(4))
	case 0x8c:
		p.text(int(p.byte()))
	case 0x8d:
		p.text(p.length(8))
	case 'V':
		p.push(pickleEscapes.ReplaceAllStringFunc(p.line(), func(escape string) string {
			n, _ := strconv.ParseUint(escape[2:], 16, 16)
			return string(rune(n))
		}))
	case 'S':
		text := strings.TrimSpace(p.line())
		if n := len(text); n > 1 && text[0] == text[n-1] && (text[0] == '\'' || text[0] == '"') {
			text = text[1 : n-1]
		}
		p.push(text)
	case 'T':
		p.push(latin1(p.take(p.length(4))))
	case 'U':
		p.push(latin1(p.take(int(p.byte()))))
	case 'B':
		p.push(pickleBytes(p.take(p.length(4))))
	case 'C':
		p.push(pickleBytes(p.take(int(p.byte()))))
	case 0x8e, 0x96:
		p.push(pickleBytes(p.take(p.length(8))))
	case ']', ')', 0x8f:
		p.push(&pickleList{})
	case '}':
		p.push(newDocMap())
	case '(':
		p.marks, p.stack = append(p.marks, p.stack), nil
	case '0':
		p.pop()
	case '1':
		p.marked()
	case '2':
		p.push(p.top())
	case 'a':
		p.add(p.pop())
	case 'e', 0x90:
		p.add(p.marked()...)
	case 's':
		value := p.pop()
		name := p.pop()
		p.setItems(name, value)
	case 'u':
		p.setItems(p.marked()...)
	case 'l', 't', 0x91:
		p.push(&pickleList{p.marked()})
	case 'd':
		items := p.marked()
		p.push(newDocMap())
		p.setItems(items...)
	case 0x85, 0x86, 0x87: // tuples of one, two and three
		items := make([]any, op-0x84)
		for i := len(items) - 1; i >= 0; i-- {
			items[i] = p.pop()
		}
		p.push(&pickleList{items})
	case 'c':
		module := p.line()
		p.push(pickleGlobal(module + "." + p.line()))
	case 0x93:
		name := p.pop()
		p.push(pickleGlobal(fmt.Sprint(p.pop()) + "." + fmt.Sprint(name)))
	case 'R':
		args := pickleArgs(p.pop())
		p.push(pickleReduce(p.pop(), args))
	case 0x81, 0x92:
		var state any
		if op == 0x92 {
			state = p.pop()
		}
		args := pickleArgs(p.pop())
		p.push(&pickleInstance{pickleClass(p.pop()), &pickleList{args}, state})
	case 'b':
		state := p.pop()
		p.push(pickleBuild(p.pop(), state))
	case 'i':
		module := p.line()
		class := module + "." + p.line()
		p.push(&pickleInstance{class: class, args: &pickleList{p.marked()}})
	case 'o':
		items := p.marked()
		if len(items) == 0 {
			panic(errDecode)
		}
		p.push(&pickleInstance{class: pickleClass(items[0]), args: &pickleList{items[1:]}})
	case 0x94:
		p.memo[uint64(len(p.memo))] = p.top()
	case 'q':
		p.memo[uint64(p.byte())] = p.top()
	case 'r':
		p.memo[p.little(4)] = p.top()
	case 'h':
		p.recall(uint64(p.byte()))
	case 'j':
		p.recall(p.little(4))
	case 'p', 'g':
		id, err := strconv.ParseUint(p.line(), 10, 32)
		if err != nil {
			panic(errDecode)
		}
		if op == 'g' {
			p.recall(id)
		} else {
			p.memo[id] = p.top()
		}
	default:
		panic(errDecode)
	}
}

func (p *unpickler) number(text string) {
	n, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	if err != nil {
		panic(errDecode)
	}
	p.push(docFloat(n))
}

func pickleArgs(value any) []any {
	if list, ok := value.(*pickleList); ok {
		return list.items
	}
	return []any{value}
}

func pickleClass(value any) string {
	if global, ok := value.(pickleGlobal); ok {
		return string(global)
	}
	return fmt.Sprint(value)
}

func pickleName(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case json.Number, bool:
		return fmt.Sprint(v)
	}
	var out bytes.Buffer
	_ = json.Compact(&out, []byte(docJSON(pickled(value, map[*docMap]bool{}, 0)))) // docJSON writes JSON
	return out.String()
}

// pickleReduce is what a call in the pickle makes. Only the types that every program uses
// are known; others are shown with their arguments.
func pickleReduce(callable any, args []any) any {
	class := pickleClass(callable)
	number := func(i int) int {
		if i >= len(args) {
			return 0
		}
		n, _ := strconv.Atoi(fmt.Sprint(args[i]))
		return n
	}
	clock := func(from int) string {
		text := fmt.Sprintf("%02d:%02d:%02d", number(from), number(from+1), number(from+2))
		if micro := number(from + 3); micro != 0 {
			text += fmt.Sprintf(".%06d", micro)
		}
		return text
	}
	raw := func() (pickleBytes, bool) {
		if len(args) == 0 {
			return nil, false
		}
		switch v := args[0].(type) {
		case pickleBytes:
			return v, true
		case string:
			return latin1Bytes(v), true
		}
		return nil, false
	}
	switch class {
	case "datetime.datetime", "datetime.date", "datetime.time":
		if data, ok := raw(); ok {
			args = nil
			switch {
			case class == "datetime.datetime" && len(data) == 10:
				args = append(args, docInteger(int64(data[0])<<8|int64(data[1])))
				for _, b := range data[2:7] {
					args = append(args, docInteger(int64(b)))
				}
				args = append(args, docInteger(int64(data[7])<<16|int64(data[8])<<8|int64(data[9])))
			case class == "datetime.date" && len(data) == 4:
				args = append(args, docInteger(int64(data[0])<<8|int64(data[1])), docInteger(int64(data[2])), docInteger(int64(data[3])))
			case class == "datetime.time" && len(data) == 6:
				for _, b := range data[:3] {
					args = append(args, docInteger(int64(b)))
				}
				args = append(args, docInteger(int64(data[3])<<16|int64(data[4])<<8|int64(data[5])))
			default:
				panic(errDecode)
			}
		}
		day := fmt.Sprintf("%04d-%02d-%02d", number(0), number(1), number(2))
		switch class {
		case "datetime.date":
			return day
		case "datetime.time":
			return clock(0)
		}
		return day + "T" + clock(3)
	case "_codecs.encode":
		if text, ok := args[0].(string); ok && len(args) > 1 && args[1] == "latin1" {
			return latin1Bytes(text)
		}
	case "builtins.bytes", "__builtin__.bytes", "builtins.bytearray":
		if data, ok := raw(); ok && len(args) == 1 {
			return data
		}
		return newDocMap("$class", "bytes", "$args", &pickleList{args})
	case "uuid.UUID":
		return &pickleInstance{class: class, args: &pickleList{args}}
	}
	return newDocMap("$class", class, "$args", &pickleList{args})
}

func pickleBuild(object, state any) any {
	switch o := object.(type) {
	case *pickleInstance:
		o.state = state
		if o.class == "uuid.UUID" {
			return pickleUUID(state)
		}
		return newDocMap("$class", o.class, "$args", o.args, "$state", state)
	case *docMap:
		if fields, ok := state.(*docMap); ok {
			merged := newDocMap()
			for _, m := range []*docMap{o, fields} {
				for _, name := range m.names {
					merged.set(name, m.values[name])
				}
			}
			return merged
		}
	}
	return object
}

func pickleUUID(state any) any {
	if fields, ok := state.(*docMap); ok {
		digits := ""
		if n, ok := new(big.Int).SetString(fmt.Sprint(fields.values["int"]), 10); ok {
			digits = n.Text(16)
		} else if text, ok := fields.values["hex"].(string); ok {
			digits = strings.ReplaceAll(text, "-", "")
		}
		if digits != "" {
			digits = strings.Repeat("0", max(32-len(digits), 0)) + digits
			digits = digits[len(digits)-32:]
			return digits[:8] + "-" + digits[8:12] + "-" + digits[12:16] + "-" + digits[16:20] + "-" + digits[20:]
		}
	}
	return newDocMap("$class", "uuid.UUID", "$state", state)
}

// pickled turns what was read into values that can be written. A map that is met again is
// only named, as it may hold itself.
func pickled(value any, seen map[*docMap]bool, depth int) any {
	checkDepth(depth)
	switch v := value.(type) {
	case pickleBytes:
		return docBytes(v)
	case pickleGlobal:
		return newDocMap("$class", string(v))
	case *pickleInstance:
		return newDocMap("$class", v.class, "$args", pickled(v.args, seen, depth+1), "$state", pickled(v.state, seen, depth+1))
	case *pickleList:
		items := make([]any, len(v.items))
		for i, item := range v.items {
			items[i] = pickled(item, seen, depth+1)
		}
		return items
	case *docMap:
		if seen[v] {
			return newDocMap("$ref", true)
		}
		seen[v] = true
		fields := newDocMap()
		for _, name := range v.names {
			fields.set(name, pickled(v.values[name], seen, depth+1))
		}
		return fields
	}
	return value
}

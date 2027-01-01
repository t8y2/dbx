package main

import (
	"encoding/hex"
	"fmt"
	"math"
	"strconv"
	"unicode/utf8"
)

// Messages that Apache Thrift wrote in its binary protocol, read as thriftBinary.ts does.
// Nothing in them names their fields, so those are numbers.

const (
	thriftDepth = 32
	thriftItems = 10_000
	thriftName  = 256
)

var thriftKinds = map[byte]string{1: "CALL", 2: "REPLY", 3: "EXCEPTION", 4: "ONEWAY"}

// decodeThrift reads a call, in a frame or not, or else a single structure.
func decodeThrift(data []byte) (any, bool) {
	if len(data) < 4 {
		return nil, false
	}
	if value, ok := thriftWhole(data, (*docReader).thriftCall); ok {
		return value, true
	}
	frame := docReader{data: data}
	if size := frame.big(4); size > 0 && size == uint64(len(data)-4) {
		for _, read := range []func(*docReader) any{(*docReader).thriftCall, (*docReader).thriftRecord} {
			if value, ok := thriftWhole(data[4:], read); ok {
				return value, true
			}
		}
	}
	return thriftWhole(data, (*docReader).thriftRecord)
}

// thriftWhole runs a reader that has to use all of the bytes.
func thriftWhole(data []byte, read func(*docReader) any) (any, bool) {
	return decoded(func() any {
		r := &docReader{data: data}
		value := read(r)
		if r.at != len(data) {
			panic(errDecode)
		}
		return value
	})
}

func (r *docReader) thriftCall() any {
	var kind byte
	strict := r.data[0]&0x80 != 0
	if strict {
		word := r.big(4)
		if word>>8 != 0x800100 {
			panic(errDecode)
		}
		kind = byte(word)
	}
	size := int32(r.big(4))
	if size <= 0 || size > thriftName {
		panic(errDecode)
	}
	name := r.take(int(size))
	for _, c := range name {
		if c <= ' ' || c >= 0x7f {
			panic(errDecode)
		}
	}
	if !strict {
		kind = r.byte()
	}
	if thriftKinds[kind] == "" {
		panic(errDecode)
	}
	sequence := docInteger(int64(int32(r.big(4))))
	return newDocMap("method", string(name), "type", thriftKinds[kind], "seqId", sequence, "fields", r.thriftStruct(0))
}

func (r *docReader) thriftRecord() any {
	fields := r.thriftStruct(0)
	if len(fields.names) == 0 {
		panic(errDecode)
	}
	return fields
}

func (r *docReader) thriftStruct(depth int) *docMap {
	fields := newDocMap()
	for kind := r.byte(); kind != 0; kind = r.byte() {
		id := int16(r.big(2))
		name := strconv.Itoa(int(id))
		if _, twice := fields.values[name]; twice || id < 0 || depth > thriftDepth {
			panic(errDecode)
		}
		fields.set(name, r.thriftValue(kind, depth))
	}
	return fields
}

func (r *docReader) thriftCount() int {
	n := int32(r.big(4))
	if n < 0 || n > thriftItems || int(n) > len(r.data)-r.at {
		panic(errDecode)
	}
	return int(n)
}

func (r *docReader) thriftValue(kind byte, depth int) any {
	if depth > thriftDepth {
		panic(errDecode)
	}
	switch kind {
	case 1:
		return nil
	case 2:
		if on := r.byte(); on < 2 {
			return on == 1
		}
	case 3:
		return docInteger(int64(int8(r.byte())))
	case 4:
		return docFloat(math.Float64frombits(r.big(8)))
	case 6:
		return docInteger(int64(int16(r.big(2))))
	case 8:
		return docInteger(int64(int32(r.big(4))))
	case 10:
		return docInteger(int64(r.big(8)))
	case 11:
		return thriftText(r.take(int(int32(r.big(4)))), depth)
	case 12:
		return r.thriftStruct(depth + 1)
	case 13:
		keys, values := r.byte(), r.byte()
		fields, pairs, named := newDocMap(), []any{}, true
		for range r.thriftCount() {
			key := r.thriftValue(keys, depth+1)
			value := r.thriftValue(values, depth+1)
			pairs = append(pairs, []any{key, value})
			switch key.(type) {
			case nil, []any, *docMap:
				named = false
			default:
				fields.set(fmt.Sprint(key), value)
			}
		}
		if named {
			return fields
		}
		return pairs
	case 14, 15:
		of, items := r.byte(), []any{}
		for range r.thriftCount() {
			items = append(items, r.thriftValue(of, depth+1))
		}
		return items
	case 16:
		id := hex.EncodeToString(r.take(16))
		return id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
	}
	panic(errDecode)
}

// thriftText is text, or what else is kept as text: another structure, or bytes.
func thriftText(data []byte, depth int) any {
	if mqPlain(data) {
		return string(data)
	}
	if depth < thriftDepth {
		if value, ok := thriftWhole(data, func(r *docReader) any {
			fields := r.thriftStruct(depth + 1)
			if len(fields.names) == 0 {
				panic(errDecode)
			}
			return fields
		}); ok {
			return value
		}
	}
	return newDocMap("$bytes", hex.EncodeToString(data))
}

// mqPlain reports whether bytes are text without control characters.
func mqPlain(data []byte) bool {
	for _, c := range data {
		if c < ' ' && c != '\t' && c != '\n' && c != '\r' || c == 0x7f {
			return false
		}
	}
	return utf8.Valid(data)
}

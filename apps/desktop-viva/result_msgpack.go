package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"slices"
)

// These read and write the part of MessagePack that the web client's files of results
// use: https://github.com/msgpack/msgpack/blob/master/spec.md.

// packed is a map whose entries are written in their order.
type packed []packedField

type packedField struct {
	name  string
	value any
}

// pack writes nil, bool, int, float64, string, []byte, []any and packed.
func pack(to []byte, value any) []byte {
	sized := func(length int, small, limit byte, wide ...byte) []byte {
		switch {
		case small != 0 && length < int(limit):
			return append(to, small|byte(length))
		case len(wide) == 3 && length <= math.MaxUint8:
			return append(to, wide[0], byte(length))
		case length <= math.MaxUint16:
			return binary.BigEndian.AppendUint16(append(to, wide[len(wide)-2]), uint16(length))
		}
		return binary.BigEndian.AppendUint32(append(to, wide[len(wide)-1]), uint32(length))
	}
	switch v := value.(type) {
	case nil:
		return append(to, 0xc0)
	case bool:
		if v {
			return append(to, 0xc3)
		}
		return append(to, 0xc2)
	case int:
		if v >= 0 && v < 128 {
			return append(to, byte(v))
		}
		return binary.BigEndian.AppendUint64(append(to, 0xd3), uint64(v))
	case float64:
		return binary.BigEndian.AppendUint64(append(to, 0xcb), math.Float64bits(v))
	case string:
		return append(sized(len(v), 0xa0, 32, 0xd9, 0xda, 0xdb), v...)
	case []byte:
		return append(sized(len(v), 0, 0, 0xc4, 0xc5, 0xc6), v...)
	case []any:
		to = sized(len(v), 0x90, 16, 0xdc, 0xdd)
		for _, item := range v {
			to = pack(to, item)
		}
		return to
	case packed:
		to = sized(len(v), 0x80, 16, 0xde, 0xdf)
		for _, field := range v {
			to = pack(pack(to, field.name), field.value)
		}
		return to
	}
	panic(fmt.Sprintf("pack: %T", value))
}

var errPacked = errors.New("not valid MessagePack")

// unpack reads one value: a map as map[string]any, an array as []any, a whole number as
// int and another as float64.
func unpack(data []byte) (value any, err error) {
	defer func() {
		if r := recover(); r == errPacked {
			err = errPacked
		} else if r != nil {
			panic(r)
		}
	}()
	u := unpacker{data: data}
	return u.value(0), nil
}

type unpacker struct{ data []byte }

func (u *unpacker) take(count int) []byte {
	if count < 0 || count > len(u.data) {
		panic(errPacked)
	}
	taken := u.data[:count]
	u.data = u.data[count:]
	return taken
}

func (u *unpacker) number(bytes int) uint64 {
	var n uint64
	for _, b := range u.take(bytes) {
		n = n<<8 | uint64(b)
	}
	return n
}

func (u *unpacker) value(depth int) any {
	if depth > 64 {
		panic(errPacked)
	}
	switch code := u.take(1)[0]; {
	case code < 0x80:
		return int(code)
	case code >= 0xe0:
		return int(int8(code))
	case code < 0x90:
		return u.fields(int(code&0x0f), depth)
	case code < 0xa0:
		return u.items(int(code&0x0f), depth)
	case code < 0xc0:
		return string(u.take(int(code & 0x1f)))
	case code == 0xc0:
		return nil
	case code == 0xc2, code == 0xc3:
		return code == 0xc3
	case code >= 0xc4 && code <= 0xc6:
		return slices.Clone(u.take(int(u.number(1 << (code - 0xc4)))))
	case code == 0xca:
		return float64(math.Float32frombits(uint32(u.number(4))))
	case code == 0xcb:
		return math.Float64frombits(u.number(8))
	case code >= 0xcc && code <= 0xcf:
		n := u.number(1 << (code - 0xcc))
		if n > math.MaxInt64 {
			return float64(n)
		}
		return int(n)
	case code >= 0xd0 && code <= 0xd3:
		size := 1 << (code - 0xd0)
		shift := 64 - 8*size
		return int(int64(u.number(size)<<shift) >> shift)
	case code >= 0xd9 && code <= 0xdb:
		return string(u.take(int(u.number(1 << (code - 0xd9)))))
	case code == 0xdc, code == 0xdd:
		return u.items(int(u.number(2<<(code-0xdc))), depth)
	case code == 0xde, code == 0xdf:
		return u.fields(int(u.number(2<<(code-0xde))), depth)
	}
	panic(errPacked) // an extension, which these files do not have
}

func (u *unpacker) items(count, depth int) []any {
	if count > len(u.data) { // each takes a byte at least
		panic(errPacked)
	}
	items := make([]any, count)
	for i := range items {
		items[i] = u.value(depth + 1)
	}
	return items
}

func (u *unpacker) fields(count, depth int) map[string]any {
	if count > len(u.data) {
		panic(errPacked)
	}
	fields := make(map[string]any, count)
	for range count {
		name, ok := u.value(depth + 1).(string)
		if !ok {
			panic(errPacked)
		}
		fields[name] = u.value(depth + 1)
	}
	return fields
}

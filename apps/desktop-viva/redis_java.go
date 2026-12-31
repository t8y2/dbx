package main

import (
	"encoding/hex"
	"fmt"
	"math"
	"strconv"
	"unicode/utf16"
)

// javaClass is the description of a class in a stream of Java's ObjectOutputStream.
type javaClass struct {
	name   string
	serial string // serialVersionUID in hexadecimal
	flags  byte
	fields []javaField
	super  *javaClass
}

type javaField struct {
	kind byte
	name string
}

type (
	javaObject struct {
		class  *javaClass
		fields *docMap
		parts  []javaPart // the fields by the class they are of, the one at the top first
	}
	javaPart struct {
		class  string
		fields *docMap
	}
	javaArray struct {
		class *javaClass
		items []any
	}
	javaEnum struct {
		class *javaClass
		name  string
	}
	javaMap   struct{ keys, values []any }
	javaSet   struct{ items []any }
	javaBlock []byte
	javaEnd   struct{}
)

func isJava(data []byte) bool {
	return len(data) >= 4 && data[0] == 0xac && data[1] == 0xed && data[2] == 0 && data[3] == 5
}

func decodeJavaValue(data []byte) (any, bool) {
	if !isJava(data) {
		return nil, false
	}
	return decoded(func() any {
		r := &javaReader{docReader: docReader{data: data, at: 4}}
		var contents []any
		for r.at < len(data) {
			contents = append(contents, r.content(0))
		}
		names := javaNames{ids: map[any]string{}}
		switch len(contents) {
		case 0:
			panic(errDecode)
		case 1:
			return names.plain(contents[0], 0)
		}
		return names.plain(&javaArray{items: contents}, 0)
	})
}

type javaReader struct {
	docReader
	handles []any
}

func (r *javaReader) keep(value any) any {
	r.handles = append(r.handles, value)
	return value
}

func (r *javaReader) content(depth int) any {
	checkDepth(depth)
	switch tag := r.byte(); tag {
	case 0x70:
		return nil
	case 0x71:
		i := int(r.big(4)) - 0x7e0000
		if i < 0 || i >= len(r.handles) {
			panic(errDecode)
		}
		return r.handles[i]
	case 0x72:
		return r.class(depth)
	case 0x73:
		return r.object(depth)
	case 0x74:
		return r.keep(r.utf(int(r.big(2))))
	case 0x75:
		return r.array(depth)
	case 0x76:
		return r.keep(r.classOf(depth))
	case 0x77:
		return javaBlock(r.take(int(r.byte())))
	case 0x78:
		return javaEnd{}
	case 0x7a:
		return javaBlock(r.take(int(r.big(4))))
	case 0x7c:
		return r.keep(r.utf(int(min(r.big(8), math.MaxInt32))))
	case 0x7e:
		class := r.classOf(depth)
		at := len(r.handles)
		r.keep(nil)
		value := &javaEnum{class, fmt.Sprint(r.content(depth + 1))}
		r.handles[at] = value
		return value
	}
	panic(errDecode)
}

// classOf reads a class where there has to be one.
func (r *javaReader) classOf(depth int) *javaClass {
	class, ok := r.content(depth + 1).(*javaClass)
	if !ok || class == nil {
		panic(errDecode)
	}
	return class
}

func (r *javaReader) class(depth int) *javaClass {
	class := &javaClass{name: r.utf(int(r.big(2)))}
	class.serial = hex.EncodeToString(r.take(8))
	r.keep(class)
	class.flags = r.byte()
	for range r.big(2) {
		field := javaField{kind: r.byte(), name: r.utf(int(r.big(2)))}
		if field.kind == '[' || field.kind == 'L' {
			r.content(depth + 1) // the name of its class
		}
		class.fields = append(class.fields, field)
	}
	r.annotations(depth)
	switch super := r.content(depth + 1).(type) {
	case nil:
	case *javaClass:
		class.super = super
	default:
		panic(errDecode)
	}
	return class
}

func (r *javaReader) annotations(depth int) []any {
	items := []any{}
	for {
		item := r.content(depth + 1)
		if item == (any)(javaEnd{}) {
			return items
		}
		items = append(items, item)
	}
}

func (r *javaReader) object(depth int) any {
	object := &javaObject{class: r.classOf(depth), fields: newDocMap()}
	r.keep(object)
	var read func(class *javaClass, depth int)
	read = func(class *javaClass, depth int) {
		checkDepth(depth)
		if class.super != nil {
			read(class.super, depth+1)
		}
		fields := r.fields(class, depth)
		object.parts = append(object.parts, javaPart{class.name, fields})
		for _, name := range fields.names {
			object.fields.set(name, fields.values[name])
		}
	}
	read(object.class, depth)
	return object
}

func (r *javaReader) fields(class *javaClass, depth int) *docMap {
	fields := newDocMap()
	if kind := class.flags & 0x0f; kind == 2 || kind == 3 {
		for _, field := range class.fields {
			fields.set(field.name, r.value(field.kind, depth))
		}
		if kind == 2 {
			return fields
		}
	} else if kind != 0x0c {
		panic(errDecode)
	}
	annotations := r.annotations(depth)
	fields.set("@", &javaArray{items: annotations})
	if class.flags&0x0f == 3 {
		javaCollection(class, fields, annotations)
	}
	return fields
}

// javaCollection adds what the collections of Java write by themselves.
func javaCollection(class *javaClass, fields *docMap, written []any) {
	size := func(at int) int {
		header, ok := written[0].(javaBlock)
		if !ok || len(header) < at+4 {
			return -1
		}
		return int(int32((&docReader{data: header[at:]}).big(4)))
	}
	if len(written) == 0 {
		return
	}
	switch class.name + "@" + class.serial {
	case "java.util.ArrayList@7881d21d99c7619d", "java.util.ArrayDeque@207cda2e240da08b":
		fields.set("list", &javaArray{items: written[1:]})
	case "java.util.HashSet@ba44859596b8b734":
		if size(8) == len(written)-1 {
			fields.set("set", &javaSet{written[1:]})
		}
	case "java.util.Hashtable@13bb0f25214ae4b8", "java.util.HashMap@0507dac1c31660d1", "java.util.HashMap@0507b0c1331660d1", "java.util.EnumMap@065d7df7be907ca1":
		at := 4
		if class.name == "java.util.EnumMap" {
			at = 0
		}
		count := size(at)
		if count < 0 || 2*count > len(written)-1 {
			return
		}
		all, named := &javaMap{}, newDocMap()
		for i := range count {
			key, value := written[2*i+1], written[2*i+2]
			all.keys, all.values = append(all.keys, key), append(all.values, value)
			switch k := key.(type) {
			case string:
				named.set(k, value)
			case *javaEnum:
				if at == 0 {
					named.set(k.name, value)
				}
			}
		}
		fields.set("map", all)
		fields.set("obj", named)
	}
}

func (r *javaReader) array(depth int) any {
	array := &javaArray{class: r.classOf(depth), items: []any{}}
	r.keep(array)
	if len(array.class.name) < 2 {
		panic(errDecode)
	}
	for range int32(r.big(4)) {
		array.items = append(array.items, r.value(array.class.name[1], depth))
	}
	return array
}

func (r *javaReader) value(kind byte, depth int) any {
	switch kind {
	case 'B':
		return docInteger(int64(int8(r.byte())))
	case 'C':
		return string(rune(r.big(2)))
	case 'D':
		return docFloat(math.Float64frombits(r.big(8)))
	case 'F':
		return docFloat(float64(math.Float32frombits(uint32(r.big(4)))))
	case 'I':
		return docInteger(int64(int32(r.big(4))))
	case 'J':
		return strconv.FormatInt(int64(r.big(8)), 10)
	case 'S':
		return docInteger(int64(int16(r.big(2))))
	case 'Z':
		return r.byte() != 0
	case 'L', '[':
		return r.content(depth + 1)
	}
	panic(errDecode)
}

// utf reads the UTF-8 of Java, which writes each half of a pair of UTF-16 by itself.
func (r *javaReader) utf(size int) string {
	data := r.take(size)
	var units []uint16
	for i := 0; i < len(data); {
		b, width := data[i], 1
		switch {
		case b&0xe0 == 0xc0:
			width = 2
		case b&0xf0 == 0xe0:
			width = 3
		case b&0x80 != 0:
			panic(errDecode)
		}
		if i+width > len(data) {
			panic(errDecode)
		}
		switch width {
		case 1:
			units = append(units, uint16(b))
		case 2:
			units = append(units, uint16(b&0x1f)<<6|uint16(data[i+1]&0x3f))
		case 3:
			units = append(units, uint16(b&0x0f)<<12|uint16(data[i+1]&0x3f)<<6|uint16(data[i+2]&0x3f))
		}
		i += width
	}
	return string(utf16.Decode(units))
}

// javaNames writes what was read as plain values. Each object has a number, by which it is
// named when it is met again.
type javaNames struct{ ids map[any]string }

func (n *javaNames) plain(value any, depth int) any {
	checkDepth(depth)
	switch v := value.(type) {
	case javaBlock:
		return newDocMap("$blockDataHex", hex.EncodeToString(v))
	case *javaEnum:
		return newDocMap("$class", v.class.name, "$enum", v.name)
	case *javaArray, *javaMap, *javaSet, *javaObject, *javaClass, *docMap:
	default:
		return value
	}
	if id := n.ids[value]; id != "" {
		return newDocMap("$ref", id)
	}
	id := fmt.Sprintf("#%d", len(n.ids)+1)
	n.ids[value] = id
	out := newDocMap("$id", id)
	all := func(items []any) []any {
		plain := make([]any, len(items))
		for i, item := range items {
			plain[i] = n.plain(item, depth+1)
		}
		return plain
	}
	add := func(to, fields *docMap) *docMap {
		for _, name := range fields.names {
			to.set(name, n.plain(fields.values[name], depth+1))
		}
		return to
	}
	switch v := value.(type) {
	case *javaArray:
		if v.class != nil {
			out.set("$class", v.class.name)
		}
		out.set("$values", all(v.items))
	case *javaSet:
		out.set("$values", all(v.items))
	case *javaMap:
		entries := []any{}
		for i := range v.keys {
			entries = append(entries, newDocMap("key", n.plain(v.keys[i], depth+1), "value", n.plain(v.values[i], depth+1)))
		}
		out.set("$entries", entries)
	case *docMap:
		add(out, v)
	case *javaClass:
		out.set("name", v.name)
		out.set("serialVersionUID", v.serial)
	case *javaObject:
		out.set("$class", v.class.name)
		add(out, v.fields)
		if len(v.parts) > 1 {
			parts := newDocMap()
			for _, part := range v.parts {
				parts.set(part.class, add(newDocMap(), part.fields))
			}
			out.set("$extends", parts)
		}
	}
	return out
}

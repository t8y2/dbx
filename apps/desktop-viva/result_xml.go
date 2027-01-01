package main

import (
	"regexp"
	"slices"
	"strings"
)

// xmlPart is an element, or something else as it is written: xmlFormat.ts.
type xmlPart struct {
	name        string // of an element
	open, close string // its tags, or all of what is no element
	text        bool   // it is text, and no markup
	counts      bool   // space beside it is a part of the value
	parts       []*xmlPart
}

const xmlStart = `A-Z_a-z:\x{C0}-\x{D6}\x{D8}-\x{F6}\x{F8}-\x{2FF}\x{370}-\x{37D}\x{37F}-\x{1FFF}\x{200C}-\x{200D}\x{2070}-\x{218F}\x{2C00}-\x{2FEF}\x{3001}-\x{D7FF}\x{F900}-\x{FDCF}\x{FDF0}-\x{FFFD}\x{10000}-\x{EFFFF}`

var (
	xmlName    = `([` + xmlStart + `][` + xmlStart + `0-9.\-\x{B7}\x{300}-\x{36F}\x{203F}-\x{2040}]*)`
	xmlOpening = regexp.MustCompile(`^<\s*` + xmlName + `[\s/>]`)
	xmlClosing = regexp.MustCompile(`^</\s*` + xmlName + `\s*>$`)
	xmlAlone   = regexp.MustCompile(`/\s*>$`)
)

// layOutXML puts each element on a line of its own. Tags, comments and the like stay as they
// are written, and so does everything in an element with text or space, which may mean something.
func layOutXML(source string) (string, error) {
	top := &xmlPart{}
	open := []*xmlPart{top}
	add := func(part *xmlPart) { in := open[len(open)-1]; in.parts = append(in.parts, part) }
	for source != "" {
		if source[0] != '<' {
			end := strings.IndexByte(source, '<')
			if end < 0 {
				end = len(source)
			}
			add(&xmlPart{open: source[:end], text: true, counts: true})
			source = source[end:]
			continue
		}
		end := -1
		raw := true
		for _, kind := range []struct{ start, end string }{{"<!--", "-->"}, {"<![CDATA[", "]]>"}, {"<?", "?>"}} {
			if strings.HasPrefix(source, kind.start) {
				if end = strings.Index(source[len(kind.start):], kind.end); end < 0 {
					return "", errTransform
				}
				end += len(kind.start) + len(kind.end)
				break
			}
		}
		if end < 0 {
			if end = xmlMarkupEnd(source); end < 0 {
				return "", errTransform
			}
			raw = strings.HasPrefix(source, "<!")
		}
		tag := source[:end]
		source = source[end:]
		if raw {
			add(&xmlPart{open: tag, counts: strings.HasPrefix(tag, "<![CDATA[")})
			continue
		}
		if strings.HasPrefix(tag, "</") {
			match, last := xmlClosing.FindStringSubmatch(tag), open[len(open)-1]
			if match == nil || last == top || last.name != match[1] {
				return "", errTransform
			}
			last.close, open = tag, open[:len(open)-1]
			continue
		}
		match := xmlOpening.FindStringSubmatch(tag)
		if match == nil {
			return "", errTransform
		}
		element := &xmlPart{name: match[1], open: tag}
		if add(element); !xmlAlone.MatchString(tag) {
			open = append(open, element)
		}
	}
	elements := 0
	var lines []string
	for _, part := range top.parts {
		switch {
		case part.blank():
			continue
		case part.text:
			return "", errTransform
		case part.name != "":
			elements++
		}
		lines = append(lines, part.layOut(0))
	}
	if len(open) > 1 || elements != 1 {
		return "", errTransform
	}
	return strings.Join(lines, "\n"), nil
}

// xmlMarkupEnd is where the tag source starts with ends, past quotes and the brackets of a
// DOCTYPE, or -1.
func xmlMarkupEnd(source string) int {
	quote, depth := byte(0), 0
	for i := 1; i < len(source); i++ {
		switch c := source[i]; {
		case quote != 0:
			if c == quote {
				quote = 0
			}
		case c == '"' || c == '\'':
			quote = c
		case c == '[':
			depth++
		case c == ']':
			depth--
		case c == '>' && depth == 0:
			return i + 1
		}
	}
	return -1
}

func (p *xmlPart) blank() bool { return p.text && strings.TrimSpace(p.open) == "" }

func (p *xmlPart) layOut(depth int) string {
	if p.close == "" {
		return p.open
	}
	if len(p.parts) == 0 || slices.ContainsFunc(p.parts, func(part *xmlPart) bool { return part.counts }) {
		return p.source()
	}
	var laid strings.Builder
	laid.WriteString(p.open)
	for _, child := range p.parts {
		laid.WriteString("\n" + strings.Repeat("  ", depth+1) + child.layOut(depth+1))
	}
	laid.WriteString("\n" + strings.Repeat("  ", depth) + p.close)
	return laid.String()
}

func (p *xmlPart) source() string {
	text := p.open
	for _, part := range p.parts {
		text += part.source()
	}
	return text + p.close
}

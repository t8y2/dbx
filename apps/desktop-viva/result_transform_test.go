package main

import (
	"strings"
	"testing"
)

func TestValuesAreTransformedForReading(t *testing.T) {
	stamp := transformOptions{kind: timestampTransform, unit: "auto", zone: "Asia/Shanghai", pattern: "YYYY-MM-DD HH:mm:ss.SSS"}
	of := func(kind transformKind) transformOptions { return transformOptions{kind: kind, from: 10, to: 16} }
	clean := of(stripTransform)
	clean.clean = true
	for _, test := range []struct {
		options      transformOptions
		source, want string
		err          error
	}{
		{stamp, " 1700000000 ", "2023-11-15 06:13:20.000", nil},
		{stamp, "-1700000000123", "1916-02-18 09:46:39.877", nil},
		{stamp, "17000", "", errTimestampUnit},
		{stamp, "1.5", "", errTimestamp},
		{transformOptions{kind: timestampTransform, unit: "seconds", zone: "UTC"}, "99999999999999", "", errTimestamp},
		{transformOptions{kind: timestampTransform, unit: "seconds", zone: "Nowhere"}, "0", "", errTransform},
		{of(jsonTransform), `{"a":1.50,"a":12345678901234567890,"b":"\u5f20"}`, "{\n  \"a\": 1.50,\n  \"a\": 12345678901234567890,\n  \"b\": \"\\u5f20\"\n}", nil},
		{of(compactTransform), "[ 1,\n \"a b\" ]", `[1,"a b"]`, nil},
		{of(jsonTransform), "{a:1}", "", errTransform},
		{of(stripTransform), "a\x00b\tc\nd\u0085\\n", `abcd\n`, nil},
		{clean, "[\x0012\n34]", "", errTransform},
		{clean, "{\"a\x01\":\x02\"b\tc\\n\"}", "{\n  \"a\": \"bc\\n\"\n}", nil},
		{clean, "[\"a\\\x01n\"]", "", errTransform},
		{of(encode64Transform), "é", "w6k=", nil},
		{of(decode64Transform), " data:text/plain;charset=utf-8;base64,w6\nk ", "é", nil},
		{of(decode64Transform), "w6k=A", "", errBase64},
		{of(decode64Transform), "_w==", "", errBase64},
		{of(encodeURLTransform), "a b+é(1)", "a%20b%2B%C3%A9(1)", nil},
		{of(decodeURLTransform), "a%20b+%C3%A9", "a b+é", nil},
		{of(decodeURLTransform), "%C3", "", errTransform},
		{of(decodeURLTransform), "5%", "", errTransform},
		{of(unicodeTransform), "a é 😀", `a \u00E9 \uD83D\uDE00`, nil},
		{of(radixTransform), "-255", "-ff", nil},
		{of(radixTransform), "123456789012345678901234567890", "18ee90ff6c373e0ee4e3f0ad2", nil},
		{transformOptions{kind: radixTransform, from: 16, to: 2}, "0x1", "", errInteger},
		{of(radixTransform), "-+1", "", errInteger},
		{of(radixTransform), "1_0", "", errInteger},
		{of(radixTransform), strings.Repeat("1", mostTransformDigits+1), "", errTransformSize},
		{of(flatLinesTransform), "  a \r\n\r\n b\rc", "a b c", nil},
		{of(flatLinesTransform), strings.Repeat("a", mostTransformed+1), "", errTransformSize},
		{of(unicodeTransform), strings.Repeat("é", mostTransformed), "", errTransformSize},
		{of(xmlTransform), `<?xml version="1.0"?><a b="x>y"><c/><d><e>t <f/></e></d></a>`, "<?xml version=\"1.0\"?>\n<a b=\"x>y\">\n  <c/>\n  <d>\n    <e>t <f/></e>\n  </d>\n</a>", nil},
		{of(xmlTransform), "<a><b/>\n</a>", "<a><b/>\n</a>", nil},
		{of(xmlTransform), "<!DOCTYPE a [<!ENTITY x \"y\">]><a><!-- > --><![CDATA[<b>]]></a>", "<!DOCTYPE a [<!ENTITY x \"y\">]>\n<a><!-- > --><![CDATA[<b>]]></a>", nil},
		{of(xmlTransform), "<a><b></a></b>", "", errTransform},
		{of(xmlTransform), "<a/><b/>", "", errTransform},
		{of(xmlTransform), "<a", "", errTransform},
	} {
		got, err := transform(test.source, test.options)
		if got.text != test.want || err != test.err {
			t.Errorf("%s of %.40q is %q, %v; want %q, %v", test.options.kind, test.source, got.text, err, test.want, test.err)
		}
	}
}

func TestBase64IsRecognizedAsAFile(t *testing.T) {
	for source, want := range map[string]string{
		"iVBORw0KGgo=":                     "png",
		"data:application/pdf;base64,AAEC": "pdf", // what the URI says, where the bytes say nothing
		"JVBERi0xLjQ":                      "pdf",
		"AAEC":                             "bin",
		"data:text/plain;base64,SGVsbG8h":  "bin",
		"UklGRgAAAABXRUJQVlA4":             "webp",
	} {
		result, err := transform(source, transformOptions{kind: file64Transform})
		if err != nil || result.file.kind.extension != want || result.file.known != (want != "bin") {
			t.Errorf("%s: %v %+v", source, err, result.file)
		}
	}
	if _, err := transform("%%%", transformOptions{kind: image64Transform}); err != errBase64Bytes {
		t.Error(err)
	}
	if name := cellFileName(" a/b  c ", 3, "png"); name != "a-b_c-row-3.png" {
		t.Error(name)
	}
}

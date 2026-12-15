import { describe, expect, it } from "vitest";
import { formatXmlSource } from "../xmlFormat";

describe("formatXmlSource", () => {
  it("formats Unicode element names and matches their closing tags", () => {
    expect(formatXmlSource("<订单><𠀀:e\u0301>2</𠀀:e\u0301></订单>")).toBe("<订单>\n  <𠀀:e\u0301>2</𠀀:e\u0301>\n</订单>");
    expect(() => formatXmlSource("<订单></数量>")).toThrow(/closing tag/i);
    expect(() => formatXmlSource("<\u0301name/>")).toThrow(/opening tag/i);
  });

  it("formats element-only XML while preserving attributes", () => {
    expect(formatXmlSource(`<root attr="a > b"><child/><child>value</child></root>`)).toBe(`<root attr="a > b">\n  <child/>\n  <child>value</child>\n</root>`);
  });

  it("preserves XML declarations, DOCTYPE subsets, comments, and CDATA", () => {
    const source = `<?xml version="1.0"?><!DOCTYPE root [<!ENTITY name "DBX">]><root><!-- note --><value><![CDATA[a < b]]></value></root>`;
    expect(formatXmlSource(source)).toBe(`<?xml version="1.0"?>\n<!DOCTYPE root [<!ENTITY name "DBX">]>\n<root>\n  <!-- note -->\n  <value><![CDATA[a < b]]></value>\n</root>`);
  });

  it("does not alter mixed content", () => {
    const source = `<p>Hello <em>there</em>, welcome.</p>`;
    expect(formatXmlSource(source)).toBe(source);
  });

  it("does not alter whitespace-only text nodes", () => {
    const source = `<p> <em/> </p>`;
    expect(formatXmlSource(source)).toBe(source);
  });

  it("rejects malformed XML", () => {
    expect(() => formatXmlSource(`<root><child></root>`)).toThrow(/closing tag/i);
    expect(() => formatXmlSource(`<root>`)).toThrow(/Unclosed/i);
  });
});

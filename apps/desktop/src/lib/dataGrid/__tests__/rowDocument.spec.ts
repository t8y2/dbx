// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { buildRowDocument } from "../rowDocument";
import { selectedRowDocument, type RowDocumentSource } from "../rowDocumentSelection";

const sample: RowDocumentSource = {
  columns: ["name", "amount", "date"],
  rows: [
    ["<b>first</b>", "9007199254740993.50", "2026-01-01"],
    [null, "0", "2026-01-02"],
  ],
};
const config = `fields:
  customer: { column: name, default: visitor, replace: [first, second] }
  paid: { column: amount, format: number }
  created: { column: date, format: date }
html: |
  <style>h2 { color: navy; }</style>
  <article><h2>{{customer}}</h2><p>{{paid}} · {{created}}</p></article>`;

it("renders one static document per selected row without interpreting cell HTML", () => {
  const html = buildRowDocument(config, sample);
  expect(html).toContain("Content-Security-Policy");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("&lt;b&gt;second&lt;/b&gt;");
  expect(html).toContain("<h2>visitor</h2>");
  expect(html).toContain("9,007,199,254,740,993");
  expect(html).toContain("2026-01-02");
  expect(html.match(/<article>/g)).toHaveLength(2);
});

it("accepts JSON, distinguishes empty text from NULL, and never expands a placeholder from a value", () => {
  const html = buildRowDocument(JSON.stringify({ fields: { name: { column: "name", default: "anonymous" } }, html: "<p>{{name}}</p>" }), { columns: ["name"], rows: [[""], [null], ["{{name}}"]] });
  expect(html).toContain("<p></p>");
  expect(html).toContain("<p>anonymous</p>");
  expect(html).toContain("<p>{{name}}</p>");
});

it("treats numeric and boolean YAML defaults and replacements as display text", () => {
  const template = `fields:
  qty: { column: qty, default: 0, replace: [1, false] }
  ok: { column: ok, default: false, replace: [true, 1] }
  code: { column: code, default: 9007199254740993, replace: [0, "<b>none</b>"] }
html: "<p>{{qty}} / {{ok}} / {{code}}</p>"`;
  const html = buildRowDocument(template, {
    columns: ["qty", "ok", "code"],
    rows: [
      [null, null, null],
      ["1", "true", "0"],
      ["", "", ""],
    ],
  });
  expect(html).toContain("<p>0 / false / 9007199254740993</p>");
  expect(html).toContain("<p>false / 1 / &lt;b&gt;none&lt;/b&gt;</p>");
  expect(html).toContain("<p> /  / </p>");
});

it.each(["default: null", "default: .inf", "default: [1]", "replace: ['', 0]", "replace: [false, {a: 1}]", "replace: [1, null]"])("rejects invalid field values %s", (field) => {
  expect(() => buildRowDocument(`fields: { n: { column: name, ${field} } }\nhtml: "<p>{{n}}</p>"`, sample)).toThrow();
});

it.each(["<script>1</script>", "<meta http-equiv='refresh'>", '<i onclick="foo">text</i>', '<span class="{{name}}">value</span>', "<style>{{name}}</style>", "<p>{{missing}}</p>"])("refuses active or ambiguous template content %#", (html) => {
  expect(() => buildRowDocument(JSON.stringify({ fields: { name: { column: "name" } }, html }), sample)).toThrow();
});

it("refuses missing, duplicate, truncated and oversized input without silently dropping rows", () => {
  expect(() => buildRowDocument(config, { ...sample, columns: ["name", "amount"] })).toThrow();
  expect(() => buildRowDocument(config, { ...sample, columns: ["name", "amount", "date", "name"] })).toThrow();
  expect(() => buildRowDocument(config, { ...sample, rows: [sample.rows[0]!, [undefined, "1", "2026-01-02"]] })).toThrow();
  expect(() => buildRowDocument(config, { ...sample, rows: [] })).toThrow();
  expect(() => buildRowDocument(config, { ...sample, rows: Array(101).fill(sample.rows[1]) })).toThrow();
  expect(() => buildRowDocument(config.replace("[first, second]", "[a, " + "b".repeat(2000) + "]"), { ...sample, rows: [["a".repeat(2000), "1", "2026-01-01"]] })).toThrow();
});

it("reads only the exposed indexes in display order and refuses missing or deleted rows", () => {
  const items = [{ value: "first" }, { value: "second" }, { value: "deleted", isDeleted: true }];
  const read: number[] = [];
  const select = (ids: number[]) =>
    selectedRowDocument(
      ids,
      [2, 0],
      ["name", "hidden", "city", "mask"],
      (id) => [45, 12, 6].indexOf(id),
      (position) => items[position],
      (item, index) => {
        read.push(index);
        return item.value + index;
      },
    );
  expect(select([12, 45])).toEqual({
    columns: ["city", "name"],
    rows: [
      ["first2", "first0"],
      ["second2", "second0"],
    ],
  });
  expect(read).toEqual([2, 0, 2, 0]);
  expect(select([45, 9])).toBeUndefined();
  expect(select([6])).toBeUndefined();
  expect(select([])).toBeUndefined();
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const shim = readFileSync(new URL("../src/terminal_compat.js", import.meta.url), "utf8");

function frame(legacy = true) {
  class Frame {
    set srcdoc(html) { this.html = html; }
    get srcdoc() { return this.html; }
  }
  const context = { HTMLIFrameElement: Frame };
  if (legacy) context.RegExp = function () { throw new SyntaxError("unsupported"); };
  runInNewContext(shim, context);
  return new Frame();
}

const sdk = "<script>window.dbxPlugin = Object.freeze({})</script>";
const prefix = '<title>Terminal</title>' + sdk + '<script type="module">';
const words = String.raw`s => s.split(/(?<!^| ) (?! |$)/)`;
const entities = String.raw`s => [...s.matchAll(/(?<!\\)(?:\\\\)*(?:&NewLine;|&#0*10;|&#[Xx]0*[Aa];)/g)].length`;

test("modern engines, non-plugin content and unrelated modules pass through", () => {
  const html = prefix + words + "</script>";
  const modern = frame(false);
  modern.srcdoc = html;
  assert.equal(modern.srcdoc, html);
  for (const input of [html.replace(sdk, ""), html.replace("Terminal", "Editor"), prefix + "void 0</script>"]) {
    const f = frame();
    f.srcdoc = input;
    assert.equal(f.srcdoc, input);
  }
});

test("legacy rewrite preserves formatter behavior and leaves the plugin SDK and CSS intact", () => {
  const f = frame();
  const tail = "</script><style>.static{position:static}</style>";
  const code = `[${words},${entities}]`;
  f.srcdoc = prefix + code + tail;
  assert.ok(f.srcdoc.includes(sdk));
  assert.ok(f.srcdoc.endsWith(tail));
  assert.doesNotMatch(f.srcdoc, /\(\?<[=!]/);
  const patched = f.srcdoc.split('<script type="module">')[1].split("</script>")[0];
  const [split, count] = runInNewContext(patched);
  const [originalSplit, originalCount] = runInNewContext(code);
  for (const text of ["", " a b c ", "a  b c", "&NewLine;&#10;", String.raw`\&#10;\\&#xA;\\\&NewLine;`]) {
    assert.deepEqual([...split(text)], [...originalSplit(text)]);
    assert.equal(count(text), originalCount(text));
  }
});

test("worker static blocks still run once at class definition", () => {
  const f = frame();
  f.srcdoc = prefix + 'class Worker {static{typeof window==="undefined"&&this.initializeFromPort(self)}static setup(){} static initializeFromPort(s){s.calls++}}' + "</script>";
  assert.ok(!f.srcdoc.includes("static{"));
  const self = { calls: 0 };
  runInNewContext(f.srcdoc.split('<script type="module">')[1].split("</script>")[0], { self });
  assert.equal(self.calls, 1);
});

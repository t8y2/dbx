import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/ui.rs", import.meta.url), "utf8");
const bridge = source.match(/const SHELL_BRIDGE_JS: &str = r#"([\s\S]*?)"#;/)[1];
const origin = "http://127.0.0.1:47100";

function load(url, subframe = false) {
  const sent = [];
  const window = { webkit: { messageHandlers: { dbxShell: { postMessage: (value) => sent.push(value) } } } };
  window.top = subframe ? {} : window;
  const document = { addEventListener() {} };
  runInNewContext(bridge, { window, document, location: new URL(url) })(origin, "view-token");
  return { shell: window.__DBX_SHELL__, sent };
}

test("only the DBX top document receives the shell API", () => {
  for (const url of ["https://example.org/", origin + "@example.org/", "http://127.0.0.1:47101/", "blob:" + origin + "/id"]) {
    assert.equal(load(url).shell, undefined);
  }
  assert.equal(load(origin, true).shell, undefined);
});

test("clipboard and close fallback use the per-view capability", () => {
  const { shell, sent } = load(origin + "/");
  const text = "select 'a' || 'b'\n中文";
  const html = "<b>a|b</b>";
  shell.setClipboard(text, html);
  shell.closeUnavailable();
  assert.deepEqual(sent, ["view-token|clip-json|" + JSON.stringify({ text, html }), "view-token|close-unavailable"]);
});

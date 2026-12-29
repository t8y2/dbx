import assert from "node:assert/strict";
import test from "node:test";
import { parseCss, scopeUtilityDefaults } from "./patch-web-assets.mjs";

test("only consumers receive utility defaults, including nested var fallbacks and responsive rules", () => {
  const css = parseCss(`@layer properties{@supports (display:grid){*,:before,:after,::backdrop{--tw-x:0;--tw-y:1;--tw-unused:0;--custom:4;--tw-enter:1}}}
    @layer utilities{.move{translate:var(--tw-x) var(--tw-y);--tw-x:2px}@media (min-width:40rem){.item:hover{opacity:var(--opacity,var(--tw-y))}}}
    @keyframes enter{from{opacity:var(--tw-enter)}}`);
  scopeUtilityDefaults(css);
  const [reset, move, hover] = css.children[0].children[0].children;
  assert.deepEqual(reset.children.map((d) => d.text), ["--custom:4", "--tw-enter:1"]);
  assert.equal(move.prelude, ".move");
  assert.deepEqual(move.children.map((d) => d.text), ["--tw-x:0", "--tw-y:1"]);
  assert.equal(hover.prelude, ".item:hover");
  assert.deepEqual(hover.children.map((d) => d.text), ["--tw-y:1"]);
  const once = JSON.stringify(css);
  scopeUtilityDefaults(css);
  assert.equal(JSON.stringify(css), once);
});

test("does not rewrite unrelated global rules or unrecognized output", () => {
  const css = parseCss("*{--tw-x:0}.move{translate:var(--tw-x)}");
  const original = JSON.stringify(css);
  scopeUtilityDefaults(css);
  assert.equal(JSON.stringify(css), original);
});

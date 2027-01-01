// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
const globals = readFileSync("apps/desktop/src/styles/globals.css", "utf8");
const connectionTree = readFileSync("apps/desktop/src/components/sidebar/ConnectionTree.vue", "utf8");

afterEach(() => document.body.replaceChildren());

it.each(["app-layout-classic", "app-panel-gutter"])("keeps both scrollbar tracks clear of the %s resize grip", (layout) => {
  const style = document.createElement("style");
  const componentStyles = Array.from(connectionTree.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g), (match) => match[1]);
  style.textContent = [globals, ...componentStyles].join("\n");
  const panel = document.createElement("div");
  panel.className = layout;
  document.body.append(style, panel);
  const measure = (classes: string) => {
    const el = document.createElement("div");
    el.className = classes;
    panel.append(el);
    return getComputedStyle(el);
  };
  const grip = measure("panel-resize-handle panel-resize-handle--right");
  const inset = parseFloat(grip.width) + parseFloat(grip.right);
  expect(inset).toBeGreaterThan(0);
  const vertical = measure("sidebar-tree-scrollbar");
  const horizontal = measure("sidebar-tree-horizontal-scrollbar");
  const both = measure("sidebar-tree-horizontal-scrollbar sidebar-tree-horizontal-scrollbar--with-vertical");
  expect(parseFloat(vertical.right)).toBeGreaterThanOrEqual(inset);
  expect(parseFloat(horizontal.right)).toBeGreaterThanOrEqual(inset);
  expect(parseFloat(both.right)).toBeGreaterThanOrEqual(parseFloat(vertical.width) + parseFloat(vertical.right));
});

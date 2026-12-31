import { describe, expect, it } from "vitest";
import { DEFAULT_WINDOW_BUTTON_LAYOUT, parseWindowButtonLayout } from "../windowButtonLayout";

describe("parseWindowButtonLayout", () => {
  it.each([
    ["close,minimize,maximize:appmenu", ["close", "minimize", "maximize"], []],
    ["appmenu:minimize,maximize,close", [], ["minimize", "maximize", "close"]],
    ["close:minimize,maximize", ["close"], ["minimize", "maximize"]],
    [" close , maximize , minimize :", ["close", "maximize", "minimize"], []],
    ["close,close:close,minimize,maximize", ["close"], ["minimize", "maximize"]],
  ])("follows the desktop side and order for %s", (layout, left, right) => {
    expect(parseWindowButtonLayout(layout)).toEqual({ left, right });
  });

  it.each([
    ["appmenu:close", [], ["minimize", "maximize", "close"]],
    ["close:appmenu", ["close", "minimize", "maximize"], []],
    ["minimize,maximize:", ["close", "minimize", "maximize"], []],
    ["icon:minimize", [], ["minimize", "maximize", "close"]],
  ])("keeps hidden buttons available beside close for %s", (layout, left, right) => {
    expect(parseWindowButtonLayout(layout)).toEqual({ left, right });
  });

  it.each([null, undefined, "", ":", "menu:appmenu"])("falls back to the right side for %s", (layout) => {
    expect(parseWindowButtonLayout(layout)).toEqual(DEFAULT_WINDOW_BUTTON_LAYOUT);
  });
});

import { searchKeymapWithoutModD } from "@/lib/editor/codemirrorSearchKeymap";
import { describe, expect, it, vi } from "vitest";
import { createQueryEditorSearchKeymap, replaceFallbackKey } from "@/lib/editor/queryEditorSearchKeymap";

describe("QueryEditor search shortcuts", () => {
  it.each(["F3", "Mod-g"])("records only handled %s navigation in either direction", (key) => {
    const record = vi.fn();
    const run = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const shift = vi.fn().mockReturnValue(true);
    const bindings = [
      { key, run, shift },
      { key: "Escape", run: () => true },
    ];
    const tracked = searchKeymapWithoutModD(bindings, record);
    expect(tracked[0]?.run?.({} as never)).toBe(false);
    expect(record).not.toHaveBeenCalled();
    expect(tracked[0]?.run?.({} as never)).toBe(true);
    expect(tracked[0]?.shift?.({} as never)).toBe(true);
    expect(record).toHaveBeenCalledTimes(2);
    expect(tracked[1]).toBe(bindings[1]);
    expect(searchKeymapWithoutModD(bindings)[0]).toBe(bindings[0]);
  });

  it("binds only the replace fallback — search is owned by the configurable Find shortcut (#14623)", () => {
    const openSearch = vi.fn(() => true);
    const openReplace = vi.fn(() => true);
    const bindings = createQueryEditorSearchKeymap({ openSearch, openReplace, isReadOnly: () => false }, "Win32");

    expect(bindings.map(({ key, preventDefault }) => ({ key, preventDefault }))).toEqual([{ key: "Mod-h", preventDefault: true }]);
    expect(bindings[0]?.run?.({} as never)).toBe(true);
    expect(openSearch).not.toHaveBeenCalled();
    expect(openReplace).toHaveBeenCalledOnce();
  });

  it("leaves Cmd+H to the system on macOS and binds the platform replace key instead", () => {
    const openSearch = vi.fn(() => true);
    const openReplace = vi.fn(() => true);
    const bindings = createQueryEditorSearchKeymap({ openSearch, openReplace, isReadOnly: () => false }, "MacIntel");

    // ⌘H must stay unbound: the webview's preventDefault would keep AppKit's
    // Hide key equivalent from ever firing (#9068).
    expect(bindings.map(({ key }) => key)).not.toContain("Mod-h");
    expect(bindings.map(({ key, preventDefault }) => ({ key, preventDefault }))).toEqual([{ key: "Alt-Mod-f", preventDefault: true }]);
    expect(bindings[0]?.run?.({} as never)).toBe(true);
    expect(openReplace).toHaveBeenCalledOnce();
  });

  it("keeps the macOS replace fallback while consuming it without mutation controls in read-only editors", () => {
    const openReplace = vi.fn(() => true);
    const bindings = createQueryEditorSearchKeymap({ openSearch: vi.fn(() => true), openReplace, isReadOnly: () => true }, "MacIntel");

    expect(bindings[0]?.key).toBe("Alt-Mod-f");
    expect(bindings[0]?.run?.({} as never)).toBe(true);
    expect(openReplace).not.toHaveBeenCalled();
  });

  it("maps the built-in replace fallback per platform", () => {
    expect(replaceFallbackKey("MacIntel")).toBe("Alt-Mod-f");
    expect(replaceFallbackKey("Win32")).toBe("Mod-h");
    expect(replaceFallbackKey("Linux x86_64")).toBe("Mod-h");
  });

  it("allows search but consumes replace without opening it in read-only editors", () => {
    const openSearch = vi.fn(() => true);
    const openReplace = vi.fn(() => true);
    const bindings = createQueryEditorSearchKeymap({ openSearch, openReplace, isReadOnly: () => true }, "Win32");

    // Without the hardcoded Mod-f binding, the fallback consumes replace only;
    // search stays owned by the configurable Find shortcut.
    expect(bindings[0]?.run?.({} as never)).toBe(true);
    expect(openSearch).not.toHaveBeenCalled();
    expect(openReplace).not.toHaveBeenCalled();
  });
});

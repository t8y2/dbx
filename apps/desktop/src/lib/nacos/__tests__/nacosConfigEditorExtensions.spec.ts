// @vitest-environment happy-dom

import * as cmAutocomplete from "@codemirror/autocomplete";
import * as cmCommands from "@codemirror/commands";
import * as cmLanguage from "@codemirror/language";
import * as cmLint from "@codemirror/lint";
import * as cmSearch from "@codemirror/search";
import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import * as cmView from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replaceFallbackKey } from "@/lib/editor/queryEditorSearchKeymap";
import { selectLineEnds } from "@/lib/editor/selectLineEnds";
import { createNacosConfigEditorBasicExtensions, createNacosConfigEditorShortcutExtensions, toggleNacosConfigComment } from "@/lib/nacos/nacosConfigEditorExtensions";
import { loadNacosConfigLanguage, nacosConfigSupportsComments } from "@/lib/nacos/nacosConfigLanguage";
import { validateNacosConfigContent } from "@/lib/nacos/nacosConfigValidation";

const activeViews: cmView.EditorView[] = [];

afterEach(() => {
  while (activeViews.length > 0) {
    activeViews.pop()?.destroy();
  }
});

interface EditorHarnessOptions {
  doc: string;
  format?: string;
  commentShortcut?: string;
  selectLineEndsShortcut?: string;
  readOnly?: boolean;
  platform?: string;
  openSearch?: () => boolean;
  openReplace?: () => boolean;
}

async function createNacosEditorHarness(options: EditorHarnessOptions) {
  let format = options.format ?? "yaml";
  let commentShortcut = options.commentShortcut ?? "Mod+/";
  let selectLineEndsShortcut = options.selectLineEndsShortcut ?? "Alt+Shift+I";
  let readOnly = options.readOnly ?? false;
  const platform = options.platform ?? "Win32";
  const openSearch = options.openSearch ?? vi.fn(() => true);
  const openReplace = options.openReplace ?? vi.fn(() => true);

  const languageCompartment = new Compartment();
  const shortcutCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();

  const runToggleComment = (view: cmView.EditorView) => {
    if (readOnly || !nacosConfigSupportsComments(format)) return false;
    return toggleNacosConfigComment(view, format, cmCommands.toggleComment);
  };

  const buildShortcuts = () =>
    createNacosConfigEditorShortcutExtensions({
      commentShortcut,
      selectLineEndsShortcut,
      readOnly,
      commentsSupported: nacosConfigSupportsComments(format),
      runToggleComment,
      runSelectLineEnds: selectLineEnds,
      platform,
    });

  const language = await loadNacosConfigLanguage(format);
  const parent = document.createElement("div");
  document.body.appendChild(parent);

  const view = new cmView.EditorView({
    parent,
    state: EditorState.create({
      doc: options.doc,
      selection: EditorSelection.single(0, options.doc.length),
      extensions: [
        cmSearch.search({
          top: true,
          createPanel: () => {
            const dom = document.createElement("span");
            dom.style.display = "none";
            return { dom };
          },
        }),
        ...createNacosConfigEditorBasicExtensions({
          view: cmView,
          state: { EditorState },
          language: cmLanguage,
          commands: cmCommands,
          search: cmSearch,
          autocomplete: cmAutocomplete,
          lint: cmLint,
        }),
        shortcutCompartment.of(buildShortcuts()),
        Prec.highest(cmView.keymap.of([{ key: "Mod-f", run: openSearch, preventDefault: true }, { key: replaceFallbackKey(), run: openReplace, preventDefault: true }, cmCommands.indentWithTab])),
        languageCompartment.of(language),
        readOnlyCompartment.of([EditorState.readOnly.of(readOnly), cmView.EditorView.editable.of(!readOnly)]),
      ],
    }),
  });
  activeViews.push(view);

  function pressKey(init: KeyboardEventInit, timeStamp?: number) {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    if (typeof timeStamp === "number") {
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
    }
    view.contentDOM.dispatchEvent(event);
    return event;
  }

  async function setFormat(nextFormat: string, nextDoc?: string) {
    format = nextFormat;
    const nextLanguage = await loadNacosConfigLanguage(nextFormat);
    view.dispatch({
      ...(nextDoc !== undefined
        ? {
            changes: { from: 0, to: view.state.doc.length, insert: nextDoc },
            selection: EditorSelection.single(0, nextDoc.length),
          }
        : {}),
      effects: [languageCompartment.reconfigure(nextLanguage), shortcutCompartment.reconfigure(buildShortcuts())],
    });
  }

  function setCommentShortcut(nextShortcut: string) {
    commentShortcut = nextShortcut;
    view.dispatch({ effects: shortcutCompartment.reconfigure(buildShortcuts()) });
  }

  function setReadOnly(nextReadOnly: boolean) {
    readOnly = nextReadOnly;
    view.dispatch({
      effects: [readOnlyCompartment.reconfigure([EditorState.readOnly.of(readOnly), cmView.EditorView.editable.of(!readOnly)]), shortcutCompartment.reconfigure(buildShortcuts())],
    });
  }

  return { view, pressKey, setFormat, setCommentShortcut, setReadOnly, openSearch, openReplace };
}

describe("Nacos config editor extensions & shortcuts", () => {
  it.each([
    ["standard Ctrl+/", { key: "/", code: "Slash", ctrlKey: true }],
    ["Windows Chinese IME (、)", { key: "、", code: "Slash", ctrlKey: true }],
    ["Windows IME Process key", { key: "Process", code: "Slash", ctrlKey: true, isComposing: true }],
    ["Windows Numpad Divide", { key: "Divide", code: "NumpadDivide", ctrlKey: true }],
  ])("toggles multi-line YAML comment and restores it on Windows via %s", async (_label, eventInit) => {
    const doc = "datasource:\n  url: jdbc:mysql://localhost:3306/app";
    const { view, pressKey } = await createNacosEditorHarness({ doc, format: "yaml", platform: "Win32" });

    const firstEvent = pressKey(eventInit);
    expect(firstEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("# datasource:\n#   url: jdbc:mysql://localhost:3306/app");

    const secondEvent = pressKey(eventInit);
    expect(secondEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("releases Mod+/ cleanly without preventDefault when comment shortcut is unbound or rebound", async () => {
    const doc = "host: 127.0.0.1\nport: 3306";
    const { view, pressKey, setCommentShortcut } = await createNacosEditorHarness({ doc, format: "yaml", platform: "Win32" });

    // Unbind comment shortcut: old Mod+/ must neither toggle comments nor swallow global shortcuts.
    setCommentShortcut("");
    const unboundEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(unboundEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);

    // Rebind to Shift+Mod+C: old Mod+/ stays released while new binding toggles comments.
    setCommentShortcut("Shift+Mod+C");
    const oldKeyEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(oldKeyEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);

    const newKeyEvent = pressKey({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });
    expect(newKeyEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("# host: 127.0.0.1\n# port: 3306");
  });

  it("supports custom multi-stroke shortcuts while letting conflicting existing bindings win on the first stroke", async () => {
    const doc = "key1=value1\nkey2=value2";
    const openSearch = vi.fn(() => true);
    const { view, pressKey, setCommentShortcut } = await createNacosEditorHarness({
      doc,
      format: "properties",
      commentShortcut: "Ctrl+K Ctrl+C",
      platform: "Win32",
      openSearch,
    });

    // Non-conflicting multi-stroke sequence toggles comments and toggles back.
    const stroke1 = pressKey({ key: "k", code: "KeyK", ctrlKey: true }, 100);
    expect(stroke1.defaultPrevented).toBe(true);
    const stroke2 = pressKey({ key: "c", code: "KeyC", ctrlKey: true }, 250);
    expect(stroke2.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("# key1=value1\n# key2=value2");

    // Expired sequence does not trigger comment.
    pressKey({ key: "k", code: "KeyK", ctrlKey: true }, 1000);
    const expiredStroke2 = pressKey({ key: "c", code: "KeyC", ctrlKey: true }, 6000);
    expect(expiredStroke2.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("# key1=value1\n# key2=value2");

    // Sequence whose first stroke conflicts with Mod+F search yields to openSearch.
    setCommentShortcut("Mod+F Mod+/");
    const conflictStroke1 = pressKey({ key: "f", code: "KeyF", ctrlKey: true }, 7000);
    expect(conflictStroke1.defaultPrevented).toBe(true);
    expect(openSearch).toHaveBeenCalledOnce();
    const followUp = pressKey({ key: "/", code: "Slash", ctrlKey: true }, 7100);
    expect(followUp.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("# key1=value1\n# key2=value2");
  });

  it("preserves search/replace, undo history, tab indentation, and multi-selection from basicSetup", async () => {
    const doc = "line1\nline2";
    const openSearch = vi.fn(() => true);
    const openReplace = vi.fn(() => true);
    const { view, pressKey } = await createNacosEditorHarness({
      doc,
      format: "yaml",
      platform: "Win32",
      openSearch,
      openReplace,
    });

    // Multiple selections enabled (basicSetup parity).
    expect(view.state.facet(EditorState.allowMultipleSelections)).toBe(true);

    // Search & replace shortcuts still route to Nacos search panel.
    pressKey({ key: "f", code: "KeyF", ctrlKey: true });
    expect(openSearch).toHaveBeenCalledOnce();
    const replaceKey = replaceFallbackKey();
    const replaceEventInit = replaceKey === "Alt-Mod-f" ? { key: "f", code: "KeyF", altKey: true, metaKey: true } : { key: "h", code: "KeyH", ctrlKey: true };
    pressKey(replaceEventInit);
    expect(openReplace).toHaveBeenCalledOnce();

    // Comment then undo via historyKeymap restores original text.
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("# line1\n# line2");

    const undoEvent = pressKey({ key: "z", code: "KeyZ", ctrlKey: true });
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);

    // Tab indentation still works.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    const tabEvent = pressKey({ key: "Tab", code: "Tab" });
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("  line1\nline2");
  });

  it("blocks comment shortcuts in read-only mode", async () => {
    const doc = "host: 127.0.0.1\nport: 3306";
    const { view, pressKey, setReadOnly } = await createNacosEditorHarness({
      doc,
      format: "yaml",
      readOnly: true,
      platform: "Win32",
    });

    const readOnlyEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(readOnlyEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);

    // Re-enabling editability restores commenting.
    setReadOnly(false);
    const editableEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(editableEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("# host: 127.0.0.1\n# port: 3306");
  });

  it("updates comment behavior cleanly when switching config formats", async () => {
    const { view, pressKey, setFormat } = await createNacosEditorHarness({
      doc: "a: 1\nb: 2",
      format: "yaml",
      platform: "Win32",
    });

    // YAML -> line comment with #
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("# a: 1\n# b: 2");

    // Switch to XML -> block comment with <!-- -->
    await setFormat("xml", "<root>\n  <item />\n</root>");
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("<!-- <root>\n  <item />\n</root> -->");

    // Switch to JSON -> unsupported, no mutation and no preventDefault
    await setFormat("json", '{\n  "a": 1\n}');
    const jsonEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(jsonEvent.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe('{\n  "a": 1\n}');

    // Switch to Properties -> line comment with #
    await setFormat("properties", "a=1\nb=2");
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe("# a=1\n# b=2");
  });

  it("avoids nested comments when toggling XML selections that mix existing comments and active elements", async () => {
    const doc = ["<root>", "  <!-- explanation -->", "  <item />", "</root>"].join("\n");
    const { view, pressKey } = await createNacosEditorHarness({
      doc,
      format: "xml",
      platform: "Win32",
    });

    // Select the existing comment line and the active element line inside <root>.
    const line2 = view.state.doc.line(2);
    const line3 = view.state.doc.line(3);
    view.dispatch({ selection: EditorSelection.single(line2.from, line3.to) });

    const commentEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(commentEvent.defaultPrevented).toBe(true);
    const commented = view.state.doc.toString();
    expect(commented).toBe(["<root>", "  <!-- explanation -->", "  <!-- <item /> -->", "</root>"].join("\n"));
    expect(validateNacosConfigContent(commented, "xml")).toEqual([]);

    // Toggling the newly commented item line restores the exact original XML.
    const commentedItemLine = view.state.doc.line(3);
    view.dispatch({ selection: EditorSelection.single(commentedItemLine.from, commentedItemLine.to) });
    const restoreEvent = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(restoreEvent.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(validateNacosConfigContent(view.state.doc.toString(), "xml")).toEqual([]);
  });

  it("handles HTML mixed comments, inline comments, and active elements around multi-line comments without nesting", async () => {
    const htmlDoc = ["<div>", "  <!-- explanation -->", "  <span>active</span>", "</div>"].join("\n");
    const htmlHarness = await createNacosEditorHarness({
      doc: htmlDoc,
      format: "html",
      platform: "Win32",
    });
    const htmlLine2 = htmlHarness.view.state.doc.line(2);
    const htmlLine3 = htmlHarness.view.state.doc.line(3);
    htmlHarness.view.dispatch({ selection: EditorSelection.single(htmlLine2.from, htmlLine3.to) });

    htmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    const htmlCommented = htmlHarness.view.state.doc.toString();
    expect(htmlCommented).toBe(["<div>", "  <!-- explanation -->", "  <!-- <span>active</span> -->", "</div>"].join("\n"));
    expect(validateNacosConfigContent(htmlCommented, "html")).toEqual([]);

    // Active elements before and after a multi-line comment plus an inline comment.
    const complexXml = ["<root>", "  <first /> <!-- note -->", "  <!--", "    multi-line explanation", "  -->", "  <second />", "</root>"].join("\n");
    const xmlHarness = await createNacosEditorHarness({
      doc: complexXml,
      format: "xml",
      platform: "Win32",
    });
    const firstLine = xmlHarness.view.state.doc.line(2);
    const secondLine = xmlHarness.view.state.doc.line(6);
    xmlHarness.view.dispatch({ selection: EditorSelection.single(firstLine.from, secondLine.to) });

    xmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    const complexCommented = xmlHarness.view.state.doc.toString();
    expect(complexCommented).toBe(["<root>", "  <!-- <first /> --> <!-- note -->", "  <!--", "    multi-line explanation", "  -->", "  <!-- <second /> -->", "</root>"].join("\n"));
    expect(validateNacosConfigContent(complexCommented, "xml")).toEqual([]);

    // Undo restores the original multi-segment toggle in one step.
    xmlHarness.pressKey({ key: "z", code: "KeyZ", ctrlKey: true });
    expect(xmlHarness.view.state.doc.toString()).toBe(complexXml);
  });

  it("does not corrupt XML when selecting active content sandwiched between two existing comments", async () => {
    const doc = ["<root>", "  <!-- first -->", "  <item />", "  <!-- second -->", "</root>"].join("\n");
    const { view, pressKey } = await createNacosEditorHarness({
      doc,
      format: "xml",
      platform: "Win32",
    });
    const line2 = view.state.doc.line(2);
    const line4 = view.state.doc.line(4);
    view.dispatch({ selection: EditorSelection.single(line2.from, line4.to) });

    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    const commented = view.state.doc.toString();
    expect(commented).toBe(["<root>", "  <!-- first -->", "  <!-- <item /> -->", "  <!-- second -->", "</root>"].join("\n"));
    expect(validateNacosConfigContent(commented, "xml")).toEqual([]);
  });

  it("uncomments multiple commented XML lines when the selection contains no active content", async () => {
    const doc = ["<root>", "  <!-- <first /> -->", "  <!-- <second /> -->", "</root>"].join("\n");
    const { view, pressKey } = await createNacosEditorHarness({
      doc,
      format: "xml",
      platform: "Win32",
    });
    const line2 = view.state.doc.line(2);
    const line3 = view.state.doc.line(3);
    view.dispatch({ selection: EditorSelection.single(line2.from, line3.to) });

    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    const uncommented = view.state.doc.toString();
    expect(uncommented).toBe(["<root>", "  <first />", "  <second />", "</root>"].join("\n"));
    expect(validateNacosConfigContent(uncommented, "xml")).toEqual([]);
  });

  it("preserves pre-existing XML comments when toggling the same mixed selection repeatedly", async () => {
    const doc = ["<root>", "  <!-- <disabled /> -->", "  <active />", "</root>"].join("\n");
    const commentedDoc = ["<root>", "  <!-- <disabled /> -->", "  <!-- <active /> -->", "</root>"].join("\n");
    const { view, pressKey } = await createNacosEditorHarness({
      doc,
      format: "xml",
      platform: "Win32",
    });

    const line2 = view.state.doc.line(2);
    const line3 = view.state.doc.line(3);
    view.dispatch({ selection: EditorSelection.single(line2.from, line3.to) });

    // 1st press comments only <active />.
    const first = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(first.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(commentedDoc);
    expect(validateNacosConfigContent(view.state.doc.toString(), "xml")).toEqual([]);

    // Non-content transactions (such as validation diagnostics or redundant same-selection focus sync)
    // must not drop the pending mixed-toggle tracking.
    view.dispatch(cmLint.setDiagnostics(view.state, []));
    view.dispatch({ selection: view.state.selection });

    // 2nd press with the same selection restores <active /> while keeping <!-- <disabled /> --> commented.
    const second = pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(second.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(validateNacosConfigContent(view.state.doc.toString(), "xml")).toEqual([]);

    // 3rd and 4th presses on the same selection continue to toggle cleanly without enabling <disabled />.
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe(commentedDoc);
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe(doc);

    // Changing selection to the pre-existing comment allows uncommenting it explicitly.
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe(commentedDoc);
    const disabledLine = view.state.doc.line(2);
    view.dispatch({ selection: EditorSelection.single(disabledLine.from, disabledLine.to) });
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(view.state.doc.toString()).toBe(["<root>", "  <disabled />", "  <!-- <active /> -->", "</root>"].join("\n"));
  });

  it("preserves pre-existing HTML and multi-segment XML comments across consecutive toggles on the same selection", async () => {
    const htmlDoc = ["<div>", '  <!-- <span class="disabled">off</span> -->', "  <span>active</span>", "</div>"].join("\n");
    const htmlHarness = await createNacosEditorHarness({
      doc: htmlDoc,
      format: "html",
      platform: "Win32",
    });
    const htmlLine2 = htmlHarness.view.state.doc.line(2);
    const htmlLine3 = htmlHarness.view.state.doc.line(3);
    htmlHarness.view.dispatch({ selection: EditorSelection.single(htmlLine2.from, htmlLine3.to) });

    htmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(htmlHarness.view.state.doc.toString()).toBe(["<div>", '  <!-- <span class="disabled">off</span> -->', "  <!-- <span>active</span> -->", "</div>"].join("\n"));
    expect(validateNacosConfigContent(htmlHarness.view.state.doc.toString(), "html")).toEqual([]);

    htmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(htmlHarness.view.state.doc.toString()).toBe(htmlDoc);
    expect(validateNacosConfigContent(htmlHarness.view.state.doc.toString(), "html")).toEqual([]);

    const complexXml = ["<root>", "  <first /> <!-- note -->", "  <!--", "    multi-line explanation", "  -->", "  <second />", "</root>"].join("\n");
    const xmlHarness = await createNacosEditorHarness({
      doc: complexXml,
      format: "xml",
      platform: "Win32",
    });
    const firstLine = xmlHarness.view.state.doc.line(2);
    const secondLine = xmlHarness.view.state.doc.line(6);
    xmlHarness.view.dispatch({ selection: EditorSelection.single(firstLine.from, secondLine.to) });

    xmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(xmlHarness.view.state.doc.toString()).toBe(["<root>", "  <!-- <first /> --> <!-- note -->", "  <!--", "    multi-line explanation", "  -->", "  <!-- <second /> -->", "</root>"].join("\n"));

    xmlHarness.pressKey({ key: "/", code: "Slash", ctrlKey: true });
    expect(xmlHarness.view.state.doc.toString()).toBe(complexXml);
    expect(validateNacosConfigContent(xmlHarness.view.state.doc.toString(), "xml")).toEqual([]);
  });
});

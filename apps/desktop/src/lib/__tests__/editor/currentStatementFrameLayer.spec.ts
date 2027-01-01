import { describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { currentStatementFrameLayer, currentStatementFrameRect, FRAME_INSET_PX, MAX_FRAME_STATEMENT_LINES } from "@/lib/editor/codemirrorCurrentStatementFrameLayer";

interface CoordRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  height: number;
}

interface LineBlock {
  from: number;
  length: number;
  top: number;
  bottom: number;
  height: number;
}

interface ViewLike {
  coordsAtPos: (pos: number, side?: -1 | 1) => CoordRect | null;
  contentDOM: { getBoundingClientRect(): DOMRect };
  defaultLineHeight: number;
  documentTop?: number;
  lineBlockAt: (pos: number) => LineBlock;
  defaultCharacterWidth: number;
  state: { doc: ReturnType<typeof Text.of> };
  scrollDOM: { scrollLeft: number; scrollTop: number; getBoundingClientRect(): DOMRect };
  scaleX: number;
  scaleY: number;
}

const CHAR_WIDTH = 9;
const LINE_HEIGHT = 20;
const BASE_TOP = 112; // typical editor top on screen

interface BuildViewOptions {
  wrapAtColumns?: number;
  viewportColumns?: number;
  lineHeight?: number;
  glyphHeight?: number;
  scaleY?: number;
  documentPaddingTop?: number;
}

function buildView(lines: string[], scrollTop = 0, coordsAtPosNull: ((pos: number, side: -1 | 1) => boolean) | null = null, options: BuildViewOptions = {}): ViewLike {
  const doc = Text.of(lines);
  const lineHeight = options.lineHeight ?? LINE_HEIGHT;
  const glyphHeight = options.glyphHeight ?? lineHeight;
  const halfLeading = (lineHeight - glyphHeight) / 2;
  const scaleY = options.scaleY ?? 1;
  const documentPaddingTop = options.documentPaddingTop ?? 0;
  const wrapAtColumns = options.wrapAtColumns;
  const visualRows = lines.map((line) => (wrapAtColumns ? Math.max(1, Math.ceil(line.length / wrapAtColumns)) : 1));
  const lineTops: number[] = [];
  let nextLineTop = 0;
  for (const rows of visualRows) {
    lineTops.push(nextLineTop);
    nextLineTop += rows * lineHeight;
  }
  const viewportWidth = options.viewportColumns ? options.viewportColumns * CHAR_WIDTH : 1000;
  const lineTop = (pos: number) => {
    const line = doc.lineAt(pos);
    return lineTops[line.number - 1];
  };
  return {
    contentDOM: {
      getBoundingClientRect: () => ({ left: 0, top: BASE_TOP - scrollTop * scaleY, right: viewportWidth, bottom: 1000, width: viewportWidth, height: 1000 }) as DOMRect,
    },
    defaultCharacterWidth: CHAR_WIDTH,
    defaultLineHeight: lineHeight,
    documentTop: BASE_TOP - scrollTop * scaleY + documentPaddingTop,
    lineBlockAt(pos: number): LineBlock {
      const top = lineTop(pos);
      const line = doc.lineAt(pos);
      const height = visualRows[line.number - 1] * lineHeight;
      return { from: line.from, length: line.length, top, bottom: top + height, height };
    },
    state: { doc },
    scaleX: 1,
    scaleY,
    scrollDOM: {
      scrollLeft: 0,
      scrollTop,
      getBoundingClientRect: () => ({ left: 0, top: BASE_TOP, right: viewportWidth, bottom: 1000, width: viewportWidth, height: 1000 }) as DOMRect,
    },
    coordsAtPos(pos: number, side: -1 | 1 = 1): CoordRect | null {
      if (coordsAtPosNull?.(pos, side)) return null;
      const line = doc.lineAt(pos);
      const offset = pos - line.from;
      const characterOffset = side === -1 ? Math.max(0, offset - 1) : Math.min(offset, Math.max(0, line.length - 1));
      const visualRow = wrapAtColumns ? Math.floor(characterOffset / wrapAtColumns) : 0;
      const col = wrapAtColumns ? characterOffset % wrapAtColumns : characterOffset;
      const left = col * CHAR_WIDTH;
      const rowTop = documentPaddingTop + lineTop(pos) + visualRow * lineHeight;
      const glyphTop = rowTop + halfLeading;
      // Screen coords = content pos - scrollTop * scaleY + baseTop
      return { left, right: left + CHAR_WIDTH, top: glyphTop - scrollTop * scaleY + BASE_TOP, bottom: glyphTop + glyphHeight - scrollTop * scaleY + BASE_TOP, height: glyphHeight };
    },
  };
}

describe("currentStatementFrameRect", () => {
  it("returns null for an empty or invalid range", () => {
    const view = buildView(["SELECT 1"]);
    expect(currentStatementFrameRect(view, 3, 3)).toBeNull();
    expect(currentStatementFrameRect(view, 5, 2)).toBeNull();
    expect(currentStatementFrameRect(view, 0, 99)).toBeNull();
    expect(currentStatementFrameRect(view, 4, 8)).not.toBeNull();
  });

  it("aligns vertical bounds flush with the line box", () => {
    const view = buildView(["SELECT 1"]);
    const rect = currentStatementFrameRect(view, 0, 8);
    expect(rect).not.toBeNull();
    expect(rect!.left).toBe(0 - FRAME_INSET_PX);
    expect(rect!.width).toBe(8 * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect!.top).toBe(0);
    expect(rect!.height).toBe(LINE_HEIGHT);
  });

  it("matches full line-box height at tall custom line heights instead of shrinking to glyph bounds", () => {
    const lineHeight = 31.2; // 13px * 2.4
    const glyphHeight = 16;
    const singleView = buildView(["SELECT 1;"], 0, null, { lineHeight, glyphHeight });
    const singleRect = currentStatementFrameRect(singleView, 0, 9);
    expect(singleRect).not.toBeNull();
    expect(singleRect!.top).toBe(0);
    expect(singleRect!.height).toBeCloseTo(lineHeight, 5);

    const multiSql = ["SELECT psr_id,", "  name,", "  start_station", "FROM stations;"];
    const multiView = buildView(multiSql, 0, null, { lineHeight, glyphHeight });
    const multiRect = currentStatementFrameRect(multiView, 0, multiView.state.doc.length);
    expect(multiRect).not.toBeNull();
    expect(multiRect!.top).toBe(0);
    expect(multiRect!.height).toBeCloseTo(4 * lineHeight, 5);
  });

  it("stays flush inside the line box at tight custom line heights even when glyph height exceeds line height", () => {
    const lineHeight = 15.6; // 13px * 1.2
    const glyphHeight = 17.2; // taller font glyph box than line-height
    const view = buildView(["SELECT 1;", "SELECT 2;"], 0, null, { lineHeight, glyphHeight });

    const first = currentStatementFrameRect(view, 0, 9);
    expect(first).not.toBeNull();
    expect(first!.top).toBe(0);
    expect(first!.height).toBeCloseTo(lineHeight, 5);

    const secondLine = view.state.doc.line(2);
    const second = currentStatementFrameRect(view, secondLine.from, secondLine.to);
    expect(second).not.toBeNull();
    expect(second!.top).toBeCloseTo(lineHeight, 5);
    expect(second!.height).toBeCloseTo(lineHeight, 5);
  });

  it("spans a multi-line statement as one continuous rectangle", () => {
    const view = buildView(["SELECT a,", "b", "FROM t"]);
    const to = "SELECT a,\nb\nFROM t".length;
    const rect = currentStatementFrameRect(view, 0, to);
    expect(rect).not.toBeNull();
    expect(rect!.top).toBe(0);
    expect(rect!.height).toBe(3 * LINE_HEIGHT);
    expect(rect!.width).toBe(9 * CHAR_WIDTH + FRAME_INSET_PX * 2);
  });

  it("covers every visual row of one soft-wrapped logical line", () => {
    const sql = `SELECT ${"x".repeat(20)}`;
    const view = buildView([sql], 0, null, { wrapAtColumns: 10, viewportColumns: 10 });

    const rect = currentStatementFrameRect(view, 0, sql.length);

    expect(rect).not.toBeNull();
    expect(rect!.width).toBe(10 * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect!.height).toBe(3 * LINE_HEIGHT);
  });

  it("does not widen a short statement that stays on one visual row of a wrapped logical line", () => {
    const statement = "SELECT 1;";
    const view = buildView([`${statement} ${"x".repeat(20)}`], 0, null, { wrapAtColumns: 10, viewportColumns: 10, lineHeight: 31.2, glyphHeight: 16 });

    const rect = currentStatementFrameRect(view, 0, statement.length);

    expect(rect).not.toBeNull();
    expect(rect!.left).toBe(0 - FRAME_INSET_PX);
    expect(rect!.width).toBe(statement.length * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect!.top).toBe(0);
    expect(rect!.height).toBeCloseTo(31.2, 5);
  });

  it("aligns a statement starting on an inner visual row of a soft-wrapped line", () => {
    const prefix = "SELECT 1; "; // 10 chars -> visual row 0
    const secondStatement = "SELECT 2; "; // 10 chars -> visual row 1
    const suffix = "SELECT 3;"; // 9 chars -> visual row 2
    const lineHeight = 31.2;
    const view = buildView([`${prefix}${secondStatement}${suffix}`], 0, null, { wrapAtColumns: 10, viewportColumns: 10, lineHeight, glyphHeight: 16 });

    const rect = currentStatementFrameRect(view, prefix.length, prefix.length + secondStatement.length - 1);

    expect(rect).not.toBeNull();
    expect(rect!.top).toBeCloseTo(lineHeight, 5);
    expect(rect!.height).toBeCloseTo(lineHeight, 5);
  });

  it("uses the visual viewport width when one logical line in a multi-line statement wraps", () => {
    const lines = ["SELECT 1", `  ${"x".repeat(23)}`, "FROM t"];
    const view = buildView(lines, 0, null, { wrapAtColumns: 10, viewportColumns: 10 });

    const rect = currentStatementFrameRect(view, 0, view.state.doc.length);

    expect(rect).not.toBeNull();
    expect(rect!.width).toBe(10 * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect!.height).toBe(5 * LINE_HEIGHT);
  });

  it("keeps soft-wrapped frame probes constant for a very long logical line", () => {
    const shortView = buildView(["x".repeat(201)], 0, null, { wrapAtColumns: 100, viewportColumns: 100 });
    const longSql = "x".repeat(1_000_001);
    const longView = buildView([longSql], 0, null, { wrapAtColumns: 100, viewportColumns: 100 });
    const shortCoords = vi.spyOn(shortView, "coordsAtPos");
    const longCoords = vi.spyOn(longView, "coordsAtPos");

    currentStatementFrameRect(shortView, 0, shortView.state.doc.length);
    const rect = currentStatementFrameRect(longView, 0, longSql.length);

    expect(rect?.width).toBe(100 * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect?.height).toBe(Math.ceil(longSql.length / 100) * LINE_HEIGHT);
    expect(longCoords).toHaveBeenCalledTimes(shortCoords.mock.calls.length);
    expect(longCoords.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("frames a statement interrupted by a blank line", () => {
    const view = buildView(["SELECT a", "", "FROM t"]);
    const rect = currentStatementFrameRect(view, 0, view.state.doc.length);
    expect(rect).not.toBeNull();
    expect(rect!.top).toBe(0);
    expect(rect!.height).toBe(3 * LINE_HEIGHT);
  });

  it("bottoms at the last statement line, not the next line", () => {
    const view = buildView(["SELECT 1;", "SELECT 2"]);
    const rect = currentStatementFrameRect(view, 0, 9);
    expect(rect).not.toBeNull();
    expect(rect!.height).toBe(LINE_HEIGHT);
  });

  it("produces the same frame regardless of scroll position, including under non-unit scaleY and content top padding", () => {
    const lines = ["-- header", "SELECT a,", "b,", "c,", "FROM t;"];
    const from = Text.of(lines).line(2).from;
    const to = Text.of(lines).line(5).to;

    // No scroll
    const view1 = buildView(lines, 0, null, { lineHeight: 30, glyphHeight: 16, scaleY: 1.5, documentPaddingTop: 4 });
    const rect1 = currentStatementFrameRect(view1, from, to);
    expect(rect1).not.toBeNull();
    expect(rect1!.top).toBe(34);
    expect(rect1!.height).toBe(4 * 30);

    // Scrolled down 200px
    const view2 = buildView(lines, 200, null, { lineHeight: 30, glyphHeight: 16, scaleY: 1.5, documentPaddingTop: 4 });
    const rect2 = currentStatementFrameRect(view2, from, to);
    expect(rect2).not.toBeNull();
    expect(rect2!.top).toBe(rect1!.top);
    expect(rect2!.height).toBe(rect1!.height);
  });

  it("matches identically when coordsAtPos returns null for off-viewport start without a vertical jump", () => {
    // Statement spans lines 2-5. coordsAtPos returns null for the start (far off-screen above).
    const lines = ["-- header", "SELECT a,", "b,", "c,", "FROM t;"];
    const from = Text.of(lines).line(2).from;
    const to = Text.of(lines).line(5).to;

    const visibleView = buildView(lines, 0, null, { lineHeight: 31.2, glyphHeight: 16 });
    const visibleRect = currentStatementFrameRect(visibleView, from, to);

    const scrolledView = buildView(lines, 200, (pos, side) => pos === from && side === 1, { lineHeight: 31.2, glyphHeight: 16 });
    const scrolledRect = currentStatementFrameRect(scrolledView, from, to);

    expect(visibleRect).not.toBeNull();
    expect(scrolledRect).not.toBeNull();
    expect(scrolledRect!.top).toBeCloseTo(31.2, 5);
    expect(scrolledRect!.height).toBeCloseTo(4 * 31.2, 5);
    expect(scrolledRect!.top).toBe(visibleRect!.top);
    expect(scrolledRect!.height).toBe(visibleRect!.height);
  });

  it("keeps a wrapped line full-width when its coordinates are off-viewport", () => {
    const sql = `SELECT ${"x".repeat(20)}`;
    const view = buildView([sql], 200, () => true, { wrapAtColumns: 10, viewportColumns: 10 });

    const rect = currentStatementFrameRect(view, 0, sql.length);

    expect(rect).not.toBeNull();
    expect(rect!.width).toBe(10 * CHAR_WIDTH + FRAME_INSET_PX * 2);
    expect(rect!.height).toBe(3 * LINE_HEIGHT);
  });

  it("handles both start and end off-viewport (deep scroll)", () => {
    // 100 lines; statement spans lines 48-73. Scroll so both are off-screen.
    const lines: string[] = [];
    for (let i = 1; i <= 100; i++) {
      if (i === 48) lines.push("CREATE TABLE t (");
      else if (i >= 49 && i <= 72) lines.push("  col" + i + " INT,");
      else if (i === 73) lines.push(") ENGINE=InnoDB;");
      else lines.push("-- line " + i);
    }
    const from = Text.of(lines).line(48).from;
    const to = Text.of(lines).line(73).to;

    // coordsAtPos returns null for both start and end (far off-screen)
    const view = buildView(lines, 2000, (pos, side) => (pos === from && side === 1) || (pos === to && side === -1));

    const rect = currentStatementFrameRect(view, from, to);
    expect(rect).not.toBeNull();
    // top = lineBlockAt(48).top = 47 * LINE_HEIGHT
    expect(rect!.top).toBe(47 * LINE_HEIGHT);
    // bottom = lineBlockAt(73).bottom = 73 * LINE_HEIGHT
    const expectedHeight = (73 - 47) * LINE_HEIGHT;
    expect(rect!.height).toBe(expectedHeight);
  });

  it("skips huge multi-thousand-line statements instead of probing every line (dbx#7226)", () => {
    // A large Oracle package body is parsed as one statement spanning the
    // whole file. Without a cap, this loop would issue two coordsAtPos
    // calls per logical line, freezing the UI on every scroll frame.
    const lineCount = MAX_FRAME_STATEMENT_LINES + 2000;
    const lines = Array.from({ length: lineCount }, (_, i) => `  proc_body_line_${i};`);
    const view = buildView(lines);
    const coords = vi.spyOn(view, "coordsAtPos");

    const rect = currentStatementFrameRect(view, 0, view.state.doc.length);

    expect(rect).toBeNull();
    expect(coords).not.toHaveBeenCalled();
  });

  it("still frames a statement right at the line-count cap", () => {
    const lines = Array.from({ length: MAX_FRAME_STATEMENT_LINES + 1 }, (_, i) => `-- line ${i}`);
    const view = buildView(lines);

    const rect = currentStatementFrameRect(view, 0, view.state.doc.length);

    expect(rect).not.toBeNull();
  });
});

describe("currentStatementFrameLayer", () => {
  it("renders above line decorations so active-line backgrounds cannot cover the frame", () => {
    const layer = vi.fn((config) => config);
    const RectangleMarker = vi.fn();

    currentStatementFrameLayer({ layer, RectangleMarker } as never, () => ({ from: 0, to: 1 }));

    expect(layer).toHaveBeenCalledWith(expect.objectContaining({ above: true, class: "cm-db-currentStatementFrameLayer" }));
  });

  it("does not rebuild the frame while the cursor stays in the same statement", () => {
    const layer = vi.fn((config) => config);
    const RectangleMarker = vi.fn();
    const view = buildView(["SELECT 1;", "SELECT 2;"]);
    const resolver = vi.fn(() => ({ from: 0, to: 8 }));
    const config = currentStatementFrameLayer({ layer, RectangleMarker } as never, resolver) as unknown as {
      markers: (currentView: typeof view) => unknown;
      update: (update: { docChanged: boolean; selectionSet: boolean; viewportChanged: boolean; geometryChanged: boolean; transactions: never[]; view: typeof view }) => boolean;
    };

    config.markers(view);

    expect(
      config.update({
        docChanged: false,
        selectionSet: true,
        viewportChanged: false,
        geometryChanged: false,
        transactions: [],
        view,
      }),
    ).toBe(false);
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the frame when the cursor enters another statement", () => {
    const layer = vi.fn((config) => config);
    const RectangleMarker = vi.fn();
    const view = buildView(["SELECT 1;", "SELECT 2;"]);
    let range = { from: 0, to: 8 };
    const config = currentStatementFrameLayer({ layer, RectangleMarker } as never, () => range) as unknown as {
      markers: (currentView: typeof view) => unknown;
      update: (update: { docChanged: boolean; selectionSet: boolean; viewportChanged: boolean; geometryChanged: boolean; transactions: never[]; view: typeof view }) => boolean;
    };

    config.markers(view);
    range = { from: 9, to: 17 };

    expect(
      config.update({
        docChanged: false,
        selectionSet: true,
        viewportChanged: false,
        geometryChanged: false,
        transactions: [],
        view,
      }),
    ).toBe(true);
  });

  describe("measurement reuse", () => {
    type Config = {
      markers: (currentView: ViewLike) => unknown[];
      update: (update: { docChanged: boolean; selectionSet: boolean; viewportChanged: boolean; geometryChanged: boolean; transactions: { reconfigured: boolean }[]; view: ViewLike }) => boolean;
    };

    function setup(view: ViewLike) {
      let docViewUpdate: (() => void) | undefined;
      const ViewPlugin = {
        define: vi.fn((create: () => { docViewUpdate?: () => void }) => {
          docViewUpdate = create().docViewUpdate;
          return { plugin: true };
        }),
      };
      const layer = vi.fn((config) => config);
      const RectangleMarker = vi.fn();
      const extension = currentStatementFrameLayer({ layer, RectangleMarker, ViewPlugin } as never, () => ({ from: 0, to: 8 }), {
        shouldRefresh: (update) => (update as unknown as { refresh?: boolean }).refresh === true,
      });
      const config = layer.mock.results[0].value as Config;
      const coords = vi.spyOn(view, "coordsAtPos");
      return { config, coords, extension, notifyDomUpdate: () => docViewUpdate?.() };
    }

    const idle = { docChanged: false, selectionSet: false, viewportChanged: false, geometryChanged: true, transactions: [] as { reconfigured: boolean }[] };

    it("reuses the measured frame across repeated measure cycles", () => {
      const view = buildView(["SELECT 1;", "SELECT 2;"]);
      const { config, coords } = setup(view);

      const first = config.markers(view);
      const probes = coords.mock.calls.length;
      const second = config.markers(view);

      expect(probes).toBeGreaterThan(0);
      expect(coords.mock.calls.length).toBe(probes);
      expect(second).toBe(first);
    });

    it("exposes a DOM-generation plugin next to the layer", () => {
      const { extension } = setup(buildView(["SELECT 1;"]));
      expect(Array.isArray(extension)).toBe(true);
    });

    it("re-measures after the document, the DOM or the geometry changed", () => {
      const view = buildView(["SELECT 1;", "SELECT 2;"]);
      const { config, coords, notifyDomUpdate } = setup(view);
      config.markers(view);
      let probes = coords.mock.calls.length;

      config.markers({ ...view, state: { doc: Text.of(["SELECT 1;", "SELECT 2;"]) } });
      expect(coords.mock.calls.length).toBeGreaterThan(probes);

      config.markers(view);
      probes = coords.mock.calls.length;
      notifyDomUpdate();
      config.markers(view);
      expect(coords.mock.calls.length).toBeGreaterThan(probes);

      probes = coords.mock.calls.length;
      config.markers({ ...view, defaultCharacterWidth: CHAR_WIDTH + 1 });
      expect(coords.mock.calls.length).toBeGreaterThan(probes);

      config.markers(view);
      probes = coords.mock.calls.length;
      config.markers({ ...view, scaleY: 1.5 });
      expect(coords.mock.calls.length).toBeGreaterThan(probes);

      config.markers(view);
      probes = coords.mock.calls.length;
      config.markers({ ...view, documentTop: (view.documentTop ?? BASE_TOP) + 4 });
      expect(coords.mock.calls.length).toBeGreaterThan(probes);
    });

    it("re-measures when the statement grows taller without a document change", () => {
      const view = buildView(["SELECT 1;", "SELECT 2;"]);
      const { config, coords } = setup(view);
      config.markers(view);
      const probes = coords.mock.calls.length;

      config.markers({ ...view, lineBlockAt: (pos: number) => ({ ...view.lineBlockAt(pos), height: LINE_HEIGHT * 3, bottom: view.lineBlockAt(pos).top + LINE_HEIGHT * 3 }) });

      expect(coords.mock.calls.length).toBeGreaterThan(probes);
    });

    it("drops the measured frame on reconfiguration and on a refresh request", () => {
      const view = buildView(["SELECT 1;", "SELECT 2;"]);
      const { config, coords } = setup(view);
      config.markers(view);
      let probes = coords.mock.calls.length;

      expect(config.update({ ...idle, geometryChanged: false, transactions: [{ reconfigured: true }], view })).toBe(true);
      config.markers(view);
      expect(coords.mock.calls.length).toBeGreaterThan(probes);

      probes = coords.mock.calls.length;
      expect(config.update({ ...idle, geometryChanged: false, refresh: true, view } as never)).toBe(true);
      config.markers(view);
      expect(coords.mock.calls.length).toBeGreaterThan(probes);
    });
  });
});

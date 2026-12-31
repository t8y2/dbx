import { describe, expect, it } from "vitest";
import { looksLikeWkt, parseWktGeometry, renderGeometryOnCanvas, spatialJsonValue, wktToGeoJson } from "@/lib/dataGrid/geometryPreview";

describe("looksLikeWkt", () => {
  it("accepts real WKT shapes including SRID prefixes, EMPTY and Z variants", () => {
    expect(looksLikeWkt("POINT(1 2)")).toBe(true);
    expect(looksLikeWkt("SRID=4326;POINT(1 2)")).toBe(true);
    expect(looksLikeWkt("MULTIPOLYGON EMPTY")).toBe(true);
    expect(looksLikeWkt("LINESTRING Z (1 2 3, 4 5 6)")).toBe(true);
    expect(looksLikeWkt("point(1 2)")).toBe(true);
  });

  it("rejects ordinary text that the lenient parser would accept", () => {
    expect(parseWktGeometry("No records (0)")).not.toBeNull();
    expect(looksLikeWkt("No records (0)")).toBe(false);
    expect(looksLikeWkt("FY report (2024)")).toBe(false);
    expect(looksLikeWkt("result is empty")).toBe(false);
    expect(looksLikeWkt("empty")).toBe(false);
    expect(looksLikeWkt("Meeting notes (see attached 3 items)")).toBe(false);
  });
});

describe("wktToGeoJson", () => {
  it("preserves polygon interior rings", () => {
    const geometry = wktToGeoJson("POLYGON((0 0,10 0,10 10,0 10,0 0),(2 2,8 2,8 8,2 8,2 2))");

    expect(geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
        [
          [2, 2],
          [8, 2],
          [8, 8],
          [2, 8],
          [2, 2],
        ],
      ],
    });
  });

  it("preserves multipolygon interior rings", () => {
    const geometry = wktToGeoJson("MULTIPOLYGON(((0 0,10 0,10 10,0 10,0 0),(2 2,8 2,8 8,2 8,2 2)))");

    expect(geometry).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
            [0, 0],
          ],
          [
            [2, 2],
            [8, 2],
            [8, 8],
            [2, 8],
            [2, 2],
          ],
        ],
      ],
    });
  });

  it("defensively strips an old EWKT prefix", () => {
    expect(wktToGeoJson("SRID=4326;POINT(116.397 39.908)")).toEqual({
      type: "Point",
      coordinates: [116.397, 39.908],
    });
    expect(parseWktGeometry("SRID=3857;POINT(1 2)")?.type).toBe("POINT");
  });

  it("rejects a geometry collection when any member cannot be parsed", () => {
    expect(wktToGeoJson("GEOMETRYCOLLECTION(POINT(1 2),NOT_A_GEOMETRY(3 4))")).toBeNull();
  });

  it("fills polygon holes with the even-odd rule", () => {
    const fillRules: string[] = [];
    const context = {
      clearRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      arc() {},
      fill(rule?: string) {
        if (rule) fillRules.push(rule);
      },
      fillStyle: "",
      strokeStyle: "",
      font: "",
      textAlign: "",
      lineWidth: 0,
      lineJoin: "",
      lineCap: "",
      fillText() {},
    } as unknown as CanvasRenderingContext2D;
    const canvas = { width: 400, height: 280, getContext: () => context } as unknown as HTMLCanvasElement;
    const geometry = parseWktGeometry("POLYGON((0 0,10 0,10 10,0 10,0 0),(2 2,8 2,8 8,2 8,2 2))");
    expect(geometry).not.toBeNull();
    renderGeometryOnCanvas(canvas, geometry!);
    expect(fillRules).toContain("evenodd");
  });
});

describe("spatialJsonValue", () => {
  it("keeps the original spatial reference and projected coordinates", () => {
    expect(spatialJsonValue("SRID=3857; POINT(-1.25e3 4000000)", 4326)).toEqual({ type: "Point", coordinates: [-1250, 4000000], srid: 3857 });
    expect(spatialJsonValue("MULTIPOINT ((1 2), (3 4))", 0)).toEqual({
      type: "MultiPoint",
      coordinates: [
        [1, 2],
        [3, 4],
      ],
      srid: 0,
    });
    expect(spatialJsonValue("POLYGON ((0 0,0 5,5 5,0 0),(1 2,1 3,2 3,1 2))", null)).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [0, 5],
          [5, 5],
          [0, 0],
        ],
        [
          [1, 2],
          [1, 3],
          [2, 3],
          [1, 2],
        ],
      ],
      srid: null,
    });
    expect(spatialJsonValue("MULTILINESTRING ((0 0,1 1),(5 5,6 6))", 4326)).toEqual({
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [1, 1],
        ],
        [
          [5, 5],
          [6, 6],
        ],
      ],
      srid: 4326,
    });
    expect(spatialJsonValue("MULTIPOLYGON (((0 0,0 5,5 5,0 0)))", 0)).toEqual({
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [0, 5],
            [5, 5],
            [0, 0],
          ],
        ],
      ],
      srid: 0,
    });
  });

  it.each([null, "0x0102", "POINT EMPTY", "POINT ()", "POINT (3)", "POINT (1 2, 3 4)", "POINT (1 2 3)", "POINT Z (2 3 4)", "POINT (1e309 2)", "POLYGON ((1 1,2 2)", "MULTIPOINT ((1 2),())", "CIRCULARSTRING (1 1, 2 2, 3 3)"])("retains %s instead of fabricating or dropping coordinates", (value) => {
    expect(spatialJsonValue(value, 4326)).toBe(value);
  });
});

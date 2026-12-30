import { describe, expect, it } from "vitest";
import { resolveConnectionWatermark } from "./connectionWatermark";

describe("connection watermark text", () => {
  const config = { name: "demo", note: "  Project\n A ", watermark: { mode: "custom" as const, text: "manual", use_note: true } };

  it("only reads notes when explicitly enabled in custom mode", () => {
    expect(resolveConnectionWatermark({ ...config, watermark: undefined }, false)).toBeUndefined();
    expect(resolveConnectionWatermark({ ...config, watermark: { mode: "auto", use_note: true } }, true)).toEqual({});
    expect(resolveConnectionWatermark({ ...config, watermark: { mode: "off", use_note: true } }, true)).toBeUndefined();
    expect(resolveConnectionWatermark({ ...config, watermark: { ...config.watermark, use_note: false } }, false)?.text).toBe("manual");
  });

  it("uses the current note, falling back to the connection name without exposing stale custom text", () => {
    expect(resolveConnectionWatermark(config, false)?.text).toBe("Project A");
    expect(resolveConnectionWatermark({ ...config, note: "New" }, false)?.text).toBe("New");
    expect(resolveConnectionWatermark({ ...config, note: " " }, true)?.text).toBe("demo");
    const prefix = "x".repeat(47);
    expect(resolveConnectionWatermark({ ...config, note: prefix + "😀" }, false)?.text).toBe(prefix);
  });
});

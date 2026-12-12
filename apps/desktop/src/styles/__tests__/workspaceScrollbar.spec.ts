import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readCascadeCss } from "./cascadeCss";

const globalsCss = readCascadeCss();
const objectBrowserSource = readFileSync(new URL("../../components/objects/ObjectBrowser.vue", import.meta.url), "utf8");
const databaseBrowserSource = readFileSync(new URL("../../components/objects/DatabaseBrowser.vue", import.meta.url), "utf8");

describe("shared .dbx-workspace-scrollbar styling (#16508)", () => {
  it("defines a fixed 10px workspace scrollbar track with a 4px resting thumb that widens to 10px on hover/active", () => {
    expect(globalsCss).toContain("--dbx-workspace-scrollbar-size: 10px;");
    expect(globalsCss).toContain("--dbx-workspace-scrollbar-inset: 3px;");

    const sizeRule = globalsCss.match(/\.dbx-workspace-scrollbar::-webkit-scrollbar\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(sizeRule).toContain("width: var(--dbx-workspace-scrollbar-size);");
    expect(sizeRule).toContain("height: var(--dbx-workspace-scrollbar-size);");

    const trackRule = globalsCss.match(/\.dbx-workspace-scrollbar::-webkit-scrollbar-track,\s*\.dbx-workspace-scrollbar::-webkit-scrollbar-corner\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(trackRule).toContain("background: transparent;");

    const thumbRule = globalsCss.match(/\.dbx-workspace-scrollbar::-webkit-scrollbar-thumb\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(thumbRule).toContain("background: var(--dbx-workspace-scrollbar-thumb);");
    expect(thumbRule).toContain("background-clip: padding-box;");
    expect(thumbRule).toContain("border: var(--dbx-workspace-scrollbar-inset) solid transparent;");
    expect(thumbRule).toContain("border-radius: 999px;");

    const hoverRule = globalsCss.match(/\.dbx-workspace-scrollbar::-webkit-scrollbar-thumb:hover,\s*\.dbx-workspace-scrollbar::-webkit-scrollbar-thumb:active\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(hoverRule).toContain("background: var(--dbx-workspace-scrollbar-thumb-active);");
    expect(hoverRule).toContain("border: 0 solid transparent;");
  });

  it("keeps legacy WebView fallback tokens and scopes scrollbar-width: thin to non-WebKit engines", () => {
    const supportsOklch = globalsCss.indexOf("@supports (color: color-mix(in oklch, black, transparent))");
    expect(supportsOklch).toBeGreaterThan(-1);
    expect(globalsCss.indexOf("--dbx-workspace-scrollbar-thumb: rgba(24, 24, 27, 0.3);")).toBeLessThan(supportsOklch);
    expect(globalsCss.indexOf("--dbx-workspace-scrollbar-thumb-active: rgba(24, 24, 27, 0.48);")).toBeLessThan(supportsOklch);
    expect(globalsCss.indexOf("--dbx-workspace-scrollbar-thumb: rgba(250, 250, 250, 0.3);")).toBeLessThan(supportsOklch);
    expect(globalsCss.indexOf("--dbx-workspace-scrollbar-thumb-active: rgba(250, 250, 250, 0.48);")).toBeLessThan(supportsOklch);

    // Chromium 121+ ignores ::-webkit-scrollbar rules when scrollbar-width is set unconditionally.
    expect(globalsCss).toMatch(/@supports not selector\(::-webkit-scrollbar\)\s*\{\s*\.dbx-workspace-scrollbar\s*\{\s*scrollbar-width: thin;\s*\}\s*\}/);
  });

  it("removes bespoke 6px list-view scrollbar overrides and unconditional scrollbar-width in ObjectBrowser.vue", () => {
    const styleBlock = objectBrowserSource.slice(objectBrowserSource.indexOf("<style scoped>"));
    expect(styleBlock).not.toContain(".object-browser-scroller::-webkit-scrollbar");
    expect(styleBlock).not.toContain("scrollbar-width:");
    expect(objectBrowserSource).toContain('class="object-browser-scroller dbx-workspace-scrollbar min-h-0 flex-1"');
    expect(objectBrowserSource).toContain('class="object-browser-grid-scroller dbx-workspace-scrollbar h-full"');
  });

  it("applies the shared .dbx-workspace-scrollbar class to DatabaseBrowser list and grid views", () => {
    expect(databaseBrowserSource).toContain('class="database-browser-scroller dbx-workspace-scrollbar min-h-0 flex-1"');
    expect(databaseBrowserSource).toContain('class="dbx-workspace-scrollbar h-full"');
  });
});

#!/usr/bin/env node
/**
 * Kylin V10 / WebKitGTK 4.0 (JSC 2.38 ≈ Safari 16.0) CSS post-build pass.
 *
 * The bundle Vite emits targets modern engines. Two of the CSS features it
 * keeps are hard failures on JSC 2.38 rather than graceful degradations:
 *
 *   - `color-mix()` is an *unknown function*, so every declaration that uses
 *     it is dropped at parse time — silently, with no cascade fallback unless
 *     an earlier declaration in the same rule already has the plain value.
 *   - MQ4 range syntax (`(width >= 40rem)`) is a *parse error inside the
 *     query*, which turns the whole `@media` block into a dead rule.
 *
 * `oklch()` is different: JSC 2.38 does evaluate it, so it is kept verbatim —
 * except when it appears inside a `color-mix()` argument, where it has to be
 * converted to sRGB before it can participate in the interpolation.
 *
 * Strategy (progressive enhancement, the same shape Tailwind itself emits for
 * `--color-error-bg`):
 *
 *     .sel{color:#rrggbb}                                   <- static fallback
 *     @supports (color:color-mix(in srgb, red, blue)){.sel{color:color-mix(...)}}
 *
 * The `@supports` condition is a declaration, not a value: an engine that does
 * not know `color-mix()` evaluates the condition to false and skips the block,
 * which is exactly the behaviour we want and costs no parse error.
 *
 * Three outcomes, and never a fourth:
 *
 *   1. every argument resolves to a static colour  -> fallback + @supports
 *      guard (progressive enhancement);
 *   2. an argument is a runtime value (`var()` set from JS, `currentColor`)
 *      -> guarded value only, no fallback, listed as residual;
 *   3. inside `@keyframes`/`@font-face`, where an `@supports` guard is not
 *      legal -> the static value replaces the declaration in place, and an
 *      unresolvable one is dropped rather than left unparseable.
 *
 * Anything else — bad argument count, an unknown mixing space, an unbalanced
 * paren, a colour this pass cannot read — is fail-closed: the form is printed
 * with file:line:selector and `dist-kylin` is left untouched, so no
 * half-rewritten bundle can reach a green CI run.
 *
 * Idempotent: a second run finds the generated `@supports` blocks already in
 * place (recognised by the `color-mix()` in their prelude) and rewrites
 * nothing.
 *
 * Usage:
 *   node scripts/kylin/patch-web-assets.mjs [--dir dist-kylin] [--dry-run]
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const SUPPORTS_GUARD = "@supports (color: color-mix(in srgb, red, blue))";
const MAX_VAR_DEPTH = 16;

/* ------------------------------------------------------------------ *
 * tiny CSS block parser (comment/string/paren aware, byte preserving) *
 * ------------------------------------------------------------------ */

function isCssSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function skipStringLiteral(src, i) {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === quote) return j + 1;
    j++;
  }
  return src.length;
}

function skipBlockComment(src, i) {
  const end = src.indexOf("*/", i + 2);
  return end === -1 ? src.length : end + 2;
}

function skipBalancedParens(src, i) {
  let depth = 0;
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      j = skipStringLiteral(src, j);
      continue;
    }
    if (c === "/" && src[j + 1] === "*") {
      j = skipBlockComment(src, j);
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return src.length;
}

/**
 * Nodes:
 *   { type: "raw", text }                      comments and stray whitespace
 *   { type: "decl", text, semicolon, start }   a declaration or `@import …;`
 *   { type: "block", prelude, children, start }
 */
export function parseCss(source) {
  const root = { type: "root", prelude: "", children: [], start: 0 };
  const stack = [root];
  let buf = "";
  let bufStart = 0;
  let i = 0;

  const pushBufAsDecl = (semicolon) => {
    const node = { type: "decl", text: buf, semicolon, start: bufStart };
    const parent = stack[stack.length - 1];
    if (buf.trim().length === 0) {
      if (buf.length > 0) parent.children.push({ type: "raw", text: buf });
    } else {
      parent.children.push(node);
    }
    buf = "";
    bufStart = i + 1;
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      // Escaped selectors (`.\(`, `.\]`) carry literal parens and braces
      // that must not open a block or a function.
      buf += source[i] + source[i + 1];
      i += 2;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const stop = skipBlockComment(source, i);
      stack[stack.length - 1].children.push({ type: "raw", text: source.slice(i, stop) });
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = skipStringLiteral(source, i);
      buf += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "(") {
      const stop = skipBalancedParens(source, i);
      buf += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "{") {
      const block = { type: "block", prelude: buf, children: [], start: bufStart };
      stack[stack.length - 1].children.push(block);
      stack.push(block);
      buf = "";
      bufStart = i + 1;
      i++;
      continue;
    }
    if (ch === "}") {
      pushBufAsDecl(false);
      if (stack.length > 1) stack.pop();
      bufStart = i + 1;
      i++;
      continue;
    }
    if (ch === ";") {
      pushBufAsDecl(true);
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  if (buf.trim().length > 0) pushBufAsDecl(false);
  else if (buf.length > 0) root.children.push({ type: "raw", text: buf });
  return root;
}

// Tailwind's fallback for browsers without @property initializes about 100
// custom properties on every element. WebKitGTK 2.38 pays this cost again
// whenever Vue reattaches a cached tab. Keep the defaults in the original
// low-priority layer, but only match elements that read those variables.
export function scopeUtilityDefaults(root) {
  const layer = root.children.find((n) => n.prelude?.trim() === "@layer properties");
  const guard = layer?.children.find((n) => n.prelude?.trim().startsWith("@supports"));
  const reset = guard?.children.find((n) => n.prelude?.trim() === "*,:before,:after,::backdrop");
  if (!reset) return;
  const defaults = new Map();
  for (const decl of reset.children) {
    const name = decl.text?.match(/^\s*(--tw-[\w-]+):/)?.[1];
    if (name) defaults.set(name, decl);
  }
  if (!defaults.size) return;

  const scoped = [];
  const global = new Set();
  function collect(node, keyframes = false) {
    const used = new Set();
    for (const child of node.children) {
      if (child.type === "block") {
        collect(child, keyframes || /keyframes$/.test(atRuleName(child.prelude) ?? ""));
      } else if (child.type === "decl") {
        for (const [, name] of child.text.matchAll(/var\(\s*(--tw-[\w-]+)/g)) {
          if (defaults.has(name)) used.add(name);
        }
      }
    }
    if (!used.size) return;
    // Animation keyframes can be triggered by arbitrary selectors. Retain
    // their resets globally, as well as any references outside style rules.
    if (keyframes || !node.prelude || atRuleName(node.prelude)) {
      for (const name of used) global.add(name);
    } else {
      scoped.push({ selector: node.prelude, used });
    }
  }
  collect(root);
  if (!scoped.length) return;
  // A second pass sees only the keyframe defaults and must be a no-op.
  if (global.size === defaults.size) return;
  reset.children = reset.children.filter((decl) => {
    const name = decl.text?.split(":")[0].trim();
    return !defaults.has(name) || global.has(name);
  });
  for (const { selector, used } of scoped) {
    const children = [...used].filter((name) => !global.has(name)).map((name) => ({ ...defaults.get(name), semicolon: true }));
    if (children.length) guard.children.push({ type: "block", prelude: selector, children });
  }
}

function serializeCss(node) {
  if (node.type === "raw") return node.text;
  if (node.type === "decl") return node.text + (node.semicolon ? ";" : "");
  if (node.type === "root") return node.children.map(serializeCss).join("");
  return node.prelude + "{" + node.children.map(serializeCss).join("") + "}";
}

/* ------------------------------------------------------------------ *
 * colours                                                             *
 * ------------------------------------------------------------------ */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const srgbToLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

function linearRgbToOklab(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function oklabToLinearRgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}

// CIE Lab/LCH (D50) <-> XYZ D50 <-> (Bradford) XYZ D65 <-> linear sRGB.
// Only needed so `color-mix(in lab|lch, …)` can be evaluated at all; the
// bundle currently mixes in srgb/oklab/oklch/lab.
const D50_WHITE = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];
const BRADFORD_D50_TO_D65 = [0.9554734527, -0.0230985369, 0.0632593087, -0.0283697069, 1.009995458, 0.0210413989, 0.0123140016, -0.0205076964, 1.3303659366];
const XYZ_D65_TO_LINEAR_SRGB = [3.2409699419, -1.5373831776, -0.4986107603, -0.9692436363, 1.8759675015, 0.0415550574, 0.0556300797, -0.2039769589, 1.0569715142];

function mul3(m, v) {
  return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
}

function labToXyzD50(L, a, b) {
  const kappa = 24389 / 27;
  const epsilon = 216 / 24389;
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const xr = fx ** 3 > epsilon ? fx ** 3 : (116 * fx - 16) / kappa;
  const yr = L > kappa * epsilon ? ((L + 16) / 116) ** 3 : L / kappa;
  const zr = fz ** 3 > epsilon ? fz ** 3 : (116 * fz - 16) / kappa;
  return [xr * D50_WHITE[0], yr * D50_WHITE[1], zr * D50_WHITE[2]];
}

function xyzD65ToLab(x, y, z) {
  const fx = x / D50_WHITE[0];
  const fy = y / D50_WHITE[1];
  const fz = z / D50_WHITE[2];
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t) / 116 + 16 / 116);
  const fx2 = f(fx);
  const fy2 = f(fy);
  const fz2 = f(fz);
  return [116 * fy2 - 16, 500 * (fx2 - fy2), 200 * (fy2 - fz2)];
}

function linearRgbToXyzD65(r, g, b) {
  return [0.4123907993 * r + 0.3575843394 * g + 0.1804807884 * b, 0.2126390059 * r + 0.7151686788 * g + 0.0721923154 * b, 0.0193308187 * r + 0.1191947798 * g + 0.9505321522 * b];
}

function rgbToHsl(c) {
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === c.r) h = ((c.g - c.b) / d) % 6;
  else if (max === c.g) h = (c.b - c.r) / d + 2;
  else h = (c.r - c.g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const m = l - c / 2;
  let rgb;
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return { r: rgb[0] + m, g: rgb[1] + m, b: rgb[2] + m };
}

const NAMED_COLORS = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 1, g: 1, b: 1, a: 1 },
  red: { r: 1, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128 / 255, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 1, a: 1 },
  yellow: { r: 1, g: 1, b: 0, a: 1 },
  orange: { r: 1, g: 165 / 255, b: 0, a: 1 },
  gray: { r: 128 / 255, g: 128 / 255, b: 128 / 255, a: 1 },
  grey: { r: 128 / 255, g: 128 / 255, b: 128 / 255, a: 1 },
  silver: { r: 192 / 255, g: 192 / 255, b: 192 / 255, a: 1 },
  purple: { r: 128 / 255, g: 0, b: 128 / 255, a: 1 },
  rebeccapurple: { r: 102 / 255, g: 51 / 255, b: 153 / 255, a: 1 },
  pink: { r: 1, g: 192 / 255, b: 203 / 255, a: 1 },
  teal: { r: 0, g: 128 / 255, b: 128 / 255, a: 1 },
  navy: { r: 0, g: 0, b: 128 / 255, a: 1 },
  magenta: { r: 1, g: 0, b: 1, a: 1 },
  cyan: { r: 0, g: 1, b: 1, a: 1 },
  lime: { r: 0, g: 1, b: 0, a: 1 },
  maroon: { r: 128 / 255, g: 0, b: 0, a: 1 },
  olive: { r: 128 / 255, g: 128 / 255, b: 0, a: 1 },
};

/** `none` is a valid component and is defined to behave as 0 here. */
function parseComponent(token, { percentScale = 1, allowAngle = false } = {}) {
  const raw = String(token).trim().toLowerCase();
  if (raw === "" || raw === "none") return 0;
  if (typeof raw !== "string") return Number.NaN;
  if (raw.endsWith("%")) {
    const n = Number.parseFloat(raw.slice(0, -1));
    return Number.isFinite(n) ? n * percentScale : Number.NaN;
  }
  if (allowAngle && /(deg|grad|rad|turn)$/.test(raw)) {
    const n = Number.parseFloat(raw);
    if (!Number.isFinite(n)) return Number.NaN;
    if (raw.endsWith("grad")) return (n * 360) / 400;
    if (raw.endsWith("rad")) return (n * 180) / Math.PI;
    if (raw.endsWith("turn")) return n * 360;
    return n;
  }
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : Number.NaN;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipStringLiteral(text, i) - 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if ((ch === "/" || ch === ",") && depth === 0 && ch === separator) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Split a colour function's inner text into channels + optional alpha. */
function splitChannels(inner) {
  const [main, alpha] = splitTopLevel(inner, "/");
  const trimmed = main.trim();
  const tokens = trimmed.includes(",")
    ? trimmed
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    : trimmed.split(/\s+/).filter((t) => t.length > 0);
  return { tokens, alpha: alpha === undefined ? null : alpha.trim() };
}

function parseAlpha(token) {
  if (token == null) return 1;
  const v = parseComponent(token, { percentScale: 0.01 });
  return Number.isFinite(v) ? clamp01(v) : Number.NaN;
}

/** Returns { r, g, b, a } in gamma-encoded sRGB (0..1), or null. */
function parseColorLiteral(raw) {
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  if (NAMED_COLORS[lower]) return { ...NAMED_COLORS[lower] };
  if (lower === "currentcolor") return null;

  if (text[0] === "#") {
    const hex = text.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    const expand = (h) => Number.parseInt(h.length === 1 ? h + h : h, 16) / 255;
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: expand(hex[0]),
        g: expand(hex[1]),
        b: expand(hex[2]),
        a: hex.length === 4 ? expand(hex[3]) : 1,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: expand(hex.slice(0, 2)),
        g: expand(hex.slice(2, 4)),
        b: expand(hex.slice(4, 6)),
        a: hex.length === 8 ? expand(hex.slice(6, 8)) : 1,
      };
    }
    return null;
  }

  const fn = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(text);
  if (!fn) return null;
  const name = fn[1].toLowerCase();
  const inner = fn[2];
  const { tokens, alpha } = splitChannels(inner);
  const a = parseAlpha(alpha);
  if (Number.isNaN(a)) return null;

  if (name === "rgb" || name === "rgba") {
    if (tokens.length < 3) return null;
    const scale = (t) => parseComponent(t, { percentScale: 255 / 100 });
    const [r, g, b] = tokens.map(scale);
    if ([r, g, b].some((v) => Number.isNaN(v))) return null;
    return { r: clamp01(r / 255), g: clamp01(g / 255), b: clamp01(b / 255), a };
  }
  if (name === "hsl" || name === "hsla") {
    if (tokens.length < 3) return null;
    const h = parseComponent(tokens[0], { allowAngle: true });
    const s = parseComponent(tokens[1], { percentScale: 0.01 });
    const l = parseComponent(tokens[2], { percentScale: 0.01 });
    if ([h, s, l].some((v) => Number.isNaN(v))) return null;
    const { r, g, b } = hslToRgb(h, clamp01(s), clamp01(l));
    return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a };
  }
  if (name === "oklch" || name === "oklab") {
    if (tokens.length < 3) return null;
    const L = parseComponent(tokens[0], { percentScale: 0.01 });
    if (Number.isNaN(L)) return null;
    let A;
    let B;
    if (name === "oklch") {
      const C = parseComponent(tokens[1], { percentScale: 0.004 });
      const H = parseComponent(tokens[2], { allowAngle: true });
      if (Number.isNaN(C) || Number.isNaN(H)) return null;
      const rad = (H * Math.PI) / 180;
      A = C * Math.cos(rad);
      B = C * Math.sin(rad);
    } else {
      A = parseComponent(tokens[1], { percentScale: 0.004 });
      B = parseComponent(tokens[2], { percentScale: 0.004 });
      if (Number.isNaN(A) || Number.isNaN(B)) return null;
    }
    const [lr, lg, lb] = oklabToLinearRgb(L, A, B);
    return { r: clamp01(linearToSrgb(clamp01(lr))), g: clamp01(linearToSrgb(clamp01(lg))), b: clamp01(linearToSrgb(clamp01(lb))), a };
  }
  if (name === "lab" || name === "lch") {
    if (tokens.length < 3) return null;
    const L = parseComponent(tokens[0], { percentScale: 1 });
    let A;
    let B;
    if (name === "lch") {
      const C = parseComponent(tokens[1], { percentScale: 1.5 });
      const H = parseComponent(tokens[2], { allowAngle: true });
      if (Number.isNaN(C) || Number.isNaN(H)) return null;
      const rad = (H * Math.PI) / 180;
      A = C * Math.cos(rad);
      B = C * Math.sin(rad);
    } else {
      A = parseComponent(tokens[1], { percentScale: 1.25 });
      B = parseComponent(tokens[2], { percentScale: 1.25 });
      if (Number.isNaN(A) || Number.isNaN(B)) return null;
    }
    if (Number.isNaN(L)) return null;
    const xyzD50 = labToXyzD50(L, A, B);
    const xyzD65 = mul3(BRADFORD_D50_TO_D65, xyzD50);
    const [lr, lg, lb] = mul3(XYZ_D65_TO_LINEAR_SRGB, xyzD65);
    return { r: clamp01(linearToSrgb(clamp01(lr))), g: clamp01(linearToSrgb(clamp01(lg))), b: clamp01(linearToSrgb(clamp01(lb))), a };
  }
  if (name === "color") {
    // color(srgb r g b / a) — other colour spaces are not produced by the
    // bundle and are reported as unresolvable instead of guessed.
    const first = tokens[0] && tokens[0].toLowerCase();
    if (first !== "srgb") return null;
    const vals = tokens.slice(1).map((t) => parseComponent(t, { percentScale: 0.01 }));
    if (vals.length < 3 || vals.some((v) => Number.isNaN(v))) return null;
    return { r: clamp01(vals[0]), g: clamp01(vals[1]), b: clamp01(vals[2]), a };
  }
  return null;
}

/* interpolation spaces */

const POLAR_HUE_INDEX = { oklch: 2, lch: 2, hsl: 0 };

function toSpace(color, space) {
  switch (space) {
    case "srgb":
      return [color.r, color.g, color.b];
    case "srgb-linear":
      return [srgbToLinear(color.r), srgbToLinear(color.g), srgbToLinear(color.b)];
    case "oklab": {
      const [r, g, b] = [srgbToLinear(color.r), srgbToLinear(color.g), srgbToLinear(color.b)];
      return linearRgbToOklab(r, g, b);
    }
    case "oklch": {
      const [r, g, b] = [srgbToLinear(color.r), srgbToLinear(color.g), srgbToLinear(color.b)];
      const [L, a, bb] = linearRgbToOklab(r, g, b);
      const C = Math.hypot(a, bb);
      let H = (Math.atan2(bb, a) * 180) / Math.PI;
      if (H < 0) H += 360;
      return [L, C, C < 1e-7 ? 0 : H];
    }
    case "hsl":
      return rgbToHsl(color);
    case "lab": {
      const [r, g, b] = [srgbToLinear(color.r), srgbToLinear(color.g), srgbToLinear(color.b)];
      const xyzD65 = linearRgbToXyzD65(r, g, b);
      // D65 -> D50 (inverse Bradford, precomputed)
      const inverse = [0.955473421488, 0.023098454948, -0.0632592432, 0.028369709333, 1.009995398081, -0.021041441191, -0.012314014864, 0.020507649298, 1.330365926242];
      return xyzD65ToLab(...mul3(inverse, xyzD65));
    }
    case "lch": {
      const [L, a, b] = toSpace(color, "lab");
      const C = Math.hypot(a, b);
      let H = (Math.atan2(b, a) * 180) / Math.PI;
      if (H < 0) H += 360;
      return [L, C, C < 1e-7 ? 0 : H];
    }
    default:
      return null;
  }
}

function fromSpace(values, space) {
  switch (space) {
    case "srgb":
      return { r: clamp01(values[0]), g: clamp01(values[1]), b: clamp01(values[2]) };
    case "srgb-linear":
      return { r: clamp01(linearToSrgb(clamp01(values[0]))), g: clamp01(linearToSrgb(clamp01(values[1]))), b: clamp01(linearToSrgb(clamp01(values[2]))) };
    case "oklab": {
      const [r, g, b] = oklabToLinearRgb(values[0], values[1], values[2]);
      return { r: clamp01(linearToSrgb(clamp01(r))), g: clamp01(linearToSrgb(clamp01(g))), b: clamp01(linearToSrgb(clamp01(b))) };
    }
    case "oklch": {
      const rad = (values[2] * Math.PI) / 180;
      const [r, g, b] = oklabToLinearRgb(values[0], values[1] * Math.cos(rad), values[1] * Math.sin(rad));
      return { r: clamp01(linearToSrgb(clamp01(r))), g: clamp01(linearToSrgb(clamp01(g))), b: clamp01(linearToSrgb(clamp01(b))) };
    }
    case "hsl":
      return hslToRgb(values[0], clamp01(values[1]), clamp01(values[2]));
    case "lab": {
      const xyzD65 = mul3(BRADFORD_D50_TO_D65, labToXyzD50(values[0], values[1], values[2]));
      const [r, g, b] = mul3(XYZ_D65_TO_LINEAR_SRGB, xyzD65);
      return { r: clamp01(linearToSrgb(clamp01(r))), g: clamp01(linearToSrgb(clamp01(g))), b: clamp01(linearToSrgb(clamp01(b))) };
    }
    case "lch": {
      const rad = (values[2] * Math.PI) / 180;
      return fromSpace([values[0], values[1] * Math.cos(rad), values[1] * Math.sin(rad)], "lab");
    }
    default:
      return null;
  }
}

function mixColors(c1, c2, w1, w2, space) {
  const v1 = toSpace(c1, space);
  const v2 = toSpace(c2, space);
  if (!v1 || !v2) return null;
  const a1 = c1.a * w1;
  const a2 = c2.a * w2;
  const alpha = clamp01(a1 + a2);
  const hueIndex = POLAR_HUE_INDEX[space];
  const out = [];
  for (let i = 0; i < 3; i++) {
    if (i === hueIndex) {
      // Hue is never premultiplied; shortest arc, per CSS Color 5.
      let dh = v2[i] - v1[i];
      if (dh > 180) dh -= 360;
      if (dh < -180) dh += 360;
      let h = v1[i] + dh * w2;
      h %= 360;
      if (h < 0) h += 360;
      out.push(h);
      continue;
    }
    if (alpha === 0) {
      out.push(0);
      continue;
    }
    out.push((v1[i] * a1 + v2[i] * a2) / alpha);
  }
  const rgb = fromSpace(out, space);
  if (!rgb) return null;
  return { r: rgb.r, g: rgb.g, b: rgb.b, a: alpha };
}

function formatColor(color) {
  const to255 = (v) => Math.max(0, Math.min(255, Math.round(clamp01(v) * 255)));
  const hex = (v) => v.toString(16).padStart(2, "0");
  const r = to255(color.r);
  const g = to255(color.g);
  const b = to255(color.b);
  if (color.a >= 0.999999) return `#${hex(r)}${hex(g)}${hex(b)}`;
  const alpha = Math.round(clamp01(color.a) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/* ------------------------------------------------------------------ *
 * color-mix() parsing + resolution                                    *
 * ------------------------------------------------------------------ */

function findMatchingParen(text, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipStringLiteral(text, i) - 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Depth-0 percentage in a colour-mix argument, before or after the colour. */
function extractWeight(arg) {
  const text = arg.trim();
  if (!text) return { colorText: text, weight: null };
  let depth = 0;
  const topLevelPercent = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "%" && depth === 0) topLevelPercent.push(i);
  }
  if (topLevelPercent.length === 0) return { colorText: text, weight: null };
  if (topLevelPercent.length > 1) return { colorText: text, weight: Number.NaN };
  const pctIndex = topLevelPercent[0];
  let start = pctIndex - 1;
  while (start >= 0 && /[0-9.]/.test(text[start])) start--;
  start++;
  const weight = Number.parseFloat(text.slice(start, pctIndex));
  if (!Number.isFinite(weight)) return { colorText: text, weight: Number.NaN };
  const colorText = (text.slice(0, start) + text.slice(pctIndex + 1)).trim();
  return { colorText, weight };
}

/**
 * Resolve one `color-mix(...)` body. `ctx` carries the var table and theme.
 * Returns { color } or { reason }.
 */
function resolveColorMixBody(body, ctx, seen) {
  const args = splitTopLevel(body, ",").map((part) => part.trim());
  if (args.length !== 3) return { reason: `expected 3 arguments, found ${args.length}`, fatal: true };
  const spaceMatch = /^in\s+([a-z0-9-]+)$/i.exec(args[0]);
  if (!spaceMatch) return { reason: `unrecognised mixing space clause: ${args[0]}`, fatal: true };
  const space = spaceMatch[1].toLowerCase();
  if (!["srgb", "srgb-linear", "oklab", "oklch", "hsl", "lab", "lch"].includes(space)) {
    return { reason: `mixing space "${space}" is not handled`, fatal: true };
  }

  const stops = [];
  for (const arg of [args[1], args[2]]) {
    const { colorText, weight } = extractWeight(arg);
    if (Number.isNaN(weight)) return { reason: `ambiguous percentage in argument: ${arg}`, fatal: true };
    if (!colorText) return { reason: `empty colour argument: ${arg}`, fatal: true };
    const color = resolveColorText(colorText, ctx, seen);
    if (!color) {
      // A var()/currentColor argument is a *known* form whose value only
      // exists at runtime; anything else is a form this pass cannot read
      // and must not guess at.
      const runtimeish = /var\(|currentcolor/i.test(colorText);
      return {
        reason: `cannot resolve mix argument to a static colour: ${arg}`,
        fatal: !runtimeish,
      };
    }
    stops.push({ color, weight });
  }

  let w1 = stops[0].weight;
  let w2 = stops[1].weight;
  if (w1 == null && w2 == null) {
    w1 = 50;
    w2 = 50;
  } else if (w1 == null) {
    w1 = 100 - w2;
  } else if (w2 == null) {
    w2 = 100 - w1;
  }
  if (w1 < 0) w1 = 0;
  if (w2 < 0) w2 = 0;
  const total = w1 + w2;
  if (total <= 0) {
    w1 = 50;
    w2 = 50;
  }
  const sum = w1 + w2 || 100;
  const mixed = mixColors(stops[0].color, stops[1].color, w1 / sum, w2 / sum, space);
  if (!mixed) return { reason: `interpolation in "${space}" failed`, fatal: true };
  return { color: mixed };
}

/** Resolve `var(--x)` / `var(--x, fallback)` chains against the table. */
export function substituteVars(text, ctx, seen) {
  if (seen.length > MAX_VAR_DEPTH) return null;
  let out = "";
  let i = 0;
  const lower = text.toLowerCase();
  while (i < text.length) {
    const idx = lower.indexOf("var(", i);
    if (idx === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, idx);
    const close = findMatchingParen(text, idx + 3);
    if (close === -1) return null;
    const inner = text.slice(idx + 4, close);
    const parts = splitTopLevel(inner, ",");
    const name = parts[0].trim();
    const fallback = parts.length > 1 ? parts.slice(1).join(",").trim() : null;
    let value = resolveVarValue(name, ctx, seen);
    if (value != null && seen.includes(name)) return null;
    if (value == null) {
      if (fallback == null || fallback.length === 0) return null;
      value = fallback;
    }
    const nested = substituteVars(value, ctx, value.includes("var(") ? [...seen, name] : seen);
    if (nested == null) return null;
    out += nested;
    i = close + 1;
  }
  return out.includes("var(") ? null : out;
}

export function resolveColorText(raw, ctx, seen) {
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower.startsWith("var(")) {
    const substituted = substituteVars(text, ctx, seen);
    if (!substituted) return null;
    return resolveColorText(substituted, ctx, seen);
  }
  if (lower.startsWith("color-mix(")) {
    const close = findMatchingParen(text, lower.indexOf("color-mix(") + "color-mix".length);
    if (close !== text.length - 1) return null;
    const body = text.slice(lower.indexOf("color-mix(") + "color-mix(".length, close);
    const result = resolveColorMixBody(body, ctx, seen);
    return result.color ?? null;
  }
  return parseColorLiteral(text);
}

/* ------------------------------------------------------------------ *
 * custom property table                                               *
 * ------------------------------------------------------------------ */

function lineAt(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === "\n") line++;
  return line;
}

function isDarkSelector(prelude) {
  return /(^|[^\\])\.dark\b/.test(prelude) || /\[data-theme=["']?dark/.test(prelude);
}

/**
 * Collect `--name: value` definitions. Definitions inside
 * `@supports (color: oklch(…))` win over the plain ones: the target engine
 * supports oklch(), so that is the value it actually computes with.
 */
export function collectVars(files) {
  const table = new Map();
  // A theme override (`html.theme-soft`, `[data-theme=…]`) must not win over
  // the plain `:root` value for the default palette, so plain scopes rank
  // first. Within one rank the later declaration still wins, exactly like the
  // cascade.
  const scopeRank = (prelude) => {
    const core = prelude.trim();
    if (/^\.dark\b/.test(core) || /\[data-theme=["']?dark/.test(core)) return 0;
    return /^(:root|html|\*)(\s*,\s*(:root|html|\*))*$/.test(core) ? 0 : 1;
  };
  for (const file of files) {
    const root = parseCss(file.source);
    const walk = (node, theme, priority) => {
      if (node.type === "block") {
        const prelude = node.prelude.trim();
        if (prelude.startsWith("@")) {
          const name = atRuleName(prelude) ?? "";
          const nextPriority = name === "supports" && /oklch\s*\(/i.test(prelude) ? 2 : priority;
          for (const child of node.children) walk(child, theme, nextPriority);
          return;
        }
        const nextTheme = isDarkSelector(prelude) ? "dark" : theme;
        const rank = scopeRank(prelude);
        for (const child of node.children) {
          if (child.type !== "decl") {
            walk(child, nextTheme, priority);
            continue;
          }
          const match = /^\s*(--[a-zA-Z0-9_-]+)\s*:\s*([\s\S]*)$/.exec(child.text);
          if (!match) continue;
          const value = match[2].trim();
          if (!value) continue;
          const slot = nextTheme === "dark" ? "dark" : "light";
          let entry = table.get(match[1]);
          if (!entry) {
            entry = { light: null, dark: null };
            table.set(match[1], entry);
          }
          const existing = entry[slot];
          const wins = !existing || priority > existing.priority || (priority === existing.priority && rank <= existing.scopeRank);
          if (wins) entry[slot] = { value, priority, scopeRank: rank };
        }
        return;
      }
      if (node.type !== "decl") return;
      const match = /^\s*(--[a-zA-Z0-9_-]+)\s*:\s*([\s\S]*)$/.exec(node.text);
      if (!match) return;
      const value = match[2].trim();
      if (!value) return;
      const slot = theme === "dark" ? "dark" : "light";
      let entry = table.get(match[1]);
      if (!entry) {
        entry = { light: null, dark: null };
        table.set(match[1], entry);
      }
      if (!entry[slot]) entry[slot] = { value, priority, scopeRank: 1 };
    };
    for (const child of root.children) walk(child, "light", 1);
  }
  return table;
}

function resolveVarValue(name, ctx, seen) {
  const entry = ctx.vars.get(name);
  if (!entry) return null;
  const preferred = ctx.theme === "dark" ? (entry.dark ?? entry.light) : (entry.light ?? entry.dark);
  if (!preferred) return null;
  return preferred.value;
}

/* ------------------------------------------------------------------ *
 * media query range syntax                                            *
 * ------------------------------------------------------------------ */

function bumpValue(value, unit, direction) {
  // A unitless range value can only be 0, and `calc(0 ± 0.02px)` is invalid.
  if (!unit && Number.parseFloat(value) === 0) return direction > 0 ? "0.02px" : "0px";
  return `calc(${value}${unit} ${direction > 0 ? "+" : "-"} 0.02px)`;
}

/** `(width >= 40rem)` -> `(min-width: 40rem)` … `(width > 40rem)` -> `calc(...)`. */
function rewriteMediaRanges(text) {
  let count = 0;
  let out = text;
  const forward = /\(\s*(width|height|inline-size|block-size)\s*(>=|<=|>|<)\s*(-?[0-9.]+)([a-z%]*)\s*\)/gi;
  out = out.replace(forward, (_all, feature, op, value, unit) => {
    count++;
    const name = /height|block-size/i.test(feature) ? "height" : "width";
    if (op === ">=") return `(min-${name}: ${value}${unit})`;
    if (op === "<=") return `(max-${name}: ${value}${unit})`;
    if (op === ">") return `(min-${name}: ${bumpValue(value, unit, 1)})`;
    return `(max-${name}: ${bumpValue(value, unit, -1)})`;
  });
  const reverse = /\(\s*(-?[0-9.]+)([a-z%]*)\s*(>=|<=|>|<)\s*(width|height|inline-size|block-size)\s*\)/gi;
  out = out.replace(reverse, (_all, value, unit, op, feature) => {
    count++;
    const name = /height|block-size/i.test(feature) ? "height" : "width";
    // `40rem <= width` means width >= 40rem
    if (op === "<=") return `(min-${name}: ${value}${unit})`;
    if (op === ">=") return `(max-${name}: ${value}${unit})`;
    if (op === "<") return `(min-${name}: ${bumpValue(value, unit, 1)})`;
    return `(max-${name}: ${bumpValue(value, unit, -1)})`;
  });
  return { text: out, count };
}

/* ------------------------------------------------------------------ *
 * sheet transformation                                                *
 * ------------------------------------------------------------------ */

const NON_WRAPPABLE_AT_RULES = new Set(["keyframes", "-webkit-keyframes", "-moz-keyframes", "-o-keyframes", "font-face", "page", "property", "counter-style", "font-feature-values", "font-palette-values", "position-try", "view-transition"]);

function atRuleName(prelude) {
  const match = /^@([a-zA-Z-]+)/.exec(prelude.trim());
  return match ? match[1].toLowerCase() : null;
}

/** Replace every `color-mix(…)` inside one declaration value. */
export function rewriteDeclarationValue(text, ctx, report) {
  let out = "";
  let i = 0;
  let replaced = 0;
  const lower = text.toLowerCase();
  while (i < text.length) {
    const idx = lower.indexOf("color-mix(", i);
    if (idx === -1) {
      out += text.slice(i);
      break;
    }
    // A function name must not be the tail of an identifier.
    if (idx > 0 && /[a-zA-Z0-9_-]/.test(text[idx - 1])) {
      out += text.slice(i, idx + "color-mix(".length);
      i = idx + "color-mix(".length;
      continue;
    }
    out += text.slice(i, idx);
    const close = findMatchingParen(text, idx + "color-mix".length);
    if (close === -1) {
      report.unresolved = { reason: "unbalanced color-mix() parentheses", snippet: text, fatal: true };
      return null;
    }
    const body = text.slice(idx + "color-mix(".length, close);
    const result = resolveColorMixBody(body, ctx, []);
    if (!result.color) {
      report.unresolved = { reason: result.reason, snippet: text, fatal: result.fatal === true };
      return null;
    }
    out += formatColor(result.color);
    replaced++;
    i = close + 1;
  }
  return { text: out, replaced };
}

export function transformChildren(children, ctx, stats, file) {
  const result = [];
  for (const node of children) {
    if (node.type !== "block") {
      result.push(node);
      continue;
    }
    const prelude = node.prelude.trim();
    const at = prelude.startsWith("@") ? atRuleName(prelude) : null;

    if (at) {
      let childCtx = ctx;
      if (at === "supports" && /color-mix\s*\(/i.test(prelude)) childCtx = { ...ctx, guarded: true };
      if (at === "media" || at === "container") {
        const { text, count } = rewriteMediaRanges(node.prelude);
        if (count > 0) {
          node.prelude = text;
          stats.mediaRangeRewritten += count;
          stats.files[file].mediaRangeRewritten += count;
        }
      }
      const wrappable = !NON_WRAPPABLE_AT_RULES.has(at);
      childCtx = {
        ...childCtx,
        wrappable: ctx.wrappable && wrappable,
        atName: wrappable ? ctx.atName : `@${at}`,
      };
      node.children = transformChildren(node.children, childCtx, stats, file);
      result.push(node);
      continue;
    }

    // Style rule: CSS nesting means a rule can hold both declarations and
    // nested rules, so handle those first.
    const styleCtx = isDarkSelector(prelude) ? { ...ctx, theme: "dark" } : ctx;
    if (node.children.some((child) => child.type === "block")) {
      node.children = transformChildren(node.children, styleCtx, stats, file);
    }

    const fallback = [];
    const original = [];
    for (const child of node.children) {
      if (child.type !== "decl" || !/color-mix\s*\(/i.test(child.text)) {
        fallback.push(child);
        continue;
      }
      if (styleCtx.guarded) {
        fallback.push(child);
        continue;
      }
      const report = {};
      const rewritten = rewriteDeclarationValue(child.text, styleCtx, report);
      if (rewritten) {
        fallback.push({ ...child, text: rewritten.text });
        stats.colorMixRewritten += rewritten.replaced;
        stats.colorMixDeclarations += 1;
        stats.files[file].colorMixRewritten += rewritten.replaced;
        // The static value is derived from the default (`:root`) palette
        // unless the rule itself lives in a `.dark` scope. Count the ones whose
        // value would have followed the theme, so the report can quantify the
        // dark-theme tint drift instead of hiding it.
        const other = rewriteDeclarationValue(child.text, { ...styleCtx, theme: styleCtx.theme === "dark" ? "light" : "dark" }, {});
        if (other && other.text !== rewritten.text) {
          stats.themeSensitiveFallbacks += 1;
          stats.files[file].themeSensitiveFallbacks += 1;
        }
        // `@keyframes` / `@font-face` cannot contain a legal `@supports`, so the
        // static value is the only thing that may be emitted there; wrapping it
        // would produce an ignored rule and risk the whole at-rule.
        if (styleCtx.wrappable) original.push(child);
        continue;
      }
      if (report.unresolved?.fatal) {
        stats.failures.push({
          file,
          line: lineAt(stats.sources[file], child.start),
          selector: prelude,
          reason: report.unresolved.reason,
          declaration: child.text.trim().slice(0, 200),
        });
      }
      if (styleCtx.wrappable) {
        // No static value (usually a runtime `var()`), so there is nothing
        // to fall back to — keep only the guarded original.
        original.push(child);
        stats.colorMixGuardedOnly += 1;
        stats.files[file].colorMixGuardedOnly += 1;
        stats.residual.push({
          file,
          line: lineAt(stats.sources[file], child.start),
          selector: prelude,
          reason: report.unresolved?.reason ?? "unresolved",
          declaration: child.text.trim().slice(0, 160),
        });
        continue;
      }
      // @keyframes / @font-face: no @supports guard can exist here, and the
      // engine would drop the declaration anyway, so drop it explicitly.
      // (A fatal form was already recorded above and aborts the whole run.)
      stats.colorMixDropped += 1;
      stats.files[file].colorMixDropped += 1;
      stats.residual.push({
        file,
        line: lineAt(stats.sources[file], child.start),
        selector: prelude,
        reason: `dropped (no @supports guard possible inside ${styleCtx.atName || "this context"})`,
        declaration: child.text.trim().slice(0, 160),
      });
    }

    if (fallback.length > 0) {
      node.children = fallback;
      result.push(node);
    }
    if (original.length > 0) {
      result.push({
        type: "block",
        prelude: `${SUPPORTS_GUARD}`,
        children: [{ ...node, children: original }],
        start: node.start,
      });
    }
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * file driver                                                         *
 * ------------------------------------------------------------------ */

function walkFiles(dir, predicate) {
  const out = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && predicate(full)) out.push(full);
    }
  };
  visit(dir);
  out.sort();
  return out;
}

function parseArgs(argv) {
  const args = { dir: "dist-kylin", dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") args.dir = argv[++i];
    else if (arg.startsWith("--dir=")) args.dir = arg.slice("--dir=".length);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

export function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/kylin/patch-web-assets.mjs [--dir dist-kylin] [--dry-run]");
    return 0;
  }
  const dir = path.resolve(process.cwd(), args.dir);
  if (!existsSync(dir)) {
    console.error(`patch-web-assets: --dir ${args.dir} does not exist (build first?)`);
    return 1;
  }

  const cssFiles = walkFiles(dir, (file) => file.endsWith(".css"));
  const htmlFiles = walkFiles(dir, (file) => file.endsWith(".html"));
  const stats = {
    colorMixRewritten: 0,
    colorMixDeclarations: 0,
    colorMixGuardedOnly: 0,
    colorMixDropped: 0,
    mediaRangeRewritten: 0,
    themeSensitiveFallbacks: 0,
    oklchKept: 0,
    files: {},
    residual: [],
    failures: [],
    sources: {},
  };
  const rel = (file) => path.relative(dir, file).split(path.sep).join("/");
  const emptyFileStats = () => ({ colorMixRewritten: 0, colorMixGuardedOnly: 0, colorMixDropped: 0, mediaRangeRewritten: 0, themeSensitiveFallbacks: 0, guardedByThisPass: 0 });

  const documents = [];
  for (const file of cssFiles) {
    const source = readFileSync(file, "utf8");
    stats.sources[rel(file)] = source;
    stats.files[rel(file)] = emptyFileStats();
    documents.push({ file, relative: rel(file), source, kind: "css" });
  }
  for (const file of htmlFiles) {
    const source = readFileSync(file, "utf8");
    stats.sources[rel(file)] = source;
  }

  // The custom-property table is built from the CSS as it is *before* this
  // pass. It is stable across runs: the definitions the pass rewrites are
  // either static already or end up in an @supports block that the table
  // still reads with the same (higher) priority.
  const vars = collectVars(documents.map((doc) => ({ source: doc.source })));
  const baseCtx = { vars, theme: "light", guarded: false, wrappable: true };

  const outputs = new Map();
  for (const doc of documents) {
    const root = parseCss(doc.source);
    root.children = transformChildren(root.children, baseCtx, stats, doc.relative);
    scopeUtilityDefaults(root);
    const output = serializeCss(root);
    outputs.set(doc.relative, output);
    stats.oklchKept += (output.match(/oklch\(/gi) ?? []).length;
  }

  let changedHtml = 0;
  for (const file of htmlFiles) {
    const relative = rel(file);
    const source = readFileSync(file, "utf8");
    stats.sources[relative] = source;
    stats.files[relative] = stats.files[relative] ?? emptyFileStats();
    let output = source.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (all, attrs, css) => {
      if (!/color-mix\s*\(/i.test(css) && !/\(\s*(width|height)\s*(>=|<=|<|>)/i.test(css)) return all;
      const root = parseCss(css);
      root.children = transformChildren(root.children, baseCtx, stats, relative);
      const rewritten = serializeCss(root);
      return rewritten === css ? all : `<style${attrs}>${rewritten}</style>`;
    });
    output = output.replace(/\bmedia="([^"]*)"/gi, (all, query) => {
      const { text, count } = rewriteMediaRanges(query);
      if (count === 0) return all;
      stats.mediaRangeRewritten += count;
      stats.files[relative].mediaRangeRewritten += count;
      return `media="${text}"`;
    });
    outputs.set(relative, output);
    if (output !== source) changedHtml++;
    stats.oklchKept += (output.match(/oklch\(/gi) ?? []).length;
  }

  // Fail closed *before* touching the artifact: an unrecognised color-mix()
  // form means part of the bundle would be rewritten and part would not, and
  // the half-built output is exactly what a green CI run must never see.
  if (stats.failures.length > 0) {
    console.error(`FAIL(closed): ${stats.failures.length} color-mix() declaration(s) in an unrecognised form; nothing was written.`);
    for (const failure of stats.failures.slice(0, 50)) {
      console.error(`  ${failure.file}:${failure.line} ${failure.selector.slice(0, 80)}`);
      console.error(`    ${failure.declaration}`);
      console.error(`    reason: ${failure.reason}`);
    }
    if (stats.failures.length > 50) console.error(`  … ${stats.failures.length - 50} more`);
    return 1;
  }

  if (!args.dryRun) {
    for (const doc of documents) {
      const output = outputs.get(doc.relative);
      if (output !== undefined && output !== doc.source) writeFileSync(doc.file, output);
    }
    for (const file of htmlFiles) {
      const relative = rel(file);
      const output = outputs.get(relative);
      if (output === undefined) continue;
      if (output !== stats.sources[relative]) writeFileSync(file, output);
    }
  }

  // Post-condition: without an explicit guard, no color-mix() may survive in
  // a .css file that this pass claims to have handled.
  const hardFailures = [];
  for (const doc of documents) {
    const current = outputs.get(doc.relative) ?? doc.source;
    const unguarded = countUnguardedColorMix(current);
    if (unguarded > 0) hardFailures.push(`${doc.relative}: ${unguarded} unguarded color-mix() left behind`);
  }

  // `artifact` is derived from the files as they now stand, so it is the same
  // on every run and is what CI should assert on. The top-level counters
  // describe the run that just happened (all zero on an idempotent re-run).
  const artifact = {
    unguardedColorMix: 0,
    mq4RangesRemaining: 0,
    colorMixGuardedByThisPass: 0,
    oklchKept: 0,
  };
  for (const doc of documents) {
    const current = outputs.get(doc.relative) ?? doc.source;
    artifact.unguardedColorMix += countUnguardedColorMix(current);
    artifact.mq4RangesRemaining += countMq4Ranges(current);
    const ownGuarded = countOwnGuardedColorMix(current);
    artifact.colorMixGuardedByThisPass += ownGuarded;
    if (stats.files[doc.relative]) stats.files[doc.relative].guardedByThisPass = ownGuarded;
    artifact.oklchKept += (current.match(/oklch\(/gi) ?? []).length;
  }

  const manifest = {
    oklchKept: stats.oklchKept,
    colorMixRewritten: stats.colorMixRewritten,
    mediaRangeRewritten: stats.mediaRangeRewritten,
    colorMixDeclarations: stats.colorMixDeclarations,
    colorMixGuardedOnly: stats.colorMixGuardedOnly,
    colorMixDropped: stats.colorMixDropped,
    themeSensitiveFallbacks: stats.themeSensitiveFallbacks,
    artifact,
    files: Object.fromEntries(Object.entries(stats.files).sort(([a], [b]) => a.localeCompare(b))),
  };

  if (!args.dryRun) {
    writeFileSync(path.join(dir, ".kylin-compat.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const touched = Object.entries(manifest.files).filter(([, s]) => s.colorMixRewritten || s.mediaRangeRewritten || s.colorMixGuardedOnly || s.colorMixDropped);
  console.log(`patch-web-assets: ${args.dryRun ? "[dry-run] " : ""}${dir}`);
  console.log(`  color-mix() rewritten : ${stats.colorMixRewritten} (in ${stats.colorMixDeclarations} declarations)`);
  console.log(`  color-mix() guarded   : ${stats.colorMixGuardedOnly} (no static value, moved into @supports only)`);
  console.log(`  color-mix() dropped   : ${stats.colorMixDropped} (non-wrappable context)`);
  console.log(`  media ranges rewritten: ${stats.mediaRangeRewritten}`);
  console.log(`  oklch() kept          : ${stats.oklchKept}`);
  console.log(`  files touched         : ${touched.length}${changedHtml ? ` (+${changedHtml} html)` : ""}`);
  console.log(`  theme-sensitive values: ${stats.themeSensitiveFallbacks} (static value comes from the default palette)`);
  console.log(`  artifact              : unguarded color-mix=${artifact.unguardedColorMix}, MQ4 ranges=${artifact.mq4RangesRemaining}, guarded-by-this-pass=${artifact.colorMixGuardedByThisPass}, oklch kept=${artifact.oklchKept}`);
  if (stats.residual.length > 0) {
    console.log(`  residual (no static fallback):`);
    for (const item of stats.residual.slice(0, 40)) {
      console.log(`    ${item.file}:${item.line} ${item.selector.slice(0, 60)} — ${item.reason}`);
      console.log(`      ${item.declaration}`);
    }
    if (stats.residual.length > 40) console.log(`    … ${stats.residual.length - 40} more`);
  }
  if (hardFailures.length > 0) {
    for (const failure of hardFailures) console.error(`FAIL(closed): ${failure}`);
    return 1;
  }
  return 0;
}

/** Brace-stack aware count; mirrors verify-web-compat.mjs' guard rule. */
function countUnguardedColorMix(css) {
  const masked = maskCss(css);
  const stack = [];
  let segmentStart = 0;
  let count = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") {
      const prelude = masked.slice(segmentStart, i).trim();
      const guardedParent = stack.length > 0 && stack[stack.length - 1].guardedColorMix;
      const isSupports = /^@supports\b/i.test(prelude);
      stack.push({ guardedColorMix: guardedParent || (isSupports && /color-mix\s*\(/i.test(prelude)) });
      segmentStart = i + 1;
      continue;
    }
    if (ch === "}" || ch === ";") {
      segmentStart = i + 1;
      if (ch === "}") stack.pop();
      continue;
    }
    if (masked.startsWith("color-mix(", i) && (i === 0 || !/[a-zA-Z0-9_-]/.test(masked[i - 1]))) {
      const inPrelude = /^\s*@/.test(masked.slice(segmentStart, i));
      const guarded = stack.length > 0 && stack[stack.length - 1].guardedColorMix;
      if (!inPrelude && !guarded) count++;
      i += "color-mix(".length - 1;
    }
  }
  return count;
}

/** Count `color-mix()` calls inside blocks guarded by *this* pass. */
export function countOwnGuardedColorMix(css) {
  const root = parseCss(css);
  let count = 0;
  const walk = (nodes, guarded) => {
    for (const node of nodes) {
      if (node.type === "decl") {
        if (guarded) count += (node.text.match(/color-mix\(/gi) ?? []).length;
        continue;
      }
      if (node.type !== "block") continue;
      const prelude = node.prelude.trim();
      const isOwnGuard = /^@supports/i.test(prelude) && /color-mix\(\s*in\s+srgb\s*,\s*red\s*,\s*blue\s*\)/i.test(prelude);
      walk(node.children, guarded || isOwnGuard);
    }
  };
  walk(root.children, false);
  return count;
}

/** MQ4 range syntax left in a stylesheet (0 after a successful pass). */
export function countMq4Ranges(css) {
  const masked = maskCss(css);
  const forward = /\(\s*(?:width|height|inline-size|block-size)\s*(?:>=|<=|>|<)\s*-?[0-9.]/gi;
  const reverse = /\(\s*-?[0-9.]+[a-z%]*\s*(?:>=|<=|>|<)\s*(?:width|height|inline-size|block-size)\s*\)/gi;
  return (masked.match(forward) ?? []).length + (masked.match(reverse) ?? []).length;
}

function maskCss(css) {
  const chars = css.split("");
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === "/" && css[i + 1] === "*") {
      const stop = skipBlockComment(css, i);
      for (let j = i; j < stop; j++) if (chars[j] !== "\n") chars[j] = " ";
      i = stop - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = skipStringLiteral(css, i);
      for (let j = i; j < stop; j++) if (chars[j] !== "\n") chars[j] = " ";
      i = stop - 1;
    }
  }
  return chars.join("");
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) process.exitCode = main();

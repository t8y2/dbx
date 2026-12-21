#!/usr/bin/env node
/**
 * Kylin V10 / WebKitGTK 4.0 (JSC 2.38 ≈ Safari 16.0) compatibility gate.
 *
 * Scans a built bundle and reports every construct the target engine either
 * cannot parse (a parse error kills the whole chunk — a white screen, not a
 * degraded feature) or cannot run. Exit code 1 blocks the build.
 *
 *   regex_lookbehind        blocking  `(?<=` / `(?<!` in a regex literal
 *   class_static_block      blocking  `class X { static { … } }`
 *   css_unguarded_color_mix blocking  `color-mix()` outside an @supports guard
 *   css_unguarded_oklch     opt-in    `oklch()` outside an @supports guard
 *                                     (JSC 2.38 does support oklch, so it is
 *                                     only reported with --strict-oklch)
 *   css_media_range         blocking  MQ4 range syntax `(width >= 40rem)`
 *   modern_js_api           warning   toSorted/toReversed/toSpliced/.with/
 *                                     Object.groupBy/Map.groupBy/
 *                                     Promise.withResolvers. A missing method
 *                                     here throws at *call* time, not parse
 *                                     time, so the default is a warning: the
 *                                     hits in this bundle sit in Vue's array
 *                                     interceptors (`toRaw(this).toX()`) and
 *                                     nothing in the app calls them.
 *                                     --strict-modern-api promotes it to a
 *                                     blocking check.
 *
 * False positives are the reason for the lexer below: minified bundles carry
 * regex source inside strings (shiki grammars keep `\\\\(?<=\\\\S)` as JSON
 * data) and marked feature-detects lookbehind inside a template literal. Both
 * are data, not syntax, and neither is a JSC parse error.
 *
 * Usage:
 *   node scripts/kylin/verify-web-compat.mjs [--dir dist-kylin] [--json]
 *                                            [--strict-oklch] [--strict-modern-api]
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const JS_EXTENSIONS = new Set([".js", ".mjs"]);
const CSS_EXTENSIONS = new Set([".css"]);
const HTML_EXTENSIONS = new Set([".html"]);

/* ------------------------------------------------------------------ *
 * positions                                                           *
 * ------------------------------------------------------------------ */

function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineCol(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, col: offset - starts[low] + 1 };
}

/* ------------------------------------------------------------------ *
 * JavaScript lexer (enough to tell syntax from data)                  *
 * ------------------------------------------------------------------ */

const REGEX_PRECEDING_KEYWORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const REGEX_PRECEDING_PUNCTUATORS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>", "&&", "||", "??", "==", "===", "!=", "!==", ">=", "<=", "+=", "-=", "*=", "/=", "%="]);

function allowsRegexAfter(token) {
  if (!token) return true;
  if (REGEX_PRECEDING_KEYWORDS.has(token)) return true;
  if (REGEX_PRECEDING_PUNCTUATORS.has(token)) return true;
  return false;
}

function skipJsString(src, i) {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === quote) return j + 1;
    if (c === "\n") return j;
    j++;
  }
  return src.length;
}

function skipTemplateLiteral(src, i) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") return j + 1;
    if (c === "$" && src[j + 1] === "{") {
      j = skipBracedExpression(src, j + 2);
      continue;
    }
    j++;
  }
  return src.length;
}

function skipBracedExpression(src, start) {
  let depth = 1;
  let j = start;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      j = skipJsString(src, j);
      continue;
    }
    if (c === "`") {
      j = skipTemplateLiteral(src, j);
      continue;
    }
    if (c === "/" && src[j + 1] === "/") {
      const e = src.indexOf("\n", j);
      j = e === -1 ? src.length : e;
      continue;
    }
    if (c === "/" && src[j + 1] === "*") {
      const e = src.indexOf("*/", j + 2);
      j = e === -1 ? src.length : e + 2;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return src.length;
}

function skipRegexLiteral(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") return -1;
    if (inClass) {
      if (c === "]") inClass = false;
      j++;
      continue;
    }
    if (c === "[") {
      inClass = true;
      j++;
      continue;
    }
    if (c === "/") {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

/** Returns spans { type: comment|string|template|regex, start, end }. */
export function lexJs(src) {
  const spans = [];
  const n = src.length;
  let i = 0;
  let lastToken = "";
  while (i < n) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      const stop = e === -1 ? n : e;
      spans.push({ type: "comment", start: i, end: stop });
      i = stop;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      const stop = e === -1 ? n : e + 2;
      spans.push({ type: "comment", start: i, end: stop });
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = skipJsString(src, i);
      spans.push({ type: "string", start: i, end: stop });
      i = stop;
      lastToken = "str";
      continue;
    }
    if (ch === "`") {
      const stop = skipTemplateLiteral(src, i);
      spans.push({ type: "template", start: i, end: stop });
      i = stop;
      lastToken = "str";
      continue;
    }
    if (ch === "/") {
      if (allowsRegexAfter(lastToken)) {
        const stop = skipRegexLiteral(src, i);
        if (stop > i + 1) {
          spans.push({ type: "regex", start: i, end: stop });
          i = stop;
          lastToken = "regex";
          continue;
        }
      }
      i++;
      lastToken = "/";
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      lastToken = src.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9a-zA-Z_.]/.test(src[j])) j++;
      lastToken = "num";
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "++" || two === "--" || two === "=>") {
      lastToken = two;
      i += 2;
      continue;
    }
    lastToken = ch;
    i++;
  }
  return spans;
}

/** Replace span contents with spaces, keeping offsets and newlines intact. */
function maskSpans(text, spans, { keepRegex }) {
  const chars = text.split("");
  for (const span of spans) {
    if (keepRegex && span.type === "regex") continue;
    for (let j = span.start; j < span.end; j++) if (chars[j] !== "\n") chars[j] = " ";
  }
  return chars.join("");
}

/* ------------------------------------------------------------------ *
 * checks                                                              *
 * ------------------------------------------------------------------ */

function collectMatches(masked, regex) {
  const hits = [];
  regex.lastIndex = 0;
  let match = regex.exec(masked);
  while (match) {
    hits.push(match.index);
    if (match[0].length === 0) regex.lastIndex++;
    match = regex.exec(masked);
  }
  return hits;
}

function isInsideClassBody(masked, index) {
  const stack = [];
  for (let i = 0; i < index; i++) {
    const ch = masked[i];
    if (ch === "{") stack.push(i);
    else if (ch === "}" && stack.length > 0) stack.pop();
  }
  if (stack.length === 0) return false;
  const opener = stack[stack.length - 1];
  let boundary = opener - 1;
  while (boundary >= 0 && !";}{}".includes(masked[boundary])) boundary--;
  const header = masked.slice(boundary + 1, opener);
  return /\bclass\b/.test(header);
}

export function checkJs(source, file, starts, options, violations) {
  const spans = lexJs(source);
  const maskedForLookbehind = maskSpans(source, spans, { keepRegex: true });
  const maskedForCode = maskSpans(source, spans, { keepRegex: false });

  const push = (index, kind, message) => {
    const { line, col } = lineCol(starts, index);
    violations.push({ file, line, col, kind, message, blocking: options.blockingKinds.has(kind) });
  };

  for (const index of collectMatches(maskedForLookbehind, /\(\?<[=!]/g)) push(index, "regex_lookbehind", "lookbehind assertion — SyntaxError on JSC 2.38");

  for (const index of collectMatches(maskedForCode, /\bstatic\s*\{/g)) {
    if (isInsideClassBody(maskedForCode, index)) push(index, "class_static_block", "class static initialisation block — SyntaxError on JSC 2.38");
  }

  const modern = [
    [/\.with\s*\(/g, ".with()"],
    [/\.?toSorted\s*\(/g, "toSorted"],
    [/\.?toReversed\s*\(/g, "toReversed"],
    [/\.?toSpliced\s*\(/g, "toSpliced"],
    [/\bObject\s*\.\s*groupBy\s*\(/g, "Object.groupBy"],
    [/\bMap\s*\.\s*groupBy\s*\(/g, "Map.groupBy"],
    [/\bPromise\s*\.\s*withResolvers\s*\(/g, "Promise.withResolvers"],
  ];
  for (const [regex, name] of modern) {
    for (const index of collectMatches(maskedForCode, regex)) push(index, "modern_js_api", `${name} is not in JSC 2.38 (polyfilled by the shell)`);
  }
}

/* CSS: brace-stack scan so an @supports guard is recognised by position. */

function maskCssSpans(text) {
  const chars = text.split("");
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (let j = i; j < stop; j++) if (chars[j] !== "\n") chars[j] = " ";
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      for (let k = i; k < j; k++) if (chars[k] !== "\n") chars[k] = " ";
      i = j;
      continue;
    }
    i++;
  }
  return chars.join("");
}

export function checkCss(source, file, starts, options, violations) {
  const masked = maskCssSpans(source);
  const stack = [];
  let segmentStart = 0;
  let i = 0;

  const push = (index, kind, message) => {
    const { line, col } = lineCol(starts, index);
    violations.push({ file, line, col, kind, message, blocking: options.blockingKinds.has(kind) });
  };

  while (i < masked.length) {
    const ch = masked[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      const prelude = masked.slice(segmentStart, i).trim();
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      const isSupports = /^@supports\b/i.test(prelude);
      stack.push({
        guardsColorMix: (parent?.guardsColorMix ?? false) || (isSupports && /color-mix\s*\(/i.test(prelude)),
        guardsOklch: (parent?.guardsOklch ?? false) || (isSupports && /oklch\s*\(/i.test(prelude)),
      });
      segmentStart = i + 1;
      i++;
      continue;
    }
    if (ch === "}") {
      if (stack.length > 0) stack.pop();
      segmentStart = i + 1;
      i++;
      continue;
    }
    if (ch === ";") {
      segmentStart = i + 1;
      i++;
      continue;
    }

    const inAtPrelude = /^\s*@/.test(masked.slice(segmentStart, i));
    if (!inAtPrelude && masked.startsWith("color-mix(", i) && (i === 0 || !/[a-zA-Z0-9_-]/.test(masked[i - 1]))) {
      const guarded = stack.length > 0 && stack[stack.length - 1].guardsColorMix;
      if (!guarded) push(i, "css_unguarded_color_mix", "color-mix() outside an @supports (color: color-mix(…)) guard — dropped by JSC 2.38");
      i += "color-mix(".length;
      continue;
    }
    if (!inAtPrelude && masked.startsWith("oklch(", i) && (i === 0 || !/[a-zA-Z0-9_-]/.test(masked[i - 1]))) {
      const guarded = stack.length > 0 && stack[stack.length - 1].guardsOklch;
      if (!guarded) push(i, "css_unguarded_oklch", "oklch() outside an @supports (color: oklch(…)) guard");
      i += "oklch(".length;
      continue;
    }
    i++;
  }

  // MQ4 range syntax, outside comments/strings.
  for (const index of collectMatches(masked, /\(\s*(?:width|height|inline-size|block-size)\s*(?:>=|<=|>|<)\s*-?[0-9.]/gi)) {
    push(index, "css_media_range", "MQ4 range media query — unparseable for JSC 2.38");
  }
  for (const index of collectMatches(masked, /\(\s*-?[0-9.]+[a-z%]*\s*(?:>=|<=|>|<)\s*(?:width|height|inline-size|block-size)\s*\)/gi)) {
    push(index, "css_media_range", "MQ4 range media query — unparseable for JSC 2.38");
  }
}

/** Inline <script>/<style> in an HTML shell go through the same checks. */
export function checkHtml(source, file, starts, options, violations) {
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of source.matchAll(scriptRegex)) {
    const body = match[1];
    if (!body.trim()) continue;
    const offset = match.index + match[0].indexOf(body);
    const nested = [];
    checkJs(body, file, lineStartsOf(body), options, nested);
    for (const violation of nested) {
      const absolute = offset + offsetOfLineCol(body, violation.line, violation.col);
      const { line, col } = lineCol(starts, absolute);
      violations.push({ ...violation, line, col });
    }
  }
  const styleRegex = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  for (const match of source.matchAll(styleRegex)) {
    const body = match[1];
    if (!body.trim()) continue;
    const offset = match.index + match[0].indexOf(body);
    const nested = [];
    checkCss(body, file, lineStartsOf(body), options, nested);
    for (const violation of nested) {
      const absolute = offset + offsetOfLineCol(body, violation.line, violation.col);
      const { line, col } = lineCol(starts, absolute);
      violations.push({ ...violation, line, col });
    }
  }
}

function offsetOfLineCol(text, line, col) {
  let offset = 0;
  let current = 1;
  while (current < line) {
    const next = text.indexOf("\n", offset);
    if (next === -1) break;
    offset = next + 1;
    current++;
  }
  return offset + col - 1;
}

/* ------------------------------------------------------------------ *
 * driver                                                              *
 * ------------------------------------------------------------------ */

const BLOCKING_ALWAYS = ["regex_lookbehind", "class_static_block", "css_unguarded_color_mix", "css_media_range"];
const WARNING_ALWAYS = ["modern_js_api"];

function parseArgs(argv) {
  const args = { dir: "dist-kylin", json: false, strictOklch: false, strictModernApi: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir") args.dir = argv[++i];
    else if (arg.startsWith("--dir=")) args.dir = arg.slice("--dir=".length);
    else if (arg === "--json") args.json = true;
    else if (arg === "--strict-oklch") args.strictOklch = true;
    else if (arg === "--strict-modern-api") args.strictModernApi = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function walkFiles(dir) {
  const out = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

export function verify(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("usage: node scripts/kylin/verify-web-compat.mjs [--dir dist-kylin] [--json] [--strict-oklch] [--strict-modern-api]");
    return 0;
  }
  const dir = path.resolve(process.cwd(), args.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`verify-web-compat: --dir ${args.dir} is not a directory`);
    return 1;
  }

  const blockingKinds = new Set(BLOCKING_ALWAYS);
  if (args.strictOklch) blockingKinds.add("css_unguarded_oklch");
  if (args.strictModernApi) blockingKinds.add("modern_js_api");
  const options = { blockingKinds };

  const violations = [];
  const scanned = { js: 0, css: 0, html: 0 };
  for (const file of walkFiles(dir)) {
    const relative = path.relative(process.cwd(), file).split(path.sep).join("/");
    const extension = path.extname(file).toLowerCase();
    let source;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const starts = lineStartsOf(source);
    if (JS_EXTENSIONS.has(extension)) {
      scanned.js++;
      checkJs(source, relative, starts, options, violations);
    } else if (CSS_EXTENSIONS.has(extension)) {
      scanned.css++;
      checkCss(source, relative, starts, options, violations);
    } else if (HTML_EXTENSIONS.has(extension)) {
      scanned.html++;
      checkHtml(source, relative, starts, options, violations);
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);

  const counts = {};
  for (const violation of violations) counts[violation.kind] = (counts[violation.kind] ?? 0) + 1;
  for (const kind of [...BLOCKING_ALWAYS, ...WARNING_ALWAYS, "css_unguarded_oklch"]) counts[kind] = counts[kind] ?? 0;
  const blocking = violations.filter((violation) => violation.blocking);

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          pass: blocking.length === 0,
          dir: args.dir,
          strict: { oklch: args.strictOklch, modernApi: args.strictModernApi },
          scanned,
          counts,
          blocking: blocking.length,
          violations,
        },
        null,
        2,
      ),
    );
  } else {
    for (const violation of violations) {
      const tag = violation.blocking ? "FAIL" : "warn";
      console.log(`${violation.file}:${violation.line}:${violation.col} ${violation.kind} [${tag}] ${violation.message}`);
    }
  }
  const summary = Object.entries(counts)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(" ");
  console.error(`verify-web-compat: scanned ${scanned.js} js / ${scanned.css} css / ${scanned.html} html in ${args.dir}`);
  console.error(`verify-web-compat: ${summary}`);
  console.error(`verify-web-compat: ${blocking.length === 0 ? "PASS" : "FAIL"}`);
  return blocking.length === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) process.exitCode = verify(process.argv.slice(2));

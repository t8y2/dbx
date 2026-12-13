export const VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN = 4096;
export const VIRTUAL_FK_MAX_PATTERN_WILDCARDS = 4;
export const VIRTUAL_FK_DEFAULT_MAX_UNBOUND_EXPANSION = 16;

type PatternToken = { kind: "literal"; text: string } | { kind: "range"; start: number; end: number; min: number; max: number; padWidth: number } | { kind: "enum"; values: string[] } | { kind: "wildcard" };

interface CompiledVirtualForeignKeyPattern {
  raw: string;
  isPattern: boolean;
  tokens: PatternToken[];
  placeholderCount: number;
  hasWildcard: boolean;
}

export interface VirtualForeignKeyPatternMatch {
  matched: true;
  captures: string[];
}

export interface VirtualForeignKeyShardSuggestion {
  pattern: string;
  matchedCount: number;
}

const DIGITS_ONLY_RE = /^\d+$/;
const ESCAPE_REGEX_RE = /[.*+?^${}()|[\]\\]/g;

function escapeRegexLiteral(text: string): string {
  return text.replace(ESCAPE_REGEX_RE, "\\$&");
}

function parseBraceExpression(body: string): PatternToken | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.includes("{") || trimmed.includes("}") || trimmed.includes("$") || trimmed.includes("*")) {
    return null;
  }

  const rangeSepIndex = trimmed.indexOf("..");
  if (rangeSepIndex >= 0) {
    if (trimmed.indexOf("..", rangeSepIndex + 2) >= 0) return null;
    const startRaw = trimmed.slice(0, rangeSepIndex).trim();
    const endRaw = trimmed.slice(rangeSepIndex + 2).trim();
    if (!DIGITS_ONLY_RE.test(startRaw) || !DIGITS_ONLY_RE.test(endRaw)) return null;
    const start = Number.parseInt(startRaw, 10);
    const end = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    const min = Math.min(start, end);
    const max = Math.max(start, end);
    if (max - min + 1 > VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN) return null;
    const padded = (startRaw.length > 1 && startRaw.startsWith("0")) || (endRaw.length > 1 && endRaw.startsWith("0"));
    const padWidth = padded ? Math.max(startRaw.length, endRaw.length) : 0;
    return { kind: "range", start, end, min, max, padWidth };
  }

  const rawValues = trimmed.split(",").map((item) => item.trim());
  if (rawValues.length === 0 || rawValues.length > VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN) return null;
  const values: string[] = [];
  const seen = new Set<string>();
  for (const item of rawValues) {
    if (!item) return null;
    if (!seen.has(item)) {
      seen.add(item);
      values.push(item);
    }
  }
  return { kind: "enum", values };
}

function compilePattern(pattern: string): CompiledVirtualForeignKeyPattern | null {
  const raw = pattern.trim();
  if (!raw) return null;

  const tokens: PatternToken[] = [];
  let literalBuf = "";
  let placeholderCount = 0;
  let wildcardCount = 0;
  let hasNonWildcardContent = false;

  const flushLiteral = () => {
    if (literalBuf.length > 0) {
      tokens.push({ kind: "literal", text: literalBuf });
      hasNonWildcardContent = true;
      literalBuf = "";
    }
  };

  let index = 0;
  while (index < raw.length) {
    const ch = raw[index]!;

    // ShardingSphere Groovy inline expression: ${...} or $->{...}
    const isDollarBrace = ch === "$" && raw[index + 1] === "{";
    const isArrowBrace = ch === "$" && raw.slice(index, index + 4) === "$->{";
    if (isDollarBrace || isArrowBrace) {
      flushLiteral();
      const openLen = isArrowBrace ? 4 : 2;
      const closeIndex = raw.indexOf("}", index + openLen);
      if (closeIndex < 0) return null;
      const body = raw.slice(index + openLen, closeIndex);
      const token = parseBraceExpression(body);
      if (!token) return null;
      tokens.push(token);
      placeholderCount += 1;
      hasNonWildcardContent = true;
      index = closeIndex + 1;
      continue;
    }

    if (ch === "{" || ch === "}") {
      return null;
    }

    if (ch === "*") {
      flushLiteral();
      // Collapse consecutive `*` into a single wildcard token
      if (tokens[tokens.length - 1]?.kind !== "wildcard") {
        wildcardCount += 1;
        if (wildcardCount > VIRTUAL_FK_MAX_PATTERN_WILDCARDS) return null;
        tokens.push({ kind: "wildcard" });
        placeholderCount += 1;
      }
      index += 1;
      continue;
    }

    literalBuf += ch;
    index += 1;
  }

  flushLiteral();

  if (!hasNonWildcardContent) return null;

  return {
    raw,
    isPattern: placeholderCount > 0,
    tokens,
    placeholderCount,
    hasWildcard: wildcardCount > 0,
  };
}

export function isVirtualForeignKeyPattern(value: string | undefined | null): boolean {
  if (!value) return false;
  return value.includes("${") || value.includes("$->{") || value.includes("*");
}

export function isValidVirtualForeignKeyPattern(value: string | undefined | null): boolean {
  if (!value || !value.trim()) return false;
  return compilePattern(value) !== null;
}

function formatRangeValue(value: number, padWidth: number): string {
  const str = String(value);
  return padWidth > 0 ? str.padStart(padWidth, "0") : str;
}

function tokenMatchesCapture(token: PatternToken, capture: string, caseSensitive: boolean): string | null {
  if (token.kind === "range") {
    if (!DIGITS_ONLY_RE.test(capture)) return null;
    const numeric = Number.parseInt(capture, 10);
    if (!Number.isSafeInteger(numeric) || numeric < token.min || numeric > token.max) return null;
    return formatRangeValue(numeric, token.padWidth);
  }
  if (token.kind === "enum") {
    if (caseSensitive) {
      return token.values.includes(capture) ? capture : null;
    }
    const lower = capture.toLowerCase();
    return token.values.find((entry) => entry.toLowerCase() === lower) ?? null;
  }
  if (token.kind === "wildcard") {
    return capture;
  }
  return null;
}

function tokenMatchesExactShardSegment(token: Extract<PatternToken, { kind: "range" }>, segment: string): boolean {
  if (!DIGITS_ONLY_RE.test(segment)) return false;
  if (token.padWidth > 0) {
    if (segment.length !== token.padWidth) return false;
  } else if (segment.length > 1 && segment.startsWith("0")) {
    return false;
  }
  const numeric = Number.parseInt(segment, 10);
  return Number.isSafeInteger(numeric) && numeric >= token.min && numeric <= token.max;
}

export function matchVirtualForeignKeyPattern(pattern: string, concreteName: string, caseSensitive: boolean): VirtualForeignKeyPatternMatch | null {
  const trimmedName = concreteName.trim();
  if (!trimmedName) return null;

  const compiled = compilePattern(pattern);
  if (!compiled) return null;

  if (!compiled.isPattern) {
    const matched = caseSensitive ? compiled.raw === trimmedName : compiled.raw.toLowerCase() === trimmedName.toLowerCase();
    return matched ? { matched: true, captures: [] } : null;
  }

  const regexParts: string[] = ["^"];
  const placeholderTokens: PatternToken[] = [];
  for (const token of compiled.tokens) {
    if (token.kind === "literal") {
      regexParts.push(escapeRegexLiteral(token.text));
    } else if (token.kind === "range") {
      placeholderTokens.push(token);
      regexParts.push(token.padWidth > 0 ? `(\\d{${token.padWidth}})` : "(\\d+)");
    } else if (token.kind === "enum") {
      placeholderTokens.push(token);
      const sorted = [...token.values].sort((a, b) => b.length - a.length);
      regexParts.push(`(${sorted.map(escapeRegexLiteral).join("|")})`);
    } else {
      placeholderTokens.push(token);
      regexParts.push("(.*?)");
    }
  }
  regexParts.push("$");

  const regex = new RegExp(regexParts.join(""), caseSensitive ? "" : "i");
  const match = regex.exec(trimmedName);
  if (!match) return null;

  const captures: string[] = [];
  for (let i = 0; i < placeholderTokens.length; i += 1) {
    const token = placeholderTokens[i]!;
    const captured = match[i + 1] ?? "";
    if (token.kind === "range" && !tokenMatchesExactShardSegment(token, captured)) {
      return null;
    }
    captures.push(captured);
  }

  return { matched: true, captures };
}

function expandFinitePattern(compiled: CompiledVirtualForeignKeyPattern, maxExpansion: number): string[] {
  if (compiled.hasWildcard) return [];
  let total = 1;
  for (const token of compiled.tokens) {
    if (token.kind === "range") {
      const count = token.max - token.min + 1;
      total *= count;
      if (total > maxExpansion) return [];
    } else if (token.kind === "enum") {
      total *= token.values.length;
      if (total > maxExpansion) return [];
    }
  }

  let acc: string[] = [""];
  for (const token of compiled.tokens) {
    if (token.kind === "literal") {
      acc = acc.map((prefix) => prefix + token.text);
    } else if (token.kind === "range") {
      const values: string[] = [];
      const step = token.start <= token.end ? 1 : -1;
      for (let current = token.start; step > 0 ? current <= token.end : current >= token.end; current += step) {
        values.push(formatRangeValue(current, token.padWidth));
      }
      acc = acc.flatMap((prefix) => values.map((value) => prefix + value));
    } else if (token.kind === "enum") {
      acc = acc.flatMap((prefix) => token.values.map((value) => prefix + value));
    }
  }
  return acc;
}

export function resolveVirtualForeignKeyPatternTargets(targetPattern: string, sourceCaptures: readonly string[], options?: { caseSensitive?: boolean; maxUnboundExpansion?: number }): string[] {
  const compiled = compilePattern(targetPattern);
  if (!compiled) return [];

  if (!compiled.isPattern) {
    return [compiled.raw];
  }

  const caseSensitive = options?.caseSensitive ?? true;
  const maxUnboundExpansion = options?.maxUnboundExpansion ?? VIRTUAL_FK_DEFAULT_MAX_UNBOUND_EXPANSION;

  // Co-sharded binding table: substitute source shard captures into target placeholders 1:1
  if (compiled.placeholderCount > 0 && compiled.placeholderCount === sourceCaptures.length) {
    let captureIdx = 0;
    let built = "";
    for (const token of compiled.tokens) {
      if (token.kind === "literal") {
        built += token.text;
      } else {
        const bound = tokenMatchesCapture(token, sourceCaptures[captureIdx] ?? "", caseSensitive);
        if (bound === null) return [];
        built += bound;
        captureIdx += 1;
      }
    }
    return [built];
  }

  // Literal source -> small finite enumerable sharded target (e.g. reverse jump from broadcast/single parent)
  if (sourceCaptures.length === 0 && maxUnboundExpansion > 0) {
    return expandFinitePattern(compiled, maxUnboundExpansion);
  }

  return [];
}

export function countMatchingNamesForPattern(pattern: string, candidates: readonly string[], caseSensitive: boolean): number {
  if (!isValidVirtualForeignKeyPattern(pattern)) return 0;
  let count = 0;
  for (const name of candidates) {
    if (matchVirtualForeignKeyPattern(pattern, name, caseSensitive)) count += 1;
  }
  return count;
}

export function findFirstMatchingNameForPattern(pattern: string, candidates: readonly string[], caseSensitive: boolean): string | undefined {
  if (!isValidVirtualForeignKeyPattern(pattern)) return undefined;
  for (const name of candidates) {
    if (matchVirtualForeignKeyPattern(pattern, name, caseSensitive)) return name;
  }
  return undefined;
}

const TRAILING_SHARD_SUFFIX_RE = /^(.*?[_-])(\d+)$/;
const TRAILING_DIGITS_RE = /^(.+?)(\d+)$/;

export function suggestShardPatternFromTableName(tableName: string, siblingNames: readonly string[], caseSensitive = true): VirtualForeignKeyShardSuggestion | null {
  const trimmed = tableName.trim();
  if (!trimmed) return null;

  const suffixMatch = TRAILING_SHARD_SUFFIX_RE.exec(trimmed) ?? TRAILING_DIGITS_RE.exec(trimmed);
  if (!suffixMatch) return null;

  const prefix = suffixMatch[1]!;
  const prefixKey = caseSensitive ? prefix : prefix.toLowerCase();

  const entries = new Map<number, string>();
  const allCandidates = siblingNames.includes(trimmed) ? siblingNames : [trimmed, ...siblingNames];
  for (const candidate of allCandidates) {
    const name = candidate.trim();
    if (!name) continue;
    const candidatePrefix = name.slice(0, prefix.length);
    const candidateRest = name.slice(prefix.length);
    if ((caseSensitive ? candidatePrefix : candidatePrefix.toLowerCase()) !== prefixKey) continue;
    if (!DIGITS_ONLY_RE.test(candidateRest)) continue;
    const numeric = Number.parseInt(candidateRest, 10);
    if (!Number.isSafeInteger(numeric)) continue;
    if (!entries.has(numeric)) {
      entries.set(numeric, candidateRest);
    }
  }

  if (entries.size < 2) return null;

  const sortedNumbers = [...entries.keys()].sort((a, b) => a - b);
  const orderedRaw = sortedNumbers.map((num) => entries.get(num)!);
  const firstLen = orderedRaw[0]!.length;
  const uniformlyPadded = firstLen > 1 && orderedRaw.every((raw) => raw.length === firstLen) && orderedRaw.some((raw) => raw.startsWith("0"));

  const isContiguous = sortedNumbers.every((num, idx) => idx === 0 || num === sortedNumbers[idx - 1]! + 1);
  if (isContiguous && sortedNumbers.length <= VIRTUAL_FK_MAX_PATTERN_RANGE_SPAN) {
    const first = uniformlyPadded ? orderedRaw[0]! : String(sortedNumbers[0]!);
    const last = uniformlyPadded ? orderedRaw[orderedRaw.length - 1]! : String(sortedNumbers[sortedNumbers.length - 1]!);
    return {
      pattern: `${prefix}\${${first}..${last}}`,
      matchedCount: entries.size,
    };
  }

  if (sortedNumbers.length <= 32) {
    return {
      pattern: `${prefix}\${${orderedRaw.join(",")}}`,
      matchedCount: entries.size,
    };
  }

  return {
    pattern: `${prefix}*`,
    matchedCount: entries.size,
  };
}

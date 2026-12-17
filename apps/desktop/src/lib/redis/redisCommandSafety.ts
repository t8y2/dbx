import { isRedisMonitorCommand } from "./redisMonitor";
import { isRedisCommentLine, tokenizeRedisLine } from "./redisCommandTokenizer";

export type RedisCommandSafety = "allowed" | "write" | "confirm" | "blocked";

const BLOCKED_COMMANDS = new Set(["KEYS", "FLUSHALL", "FLUSHDB", "SHUTDOWN", "CONFIG", "SAVE", "BGSAVE", "SLAVEOF", "REPLICAOF", "MIGRATE", "MODULE", "SCRIPT", "EVAL", "EVALSHA"]);

// Explicit allowlist matching the backend's read-command classification.
// Unknown commands fall through to "blocked" (fail-closed).
const ALLOWED_COMMANDS = new Set([
  "GET",
  "MGET",
  "GETRANGE",
  "GETBIT",
  "GETSET",
  "GETDEL",
  "GETEX",
  "HEXISTS",
  "HGET",
  "HGETALL",
  "HKEYS",
  "HLEN",
  "HMGET",
  "HRANDFIELD",
  "HSCAN",
  "HSTRLEN",
  "HPTTL",
  "HTTL",
  "HVALS",
  "LINDEX",
  "LLEN",
  "LPOS",
  "LRANGE",
  "SCARD",
  "SDIFF",
  "SINTER",
  "SINTERCARD",
  "SISMEMBER",
  "SMEMBERS",
  "SMISMEMBER",
  "SRANDMEMBER",
  "SSCAN",
  "STRLEN",
  "SUBSTR",
  "TYPE",
  "EXISTS",
  "TTL",
  "PTTL",
  "OBJECT",
  "ZCARD",
  "ZCOUNT",
  "ZDIFF",
  "ZINTER",
  "ZINTERCARD",
  "ZLEXCOUNT",
  "ZMSCORE",
  "ZRANDMEMBER",
  "ZRANGE",
  "ZRANGEBYLEX",
  "ZRANGEBYSCORE",
  "ZRANK",
  "ZREVRANGE",
  "ZREVRANGEBYLEX",
  "ZREVRANGEBYSCORE",
  "ZREVRANK",
  "ZSCAN",
  "ZSCORE",
  "ZUNION",
  "XINFO",
  "XLEN",
  "XPENDING",
  "XRANGE",
  "XREVRANGE",
  "XREAD",
  "PFCOUNT",
  "GEOHASH",
  "GEOPOS",
  "GEODIST",
  "GEOSEARCH",
  "GEORADIUS_RO",
  "GEORADIUSBYMEMBER_RO",
  "DBSIZE",
  "LASTSAVE",
  "TIME",
  "PING",
  "ECHO",
  "WAIT",
  "WAITAOF",
  "ROLE",
  "COMMAND",
  "INFO",
  "SLOWLOG",
  "SCAN",
  "RANDOMKEY",
  "JSON.GET",
  "JSON.MGET",
  "JSON.OBJKEYS",
  "JSON.OBJLEN",
  "JSON.STRLEN",
  "JSON.TYPE",
  "JSON.ARRINDEX",
  "JSON.ARRLEN",
  "JSON.RESP",
  "FT.INFO",
  "FT.SEARCH",
  "FT.AGGREGATE",
  "FT.SPELLCHECK",
  "FT.SYNDUMP",
  "FT.TAGVALS",
  "FT.DICTDUMP",
  "FT.EXPLAIN",
  "FT.EXPLAINCLI",
  "FT.PROFILE",
  "BF.EXISTS",
  "BF.INFO",
  "BF.CARD",
  "BF.MEXISTS",
  "CF.EXISTS",
  "CF.INFO",
  "CF.COUNT",
  "CF.MEXISTS",
  "CMS.INFO",
  "CMS.QUERY",
  "TS.GET",
  "TS.INFO",
  "TS.MGET",
  "TS.MRANGE",
  "TS.QUERYINDEX",
  "TS.RANGE",
  "TDIGEST.BYRANK",
  "TDIGEST.BYREVRANK",
  "TDIGEST.CDF",
  "TDIGEST.INFO",
  "TDIGEST.MAX",
  "TDIGEST.MIN",
  "TDIGEST.QUANTILE",
  "TDIGEST.RANK",
  "TDIGEST.REVRANK",
  "TDIGEST.TRIMMED_MEAN",
  "TOPK.INFO",
  "TOPK.LIST",
  "TOPK.QUERY",
]);

const CONFIRM_COMMANDS = new Set([
  "DEL",
  "UNLINK",
  "EXPIRE",
  "EXPIREAT",
  "PEXPIRE",
  "PEXPIREAT",
  "RENAME",
  "RENAMENX",
  "GETDEL",
  "HDEL",
  "HEXPIRE",
  "HEXPIREAT",
  "HPEXPIRE",
  "HPEXPIREAT",
  "HPERSIST",
  "JSON.ARRPOP",
  "JSON.ARRTRIM",
  "JSON.CLEAR",
  "JSON.DEL",
  "JSON.FORGET",
  "BLMOVE",
  "BLMPOP",
  "BLPOP",
  "BRPOP",
  "BRPOPLPUSH",
  "LPOP",
  "LMOVE",
  "LMPOP",
  "RPOP",
  "RPOPLPUSH",
  "LREM",
  "LTRIM",
  "SPOP",
  "SREM",
  "ZREM",
  "ZPOPMAX",
  "ZPOPMIN",
  "ZMPOP",
  "BZMPOP",
  "BZPOPMAX",
  "BZPOPMIN",
  "ZREMRANGEBYLEX",
  "ZREMRANGEBYRANK",
  "ZREMRANGEBYSCORE",
  "XDEL",
  "XTRIM",
  "MOVE",
  "SORT",
  "SDIFFSTORE",
  "SINTERSTORE",
  "SUNIONSTORE",
  "ZDIFFSTORE",
  "ZINTERSTORE",
  "ZRANGESTORE",
  "ZUNIONSTORE",
  "PFMERGE",
  "GEOSEARCHSTORE",
]);

const WRITE_COMMANDS = new Set([
  "APPEND",
  "BITFIELD",
  "BITOP",
  "COPY",
  "DECR",
  "DECRBY",
  "GEOADD",
  "GEORADIUS",
  "GEORADIUSBYMEMBER",
  "GETSET",
  "INCR",
  "INCRBY",
  "INCRBYFLOAT",
  "SET",
  "SETEX",
  "PSETEX",
  "SETNX",
  "SETRANGE",
  "MSET",
  "MSETNX",
  "PERSIST",
  "HSET",
  "HMSET",
  "HINCRBY",
  "HINCRBYFLOAT",
  "HSETNX",
  "LINSERT",
  "LSET",
  "LMOVE",
  "LPUSH",
  "LPUSHX",
  "PFADD",
  "RPUSH",
  "RPUSHX",
  "RESTORE",
  "SADD",
  "ZADD",
  "ZINCRBY",
  "SETBIT",
  "XADD",
  "XACK",
  "XAUTOCLAIM",
  "XCLAIM",
  "XSETID",
]);

export function firstRedisCommandToken(command: string): string {
  const trimmed = command.trimStart();
  if (!trimmed) return "";

  const quote = trimmed[0] === '"' || trimmed[0] === "'" ? trimmed[0] : "";
  let token = "";
  let escaping = false;
  for (let i = quote ? 1 : 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaping) {
      token += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\") {
      escaping = true;
      continue;
    }
    if (quote && ch === quote) break;
    if (!quote && /\s/.test(ch)) break;
    token += ch;
  }
  return token.toUpperCase();
}

export function classifyRedisCommandSafety(command: string): RedisCommandSafety {
  if (isRedisMonitorCommand(command)) return "allowed";
  return classifyRedisCommandTokensSafety(tokenizeRedisLine(command).argv.map((token) => token.value.toUpperCase()));
}

/**
 * Classify a command by its upper-cased argv tokens. A user override may target
 * either the whole command (`KEYS`) or a two-token subcommand (`CONFIG GET`);
 * the specific `MAIN SUB` key wins over the bare `MAIN` key. Without an
 * override the built-in order applies: blocked → confirm → write → allowed,
 * with unknown commands failing closed to "blocked" (matching the backend
 * classification which rejects unrecognized commands).
 */
export function classifyRedisCommandTokensSafety(argvUpper: readonly string[]): RedisCommandSafety {
  if (argvUpper.length === 0) return "blocked";
  const override = lookupRedisSafetyOverrideLevel(argvUpper);
  if (override) return override;
  return classifyRedisCommandTokenSafetyBuiltin(argvUpper[0]);
}

/** Built-in classification of a single token, ignoring user overrides. */
function classifyRedisCommandTokenSafetyBuiltin(token: string): RedisCommandSafety {
  if (BLOCKED_COMMANDS.has(token)) return "blocked";
  if (CONFIRM_COMMANDS.has(token)) return "confirm";
  if (WRITE_COMMANDS.has(token)) return "write";
  if (ALLOWED_COMMANDS.has(token)) return "allowed";
  return "blocked";
}

/**
 * Classify a single (upper-cased) command token with user overrides applied.
 * Kept for single-token consumers (tests, dialogs); execution paths use the
 * argv-aware `classifyRedisCommandTokensSafety`.
 */
export function classifyRedisCommandTokenSafety(token: string): RedisCommandSafety {
  const normalized = normalizeRedisSafetyCommandName(token);
  const override = REDIS_SAFETY_OVERRIDES.get(normalized);
  if (override) return override;
  return classifyRedisCommandTokenSafetyBuiltin(normalized);
}

/**
 * Normalize a user-entered command name the same way the classifier upper-cases
 * the first token: trim, drop trailing semicolons and collapse inner whitespace
 * (so `config  get` and `CONFIG GET` resolve to the same override entry).
 */
export function normalizeRedisSafetyCommandName(name: string): string {
  return name
    .trim()
    .replace(/;+\s*$/, "")
    .toUpperCase()
    .replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// User-defined safety overrides (issue #16761: view/modify dangerous commands)
// ---------------------------------------------------------------------------
// Overrides are stored as plain records (`command name → safety level`) in the
// editor settings and registered here so every consumer of the classifier —
// execution gating, editor diagnostics, the console and read-only write
// detection — sees the same customized rules. The map is module state because
// the safety sets above are module constants too; the settings store pushes
// updates through `setRedisSafetyOverrides` on load and on every change.

let REDIS_SAFETY_OVERRIDES: Map<string, RedisCommandSafety> = new Map();

/** Safety levels a user override may assign. */
export const REDIS_OVERRIDE_SAFETY_LEVELS: readonly RedisCommandSafety[] = ["allowed", "write", "confirm", "blocked"];

function isRedisSafetyOverrideValue(value: unknown): value is string {
  return typeof value === "string";
}

/**
 * Replace the active override map. Accepts the raw persisted record shape;
 * malformed entries are dropped individually instead of throwing so a
 * corrupted settings file can never break command execution.
 */
export function setRedisSafetyOverrides(overrides: unknown): void {
  const next = new Map<string, RedisCommandSafety>();
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [rawName, rawLevel] of Object.entries(overrides as Record<string, unknown>)) {
      if (!isRedisSafetyOverrideValue(rawLevel)) continue;
      const name = normalizeRedisSafetyCommandName(rawName);
      const level = rawLevel as RedisCommandSafety;
      if (!name || name.length > 64 || !REDIS_OVERRIDE_SAFETY_LEVELS.includes(level)) continue;
      next.set(name, level);
    }
  }
  REDIS_SAFETY_OVERRIDES = next;
}

/** Current overrides as a plain record (for persisting back to settings). */
export function getRedisSafetyOverrides(): Record<string, RedisCommandSafety> {
  return Object.fromEntries(REDIS_SAFETY_OVERRIDES);
}

/** True when the given (upper-cased) command has a user override (main or `MAIN SUB`). */
export function hasRedisSafetyOverride(commandOrTokens: string | readonly string[]): boolean {
  return lookupRedisSafetyOverrideLevel(typeof commandOrTokens === "string" ? tokenizeRedisLine(commandOrTokens).argv.map((token) => token.value.toUpperCase()) : commandOrTokens) !== undefined;
}

/**
 * Resolve the effective override for an upper-cased argv: try the exact
 * `MAIN SUB ...` prefix key (two tokens) first, then the bare `MAIN` key.
 * Exported for the editor diagnostics which combine it with the resolved
 * command-table spec (`override ?? spec.safety`).
 */
export function lookupRedisSafetyOverrideLevel(argvUpper: readonly string[]): RedisCommandSafety | undefined {
  if (argvUpper.length >= 2) {
    const subKey = normalizeRedisSafetyCommandName(`${argvUpper[0]} ${argvUpper[1]}`);
    const subOverride = REDIS_SAFETY_OVERRIDES.get(subKey);
    if (subOverride) return subOverride;
  }
  return REDIS_SAFETY_OVERRIDES.get(argvUpper[0]);
}

/**
 * Whether executing this command may skip the backend safety check. Returns
 * true only when the user explicitly re-leveled a command that the backend
 * would block (built-in blocked or unrecognized): the backend still applies
 * its own classification and the skip flag is per-command, so read-only
 * connections and MCP policies keep blocking it server-side. Overriding a
 * command the backend already allows or merely confirms needs no skip.
 */
export function shouldSkipRedisSafetyCheck(command: string): boolean {
  if (isRedisMonitorCommand(command) || isRedisCommentLine(command)) return false;
  const argvUpper = tokenizeRedisLine(command).argv.map((token) => token.value.toUpperCase());
  if (argvUpper.length === 0) return false;
  if (!hasRedisSafetyOverride(argvUpper)) return false;
  const backendBlocks = classifyRedisCommandTokenSafetyBuiltin(argvUpper[0]) === "blocked";
  if (!backendBlocks) return false;
  return lookupRedisSafetyOverrideLevel(argvUpper) !== "blocked";
}

import assert from "node:assert/strict";
import { test } from "vitest";
import { classifyRedisCommandSafety, classifyRedisCommandTokenSafety, normalizeRedisSafetyCommandName, setRedisSafetyOverrides, getRedisSafetyOverrides, shouldSkipRedisSafetyCheck, hasRedisSafetyOverride } from "../../apps/desktop/src/lib/redis/redisCommandSafety.ts";

test("classifies normal Redis writes separately from destructive commands", () => {
  assert.equal(classifyRedisCommandSafety("SET session:1 value"), "write");
  assert.equal(classifyRedisCommandSafety("HSET hash field value"), "write");
  assert.equal(classifyRedisCommandSafety("LPUSH queue value"), "write");
  assert.equal(classifyRedisCommandSafety("DEL session:1"), "confirm");
  assert.equal(classifyRedisCommandSafety("FLUSHDB"), "blocked");
  assert.equal(classifyRedisCommandSafety("KEYS *"), "blocked");
  assert.equal(classifyRedisCommandSafety("GET session:1"), "allowed");
});

test("user overrides re-level built-in classifications (issue #16761)", () => {
  try {
    // KEYS 默认拦截 → 用户放行。
    setRedisSafetyOverrides({ KEYS: "allowed" });
    assert.equal(classifyRedisCommandSafety("KEYS *"), "allowed");
    assert.equal(classifyRedisCommandTokenSafety("KEYS"), "allowed");
    // DEL 默认确认 → 用户升级为拦截。
    setRedisSafetyOverrides({ DEL: "blocked" });
    assert.equal(classifyRedisCommandSafety("DEL session:1"), "blocked");
    // GET 默认放行 → 用户升级为确认。
    setRedisSafetyOverrides({ GET: "confirm" });
    assert.equal(classifyRedisCommandSafety("GET session:1"), "confirm");
    // 覆盖优先于全部内置档位。
    setRedisSafetyOverrides({ FLUSHALL: "allowed" });
    assert.equal(classifyRedisCommandSafety("FLUSHALL"), "allowed");
  } finally {
    setRedisSafetyOverrides({});
  }
});

test("override normalization trims, upper-cases and collapses whitespace", () => {
  assert.equal(normalizeRedisSafetyCommandName("  keys  "), "KEYS");
  assert.equal(normalizeRedisSafetyCommandName("config get;"), "CONFIG GET");
  assert.equal(normalizeRedisSafetyCommandName("config  \t get"), "CONFIG GET");
  // 命名归一化后与分类查找一致。
  setRedisSafetyOverrides({ "config  get": "allowed" });
  try {
    assert.equal(classifyRedisCommandSafety("config get maxmemory"), "allowed");
    assert.equal(classifyRedisCommandTokenSafety("CONFIG GET"), "allowed");
    assert.equal(hasRedisSafetyOverride("config get"), true);
  } finally {
    setRedisSafetyOverrides({});
  }
});

test("malformed overrides are dropped instead of breaking classification", () => {
  setRedisSafetyOverrides({ OK: "not-a-level", BAD: 42, "": "allowed", SUB: "write" } as unknown as Record<string, string>);
  try {
    assert.deepEqual(getRedisSafetyOverrides(), { SUB: "write" });
    assert.equal(classifyRedisCommandTokenSafety("SUB"), "write");
    // 非法整体输入 → 清空。
    setRedisSafetyOverrides(null);
    setRedisSafetyOverrides([["KEYS", "allowed"]] as unknown as Record<string, string>);
    assert.deepEqual(getRedisSafetyOverrides(), {});
    // 内置分类不受影响。
    assert.equal(classifyRedisCommandSafety("KEYS *"), "blocked");
  } finally {
    setRedisSafetyOverrides({});
  }
});

test("shouldSkipRedisSafetyCheck only applies to downgraded blocked commands", () => {
  try {
    // 无覆盖：一切照旧（批量开关由调用方控制）。
    assert.equal(shouldSkipRedisSafetyCheck("KEYS *"), false);
    assert.equal(shouldSkipRedisSafetyCheck("FLUSHALL"), false);
    // 放行原拦截命令 → 该命令可跳过后端拦截。
    setRedisSafetyOverrides({ KEYS: "allowed" });
    assert.equal(shouldSkipRedisSafetyCheck("keys *"), true);
    // 升级（确认/拦截）或覆盖非拦截命令 → 不产生 skip。
    setRedisSafetyOverrides({ DEL: "blocked", GET: "confirm", PING: "write" });
    assert.equal(shouldSkipRedisSafetyCheck("DEL k"), false);
    assert.equal(shouldSkipRedisSafetyCheck("GET k"), false);
    assert.equal(shouldSkipRedisSafetyCheck("PING"), false);
    // 注释行与空命令不产生 skip。
    assert.equal(shouldSkipRedisSafetyCheck("-- KEYS *"), false);
    assert.equal(shouldSkipRedisSafetyCheck("   "), false);
  } finally {
    setRedisSafetyOverrides({});
  }
});

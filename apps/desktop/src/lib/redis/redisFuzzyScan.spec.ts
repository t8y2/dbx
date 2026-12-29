import { describe, expect, it, vi } from "vitest";
import { scanRedisFuzzyPage } from "./redisFuzzyScan";

const batch = (cursor: number, total = 0) => ({ cursor, total_keys: total, keys: [] });
const page = { cursor: 0, totalKeys: 0, current: () => true };

describe("Redis fuzzy key pages", () => {
  it("publishes each round before requesting another and stops after 500 new in-scope keys", async () => {
    const cursors: number[] = [];
    const budget = { total: 50, remaining: 50 };
    const scan = vi.fn(async (cursor: number) => {
      expect(cursors.length).toBe(cursor);
      return batch(cursor + 1, cursor === 0 ? 331_000 : 0);
    });
    await scanRedisFuzzyPage({
      ...page,
      budget,
      scan,
      append: (result) => {
        cursors.push(result.cursor);
        return result.cursor === 2 ? 0 : 250;
      },
    });
    expect(cursors).toEqual([1, 2, 3]);
    expect(scan).toHaveBeenCalledWith(0, 10_000, 1, false);
    expect(budget).toEqual({ total: 34, remaining: 31 });
  });

  it.each([
    [0, 5],
    [331_000, 34],
    [2_000_000, 100],
  ])("bounds empty pages for DBSIZE %i", async (total, rounds) => {
    const scan = vi.fn(async (cursor: number) => batch(cursor + 1, cursor === 0 ? total : 0));
    await scanRedisFuzzyPage({ ...page, scan, append: () => 0 });
    expect(scan).toHaveBeenCalledTimes(rounds);
  });

  it("shares the remaining allowance across pages even if no visible keys are added", async () => {
    const budget = { total: 34, remaining: 2 };
    const scan = vi.fn(async () => batch(42));
    await scanRedisFuzzyPage({ ...page, cursor: 41, totalKeys: 331_000, budget, scan, append: () => 0 });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(budget.remaining).toBe(0);
  });

  it("stops at cursor zero and publishes the final batch", async () => {
    const scan = vi.fn(async () => batch(0));
    const append = vi.fn(() => 1);
    await scanRedisFuzzyPage({ ...page, scan, append });
    expect(scan).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
  });

  it("discards the in-flight response after a search change", async () => {
    let active = true;
    const append = vi.fn(() => 0);
    const scan = vi.fn(async () => {
      active = false;
      return batch(17);
    });
    expect(await scanRedisFuzzyPage({ ...page, current: () => active, scan, append })).toBe(false);
    expect(scan).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
  });
});

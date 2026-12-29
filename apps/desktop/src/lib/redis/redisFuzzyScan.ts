import type { RedisScanResult } from "@/lib/backend/api";
import { redisFuzzySearchScanBudget } from "./redisKeyPattern";

// COUNT controls the keyspace visited, not the number of hits. Keep it
// independent of the saved page size for browsing unfiltered keys.
const FUZZY_SCAN_COUNT = 10_000;
const FUZZY_PAGE_MATCHES = 500;

interface FuzzyScanPage {
  cursor: number;
  totalKeys: number;
  budget?: { total: number; remaining: number };
  current: () => boolean;
  scan: (cursor: number, count: number, iterations: number, includeTypes: boolean) => Promise<RedisScanResult>;
  append: (result: RedisScanResult) => number;
}

export async function scanRedisFuzzyPage(page: FuzzyScanPage): Promise<boolean> {
  let cursor = page.cursor;
  let matches = 0;
  let remaining = Math.ceil(redisFuzzySearchScanBudget(page.totalKeys) / FUZZY_SCAN_COUNT);
  const budget = page.budget;
  // The first page owns the shared auto-fill allowance. Later pages consume
  // what's left, including empty, duplicate and out-of-scope batches.
  if (budget && cursor === 0) budget.remaining = budget.total = remaining;
  while (remaining > 0 && (!budget || budget.remaining > 0)) {
    if (!page.current()) return false;
    remaining--;
    if (budget) budget.remaining--;
    const result = await page.scan(cursor, FUZZY_SCAN_COUNT, 1, false);
    if (!page.current()) return false;
    if (cursor === 0 && result.total_keys > 0) {
      const total = Math.ceil(redisFuzzySearchScanBudget(result.total_keys) / FUZZY_SCAN_COUNT);
      remaining = total - 1;
      if (budget) {
        budget.total = total;
        budget.remaining = remaining;
      }
    }
    matches += page.append(result);
    cursor = result.cursor;
    if (cursor === 0 || matches >= FUZZY_PAGE_MATCHES) break;
  }
  return true;
}

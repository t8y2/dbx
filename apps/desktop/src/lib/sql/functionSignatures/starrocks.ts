// StarRocks 4.1 中的位图标量、聚合函数及常用分析函数。表函数不作为 SELECT 表达式插入。
// https://docs.starrocks.io/docs/sql-reference/sql-functions/
const bitmapFunctions: [string, string[]][] = [
  ["BASE64_TO_BITMAP", ["base64"]],
  ["BITMAP_AGG", ["col"]],
  ["BITMAP_AND", ["lhs", "rhs"]],
  ["BITMAP_ANDNOT", ["lhs", "rhs"]],
  ["BITMAP_CONTAINS", ["bitmap", "input"]],
  ["BITMAP_COUNT", ["bitmap"]],
  ["BITMAP_EMPTY", []],
  ["BITMAP_FROM_BINARY", ["binary"]],
  ["BITMAP_FROM_STRING", ["input"]],
  ["BITMAP_HAS_ANY", ["lhs", "rhs"]],
  ["BITMAP_HASH", ["expr"]],
  ["BITMAP_HASH64", ["expr"]],
  ["BITMAP_INTERSECT", ["bitmap"]],
  ["BITMAP_MAX", ["bitmap"]],
  ["BITMAP_MIN", ["bitmap"]],
  ["BITMAP_OR", ["lhs", "rhs"]],
  ["BITMAP_REMOVE", ["bitmap", "input"]],
  ["BITMAP_SUBSET_IN_RANGE", ["bitmap", "start_range", "end_range"]],
  ["BITMAP_SUBSET_LIMIT", ["bitmap", "start_range", "limit"]],
  ["BITMAP_TO_ARRAY", ["bitmap"]],
  ["BITMAP_TO_BASE64", ["bitmap"]],
  ["BITMAP_TO_BINARY", ["bitmap"]],
  ["BITMAP_TO_STRING", ["bitmap"]],
  ["BITMAP_UNION", ["bitmap"]],
  ["BITMAP_UNION_COUNT", ["bitmap"]],
  ["BITMAP_UNION_INT", ["expr"]],
  ["BITMAP_XOR", ["lhs", "rhs"]],
  ["INTERSECT_COUNT", ["bitmap_column", "column_to_filter", "filter_values"]],
  ["SUB_BITMAP", ["bitmap", "offset", "len"]],
  ["TO_BITMAP", ["expr"]],
];

const aggregateFunctions: [string, string[]][] = [
  ["APPROX_TOP_K", ["expr", "k"]],
  ["DS_HLL_ACCUMULATE", ["expr"]],
  ["DS_HLL_COMBINE", ["sketch"]],
  ["DS_HLL_COUNT_DISTINCT", ["expr"]],
  ["DS_HLL_ESTIMATE", ["sketch"]],
  ["DS_THETA_COUNT_DISTINCT", ["expr"]],
  ["HLL_UNION", ["hll"]],
  ["PERCENTILE_APPROX_WEIGHT", ["expr", "weight", "percentile"]],
  ["PERCENTILE_DISC_LC", ["expr", "percentile"]],
  ["RETENTION", ["conditions"]],
  ["SUM_MAP", ["map_expr"]],
  ["WINDOW_FUNNEL", ["window", "time", "mode", "conditions"]],
];

export const STARROCKS_FUNCTION_SIGNATURES = new Map([...bitmapFunctions, ...aggregateFunctions]);

export const STARROCKS_FUNCTION_DOCS = new Map<string, string>();
for (const [category, functions] of [
  ["bitmap", bitmapFunctions],
  ["aggregate", aggregateFunctions],
] as const) {
  for (const [name] of functions) {
    STARROCKS_FUNCTION_DOCS.set(name, `StarRocks · https://docs.starrocks.io/docs/sql-reference/sql-functions/${category}-functions/${name.toLowerCase()}/`);
  }
}

export const STARROCKS_FUNCTION_APPLY_TEMPLATES = new Map<string, string>([
  ["WINDOW_FUNNEL", "WINDOW_FUNNEL(${window}, ${time}, ${mode}, [${condition1}, ${condition2}])"],
  ["RETENTION", "RETENTION([${condition1}, ${condition2}])"],
]);

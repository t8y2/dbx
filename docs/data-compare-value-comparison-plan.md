# 数据对比比较口径（严格 / 归一化）实施计划

决策见 [`docs/adr/0002-data-compare-value-comparison-mode.md`](./adr/0002-data-compare-value-comparison-mode.md)，术语见 [`CONTEXT.md`](../CONTEXT.md)。本文只写“怎么改、改哪、怎么验”。

## 状态（2026-11-13）

已实现并验证。口径与 ADR 一致：桌面端默认 `strict`，接口缺省 `normalized`；归一化只覆盖数值列；三种判定（修改、匹配字段、校验和）同一投影；两种口径都计算 `representationOnlyCount`。

验证结果：

- `cargo test -p dbx-core --lib`：4252 passed / 2 failed（均为环境相关、与本改动无关：`persistence::storage::…secret_migration_running_state_resumes_after_reopen` 在 Windows 上 `try_lock_exclusive` 返回非 `WouldBlock` 的 IO 错误；`connection::tests::zookeeper_cancellation_waits_for_in_flight_pool_publication` 超时 `Elapsed(())`）。定向 `cargo test -p dbx-core --lib data_compare`：81 passed。
- `cargo check --workspace --no-default-features --features sqlite-bundled`：通过。
- `oxlint`：61 warnings / 0 errors（预算内）；`oxfmt --check`：通过；`vue-tsc --noEmit`：通过。
- 前端定向 vitest：数据对比与 diff 相关 19 个文件 / 176 tests 通过（含新增的 `DataCompareDialog.valueComparison.component.spec.ts` 7 tests）。
- 全量 `vitest run` 在本机仍有与本次改动无关的失败：`redisDeleteGroupExecution.spec.ts` 单独跑也失败（用例在子进程中跑 node，受本机执行环境限制），`queryStore.objectSourcePending` / `connectionStore.pgTreeReopen` 单独跑可全绿（全量并发下超时），未逐一处理。

## 目标

跨库数据对比不再因为“同一个数值两侧 JSON 表示不同”（MySQL 文本协议 → `"1504"`，JDBC agent → `1504`）把整表判成修改。提供 `valueComparison` 开关，桌面端默认 `strict`，用户可切 `normalized`；两种口径都能看到“表示差异”的计数/标注；驱动侧根因不在本次范围。

## 数据流与改造点

现状（括号内是行号）：

```
取数(fetch_compare_rows*: 只留 rows) → collect_compare_rows(原始行建块) → 逐列 != 判定(:788)
                                    → key_for_row(:940) 建匹配键   → compute_column_checksums(:2131)
```

改造后：

```
取数(fetch_compare_rows*: 返回 rows + column_types)
  → 投影：按口径生成 projected_rows（归一化：数值列值 → 规范十进制串；严格：与原始行相同）
  → 判定/匹配键/校验和/采样配对统一使用“当前口径行”（投影或原始），一次取舍，四处不各写一套
  → 同时保留 raw_rows + projected_rows，用于：表示差异检测、界面原始值展示、同步 SQL
```

要点：**归一化投影是唯一的归一化入口**；严格口径下投影 = 原始行，但表示差异检测仍然用规范投影做（所以两种口径都能报“表示差异”）。

## 后端改动清单（crates）

### 1. `crates/dbx-sql-data/src/data_grid_sql.rs`
- [x] `is_numeric_type`（:4955-4976）、`is_numeric_literal`（:5003-5010）改为 `pub`（`dbx-core` 已通过 `pub use dbx_sql::data_grid_sql` 暴露该模块，可作为分类器复用）。

### 2. `crates/dbx-core/src/data/data_compare.rs`
- [x] 新增 `pub enum ValueComparison { Normalized, Strict }`：serde 用字符串 `normalized | strict`，`Default = Normalized`（接口兜底），不入 `dbx-types`（仅对比域内使用）。
- [x] 不修改 `CompareDataRowsOptions`（避免既有调用方/测试的语义漂移），新增 `pub struct CompareSemantics { value_comparison, source_column_types, target_column_types }` 与 `compare_data_rows_with_semantics(options, semantics)`；`compare_data_rows` 以 `CompareSemantics::default()` 委托，保持原行为。
- [x] `DataComparePreparationOptions` 增 `value_comparison` + `source_column_types` + `target_column_types`（后两者 `#[serde(default)]`）；`DataCompareFromTablesOptions` 增 `value_comparison`。
- [x] 投影函数（同文件）：
  - `struct CanonicalNumber { negative: bool, digits: String, exponent: i64 }`：解析 `[+-]?digits[.digits][eE[+-]digits]`，去前导零/尾随零、展开指数，得到唯一规范形式（零统一为 `0e0`）；
  - `fn canonical_number_text(value: &Value) -> Option<String>`：`Value::Number` 取 `to_string()`（`arbitrary_precision` 下即原始文本）、`Value::String` 直接解析；解析失败返回 `None`（调用方回退原始值比较，不隐藏差异）；
  - `fn numeric_column_flags(columns, source_types, target_types) -> Vec<bool>`：任一侧 `is_numeric_type` 即为数值列；类型向量缺失/长度不符时该列按“非数值列”处理（严格比较）；
  - `fn project_value` / `project_rows`：数值列且可解析 → `Value::String(canonical)`；其余原样。
- [x] 新增 `struct CompareSide { raw, projected, order }` 与 `collect_compare_side`：同一行同时保留原始值与投影值，键由“当前口径行”生成（归一化用投影、严格用原始）；重复键检测只做一次。
- [x] `compare_data_rows_with_semantics`：修改判定用当前口径行；`changes` 携带原始值 + `representation_only` 标记（`raw` 不同但规范投影相等，仅严格口径会出现 `true`）；`DataCompareResult` 增 `representation_only_count: usize`（按行去重，覆盖全部列——键仅在表示上不同也算）。
- [x] `compute_column_checksums`：改为接收完整 `columns` + 未忽略列清单 + “当前口径行”，并**顺手修索引 bug**——原实现用“剔除忽略列后的清单”建列索引却索引全宽行（:512-514 与 :2131-2143）。改为基于完整 `columns` 的索引映射，只对参与校验和的列取值。
- [x] 取数函数返回类型：`struct FetchedCompareRows { rows: Vec<Vec<Value>>, column_types: Vec<String> }`；`fetch_compare_rows` / `fetch_compare_rows_by_offset` / `fetch_compare_rows_by_key` / `fetch_sampled_compare_rows` 统一改造，`column_types` 取首批 `QueryResult.column_types`（原先丢弃在 :1499-1513）。
- [x] `prepare_data_compare_from_tables`：把两侧 `column_types` 传进 compare；采样分支在配对键闭包里先投影再生成键，保证采样键与正式键同口径（原始行仍保留用于展示）。
- [x] `prepare_data_compare`（rows 入口）：两侧类型向量缺失时，目标侧用 `column_info` 的 `data_type` 兜底，源侧缺失即退化为“仅目标侧类型判定”；`data_compare.rs` 单测覆盖该路径。
- [x] 同步 SQL：**不改**。`format_grid_sql_literal` 已按列类型输出数值字面量（`data_grid_sql.rs:2960-2963`），字符串 `"1504"` 落到数值列仍生成 `1504`。
- [x] `DataCompareChangedCell` 增 `#[serde(default)] representation_only: bool`；同步补齐仓库内所有结构体字面量构造点（含测试）。

### 3. 结果与 DTO 兼容
- [x] `DataCompareResult` / `DataCompareFromTablesPreparation` 透传 `representationOnlyCount`；缺省 0，旧前端不受影响。
- [x] Web 路由（`crates/dbx-web/src/routes/data_compare.rs`）与 Tauri 命令无需新逻辑，options 反序列化自动支持新字段；`prepare_data_compare_missing_target` 不涉值比较，保持原样。

## 前端改动清单（apps/desktop/src）

- [x] `lib/dataGrid/dataCompare.ts`：`export type ValueComparison = "normalized" | "strict"`；`DataCompareFromTablesOptions.valueComparison`；`DataComparePreparationOptions` 增 `valueComparison`；`DataCompareChangedCell.representationOnly?: boolean`；`DataCompareResult.representationOnlyCount?: number`。
- [x] `composables/useDataCompareSession.ts`：`DataCompareSessionConfig.valueComparison`（默认 `"strict"`，见 :55-87），`prepareDataCompareFromTables` 传入；未配置时省略字段让后端缺省生效；missing-target 调用不变。
- [x] `composables/useDataCompareConfig.ts`：`DataCompareConfig` / `DataCompareConfigSnapshot` / `sanitizeValueComparison` 增 `valueComparison`，缺失/非法回退 `"strict"`（旧配置不迁移，行为不变）；复制、保存、加载、恢复同步。
- [x] `components/diff/DataCompareDialog.vue`：
  - 配置区（忽略字段块之后）放单选：`按原始表示比较（严格）` / `按字段类型比较（推荐用于跨库）` + 一行说明文案；`comparing || executionLocked` 时禁用。
  - 新建对比默认 `strict`（对话框按 `v-if` 每次挂载，默认值不会跨会话泄漏）；加载已保存配置恢复其值；**切换即重跑**：复用 `startCompare`，保留已选表。
  - 展示（严格口径）：行摘要里“仅表示差异”的单元格显示原始表示（字符串带引号、数字不带）+ 徽标；整行都是表示差异时徽标只标一次。归一化口径：表摘要加“另有 N 行仅在表示上有差异（已视为一致）”（复用 `ignoredOnlySummary` 的呈现方式）。
  - 严格口径的同步风险提示：`executeSql` 拆成 `requestExecuteSync`（严格口径先弹 `DangerConfirmDialog`）+ `executeSql`（实际执行）；没有用 `window.confirm`——WKWebView 不可靠，而严格是默认口径，静默拦截会挡住 macOS 用户。确认按钮文案用新键 `strictSyncConfirmAction`。
- [x] `formatValue` 保持现有默认行为，新增仅用于差异明细的 `formatRepresentationValue`（字符串 `JSON.stringify` 带引号），避免影响键值等其他展示。
- [x] i18n：`en.ts` / `zh-CN.ts` / `zh-TW.ts` 补齐（其余 11 个含 `dataCompare` 块的语言走英文回退，可后续批量补）；新增键：`valueComparison`、`valueComparisonStrict`、`valueComparisonNormalized`、`valueComparisonHint`、`representationOnlySummary`、`representationOnlyBadge`、`strictSyncWarning`、`strictSyncConfirmAction`。

## 测试矩阵

### Rust（`crates/dbx-core/src/data/data_compare.rs` 模块测试，风格对齐现有 `:2290-2360`）
- [x] 严格口径：`"1504"` vs `1504` → 修改 1 行，`changes[0].representationOnly == true`，`representationOnlyCount == 1`。
- [x] 归一化口径：同数据 → 修改 0 行，`representationOnlyCount == 1`。
- [x] decimal 刻度：`"1504.00"` vs `1504` → 归一化相等；`"1e3"` vs `1000` → 相等。
- [x] 大整数：`"9007199254740993"` vs 同值（字符串/数字）→ 相等且不丢精度。
- [x] 文本列保持严格：`"007"` vs `7`（两侧均为文本列）→ 不等；两侧均为数值列时 `"007"` vs `7` → 相等（记入测试注释作为有意行为）。
- [x] 解析失败回退：数值列出现 `"abc"` → 回退原始比较并报差异。
- [x] NULL：`null` vs `null` 相等；`null` vs `""` 不等；数值列 `null` vs `0` 不等。
- [x] 匹配字段：数值键两侧表示不同 → 归一化口径配对为“修改”；严格口径变成“新增 + 删除”（断言两种口径都成立）。
- [x] 校验和：归一化口径两侧校验和相等；严格口径不等；`verify_data` 忽略列错位 bug 的回归（忽略列不在末尾时列名与值仍对应）。
- [x] 与忽略字段组合：仅表示差异不计入 `ignoredOnlyCount`，两者互不吞并。
- [x] `representationOnlyCount` 按行去重（一行多个表示差异单元格只计 1）。

### 前端（vitest，参考 `__tests__/DataCompareDialog.ignoredColumns.spec.ts` 与 `useDataCompareSession.spec.ts`）
- [x] 弹窗默认 `strict`；保存配置缺 `valueComparison` 时回退 `strict`。
- [x] 切换单选 → 触发重跑且 `prepareDataCompareFromTables` 收到对应 `valueComparison`，已选表不丢。
- [x] 严格口径渲染“仅表示差异”标注；归一化口径渲染摘要计数。
- [x] 严格口径执行同步前出现风险提示；归一化口径不出现。
- [x] `useDataCompareConfig.spec.ts` 增 store/restore/duplicate/sanitize 用例。

### 回归与门禁
- [x] 既有 `ignoredColumns` / `keyColumns` / `useDataCompareSession` 用例不改语义、全绿。
- [x] 静态门禁拆开跑全绿：`oxfmt --check`（4040 files）、`oxlint --max-warnings=61`（61 warnings / 0 errors，预算内）、`vue-tsc --noEmit`（exit 0）。**`pnpm check` 整体未全绿**：其 `vitest run` 步骤在本机有与本次改动无关的失败（见「状态」），待本机环境问题解决后重跑。
- [x] Rust：`make cargo-test-fast` 需要 nextest，本机未安装；改用 `RUST_MIN_STACK=8388608 cargo test -p dbx-core --lib`（4252 passed，2 个环境相关失败见「状态」）+ 定向 `cargo test -p dbx-core --lib data_compare`（81 passed）。
- [x] 不新增依赖 Docker 的 live 跨库测试：用单测构造“两侧类型不同 + 表示不同”的组合锁回归（现有 `live_mysql_data_compare.rs` 两侧同驱动，覆盖不到本 bug）。

## 建议实施顺序（每步可独立验证）

1. 后端投影 + `ValueComparison` + 判定/结果字段 + 单元测试（严格/归一化矩阵）——此时 `column_types` 可先用测试注入。
2. 取数携带 `column_types` + 键/校验和/采样统一口径 + 修 `compute_column_checksums` 索引 bug。
3. 前端 DTO + 弹窗单选 + 切换重跑 + 配置持久化/迁移 + i18n。
4. 表示差异展示 + 严格模式同步风险提示 + 前端测试。
5. 收尾：ADR/术语/本清单勾选，backlog 记 issue。

## Backlog / 明确不做

- **驱动层根因**（建议立 issue）：MySQL 原生驱动文本协议下把 `int/smallint/tinyint/float/double` 也按 `String` 编码（`crates/dbx-driver-mysql/src/mysql.rs:1125-1126`），PostgreSQL 文本协议回退路径同样（`crates/dbx-driver-postgres/src/postgres.rs:1238-1259`）。改成“按列类型还原数值”会波及网格、导出、复制 SQL、CLI/MCP 的全部查询结果，需单独立项与回归。
- **布尔归一化**（第二批）：`"1"` / `1` / `true` / bit 串四套编码（`agents/common/src/main/java/com/dbx/agent/AbstractJdbcAgent.java:738-771`）。
- **其余 11 个语言的 i18n 文案**。
- **明确不做**：时间戳格式（跨库时区/精度语义不同，做归一化会掩盖真实差异）、CHAR 尾随空格、二进制 hex 大小写、schema diff 相关逻辑。

## 实现时待定的小决定（已定）

- 严格口径下“匹配字段仅表示不同”不给单元格徽标：键列不进入 `changes`，这种行在严格口径下就是“新增 + 删除”，由同步前的风险提示覆盖；`representationOnlyCount` 仍会把这类行计入（按行统计覆盖全部列）。
- `representationOnlyCount` 的计数单位：按行（一行多个表示差异单元格只计 1）；导出/明细不列。
- 严格口径同步风险提示的位置：执行动作的 `DangerConfirmDialog`（见上），不用 `window.confirm`。

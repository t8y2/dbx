# 数据对比：默认严格比较，可切换按字段类型归一化

背景：跨库数据对比把两侧值当 `serde_json::Value` 直接比相等（`crates/dbx-core/src/data/data_compare.rs:788`），不做任何类型归一化；而不同驱动对同一个数值的 JSON 编码不同。MySQL 原生驱动的结果集查询统一走文本协议（`crates/dbx-driver-mysql/src/mysql.rs:7289-7305`、`7609-7612`），值转换器优先按 `String` 解码（`crates/dbx-driver-mysql/src/mysql.rs:1125-1126`），`int/smallint/tinyint` 因此是字符串 `"1504"`；达梦等 JDBC agent 把 `INTEGER/SMALLINT/TINYINT` 读成 `Integer`（`agents/drivers/dameng/src/main/java/com/dbx/agent/dameng/DamengAgent.java:2967-2987`）→ 数字 `1504`，DECIMAL/NUMERIC 经 `BigDecimal` 序列化成字符串（`agents/common/src/main/java/com/dbx/agent/JsonRpcServer.java:29-39`）。于是 MySQL ↔ JDBC 库的每次数据对比都会把**所有数值列**判成“修改”（6101 行表 → 6101 行修改），而界面又把字符串与数字都渲染成 `1504`（`apps/desktop/src/components/diff/DataCompareDialog.vue:1269-1278`），用户看到“两边值一样却说是修改”。模块的既有语义里“差异”是要拿来生成同步 SQL 的，这类误报不可接受。

## 决策

1. 对比增加可切换的**比较口径** `valueComparison`：`normalized`（归一化比较）/ `strict`（严格比较）。**不做**历史配置的静默迁移：桌面端弹窗默认 `strict`（保持现有行为），归一化由用户主动切换；接口层缺省 `normalized`（见第 6 条）。
2. 归一化只覆盖**数值列**（int/bigint/smallint/tinyint/mediumint/serial/number/numeric/decimal/float/double/real/money）：按“符号 + 数字串 + 指数”规范化后逐位比较（`"1504.00"` = `"1504"`、`1e3` = `1000`），**不做浮点近似、无 epsilon**，大整数不丢精度；列声明为数值但值解析失败时回退严格比较。
3. 归一化在**取数边界**产出一份“比较投影”，修改判定、匹配字段键、校验和、采样配对统一取用同一份投影；原始行保留，用于展示、表示差异标注与同步 SQL。两种口径三处（比较字段、匹配字段、校验和）全按该口径执行，不混用。
4. 两种口径都计算并呈现**表示差异**：归一化口径下不进入“修改”，只单独计数（`representationOnlyCount`，与 `ignoredOnlyCount` 并列）；严格口径下进入“修改”并在单元格/行摘要标注“仅表示差异”。
5. 严格口径仍允许生成并执行同步 SQL（界面给风险提示）：严格口径的差异集合混着真差异与表示差异，数值主键还可能表现为“新增 + 删除”，执行前由用户判断；归一化口径是常规同步来源。
6. 三个接口（`prepare_data_compare` / `prepare_data_compare_from_tables` / 需同步的 DTO）新增可选 `valueComparison`，缺省 `normalized`：Web/CLI/MCP 等旧调用方不传时同样修好；桌面端始终显式传值（默认 `strict`）。命名避开已被 `DatabaseCompareMode`（schema/data 驱动能力）占用的 `compareMode`。
7. 驱动侧根因（文本协议下数值被编码为字符串）不在本次修改范围，记 backlog：驱动层改动会波及网格、导出、复制 SQL 与所有查询结果，需单独立项验证。

## Considered Options

- **改驱动**：让 MySQL/PG 文本协议按列类型还原数值，从根上统一表示。代价是改变所有查询结果的全局行为（网格、导出、复制 SQL、CLI/MCP），且 DECIMAL/BIGINT 因精度原因仍须以字符串跨端，差异无法完全消除 → 记为 backlog（见决策 7）。
- **只改界面/导出**：把两侧原始类型显示出来（`"1504"` / `1504`），判定不变。误报与空转同步 UPDATE 仍在，且用户依旧要靠肉眼判断 → 否决。
- **只在修改判定处归一化**：键与校验和维持原始值。会出现“diff 说一致、校验和说不同”的结论漂移（`compute_column_checksums` 同样按原始 JSON 序列化）→ 否决。
- **默认归一化**：更贴近“数据对比”的语义，但默认结果静默改变，用户无法与旧结果对照，跨库/同库场景也会一起变 → 改为默认严格 + 一键切换 + 表示差异标注，把判断权交给用户。
- **归一化同时覆盖布尔与时间戳**：布尔在不同驱动有四套编码（`"1"` / `1` / `true` / bit 串），时间戳跨库时区与精度语义不同，纳入归一化会掩盖真实差异 → 第一版只做数值，布尔放第二批，时间戳明确不做。

## Consequences

- 新增类型与选项：`ValueComparison { Normalized, Strict }`（serde camelCase），进入三处 options 与前端 DTO、比较配置（`useDataCompareConfig` 的 `DataCompareConfig`/快照 + `sanitizeConfig` 回退）。
- 取数链路要把 `QueryResult.column_types` 一并带出：目前 `fetch_compare_rows*` 只返回 `rows`（`crates/dbx-core/src/data/data_compare.rs:1499-1513`），类型信息被丢弃。
- 结果结构变化：`DataCompareResult` 增 `representationOnlyCount`；`DataCompareChangedCell` 增 `representationOnly` 标记（严格口径下为 true 时即“仅表示差异”）。既有 `DataCompareChangedCell` 结构体字面量构造点需同步补齐。
- 严格口径下数值主键可能表现为“新增 + 删除”、同步 SQL 为 INSERT/DELETE；界面须在生成/执行前提示（决策 5）。提示用应用内的 `DangerConfirmDialog`（`apps/desktop/src/components/editor/DangerConfirmDialog.vue`）而不是 `window.confirm`：WKWebView 无法可靠弹出同步 confirm，而严格是桌面端默认口径，静默拦截会挡住 macOS 用户的同步执行。
- 实现保持 API 向后兼容：`CompareDataRowsOptions` 原签名与行为不变（无类型信息时归一化退化为严格比较），新语义通过 `CompareSemantics` + `compare_data_rows_with_semantics` 叠加；DTO 只做加字段（`value_comparison`、两侧 `*_column_types`，均带 `#[serde(default)]`）。
- 新增 i18n 键：`valueComparison*`、`representationOnlySummary`、`representationOnlyBadge`、`strictSyncWarning`、`strictSyncConfirmAction`（en / zh-CN / zh-TW，其余语言走英文回退）。
- 已知局限（有意保留）：布尔、时间戳、CHAR 尾随空格、二进制 hex 大小写仍按严格比较，可能继续误报；待驱动层 backlog 或第二批归一化处理。
- 价值分类器 `is_numeric_type` / `is_numeric_literal` 目前在 `crates/dbx-sql-data/src/data_grid_sql.rs:4955-5010` 为私有，需提升为 `pub` 复用（`dbx-core` 已通过 `pub use dbx_sql::data_grid_sql` 暴露该模块）。
- 顺带修复：`compute_column_checksums` 用“剔除忽略列后的列清单”建索引，却索引全宽原始行（`crates/dbx-core/src/data/data_compare.rs:512-514`、`2131-2143`），忽略列不在末尾时列名与值错位；目前仅 `verify_data` 使用且该入口无调用点，但本次要动校验和，一并修掉。

# 驱动层：MySQL/PG 文本协议把数值编码成 JSON 字符串

> 本文件是待提交的 GitHub issue 草稿（`gh` CLI 不在当前机器的 PATH 上，无法直接创建）。
> 提交命令：`gh issue create --repo woniuxia/dbx --title "<下方标题>" --body-file docs/issues/data-compare-mysql-numeric-text-encoding.md`

## 标题

`fix(mysql): numeric cells are JSON strings on the text protocol (cross-database data compare false positives)`

## 正文

### 现象

MySQL 连接与 JDBC 系数据库（达梦/金仓/瀚高/神通/uxdb/sundb 等）做数据对比时，所有数值列（`priority`、`level`、`is_master` 等）即使两侧值相同也被判为“修改”，6101 行的表 → 6101 行全量误报；界面显示 `priority: 1504 → 1504`，用户无法从界面看出差异来源。

### 根因

- MySQL 原生驱动的结果集查询统一走文本协议（`crates/dbx-driver-mysql/src/mysql.rs:7289-7305`、`7609-7612`）；值转换器先尝试 `String` 解码（`:1125-1126`），因此 `INT/SMALLINT/TINYINT/MEDIUMINT/FLOAT/DOUBLE` 等文本协议值全部变成 JSON 字符串 `"1504"`；`BIGINT/DECIMAL` 出于精度原因也固定为字符串（`:1062-1080`）。
- JDBC agent 把 `INTEGER/SMALLINT/TINYINT` 读成 `Integer`（`agents/drivers/dameng/src/main/java/com/dbx/agent/dameng/DamengAgent.java:2967-2987`），JSON 里是数字 `1504`。
- PostgreSQL 驱动的文本协议回退路径（结果集含 timestamp 等列时整条语句走 simple_query）同样把所有未分类列编码成字符串（`crates/dbx-driver-postgres/src/postgres.rs:1238-1259`）。
- 数据对比按 `serde_json::Value` 直接比相等（`crates/dbx-core/src/data/data_compare.rs:788`），`"1504" != 1504`。

### 影响面

不止数据对比：同一份数据在不同驱动/协议下表现出的 JSON 类型不一致，会影响网格编辑、导出、复制 SQL、CLI/MCP 结果消费方的类型判断。

### 建议方向

按列类型（`ColumnType` / OID / JDBC `Types`）在文本协议路径上还原数值：整数 → JSON number（超出 JS 安全整数范围仍用字符串），`DECIMAL/NUMERIC` 保持字符串但可加列类型标注；配合 `crates/dbx-types/src/json.rs` 的既有约定。

### 为什么没在这次一起修

数据对比已通过 `valueComparison`（严格/归一化）在比较层解决该问题（见 `docs/adr/0002-data-compare-value-comparison-mode.md`）。驱动层改动会波及网格、导出、复制 SQL、CLI/MCP 的全部查询结果，需要单独立项、独立回归。

### 验收

- MySQL 与 JDBC 库读同一个整数值，`QueryResult.rows` 中的 JSON 类型一致（数字对数字，或双方都按同一约定为字符串）。
- 大整数（>2^53）仍以字符串跨端，不出现精度丢失。
- 网格编辑/导出/复制 SQL 的既有测试与 `pnpm check` 全绿。

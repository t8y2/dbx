# 数据脱敏（Data Masking：MCP 服务 + 内置 AI 对话双通道）整体设计方案

## 一、背景与设计目标

### 1.1 业务痛点与社区诉求

在使用外部 MCP 客户端（Claude Desktop、Cursor、Codex、VS Code 等）或 DBX 内置 AI 对话 / Agent 排查生产与预发数据库问题时，即便连接已被限制为只读权限，查询结果或附带上下文中携带的手机号、身份证号、电子邮箱、密码哈希、API Key / Token、薪资或业务隐私备注一旦返回给 AI 并进入云端大模型上下文，就无法撤回（参考社区诉求 [#8361](https://github.com/t8y2/dbx/issues/8361)、[#8509](https://github.com/t8y2/dbx/issues/8509)、[#18772](https://github.com/t8y2/dbx/issues/18772)）。

因此，DBX 将数据脱敏定位为面向 **外部 MCP 服务 + 内置 AI 对话 / Agent** 的独立一级保护层：在数据出向进入模型上下文、分页游标缓存及本地调用记录落盘之前集中脱敏，同时确保人工在 DBX SQL 编辑器与结果表格（Data Grid）中的明文查看与导出不受任何影响。

### 1.2 历史方案（PR #8409）复盘与取舍

| 维度 | 吸收保留的合理思路 | 过往方案存在的问题与本次重构方向 |
| :--- | :--- | :--- |
| **服务端出口治理** | 在 Rust 侧集中拦截 MCP 返回结果，确保 `content` 文本与 `structuredContent` 结构化 JSON 同源脱敏；支持识别 `SELECT phone AS remark` 别名与 JSON 递归脱敏。 | 补齐后续新增的只读工具 `dbx_query`、服务端分页游标 `QueryCursorStore`、`dbx_execute_batch`、`dbx_execute_redis_command`、报错消息以及 MCP 调用记录 `mcp_response_json` 全链路覆盖。 |
| **范围与权限联动** | 支持按连接、数据库定制差异化脱敏策略。 | **彻底砍掉与「权限管理」重复的第二棵四级连接树与“克隆整套规则模板”机制**：范围直接跟着规则走（默认全部连接生效，按需指定连接/数据库），顶部保留极轻量的「免脱敏连接/库」例外胶囊；同时通过 **「默认统一配置 + 按需切换按通道独立（MCP 服务 / AI 对话独立 Tab）」** 优雅承载跨通道差异化免脱敏与规则诉求。 |
| **SQL 可用性与安全平衡** | 提供源列解析与严格防绕过能力。 | 默认采用 **标准模式**（基于 `dbx-sql-core` 解析单表及多表 `JOIN` 物理源表/源列，复杂 CTE/函数查询自动回退列名+值特征+JSON 递归兜底，不粗暴阻断正常排障 SQL）；将无法解析源列即拦截的 **严格防绕过模式** 收敛为高级可选项。 |
| **配置与验证体验** | 支持自定义规则与服务端脱敏预览。 | 告别强制手写正则与静态脱离配置的假预览表：提供 **7 类零正则内置规则**、**窗口内可自由拖拽且不压暗背景的自定义规则弹窗（支持一键复制老规则）**、**对齐权限管理按需与分批加载逻辑的千库级双栏选择器**，以及 **自动绑定当前编辑通道、支持真实 SQL 只读试跑的「脱敏演练场」**。 |
| **设置保存一致性** | 持久化脱敏策略。 | 从 `McpGlobalPolicy` 解耦为独立的 `DataMaskingPolicy`（含 `channelMode`、`mcpProfile`、`aiChatProfile`）与 `dataMaskingPolicyDraft`，由设置弹窗底部的 **「应用 / 重置」** 独立提交，不再与 MCP 权限修改耦合。 |

### 1.3 核心设计原则

1. **默认无脑开箱即用，复杂度渐进披露**：默认采用 **「统一配置」** 模式，打开总开关即默认启用 5 类高频高危内置规则（密码与密钥、手机号、邮箱、身份证、银行卡），一套规则同时保护 `MCP 服务` 与 `AI 对话 / Agent`，零正则、零重复维护；当存在同库不同通道策略时，一键切换为 **「按通道独立」** 双 Tab 模式，100% 复用同一套单通道表单。
2. **单一范围心智，拒绝维度重叠**：不造第二棵连接权限树，也不在单条规则内叠加“连接 × 数据库 × 通道”三维选择器；每一条规则均可独立选择「全部连接」或「指定连接 / 数据库」，辅以当前配置集顶部的「免脱敏例外」白名单。
3. **承载真实生产规模**：连接与数据库选择器参考并对齐「权限管理 → 配置数据库」的按需懒加载与分批次向下追加加载机制（100 条/批，保持滚动位置不跳回顶部），结合搜索结果一键全选与 `tenant_*` 库名通配符，从容承载百级连接与千级数据库实例。
4. **所见即所得的交互式演练闭环**：底部「脱敏演练场」自动跟随当前正在编辑的配置集（统一配置或当前激活的 `MCP 服务` / `AI 对话` 通道 Tab）双向实时联动，支持边看目标库输出（样例数据或真实 SQL 只读试跑 5 行快照）边原地启停、拉入、新建或豁免列规则。
5. **通用双层引擎架构**：一期聚焦覆盖全部数据库查询通道（全方言 SQL、MongoDB、Redis），底层将「通道与规则范围判定核心（`resolve_for_channel`）」与「通用数据载体适配器（`Tabular / Document / KeyValue / Text`）」解耦，后续 Nacos、Consul、MQ 与插件工具可即插即用。

---

## 二、信息架构与交互详细设计

### 2.1 独立一级目录与解耦草稿机制

在设置页（`EditorSettingsDialog.vue`）左侧一级菜单中，将 **`数据脱敏`（英文 `Data Masking`）** 提升为独立一级目录，紧邻 `AI` 与 `MCP`：

```text
... → 同步 → AI → MCP → 数据脱敏 → 更新 → ...
```

- **职责边界清晰归位**：
  - **`AI`**：负责模型供应商、提示词与对话行为配置；顶部内嵌 1 行 `DataMaskingStatusStrip` 状态联动条（基于 `resolveChannelMaskingProfile(policy, "ai_chat")` 展示 `AI 对话 / Agent` 通道真实启用状态与规则数），点击「前往配置」直达「数据脱敏」（在「按通道独立」模式下直接定位到 `AI 对话 / Agent` Tab）。
  - **`MCP`**：保持清爽的 **3 列 Tab**（`接入方式 / 能力 / 权限管理`），专注外部接入、工具开关与访问权限；顶部内嵌 `DataMaskingStatusStrip`（基于 `resolveChannelMaskingProfile(policy, "mcp")` 展示 `MCP 服务` 通道真实状态），点击直达「数据脱敏」（独立模式下直接定位到 `MCP 服务` Tab）。
  - **`数据脱敏`**：支持 **「默认统一配置（`unified`）+ 按需切换按通道独立（`per_channel`）」** 双模式，兼顾 90% 通用场景的零重复成本与高阶场景的跨通道差异化治理。
- **独立草稿与持久化生命周期**：
  - 脱敏策略从 `McpGlobalPolicy` 解耦为独立的 `DataMaskingPolicy`（持久化于 `app_settings` 表的 `"data_masking_policy"` 键，自动无损迁移旧 `mcp_global_policy.masking` / `mcp_access_policy.masking`）；
  - 左侧「数据脱敏」目录拥有自己独立的 `dataMaskingPolicyDraft` 与底部 `恢复默认 / 关闭 / 应用 / 应用并关闭` 保存周期，不再与 MCP 权限修改绑死。
- **全连接范围选择与通道感知默认筛选**：
  - 范围选择器（`McpMaskingScopePicker.vue`）与演练场展示用户**全部已保存连接**（保证未开放给 MCP、仅供内置 AI 对话使用的内网/生产库也能完整选库配规则），左栏为已向 MCP 开放的连接展示轻量 `MCP` 角标并提供 `仅显示 MCP 已开放` 快捷筛选；
  - 在 **「按通道独立」** 模式下，`MCP 服务` Tab 打开范围选择器时**默认勾选「仅显示 MCP 已开放」**（仍可手动取消），`AI 对话 / Agent` Tab 打开时**默认展示全部连接**（且不再对未开放给 MCP 的连接显示“未向 MCP 开放”提示）；
  - 顶部失效清理横条仅在绑定的连接**已从 DBX 中删除**时触发（在 `per_channel` 模式下同时扫描并清理 `mcpProfile` 与 `aiChatProfile`）。
- **全局设置搜索**：在 `settingsSearch.ts` 注册独立分类 `category: "masking"` 搜索项（关键词覆盖 `脱敏 / 掩码 / 隐私 / 敏感 / masking / redaction / privacy / pii`），点击搜索结果直接切入左侧「数据脱敏」一级目录。

### 2.2 「默认统一配置 + 按需切换按通道独立」双模式交互与页面主骨架

为同时满足 ① **同连接/同库不同通道策略**（如生产库双通道均脱敏，测试库仅 MCP 脱敏、内置 AI 对话免脱敏）与 ② **同库不同脱敏规则**（如同一生产库 MCP 强制脱敏手机号+姓名+邮箱，AI 对话仅脱敏凭据或改用 `StableHash`），同时不牺牲常规用户的简洁度，顶部提供紧凑分段切换：**`统一配置` | `按通道独立`**：

1. **模式一：`统一配置`（`channelMode = "unified"`，默认态）**：
   - 保持单套配置界面：总控卡片内提供总开关与 **生效通道复选框（`[✓] MCP 服务`、`[✓] AI 对话 / Agent`）**，下方的免脱敏例外、高级选项、内置 7 类规则、自定义规则与脱敏演练场维护一份即对已勾选通道同时生效。
2. **模式二：`按通道独立`（`channelMode = "per_channel"`，按需开启）**：
   - 顶部紧接分段切换栏展示两个独立通道 Tab：
     - **`MCP 服务`**（实时状态绿点/灰点 + 当前启用规则数角标）
     - **`AI 对话 / Agent`**（实时状态绿点/灰点 + 当前启用规则数角标）
   - Tab 栏右侧提供轻量操作按钮：**`从另一通道同步规则`**（一键将另一通道的免脱敏例外、高级选项、内置规则与自定义规则复制到当前 Tab，同时保留当前 Tab 自身的 `enabled` 开关状态）。
   - 每个 Tab 内部 **100% 复用现有单通道表单**（各自拥有独立的启用开关、免脱敏连接/库、高级选项、保留每条规则 `[全部连接]` 范围按钮的内置常用规则、自定义规则），标题、说明与默认范围文案按当前通道自适应，彻底避免在单条规则里嵌套多维通道矩阵。
   - 底部 **「脱敏演练场」** 自动绑定当前正在编辑的配置集（统一配置或当前激活通道 Tab），清晰展示当前试跑通道标识，切换 Tab 时演练场 0ms 同步刷新。
3. **模式切换无缝衔接与防丢保护**：
   - **`统一配置 → 按通道独立`**：无缝将当前统一规则集深拷贝初始化为两份独立起点：`mcpProfile`（`enabled = unified.enabled && applyToMcp`）与 `aiChatProfile`（`enabled = unified.enabled && applyToAiChat`），用户无需从零重配，直接在任一 Tab 做减法或微调即可。
   - **`按通道独立 → 统一配置`**：弹出轻量确认弹窗，展示两个通道各自的启用状态、启用规则数与免脱敏项数，由用户明确选择**沿用 `MCP 服务` 还是 `AI 对话 / Agent` 的规则配置作为统一基准**；确认合回后同步保留各通道原开关意图（`applyToMcp = mcpProfile.enabled`、`applyToAiChat = aiChatProfile.enabled`、`enabled = applyToMcp || applyToAiChat`）。

页面主骨架采用清爽的单列卡片流，由上至下依次为：**配置方式切换条（+ 独立模式下通道 Tab 栏）**、**总控卡片**、**内置常用规则**、**自定义脱敏规则**、**脱敏演练场**：

```text
┌─ 0. 配置方式顶栏 ────────────────────────────────────────────────────────┐
│  🛡 数据脱敏                              配置方式：[ 统一配置 | 按通道独立 ] │
└──────────────────────────────────────────────────────────────────────────┘
(当处于「按通道独立」模式时展示通道 Tab 栏：)
  [● MCP 服务 (5)]  [● AI 对话 / Agent (4)]          [⇄ 从另一通道同步规则]

┌─ 1. 总控卡片（按统一配置 / 当前激活通道自适应标题与说明） ───────────────┐
│  启用数据脱敏 / 启用 MCP 服务数据脱敏 / 启用 AI 对话数据脱敏   [ ● 开关 ]│
│  (仅统一配置模式下展示生效通道行：)                                      │
│  生效通道：[✓ MCP 服务（外部客户端）]  [✓ AI 对话 / Agent（内置助手）]   │
│                                                                          │
│  默认范围：对当前通道可访问的所有连接与数据库生效  [+ 添加免脱敏连接/库] │
│  免脱敏例外：[🖥 local-dev (全部库) ×]  [🗄 test-mysql (全部库) ×]       │
│                                                                          │
│  ▸ 高级选项（默认开启：SQL 别名/JOIN 源列追踪、JSON 与结构化文本递归脱敏）│
└──────────────────────────────────────────────────────────────────────────┘

┌─ 2. 内置常用规则（零正则，一键启停，保留每条规则 [全部连接] 范围按钮） ──┐
│  [🧪] [●] 密码与密钥凭据 [ⓘ]  sk-live-... → ******      [全部连接] [固定掩码 ▾]│
│  [🧪] [●] 手机号码       [ⓘ]  13800138000 → 138****8000 [全部连接] [前3后4   ▾]│
│  ...（共 7 类内置常用规则）                                              │
└──────────────────────────────────────────────────────────────────────────┘

┌─ 3. 自定义脱敏规则（优先级高于内置规则） ──────────────── [+ 添加规则] ──┐
│  [🧪] [●] [表 orders] [字段 buyer_memo]  [🎯 prod-mysql / shop] 替换"[隐私]" ...│
└──────────────────────────────────────────────────────────────────────────┘

┌─ 4. 脱敏演练场（自动绑定当前编辑配置集 / 当前通道 Tab，0ms 联动试跑） ───┘
```

### 2.3 内置常用规则与防误伤设计

系统内置 7 类高频敏感识别器。首次开启总开关时，前 5 项高危规则默认启用，后 2 项业务相关规则默认关闭供按需勾选：

| 内置规则 ID | 名称 | 默认启用 | 识别列名特征（大小写不敏感，按词元边界/前后缀匹配） | 值内容格式识别 | 默认脱敏策略（可切换） |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `credentials` | 密码与密钥凭据 | 是 | `password`, `passwd`, `pwd`, `secret`, `api_key`, `apikey`, `access_key`, `secret_key`, `private_key`, `auth_token`, `access_token`, `refresh_token`, `jwt`, `credential`, `client_secret` | OpenAI/Anthropic/AWS/GitHub/Bearer/JWT/PEM 私钥等高置信度凭据前缀特征 | 固定掩码 `******`（可选哈希假名 / 移除该列） |
| `phone` | 手机号码 | 是 | `phone`, `mobile`, `tel`, `telephone`, `cellphone`, `contact_phone`, `*_phone`, `*_mobile` | 中国大陆 11 位手机号及带国际区号手机号特征 | 部分掩码：前 3 后 4（`138****8000`） |
| `email` | 电子邮箱 | 是 | `email`, `mail`, `e_mail`, `*_email`, `user_email` | 标准邮箱格式 `local@domain.tld` | 邮箱掩码：保留首字符与 `@domain`（`z***@example.com`） |
| `id_card` | 身份证 / 证件号 | 是 | `id_card`, `idcard`, `cert_no`, `identity_no`, `id_number`, `passport`, `ssn`, `citizen_id` | 15/18 位二代身份证号及 SSN 格式特征 | 部分掩码：前 3 后 4（`110***********1234`） |
| `bank_card` | 银行卡号 | 是 | `bank_card`, `card_no`, `card_number`, `account_no`, `iban`, `bank_account` | 16~19 位银行卡号格式（含数字分隔兼容） | 部分掩码：前 4 后 4（`6222***********8888`） |
| `full_name` | 真实姓名 | 否 | `real_name`, `full_name`, `true_name`, `chinese_name`, `contact_name`, `customer_name`, `receiver_name`, `legal_person`（刻意排除泛化的 `name` 以免误伤商品名/表名） | 仅按列名触发（不做纯文本盲扫防误伤） | 姓名掩码：保留首字（`张*` / `J***`） |
| `address` | 详细地址 | 否 | `address`, `addr`, `detail_addr`, `shipping_address`, `home_address`, `residential_address`, `contact_address`（排除 `ip_address` / `mac_address` / `email_address`） | 仅按列名触发 | 部分掩码：保留前 6 个字符（`浙江省杭州市******`） |

**内置规则防误伤守卫（False-Positive Guards）**：
- **列数据类型守卫**：数据库列类型为布尔（`BOOL` / `BOOLEAN` / `BIT(1)`）、纯日期时间（`DATE` / `TIME` / `DATETIME` / `TIMESTAMP`）或纯数值计数/金额且不匹配卡号/手机号字符串特征时，自动跳过列名启发式误判。
- **统计与状态派生词后缀黑名单**：列名以 `_count`、`count_`、`_total`、`total_`、`_num`（仅限 `token` 类如 `token_num` / `total_tokens` / `prompt_tokens` / `completion_tokens` / `max_tokens`）、`_verified`、`is_`、`has_`、`_status`、`_type`、`_at`、`_time`、`_date`、`ip_address`、`mac_address` 结尾或命中时，内置列名匹配器自动放行，避免把业务统计指标脱敏成 `******`。

### 2.4 可拖拽且无遮罩压暗的「新增 / 编辑自定义规则」弹窗

用户在新建自定义规则时，常常需要参考底下已有的老规则字段名或范围。因此自定义规则弹窗采用以下交互规格：

1. **窗口内自由拖拽 + 超轻量透明背景层**：
   - 复用项目 `DdlViewDialog.vue` 的指针拖拽模式（按住弹窗 Header 即可在视口范围内自由拖动平移，关闭重开后自动归位居中，不持久化可能越界的屏幕坐标）。
   - 背景遮罩不使用毛玻璃（`backdrop-blur`）或深黑遮罩，而采用超轻量透明拦截层（`bg-black/10`），把弹窗拖到一旁即可清晰阅读底下已有规则列表。
   - 每条已有自定义规则行提供 **`[复制]`** 按钮，点击直接以该规则为模板预填打开新建弹窗。
2. **三步极简表单（默认 0 次多余点击）**：
   - **① 生效范围**：单选 `(●) 全部连接（默认）` / `( ) 指定连接 / 数据库`。默认停留在全局，切到「指定连接 / 数据库」时展开内嵌的双栏范围选择器（详见 2.5 节）。
   - **② 匹配目标**：
     - 匹配模式：`列名通配（推荐，支持逗号分隔与 * 通配符，如 salary, *_pay）`、`列名正则`、`仅按值内容正则匹配`。
     - 限定表名 / 集合名（可选）：留空代表匹配所有表；支持填写单表或通配符（如 `orders`、`order_*`）。
     - 目标字段 / 正则表达式：必填，实时校验通配符或正则表达式合法性。
   - **③ 脱敏动作（6 选 1 + 实时效果示意）**：
     1. `部分掩码（保留首尾）`：配置 `前缀保留 N 位`、`后缀保留 M 位` 与掩码符号（默认 `*`），行内实时展示样例转换效果。
     2. `固定替换`：默认 `******`，支持自定义任意替换文本（如 `[已脱敏]`、`[隐私备注]`、`0`）。
     3. `稳定哈希假名`：基于本机加密存储 HMAC 密钥生成确定性短假名（如 `masked_9f3a2c1b`），同一明文始终映射为同一假名，支持 AI 在不接触敏感明文的前提下完成跨表 `JOIN` 对账与 `GROUP BY` 聚合分析。
     4. `移除该列`：直接从返回的表格列与 JSON 对象键中剥离该字段。
     5. `阻断查询`：一旦查询结果命中该高敏字段，直接拦截整次 MCP 查询并返回无敏感数据的阻断错误码 `MCP_MASKING_RULE_BLOCKED`。
     6. `豁免（原样返回）`：单表/单字段精准白名单，优先级高于内置规则与宽泛自定义规则，用于解除特定非敏感字段（如 `articles.token_tip`）的误命中。

### 2.5 千库级「左连接 · 右数据库」双栏选择器（按需懒加载 + 分批次向下加载）

在 **① 自定义规则指定连接/数据库**、**② 内置规则修改生效范围**、**③ 顶部添加免脱敏连接/库** 三个入口中，统一采用同一套高容量双栏选择器组件（`McpMaskingScopePicker.vue`），其库加载与分批渲染逻辑严格参考并对齐「权限管理 → 配置数据库」（`McpDatabaseAccessDialog.vue` + `loadMcpTreeDatabases`）：

```text
┌─ 选择生效的连接与数据库（展示全部已保存连接，带 MCP 角标与快捷筛选） ─────┐
│ 已选 (3): [🖥 erp-pg (全部库) ×] [🗄 prod-mysql / shop ×] [🗄 prod-mysql / tenant_* ×] [清空]│
├──────────────────────────────┬────────────────────────────────────────────┤
│ 左侧：已保存连接 [☐ 仅MCP开放]│ 右侧：当前选中连接「prod-mysql」的数据库   │
│ [🔍 搜索连接或分组...      ] │ 范围：( ) 该连接全部数据库     (●) 指定库  │
│ ──────────────────────────── │ 已加载 1,280 个库                  [↻ 刷新]│
│ ▾ 📁 生产环境                 │ [🔍 搜索数据库...                        ] │
│   [◐] 🖥 prod-mysql MCP 已选2▶│ [☐ 全选当前搜索结果 (1280)]       已选 2 项│
│   [✓] 🖥 erp-pg     MCP 全部库│ ────────────────────────────────────────── │
│   [ ] 🖥 prod-mongo          │  ☑ shop                                    │
│ ▾ 📁 本地开发                 │  ☐ trade_core                              │
│   [ ] 🖥 local-dev           │  ☐ user_center                             │
│                              │  ... (首批渲染 100 条)                     │
│                              │  [ 显示更多（已显示 100 / 1280） ]         │
│                              │ ────────────────────────────────────────── │
│                              │ 手动添加库名或通配符 (如 tenant_*):        │
│                              │ [ tenant_*                        ] [+添加]│
└──────────────────────────────┴────────────────────────────────────────────┘
```

1. **按需懒加载（On-Demand Loading，绝不一上来全量拉库）**：
   - 左栏展示全部已保存连接（排除一次性连接），为已向 MCP 开放的连接标注轻量 `MCP` 角标并提供「仅显示 MCP 已开放」快捷筛选（在「按通道独立」的 `MCP 服务` Tab 下默认勾选，仍可手动取消）。勾选整个连接时，右栏默认处于 **`该连接全部数据库`** 模式，**不发起任何数据库连接或查库请求**，1 次点击即可完成整连配置。
   - **仅当用户在左栏聚焦某连接、且将右栏切换为 `指定库`（或该连接已有指定库规则）时**，才按需触发该连接的数据库列表加载：复用 `EditorSettingsDialog` 的 `loadMcpTreeDatabases`（含会话级缓存、`loadRevision` 并发竞态保护、加载态提示、错误提示与 `[刷新]` 按钮）按需加载该连接的库名列表，并在未联网加载前优先展示已配置的指定子库与已选库项。
2. **分批次向下追加渲染（100 条/批，严保滚动条位置不跳回顶部）**：
   - 对齐 `McpDatabaseAccessDialog.vue` 的分批渲染策略：右栏默认设置 `renderLimit = 100`（搜索词变化或切换连接时重置为 `100`），仅渲染 `filteredDatabases.slice(0, renderLimit)`。
   - 当 `filteredDatabases.length > renderLimit` 时，列表底部展示 **`显示更多（已显示 100 / N）`** 按钮。
   - **防跳顶机制**：滚动容器 DOM 保持持久挂载，点击「显示更多」时记录当前容器 `scrollTop`，将 `renderLimit += 100` 原地向下追加新批次节点，并在 `nextTick` 中校验保持 `scrollTop` 不回跳，用户可紧接着原位置继续向下浏览。
   - **搜索与全选不受渲染批次截断**：搜索框过滤作用于内存中已加载的完整库名集合；点击 `全选当前搜索结果 (M)` 会一次性勾选全部 `M` 个匹配库（即使当前仅渲染了前 100 条）。
3. **手动输入与分库通配符支持**：
   - 右栏底部提供手动输入框（对齐 `McpDatabaseAccessDialog` 的手动添库能力并升级支持 `*` 通配符）：既支持离线未连接时手动输入库名，也支持在多租户/分库场景直接添加 `order_*`、`tenant_*`，一条规则覆盖成百上千个分库及未来新增分库。

### 2.6 交互式「脱敏演练场（Playground）」

底部演练场定位为**边看目标库输出、边实时动态调参的交互式调试台**，与上方规则列表共享同一份独立草稿 `dataMaskingPolicyDraft`（自动绑定当前统一配置或当前激活的独立通道 Tab）：

1. **演练目标与一键还原**：
   - 顶部选择 **目标连接** 与 **目标数据库**（复用按需分批加载与千库搜索下拉，也支持手动输入任意库名如 `tenant_0042` 验证通配符命中）。
   - 若上方某条规则点击了行尾的 **`🧪`（演练此规则）** 按钮，演练场自动展开、自动切到该规则绑定的目标连接/库，并高亮对应输出行。
   - 右上角提供 **`[↺ 还原演练改动]`** 按钮：进入演练或首次在演练场改规则时自动记录快照点，试错后可一键回退演练期间的规则变更。
2. **当前库规则控制台（原地 0ms 动态启停 / 拉入 / 新建）**：
   - 实时列出对「当前目标连接 + 数据库」关联的规则胶囊（若当前库在「免脱敏例外」白名单中，显著提示「当前连接/库处于免脱敏例外中，查询将原样返回」并提供一键移除例外快捷按钮）。
   - **胶囊原地开关**：
     - 若规则仅绑定当前连接/库，点击胶囊开关直接切换该规则的启用/停用（`0ms` 刷新下方演练输出）；
     - 若规则是全局规则（`全部连接`），点击胶囊操作可选择 **「仅在当前库跳过」**（自动为当前库生成精确跳过或收缩范围）或 **「全局停用此规则」**，无需滚回页面顶部翻找。
   - **快捷调配**：提供 **`[+ 拉入已有规则到此库 ▾]`**（列出当前未在此库生效的其他已定义规则，点选即可将其启用或把当前库并入其生效范围）与 **`[+ 针对此库新建规则]`**（打开可拖拽规则弹窗并自动预填当前连接/库）。
3. **双演练数据源（明确运行机制）**：
   - **模式 A：`规则样例即时演练`（默认档，零网络请求）**：
     - 根据当前目标库实际生效的规则集 **1:1 动态生成对应验证行**（例如只给 `shop` 库配了 `orders.buyer_memo` 和 `手机号码`，表格就精准生成这两行并支持直接修改测试输入值；切到无任何生效规则的 `log_db` 时明确提示 `当前库生效规则 0 条 · MCP 查询将 100% 原样返回`）；同时支持 `+ 添加自定义测试字段行` 验证防误伤。
   - **模式 B：`真实 SQL 只读试跑`（实战档，显式运行按钮 + 内存快照 0ms 调参）**：
     - 左上角支持从当前库按需拉取真实表名点选填入 `SELECT * FROM <表名> LIMIT 5`，也支持手写包含 `AS` 别名、多表 `JOIN` 或函数的 SELECT 语句。
     - 提供显式 **`[▶ 运行试跑]`** 按钮（支持快捷键 `⌘/Ctrl + Enter`），绝不在输入半途自动触发查库。
     - **服务端安全门禁**：调用专用后端试跑接口 `preview_data_masking_sql`（保留旧别名 `preview_mcp_masking_sql` 兼容），面向当前桌面/已鉴权 Web 用户允许对任意已保存 SQL 连接试跑（外部 MCP Bearer Token 无法访问 `/api/app-settings/*`），强制通过 `read_only_gate::require_single_read_only_statement` + `is_write_sql_for_database` 双重只读校验（任何写语句/DDL/锁读直接拒绝）、硬钳制最多读取 **前 5 行原始快照**、短超时保护（默认 10s），且**绝不写入查询历史日志**。
     - **一次查库，无限次 0ms 调规则**：试跑取回 5 行结果与 SQL 源列分析快照后缓存于前端演练场内存中（关闭设置页即销毁）；此后用户在规则控制台开关规则、改掩码保留位数或新建规则时，**无需再次点击运行查库**，直接基于该 5 行快照 `0ms` 实时重算脱敏前后对比！仅当用户修改了 SQL 文本或切换了连接/库时，提示重新点击 `[▶ 运行试跑]`。
4. **多视图对比与结果行级「指哪打哪」**：
   - 支持切换 **`脱敏前后对比`**、**`仅看 AI 收到结果`**、**`MCP JSON 报文`** 三种视图。
   - 结果每一行清晰标注物理源列（如 `remark (源列: users.phone)`）及命中规则标签：
     - 对 `[未命中]` 的列，右侧直接提供 **`[+ 脱敏此列]`**，点击弹出可拖拽规则弹窗并自动填好 `连接 / 数据库 / 源表 / 字段名`；
     - 对被全局或内置规则命中的列，右侧直接提供 **`[豁免此列]`**，一键生成该表该列的白名单放行规则，当场恢复明文。

---

## 三、技术架构与通用引擎设计

### 3.1 双层解耦架构（`crates/dbx-core/src/ai/mcp_masking/`）

为满足“一期覆盖全部数据库查询，后续配置中心（Nacos/Consul）、消息队列（Kafka/RabbitMQ/MQTT）与插件工具可快速接入”的架构要求，脱敏引擎拆分为 **规则判定核心** 与 **通用数据载体适配器** 两层：

```mermaid
flowchart TD
    subgraph Core["1. 规则与范围判定核心 (工具无关)"]
        Policy["McpMaskingPolicy<br/>(总开关 + 免脱敏例外 + 内置规则 + 自定义规则)"]
        Target["MaskingTargetContext<br/>(connection_id, group_ids, sub_scope, db_type)"]
        Compiled["CompiledMasker<br/>(预编译通配符/正则 + HMAC 密钥 + 严格模式标志)"]
        Policy --> Compiled
        Target --> Compiled
    end

    subgraph Carriers["2. 四大通用数据载体适配器"]
        Tabular["Tabular 表格载体<br/>(QueryResult + SQL 源表/源列映射)"]
        Document["Document 文档树载体<br/>(serde_json::Value 递归键值脱敏)"]
        KeyValue["KeyValue 键值载体<br/>(Hash / Map / Properties 键值脱敏)"]
        Text["Text 文本扫描载体<br/>(纯文本/日志/报错消息局部打码)"]
    end

    Compiled --> Tabular & Document & KeyValue & Text

    subgraph Phase1["一期接入：全部数据库查询与审计链路"]
        SQL["SQL 全方言: dbx_query / dbx_execute_query / dbx_execute_batch + QueryCursorStore"]
        Mongo["文档库: MongoDB 查询结果 & SQL JSON 列"]
        Redis["键值库: dbx_execute_redis_command (Hash/JSON/String/List/Set/Stream)"]
        Audit["错误消息清洗 & MCP 调用历史 (mcp_response_json + details_json 统计)"]
    end

    Tabular --> SQL
    Document --> SQL & Mongo & Redis
    KeyValue --> Redis
    Text --> SQL & Mongo & Redis & Audit
```

- **统一 `sub_scope` 抽象**：范围匹配器将连接下属子资源抽象为 `sub_scope: Option<&str>`（与 `mcp_access.rs` 中的 `McpRuleTarget::Scope` 同构）。在 SQL / MongoDB 中传入 `database` 名称，在 Redis 中传入逻辑库号 `db.to_string()`；未来接入 Nacos 时可直接传入 `namespace`，接入 MQ 时直接传入 `topic` / `queue`，无需改动策略数据结构。

### 3.2 数据结构定义与统一通道解析契约（`DataMaskingPolicy` + `DataMaskingChannelProfile`）

独立存储于 `app_settings` 表键 `"data_masking_policy"`（`DataMaskingPolicy`，保留 `McpMaskingPolicy` 类型别名向后兼容），自动无损读取旧版 `mcp_access_policy.masking` / `mcp_global_policy.masking`，并对无 `channelMode` 字段的历史 `data_masking_policy` JSON 自动反序列化为 `DataMaskingChannelMode::Unified`（100% 向后兼容）：

```rust
/// 脱敏规则配置方式：统一配置（默认）或按通道独立配置
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataMaskingChannelMode {
    #[default]
    Unified,
    PerChannel,
}

/// 单通道完整脱敏配置集（`PerChannel` 模式下由 `mcp_profile` / `ai_chat_profile` 独立持有，
/// 也是运行期 `resolve_for_channel(channel)` 的统一解析视图）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataMaskingChannelProfile {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub resolve_sql_source_columns: bool,
    #[serde(default = "default_true")]
    pub mask_structured_json: bool,
    #[serde(default)]
    pub strict_mode: bool,
    #[serde(default)]
    pub exempt_scopes: Vec<McpMaskingScopeTarget>,
    #[serde(default = "default_builtin_masking_rules")]
    pub builtin_rules: Vec<McpBuiltinMaskingRule>,
    #[serde(default)]
    pub custom_rules: Vec<McpCustomMaskingRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataMaskingPolicy {
    /// 配置方式：默认 `Unified`（共用顶层规则），按需切换为 `PerChannel`（按通道独立）
    #[serde(default)]
    pub channel_mode: DataMaskingChannelMode,
    /// 全局总开关（`Unified` 模式下生效，默认 false，保持向后兼容）
    #[serde(default)]
    pub enabled: bool,
    /// `Unified` 模式生效通道：外部 MCP 服务（默认 true）
    #[serde(default = "default_true")]
    pub apply_to_mcp: bool,
    /// `Unified` 模式生效通道：内置 AI 对话 / Agent（默认 true）
    #[serde(default = "default_true")]
    pub apply_to_ai_chat: bool,
    /// `Unified` 模式：解析 SQL 别名与 JOIN 物理源表字段（默认 true）
    #[serde(default = "default_true")]
    pub resolve_sql_source_columns: bool,
    /// `Unified` 模式：递归扫描 JSON 列与结构化 JSON 文本（默认 true）
    #[serde(default = "default_true")]
    pub mask_structured_json: bool,
    /// `Unified` 模式：严格防绕过模式（默认 false）
    #[serde(default)]
    pub strict_mode: bool,
    /// `Unified` 模式：免脱敏连接/子库白名单
    #[serde(default)]
    pub exempt_scopes: Vec<McpMaskingScopeTarget>,
    /// `Unified` 模式：7 类内置常用规则配置
    #[serde(default = "default_builtin_masking_rules")]
    pub builtin_rules: Vec<McpBuiltinMaskingRule>,
    /// `Unified` 模式：用户自定义脱敏规则（按数组顺序匹配，优先级高于内置规则）
    #[serde(default)]
    pub custom_rules: Vec<McpCustomMaskingRule>,
    /// `PerChannel` 模式：外部 MCP 服务独立脱敏配置集
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_profile: Option<DataMaskingChannelProfile>,
    /// `PerChannel` 模式：内置 AI 对话 / Agent 独立脱敏配置集
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_chat_profile: Option<DataMaskingChannelProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpMaskingScopeTarget {
    pub connection_id: String,
    /// `All` 表示该连接下所有库/子范围；`Selected` 表示匹配 `databases` 中的精确名或 `*` 通配符
    #[serde(default)]
    pub database_mode: McpMaskingDatabaseMode,
    #[serde(default)]
    pub databases: Vec<String>,
}
```

**统一通道解析收口（Single Resolution Entrypoint）**：
- Rust 侧提供 `DataMaskingPolicy::resolve_for_channel(&self, channel: DataMaskingChannel) -> DataMaskingChannelProfile`，TypeScript 侧镜像提供 `resolveChannelMaskingProfile(policy, channel)`：
  - 当 `channel_mode == Unified` 时，从顶层字段投影生成 profile，其中 `enabled = self.enabled && (apply_to_mcp / apply_to_ai_chat)`；
  - 当 `channel_mode == PerChannel` 时，返回对应的 `mcp_profile` 或 `ai_chat_profile`（若字段缺失则安全回退至顶层统一投影）；
- `is_enabled_for_channel`、`uses_stable_hash_for_channel`、`uses_stable_hash`、`CompiledMasker::compile_for_channel`、前端 `buildAiContext`、状态联动条 `DataMaskingStatusStrip` 与演练场全部收口至该统一解析入口，任何调用方均不再裸读顶层 `enabled` / `exempt_scopes` / `builtin_rules` / `custom_rules`；
- `normalized()` 同时归一化顶层字段与 `mcp_profile` / `ai_chat_profile`（处于 `PerChannel` 模式时自动补齐缺失的通道 profile），`validate()` 同时校验顶层及两通道 profile 中全部自定义规则正则合法性。

自定义规则 `McpCustomMaskingRule` 包含：
- `id: String`、`name: Option<String>`、`enabled: bool`
- `scope_mode: McpMaskingRuleScopeMode`（`All` | `Selected`）+ `scopes: Vec<McpMaskingScopeTarget>`
- `skip_scopes: Vec<McpMaskingScopeTarget>`（支持演练场对某全局规则一键“仅在当前库跳过”，内置规则同样具备 `skip_scopes`）
- `table_pattern: Option<String>`（支持逗号分隔多表名与 `*` 通配符，大小写不敏感）
- `match_mode: McpMaskingMatchMode`（`ColumnWildcard` | `ColumnRegex` | `ValueRegex`）
- `pattern: String`
- `action: McpMaskingAction`：
  - `PartialMask { prefix_keep: usize, suffix_keep: usize, mask_char: char }`
  - `EmailMask`
  - `FixedReplace { replacement: String }`
  - `StableHash`
  - `RemoveColumn`
  - `BlockQuery`
  - `Allow`（白名单豁免）

### 3.3 规则判定优先级

对任一 `(channel, connection_id, sub_scope)` 的查询请求，先通过 `let profile = policy.resolve_for_channel(channel)` 解析出当前通道生效的 `DataMaskingChannelProfile`：

1. **通道开关与免脱敏白名单检查**：
   - 若 `!profile.enabled` → 直接零开销放行。
   - 若 `(connection_id, sub_scope)` 命中 `profile.exempt_scopes` → 直接零开销放行。
2. **预编译目标库生效规则集**：
   - 从 `profile.custom_rules` 与 `profile.builtin_rules` 中过滤出 `enabled == true`、命中 `(connection_id, sub_scope)` 且未命中 `skip_scopes` 的规则。
3. **单列 / 单字段匹配顺序（高优先级在前）**：
   1. **带 `table_pattern` 限定的自定义规则**（按用户列表顺序，当查询能解析出物理源表或显式单表名时优先精确命中）；
   2. **不限表名的自定义规则**（按用户列表顺序；若命中 `Allow` 白名单动作，则该列直接标记为放行，不再执行后续内置规则）；
   3. **已启用的内置常用规则**（先通过防误伤类型/后缀守卫，再按源列名/返回列名匹配；对未命中列名但属于字符串类型的单元格，按内置高置信度值特征正则做局部内容擦除，如大段备注或 JSON 串中夹带的手机号、身份证、邮箱、API Key）。

### 3.4 SQL 源列追踪与标准/严格模式分层

直接复用并扩展 `dbx-sql-core::sql_editability` 的 SELECT 投影与 `FROM / JOIN` 源表分析能力：

1. **物理源列映射（覆盖单表、表别名、列别名与多表 `JOIN`）**：
   - 对 `SELECT u.phone AS remark, o.buyer_memo FROM users u JOIN orders o ON ...`：解析得到输出第 0 列 `remark` 对应物理源表 `users`、物理源列 `phone`；输出第 1 列 `buyer_memo` 对应物理源表 `orders`、物理源列 `buyer_memo`。
   - 匹配规则时，**同时以 `(source_table, source_column)` 和 `(None, result_column_name)` 参与判定**（物理源列优先），彻底封堵通过 `SELECT phone AS x` 或多表 `JOIN` 改别名绕过表级/列级脱敏的路径。
2. **表达式引用列扫描（如 `SELECT CONCAT(u.phone, '-bak') AS info FROM users u`）**：
   - 对非纯列投影的计算表达式，扫描其中引用的标识符并关联 `FROM` 源表：
     - 若引用的源列命中了 `BlockQuery` / `RemoveColumn` / `FixedReplace` / `StableHash` 规则，则直接对该计算列执行对应阻断、移除或整格替换；
     - 若命中了 `PartialMask` / `EmailMask` 规则，优先对输出文本执行值特征局部打码，若无值正则（如自定义纯列名规则）则安全退化为固定掩码 `******`，避免拼接导致明文外泄。
3. **聚合计数放行与严格防绕过模式**：
   - `COUNT(*)`、`COUNT(phone)` 等纯数值统计结果且未命中 `BlockQuery` 时，在**标准模式**下正常放行，保障 AI 统计分析体验。
   - 当用户开启高级选项中的 **严格防绕过模式（`strict_mode = true`）** 时：凡是包含无法静态追溯物理源表列的复杂函数表达式、CTE、子查询、集合运算（`UNION`）或动态结果集的 SQL SELECT 查询，直接 Fail-Closed 拦截并返回 `MCP_MASKING_STRICT_BLOCKED` 错误码。

### 3.5 双通道全链路拦截点（外部 MCP + 内置 AI 对话 / Agent）

1. **通道 A：外部 MCP 服务（`crates/dbx-mcp/src/server.rs`，`DataMaskingChannel::Mcp`）**：
   - `DbxBackend::load_data_masking_policy()` 实时读取独立 `data_masking_policy`，通过 `policy.resolve_for_channel(DataMaskingChannel::Mcp)` / `policy.is_enabled_for_mcp()` 解析 `MCP 服务` 通道生效配置；未开启时零开销短路放行；策略或对应通道配置变更立即使既有分页游标 `CURSOR_EXPIRED` 失效。
   - 全覆盖 `dbx_query`、`dbx_execute_query`（SQL + 事务 + MongoDB + 游标）、`dbx_execute_batch`、`dbx_execute_redis_command`、`dbx_explain_query` 报错清洗、`dbx_salesforce_apply_write` 报错清洗及本地 `CALL_HISTORY` 落盘。
2. **通道 B：内置 AI 对话 / Agent（`DataMaskingChannel::AiChat`）**：
   - **API 型 Agent 工具链**（`crates/dbx-core/src/ai/agent_tools.rs` `execute_tool_scoped`）：通过 `CompiledMasker::compile_for_channel(&policy, DataMaskingChannel::AiChat, ...)` 解析 `AI 对话 / Agent` 生效配置集，对 `execute_query`（SQL / Solr REST / MongoDB shell）、`get_sample_data`、`browse_collection`（向量数据库）、`execute_redis_command` 及 `explain_query`（送往 LLM 的执行计划文本与报错，保留前端可视化 `explain_data`）执行单向结果脱敏；同时为 `dbx-mcp` `LocalBackend` 提供 `execute_tool_unmasked` 入口，严防双重脱敏或通道串扰。
   - **CLI 型 AI 子进程**（Claude Code / Codex / Cursor / CodeBuddy / OpenCode 等，`crates/dbx-ai-provider/src/ai_cli_agent.rs`）：通过 `dbx_mcp_scope_env` 注入 `DBX_MCP_CHANNEL=ai_chat`，使受限 `dbx-mcp` 子进程自动按 `DataMaskingChannel::AiChat` 解析通道独立配置并复用整套服务端脱敏拦截。
   - **前端编辑器附带上下文**（`apps/desktop/src/lib/ai/ai.ts` `buildAiContext` & `AiAssistant.vue`）：通过 `resolveChannelMaskingProfile(policy, "ai_chat")` 读取 `AI 对话 / Agent` 通道生效规则（含 `stable_hash` 预计算），在开启时对附带进入 Prompt 的 `lastResultPreview`（支持 `RemoveColumn` 列剥离、`BlockQuery` 省略与 JSON 递归脱敏）、`lastError` 及 `selections` 执行同构脱敏。
3. **演练场全连接只读 SQL 试跑门禁**（`preview_data_masking_sql` / `/api/app-settings/data-masking/preview-sql`）：
   - 允许对当前实例任意已保存 SQL 连接执行试跑（外部 MCP Bearer Token 无法访问 `/api/app-settings/*`），继续严格强制 `require_single_read_only_statement` + `is_write_sql_for_database` 双重只读门禁、硬截断最多 **5 行**、`10 秒` 超时且不写入查询历史。
   - `StableHash` HMAC 密钥优先读取加密 `SecretStore` 命名空间 `__dbx_data_masking__/hmac_key`，并自动向下兼容已生成的 `__dbx_mcp_masking__/hmac_key`。

### 3.6 存储兼容性、Fail-Closed 与 HMAC 密钥隔离

1. **独立持久化与 100% 向后兼容无损迁移**：
   - 脱敏策略独立存储于 `app_settings` 表 `"data_masking_policy"` 键；当独立键尚不存在时，`Storage::load_data_masking_policy` 自动从旧版 `mcp_access_policy.masking` 或 `mcp_global_policy.masking` 无损读取并归一化，确保单独保存 MCP 权限不会互相覆盖。
   - 旧版已保存的 `data_masking_policy` JSON 不含 `channelMode` / `mcpProfile` / `aiChatProfile` 字段时，自动反序列化为 `channelMode: "unified"`，原有开关、免脱敏与规则 100% 保持不变。
2. **损坏配置 Fail-Closed**：
   - 若持久化 JSON 损坏导致策略解析失败，`load_data_masking_policy` 直接返回错误阻断受保护通道调用；保存时 `validate()` 同步校验顶层及 `mcp_profile` / `ai_chat_profile` 内全部自定义规则正则合法性，运行期遇到非法正则按 Fail-Closed 阻断或整格掩码处理，绝不静默退回明文。
3. **HMAC 密钥加密隔离与 Fail-Closed**：
   - `StableHash` 使用的随机密钥**不存入 `DataMaskingPolicy` 明文配置 JSON**，而是首次使用时在进程内互斥保护下生成并通过加密 `Storage::get_secret / set_secret` 存储在 `connection_secrets` 表中（命名空间 `__dbx_data_masking__`，自动兼容旧命名空间 `__dbx_mcp_masking__`）；读取失败时直接传播错误并 Fail-Closed（返回 `MCP_MASKING_POLICY_INVALID`），绝不覆盖既有加密密钥，也绝不回退到任何公开常量密钥。
   - 在 `WebBackend` 模式下，通过已鉴权的 `/api/app-settings/data-masking/compute-hashes`（兼容旧 `/mcp-masking/compute-hashes`）端点按批（512 条/批）计算 `StableHash` 摘要，实现零密钥下发且与演练场 / `LocalBackend` 输出 1:1 对齐。
4. **跨库引用与多数据源细粒度作用域**：
   - SQL 查询按连接 `DatabaseType` 选择对应方言（含 SQL Server `MsSqlDialect` 方括号标识符 + `GROUP BY`）并解析跨库限定表名（如 MySQL `prod_db.table`、SQL Server `prod_db.dbo.table` 及批量脚本中的 `USE db`）：按各投影列真实所属库匹配当前通道的子库规则与免脱敏边界，复杂 CTE/集合查询按全部非免脱敏引用库的并集保守脱敏。
   - MongoDB 路径递归解包 `MongoCommand::InDatabase`（`db.getSiblingDB(...)`）定位真实目标库，并透传 `collection` 与 `distinct` 源字段名，确保集合级自定义规则、白名单和 `distinct` 列规则完整生效；`explain_query` 路径同步接入文本敏感字面量擦除。

---

## 四、模块落地文件清单

| 层级 | 文件路径 | 说明 |
| :--- | :--- | :--- |
| **设计文档** | `docs/mcp-data-masking-design.md` | 本完整设计方案文档 |
| **核心引擎 (`dbx-core`)** | `crates/dbx-core/src/ai/mcp_masking.rs`<br/>`crates/dbx-core/src/ai/agent_tools.rs` | `DataMaskingPolicy`、`DataMaskingChannelMode`（`Unified` / `PerChannel`）、`DataMaskingChannelProfile`、`resolve_for_channel` 统一收口、7 类内置规则与防误伤守卫、SQL 源列解析、四大通用载体适配器、内置 AI Agent 单向脱敏 |
| **存储与 CLI 通道 (`dbx-core` / `dbx-ai-provider`)** | `crates/dbx-core/src/persistence/storage.rs`<br/>`crates/dbx-ai-provider/src/ai_cli_agent.rs` | `data_masking_policy` 独立存储与旧字段自动迁移、HMAC 密钥加载；CLI Agent 子进程 `DBX_MCP_CHANNEL=ai_chat` 通道注入 |
| **MCP 服务端 (`dbx-mcp`)** | `crates/dbx-mcp/src/backend.rs`<br/>`crates/dbx-mcp/src/server.rs` | `DbxBackend` 读取独立 `DataMaskingPolicy` 与 HMAC 密钥；按运行通道（`Mcp` / CLI `AiChat`）解析配置集并拦截全套工具返回与历史落盘 |
| **桌面/Web 接口** | `src-tauri/src/commands/app_settings.rs` & `src-tauri/src/lib.rs`<br/>`crates/dbx-web/src/routes/app_settings.rs` & `crates/dbx-web/src/main.rs` | 独立 `load/save_data_masking_policy`、`preview_data_masking_sql` 只读试跑接口（最多 5 行原始快照 + SQL 源列分析、不写查询历史）及 `compute_data_masking_hashes` |
| **前端模型与上下文脱敏** | `apps/desktop/src/lib/mcp/mcpMasking.ts`<br/>`apps/desktop/src/lib/ai/ai.ts`<br/>`apps/desktop/src/components/editor/AiAssistant.vue`<br/>`apps/desktop/src/stores/settingsStore.ts` | `DataMaskingChannelMode` / `DataMaskingChannelProfile`、`resolveChannelMaskingProfile`、统一/分通道无缝切换与同步辅助函数、`buildAiContext` 按 `ai_chat` 通道同构脱敏 |
| **前端界面组件** | `apps/desktop/src/components/settings/McpDataMaskingPanel.vue`<br/>`apps/desktop/src/components/settings/DataMaskingStatusStrip.vue`<br/>`apps/desktop/src/components/settings/McpMaskingRuleDialog.vue`<br/>`apps/desktop/src/components/settings/McpMaskingScopePicker.vue`<br/>`apps/desktop/src/components/settings/McpMaskingPlayground.vue`<br/>`apps/desktop/src/components/editor/EditorSettingsDialog.vue` | 左侧一级目录 `数据脱敏`、`统一配置 / 按通道独立` 分段切换与双通道独立 Tab、`从另一通道同步规则`、切回统一基准选择确认框、`AI`/`MCP` 页联动状态条（直达对应通道 Tab）、通道感知范围选择器与演练场 |
| **设置搜索与国际化** | `apps/desktop/src/lib/settings/settingsSearch.ts`<br/>`apps/desktop/src/i18n/locales/*.ts`（全部 15 个受支持语言） | 独立 `masking` 设置搜索分类路由、按语言本地化演练样例及全部 15 种语言的完整原生词条 |

---

## 五、验收标准

1. **默认极简 + 按需独立双模无缝切换**：默认处于「统一配置」模式，开启后 5 项高危内置规则同时保护 `MCP 服务` 与 `AI 对话 / Agent`；切换为「按通道独立」时自动克隆原配置作为两通道起点，两个独立 Tab 均可独立开关、配置免脱敏、调整内置/自定义规则并支持一键「从另一通道同步规则」；切回「统一配置」时弹窗确认沿用基准，绝不静默丢数据。
2. **范围极简无冲突**：页面无第二棵重复连接权限树，也不在单条规则内叠加通道三维矩阵；内置与自定义规则均保留 `[全部连接]` 范围按钮并支持定向到多个连接/数据库（含 `tenant_*` 通配）；独立模式下 `MCP 服务` Tab 选库器默认筛选已向 MCP 开放连接，`AI 对话` Tab 默认展示全部连接；已删除连接的失效绑定跨双通道统一检测与一键清理。
3. **千库选库体验流畅**：双栏选择器左栏勾选整连零查库请求；切「指定库」才按需加载库列表，采用 100 条/批向下追加渲染，点击「显示更多」时滚动条严保当前位置绝不跳回顶部，搜索与全选覆盖全量结果。
4. **可拖拽无遮挡弹窗**：新增/编辑/复制自定义规则弹窗可在窗口内自由拖拽位置，背景不模糊不压黑，方便直接对照底下老规则。
5. **演练场与状态条通道联动**：`AI` 与 `MCP` 页顶部的 `DataMaskingStatusStrip` 准确反映对应通道在当前模式下的真实启用状态与规则数，点击直达对应通道 Tab；底部演练场自动绑定当前编辑中的通道配置集并展示试跑通道标识，「真实 SQL 只读试跑」拉取 5 行快照后切换 Tab 或调规则均 0ms 即时刷新。
6. **双通道全链路无死角**：外部 MCP 全套工具及历史落盘按 `Mcp` 通道生效配置脱敏；内置 AI 对话（API Agent 工具链、CLI Agent 子进程、编辑器附带查询结果/报错上下文）按 `AiChat` 通道生效配置单向脱敏，不影响 DBX 本地数据表格明文查看。

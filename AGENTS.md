# AGENTS.md

本文件用于约束 AI Agent 与协作者在 **DBX** 仓库中的编码风格、架构边界、资源同步与验证流程。任何修改均应遵守以下规范。

本文件是仓库级入口。进入某个子目录后，先阅读本文件，再阅读该目录及其更深层级中的 AGENTS.md。越靠近目标文件的约束越具体，不能用更宽泛的约定绕过更具体的约束。

---

## 1. 技术栈与核心目录边界

DBX 是一个多端数据库管理平台，主要模块分布如下：

| 路径 | 职责 | 说明 |
| --- | --- | --- |
| `apps/desktop/src/` | Vue 3 + TypeScript + Vite 前端 | 桌面端与 Web 端共享前端 |
| `src-tauri/` | Tauri 2 桌面端壳与命令层 | 仅负责桌面原生集成与命令转发 |
| `crates/dbx-core/` | Rust 核心业务编排层 | 连接、查询、Schema、导入导出、AI、安全与持久化 |
| `crates/dbx-web/` | Web / Docker HTTP 后端（Axum） | HTTP 路由与 SSE 接口，编排逻辑委托 `dbx-core` |
| `crates/dbx-*` | 下层 Rust 基础与驱动 crates | `dbx-types`、`dbx-sql`、`dbx-drivers`、`dbx-formats`、`dbx-ai-provider`、`dbx-plugin-runtime`、`dbx-platform`、`dbx-cli`、`dbx-mcp`、`dbx-sqlite-worker` |
| `packages/` | Node/TS CLI、MCP 包装包与测试 | `@dbx-app/cli`、`@dbx-app/mcp-server`、`@dbx-app/plugin-cli`、`mongo-shell`、`app-tests/` |
| `plugins/` | 声明式连接类型、SQL 方言与插件 SDK | `connection-types/`、`dialects/`、`sdk/` |
| `agents/` | Java/Gradle JDBC Agent 驱动 | 需要 JDK 21 |
| `docs/` | 官方文档站点（Next.js） | `docs/content/docs/` |
| `scripts/` | 构建、类型同步与架构守卫脚本 | 含 `core-architecture.test.mjs`、`sync-connection-types.mjs` |

### 强制架构边界

1. **Rust 单向依赖**（详见 `crates/ARCHITECTURE.md`，由 `pnpm test:architecture` 强制校验）：
   - 依赖流向固定为：`src-tauri` / `dbx-web` / `dbx-cli` / `dbx-mcp` → `dbx-core` → 下层 crates。
   - 下层 crate **严禁反向依赖 `dbx-core`**（包括 `dev-dependencies` 与 `build-dependencies`）。
   - 涉及多层的 Rust 集成测试统一放在 `crates/dbx-core/tests/`，不要把数据库连接引入 `dbx-sql`、`dbx-types` 或 `dbx-formats`。
   - `dbx-core/src/` 根目录仅保留 `lib.rs` 与 `cc_switch.rs`，业务实现必须放入对应领域子目录（`connection/`、`query/`、`schema/`、`data/`、`ai/`、`admin/`、`persistence/`、`safety/`、`host/` 等），禁止用 `#[path]` 伪装目录或复制 DTO 定义。
   - 入口层（`src-tauri/src/commands/`、`crates/dbx-web/src/routes/`）只负责参数校验、调用 `dbx-core` 与错误映射，禁止复制核心编排流程（如数据传输必须调用 `transfer_runner::run_transfer`）。
2. **前端 `src/lib` 领域划分**（详见 `apps/desktop/src/lib/README.md`）：
   - 按产品/运行时域组织代码（如 `backend/`、`common/`、`app/`、`tabs/`、`sidebar/`、`connection/`、`database/`、`metadata/`、`schema/`、`table/`、`sql/`、`editor/`、`query/`、`dataGrid/`、`ai/`、`mcp/` 等）。
   - **禁止在 `apps/desktop/src/lib/` 根目录新增零散文件**。
   - 单元测试放在 `apps/desktop/src/lib/__tests__/<domain>/` 下，与源码目录结构镜像；移动模块时同步更新引用与测试路径。

---

## 2. 格式化与静态检查规范

### TypeScript / Vue（`apps/desktop/src/`）

- **包管理器与模块规范**：统一使用 `pnpm`（`10.34.7`，Node.js `>=22.13.0`），仓库为 ESM（`"type": "module"`）。
- **格式化（`oxfmt`）**，严格遵循 `.oxfmtrc.json`：
  - `tabWidth: 2`（2 空格缩进）
  - `singleQuote: false`（统一使用双引号 `"`）
  - `printWidth: 300`（单行最大宽度 300，保持表达式整洁，避免无意义折行）
  - `trailingComma: "all"`（多行结构保留尾随逗号）
  - `bracketSpacing: true`、`arrowParens: "always"`
- **Lint（`oxlint`）**：
  - 执行 `pnpm lint`（`oxlint --vue-plugin apps/desktop/src --max-warnings=61`）。
  - 禁止引入任何新的 warning 或 error。
- **TypeScript 严格模式**（`apps/desktop/tsconfig.json`）：
  - 开启 `strict: true`、`noUnusedLocals: true`、`noUnusedParameters: true`、`noFallthroughCasesInSwitch: true`。
  - 优先使用 `import type` 导入纯类型；路径别名统一使用 `@/*`（指向 `apps/desktop/src/*`）。
  - 类型检查命令 `pnpm typecheck`（`vue-tsc` 在本仓库需要较大堆内存，脚本与 CI 中配置为 `--max-old-space-size=8192`）。
- **Git Pre-commit**：`.husky/pre-commit` 通过 `lint-staged` 自动对暂存的 `apps/desktop/src/**/*.{ts,vue}` 运行 `oxfmt`。

### Rust（`src-tauri/` & `crates/`）

- **格式化（`rustfmt`）**，严格遵循 `rustfmt.toml`：
  - `edition = "2021"`
  - `max_width = 120`
  - `use_small_heuristics = "Max"`
  - 注意：`.husky/pre-commit` 仅自动格式化 `src-tauri`、`crates/dbx-core`、`crates/dbx-web` 中暂存的 `.rs` 文件；修改其他 crate 时务必手动运行 `cargo fmt`。
- **Clippy（`clippy.toml`）**：
  - `too-many-arguments-threshold = 10`
  - CI 对工作区执行 `--all-targets ... -- -D warnings`，所有 warning 均视为编译失败，提交前需清理无用导入、死代码与 Clippy 告警。

---

## 3. 前端编码风格（Vue 3 + Tailwind v4）

- **组件写法**：
  - 统一使用 `<script setup lang="ts">`。
  - 使用基于 TypeScript 泛型的 `defineProps<{ ... }>()` / `defineEmits<...>()` 声明接口。
  - 状态管理使用 Pinia Setup Store 风格（`defineStore("name", () => { ... return { ... }; })`，参考 `apps/desktop/src/stores/navigationStore.ts`）。
- **UI 组件与图标**：
  - UI 基础组件基于 `reka-ui` + `shadcn-vue`（配置见 `apps/desktop/components.json`，`style: "reka-nova"`），放在 `apps/desktop/src/components/ui/`，业务组件尽量复用基础组件而非手写重复控件。
  - 图标统一从 `@lucide/vue` 导入，不使用其他图标库混杂。
- **样式与主题**：
  - 基于 Tailwind CSS v4 与 `apps/desktop/src/styles/tokens.css` / `globals.css` 中的设计 Token。
  - 优先使用语义化 Tailwind 类（如 `bg-background`、`text-muted-foreground`、`border-border`、`bg-destructive`）与 `dark:` 变体（基于 `.dark` 类而非系统媒体查询），禁止硬编码与主题割裂的固定色值。
  - 类名合并统一使用 `@/lib/common/utils` 导出的 `cn()`。
  - 尽量避免编写 `<style scoped>`，仅在覆盖第三方库内部 DOM（如 `:deep(.splitpanes__splitter)`）或特定关键帧动画时使用，且颜色应引用 `var(--border)`、`var(--primary)` 等 CSS 变量。
- **跨端运行时兼容**：
  - 前端同时运行于 Tauri 桌面端与 Docker/Web（含普通 HTTP 非安全上下文），避免直接假设存在 `window.__TAURI__` 或安全上下文 API（例如生成 UUID 必须使用 `@/lib/common/utils` 的 `uuid()`，不要直接调用 `crypto.randomUUID()`）。
- **国际化（i18n）**：
  - 禁止在模板或 TS 逻辑中硬编码面向用户的可见文本，统一使用 `vue-i18n` 的 `useI18n()` / `t("...")`。
  - 以 `apps/desktop/src/i18n/locales/en.ts`（及其拆分模块）作为基准词条源；新增或修改 key 时保持各语言文件结构一致（CI 中的 `i18n-autofill.yml` 会辅助补全翻译）。

---

## 4. Rust 与跨端工程风格

- **Feature 组合与兼容性**：
  - `sqlite-bundled`、`sqlite-sqlcipher`、`sqlite-multiple-ciphers` 属于不同的 SQLite 后端实现，**禁止在 workspace 上使用 `--all-features`**，请显式指定合法 feature 组合（参考 `Makefile` 的 `cargo-check-fast` / `cargo-test-fast` 与 `.github/scripts/ci-rust.mjs`）。
  - 保留 `dbx-core` 原有对外 re-export 路径和类型身份（受 `public_api_compatibility` 测试约束）。
  - `test-support` feature 仅允许出现在 `dev-dependencies` 中，禁止在生产依赖启用。
  - 保持 `Cargo.toml` 中的 `[profile.dev] debug = "line-tables-only"` 及 `[patch.crates-io]` 处的兼容性注释，不要随意删除原因说明。
- **数据驱动能力与安全边界**：
  - 数据库能力判断（如比较模式、支持的连接形态等）必须从共享的驱动清单读取（`supportsDatabaseCompareMode` 等），禁止在业务代码里硬编码 `new Set<DatabaseType>`。
  - `dbx-web` 统一通过 `AppError::from_backend_error(BackendError)` 返回结构化错误（SQL 语法/执行错误映射为 HTTP `422`，内部故障为 `500`）。
  - 危险 SQL、只读保护、Schema Diff 破坏性操作确认必须在 `dbx-core` 后端强制校验，前端 UI 确认只是辅助，不可作为唯一安全边界。
- **数据库方言与 DDL 生成**：
  - 跨数据库 DDL 生成与类型映射应通过方言/Profile 机制驱动，避免在生成器主流程中散落大量 `if Mysql` / `if Access` 等分支判断。

---

## 5. 声明式源头与生成产物（勿手改产物）

以下文件由脚本或构建流程生成，**修改源头后必须运行对应同步命令**，不要直接手改生成结果：

1. **连接类型与 Profile 清单**：
   - 源头：`plugins/connection-types/*.yaml`、`plugins/connection-types/profiles/catalog.yaml`
   - 同步：`pnpm generate:connection-types`（校验：`pnpm check:connection-types`）
   - 产物：`crates/dbx-core/assets/database-drivers.manifest.json`、`apps/desktop/src/types/generated/databaseTypes.ts`、`apps/desktop/src/types/generated/connectionProfiles.ts`
2. **文档导出前端包**：
   - 当修改文档导出相关前端资源时，检查 `pnpm build:docs-export` 对 `crates/dbx-core/assets/` 的影响。
3. **Agent v2 协议**：
   - `crates/dbx-driver-agent/assets/agent-protocol-v2.json` 必须与 `agents/common/src/main/resources/agent-protocol-v2.json` 保持完全一致。
4. **JDBC Agent 版本**：
   - 修改现有 `agents/` 模块时**不要手动修改 `agents/versions.json`**（由发布流水线自动递增）；仅在新增驱动时添加初始版本并更新 `agents/settings.gradle`。
5. **官网文档**：
   - 在 `docs/content/docs/` 新增文档页面后，需同步注册到 `docs/content/docs/meta.json` 和 `docs/content/docs/meta.cn.json`。

---

## 6. 测试编写原则

- **测试覆盖位置**：
  - 前端与集成测试：`vitest.config.ts` 包含 `packages/app-tests/*.test.ts`、`apps/desktop/src/**/*.spec.ts`、`apps/desktop/src/**/*.component.spec.ts`、`docs/lib/*.test.ts`。挂载组件测试务必使用 `.component.spec.ts` 后缀。
  - Rust 测试：使用 `cargo nextest run` + `cargo test --doc`；存储相关测试使用 `dbx_core::persistence::test_storage` 夹具，不得依赖用户系统 Keychain 或 `DBX_SECRET_KEY`。
- **测试质量要求**（遵循 `CONTRIBUTING.md`）：
  - 直接调用生产函数或挂载组件，断言可观测输出、状态变化、错误或事件；Mock 外部边界（如 IPC/HTTP/进程），不要 Mock 被测业务逻辑本身。
  - **禁止在测试中复制实现代码，或通过正则/字符串匹配源码来锁死 CSS 类名、局部变量名、模板片段或内部函数调用拼写**。布局与视觉行为应在浏览器中验证，而非用 CSS 字符串推断。
  - 回归修复优先在现有行为测试套件中补充（多组输入/输出用表驱动用例），避免为单个 Bug 新建脆弱的源码静态检查文件。
  - 未实际运行的 `#[ignore]` 实库测试不得汇报为通过。

---

## 7. 提交与 PR 约定

- **分支命名**：简短明确，如 `feat/redis-key-search`、`fix/mysql-connection-timeout`、`docs/web-api-reference`。
- **Commit 信息**：采用简洁清晰的 Conventional Commits 格式，例如：
  - `feat(schema): show catalog info for Doris`
  - `fix(redis): handle empty scan cursor`
  - `docs: add web API reference for Docker deployments`
- **变更范围**：保持改动聚焦。纯文档修改不夹带代码变动；Bug 修复不顺带重构无关相邻模块。

---

## 8. 常用检查命令速查

根据修改范围在提交前运行对应检查：

```bash
# 前端全套检查（connection-types 校验 + oxfmt + oxlint + vue-tsc + vitest）
pnpm check

# 单独执行前端格式 / Lint / 类型检查 / 测试
pnpm fmt
pnpm lint
pnpm typecheck
pnpm test

# Rust 架构与边界守卫（workspace 依赖、feature 转发、资产一致性）
pnpm test:architecture

# Rust 快速检查与测试（跳过 DuckDB，启用 sqlite-bundled）
make cargo-check-fast
make cargo-test-fast
cargo fmt --check

# Rust 全工作区 Clippy（与 CI 一致，零 warning）
node .github/scripts/ci-rust.mjs clippy workspace fast
```

## 9. Issue 与问题复现

### 开始实现前

- 先阅读 CONTRIBUTING.md，并查看目标目录下适用的 AGENTS.md。
- 使用 DBX Issue MCP 分析历史 Issue、讨论、关联提交和 PR。开发者可以配置以下入口
  <https://gcrelay.eryajf.net/mcp/t8y2/dbx>。
- 对 Issue 的合理性、重复性、影响范围和复现条件进行审查。信息不足时先补充问题描述和复现证据，再决定是否实现。
- 检查 Issue 是否已经被认领，是否存在活跃贡献者，是否已有相关 PR 或其他实现分支。发现已有工作时，应在原 Issue 或 PR 中协同，避免重复认领和重复实现。
- 不要因为 Issue 存在就直接接受其结论。发现重复、无法复现、范围不清或与现有行为相冲突时，应书面说明依据，并与维护者确认处理方向。

### 复现环境

- 需要数据库、桌面端或 Web 环境时，优先使用 dbx-run 测试实验室。入口为 <https://cnb.cool/znb/dbx-run>。
- 按实验室说明 fork 仓库，选择目标环境并执行。记录环境、数据库版本、配置、操作步骤和实际结果，便于他人复现。
- 如果本地环境足以复现，也要在 Issue 或 PR 中写清关键版本和启动方式。不能把“本地可以运行”当作完整复现证据。

## 10. 兼容性与默认行为

- 新增布局、偏好设置、布尔选项或其他配置时，默认值应延续当前版本的实际行为，尽量避免迁移和打破用户习惯。
- 修改默认行为、序列化字段、协议字段、数据库语义、安装目录或进程生命周期时，必须说明兼容性影响、迁移策略和回滚方式。
- 配置迁移应保持幂等，并兼容旧配置文件、旧存储数据和缺少新字段的请求。涉及安全选项时，默认值还必须遵守后端安全边界。
- 前端的确认、隐藏按钮或禁用控件不能替代后端校验。危险 SQL、只读保护和破坏性 Schema Diff 操作必须在 dbx-core 等后端再次确认。

## 11. 提交与 PR 证据

- PR 应关联经过审查的 Issue，说明实现范围、未覆盖范围、复现环境和验证方式。
- 只提交与目标相关的改动。文档、代码、生成产物和依赖升级不要在没有必要性的情况下混在同一个 PR 中。
- 只要 PR 包含 UI 变更，就必须附上对应截图或 GIF。应覆盖变更前后关键状态、交互结果和必要的桌面端或 Web 端差异。
- 影响配置、数据迁移、数据库语义、权限或安全边界时，应在 PR 中列出兼容性风险和回滚方案。
- 修改声明式源文件后运行对应同步流程，并在 PR 中说明生成产物是否发生变化。生成产物不能脱离源头单独手改。
- 提交信息使用简洁的 Conventional Commits 格式。不要加入与变更无关的署名、广告或自动生成内容。

## 12. 验证与工作边界

- 除非任务明确要求，代理不主动运行代码测试、Lint、格式化、构建或其他自动化检查。需要验证时，先选择与改动范围匹配的命令，并在结果中如实说明执行了什么。
- 没有实际运行的测试、真实数据库验证、Docker 构建或远程环境验证，不得在 PR 或回复中描述为已通过。
- 修改前先查看 git status，不要覆盖其他贡献者的未提交改动。完成后再次查看变更范围，确认没有生成无关文件，也没有把 tmp/、_ref/ 或其他参考资料加入提交。

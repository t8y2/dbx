# Rust 后端约定

本文件继承仓库根目录的 AGENTS.md，适用于 crates/ 下的所有 Rust crate。crates/ARCHITECTURE.md 是依赖方向、实现所有权和资源边界的详细参考，涉及跨 crate 改动时必须一并阅读。

## 分层与实现归属

- 应用入口 src-tauri、dbx-web、dbx-cli 和 dbx-mcp 调用 dbx-core。dbx-core 负责业务编排，下层 crate 提供类型、SQL、驱动、格式、平台和插件能力。
- 下层 crate 不得依赖 dbx-core，包括普通依赖、dev-dependencies 和 build-dependencies。跨层集成测试统一放在 crates/dbx-core/tests/。
- dbx-core/src/ 根目录只保留入口和兼容性文件。连接、查询、Schema、数据、AI、安全、持久化、管理和主机集成实现放入对应领域目录，不使用 #[path] 伪装目录，也不复制 DTO 定义。
- Web 和桌面命令入口只做参数校验、调用 core 和错误映射。数据传输、导入导出、Schema Diff 等流程应复用 core 的编排函数。

## 错误、安全与数据库能力

- dbx-web 使用 AppError::from_backend_error(BackendError) 进行结构化错误映射。SQL 语法或执行错误返回 HTTP 422，内部故障返回 500。
- 危险 SQL、只读保护、写入解锁和破坏性 Schema Diff 确认必须在后端强制执行，前端确认只是辅助。
- 数据库能力从共享驱动清单、Profile 或方言能力读取。不要在业务路径中散落硬编码的数据库类型集合或大量数据库分支。
- 保持已有配置默认值、协议字段、序列化形状和公开 API 类型身份。需要改变时，先说明迁移、兼容和回滚策略。

## Feature、资源与生成产物

- sqlite-bundled、sqlite-sqlcipher、sqlite-multiple-ciphers 是互斥的后端选择。不要在 workspace 上使用 --all-features，应明确选择合法组合。
- test-support 只允许由开发依赖启用，不能进入生产依赖。
- 连接类型、SQL 方言、文档导出资源和 Agent v2 协议都有声明式源头。修改源头后运行对应同步流程，不要手改生成的 manifest、TypeScript 类型或资源文件。
- 修改 Java Agent 协议时同步检查 agents/common/src/main/resources/agent-protocol-v2.json 和 Rust 侧资源，确保内容一致。

## 代码风格与验证

- Rust 使用仓库根目录的 rustfmt.toml，修改 src-tauri、dbx-core、dbx-web 之外的 crate 时也要考虑手动格式化。
- 测试直接调用生产函数或真实挂载组件，Mock 外部边界，不复制实现逻辑。存储测试使用 dbx_core::persistence::test_storage，不要读取用户 Keychain 或继承 DBX_SECRET_KEY。
- 除非任务明确要求，不主动运行 Cargo 测试、Clippy、格式化、架构检查或构建。没有实际运行的检查不得写成已通过。

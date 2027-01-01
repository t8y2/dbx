# JDBC Agent 约定

本文件继承仓库根目录的 AGENTS.md，适用于 agents/ 下的 Java、Gradle 和 JDBC Agent 模块。

## 构建与模块登记

- Java/JDBC Agent 使用 JDK 21。构建和测试通过 agents/ 下的 Gradle wrapper 执行。
- 修改已有 Agent 时不要手动编辑 agents/versions.json，版本由发布流程递增。新增驱动时才添加初始版本，并同步 agents/settings.gradle、支持列表和发布所需登记。
- Agent v2 协议必须与 Rust 侧 crates/dbx-driver-agent/assets/agent-protocol-v2.json 保持完全一致。修改协议时同时检查两侧资源和兼容字段。
- 保持 Agent 的安装路径、shadow JAR 名称、启动参数、进程生命周期和恢复行为。需要改变时，在 PR 中写清旧版本兼容和回滚方式。

## 驱动实现

- 驱动特有逻辑放在对应 Agent 模块，不要复制 core 的连接编排或前端配置规则。
- 数据库版本、驱动能力和连接参数的新增应有文档或支持列表依据。无法在本地复现的数据库行为要附上环境说明或复现记录。
- PR 包含连接配置、安装流程或桌面 UI 变化时，按根目录要求提供截图或 GIF，并说明验证过的数据库版本。

## 验证

- 除非任务明确要求，不主动运行 Gradle 测试、打包或真实数据库连接验证。没有实际执行的验证不得写成已通过。

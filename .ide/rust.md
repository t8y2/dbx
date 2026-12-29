# CNB 上的 Rust 定向验证

在 DBX 根目录执行。仅用于 Linux 开发环境。发布和 GitHub CI 继续使用各自的命令。

## 选测试

```bash
# 核对基线和磁盘。不要在共享目录中切换分支或清缓存。
git status -sb
git rev-parse HEAD
df -h /workspace/target
du -sh /workspace/target

# 预览工作树改动。已提交的 PR 用 --base 指定经过核对的合并基点 SHA。
python3 .ide/rust.py test --dry-run
python3 .ide/rust.py test --base "$(git merge-base HEAD github/main)" --dry-run

# 已知测试位置时，先选二进制，再按需过滤用例。
python3 .ide/rust.py test -p dbx-core --test connection_url_compatibility
python3 .ide/rust.py test -p dbx-core --lib --filter database_export
python3 .ide/rust.py test -p dbx-web --bin dbx-web --filter table_export
python3 .ide/rust.py check -p dbx-sql --downstream --dry-run
```

- 去掉 `--dry-run` 才会构建。无 `-p` 时以 HEAD 或指定基线和当前工作树比较，包含暂存及未跟踪文件。仅当一个包的所有改动都直接对应现存集成测试入口时，自动限定这些二进制。修改源码、共享测试模块或删除测试时保留包范围。无法归属的文件、空变更和全工作区选择会停止，手动核对范围。
- 当前包的快速反馈不能替代回归验证。公共 API 改动要复核 `check --downstream` 给出的本地路径反向依赖闭包，再验证受影响消费者。生成代码、跨语言入口、特定 feature、文档测试和真实数据库场景需要单独选择。多包的同名目标、过滤词和忽略的用例尤其要核对。零命中视为失败。
- 常规测试使用锁文件和仓库的快速 feature 组合。指定包声明了 `sqlite-bundled` 时才添加此 feature。非默认能力请显式使用仓库原有 Cargo 命令。无需在每次 nextest 前另跑一遍 check。

## 复用与并发

优先使用显式的 `CARGO_TARGET_DIR`，其次是已挂载的 `/workspace/target`，最后使用 Cargo 自身配置。保持工具链、feature、flags 和源码路径稳定。只在同一信任范围内共享产物。外部不受信任的代码需隔离环境和凭证。

每个任务保留独立源码目录。脚本在每个副本的 Git 元数据目录放置指向 /usr/bin/env 的透传软链接，用 Cargo 的 RUSTC_WORKSPACE_WRAPPER 路径区分各副本的工作区产物。第一次使用时工作区成员会重编，第三方依赖仍可复用。不要从不同副本直跑 Cargo 写入同一 target。

在同一 CNB 实例中通过本脚本进入的同一 target 任务按互斥锁串行执行，锁覆盖测试运行，以防二进制被下一任务覆盖。`--wait 900` 限制排队秒数。不同 target 互不阻塞，避免同时重复构建相同依赖。原生 Cargo 调用不会获取脚本锁。不在不同实例间共享可写 target。

`--diagnose` 打印 Cargo 指纹失效信息并生成 target/cargo-timings 报告。对照构建和执行耗时、实际目标数量、缓存命中率、排队时间和磁盘占用。仅在专用临时 target 做冷构建实验。

## 可选优化

- 默认保留 Cargo 增量编译、调试行号和默认链接器。`--mold` 按 CI 的方式用 mold 包装本次新链接，不会使现有产物失效，`--no-debug` 在本次命令中关闭调试信息。切换 flags 或 profile 会产生其他编译产物，避免反复切换。调试、回溯和最终回归沿用默认配置。
- `--cache disk` 使用预装的 sccache 和节点缓存卷，默认上限 8 GB。节点卷是尽力复用。命中已有 target 时无需另启缓存服务。
- 缓存或链接器异常时去掉对应选项，保留失败证据后重试。不要忽略测试失败。

运行 `python3 .ide/test_rust.py` 检查目标选择和调度逻辑。

## 如何复测

在相同提交和同一台空闲 CNB 上，用独立的临时 target，先测原命令，再测脚本。冷跑分别使用新目录，保持前置依赖一致。热跑分别重复三次，取整条命令耗时的中位数。

```bash
case_name=postgres_url_normalizes_timezone_param_into_options
time cargo nextest run --locked -p dbx-core --no-default-features --features sqlite-bundled "$case_name"
time python3 .ide/rust.py test -p dbx-core --test connection_url_compatibility --filter "$case_name"
```

确认两次 PASS 指向同一个用例。比较新链接时，在独立副本里修改测试输入并交替使用默认命令与 `--mold`，用 `readelf -p .comment` 确认实际链接器。比较缓存时保留 sccache 目录，使用空的测试 target，不要清空共享卷。

验证隔离时，让两个独立副本共用专门的测试 target。在第二个副本重命名 `dbx-types` 的 `index_owner` 测试函数，依次在两边用各自的函数名过滤，交替运行两轮。两边应该持续命中各自的用例，第二轮均无需重编。最后用不存在的名称验证命令返回非零。

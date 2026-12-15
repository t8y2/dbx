# 麒麟 V10 / 低 glibc 信创桌面客户端适配：可行性评估与落地方案

## 文档状态

- 日期：2026-12-09
- 范围：把「低 glibc（2.31/2.28）+ WebKitGTK 4.0」桌面客户端适配流水线收进 dbx 仓库，产出麒麟 V10 / 统信 UOS 原生客户端
- 状态：本文为早期评估。实际支持架构、依赖及发布方式见 [信创版构建说明](../../../compat/kylin/README.md)
- 参考实现：[sondertara/xc-compatible-builds](https://github.com/sondertara/xc-compatible-builds)（该仓库已用同类路线发布 DBX `0.6.78` 麒麟包，是本方案最强的可行性证据）

## 1. 结论

1. **可行，且推荐把「静态 musl `dbx-web` + 系统 WebKitGTK 4.0 原生外壳」作为第一路线（下文路线 A）**。这条路线不需要重新编译 WebKit，也不需要把 Tauri 的 webkit 绑定降级，构建时间从小时级压到分钟级；外部仓库已用同一路线实际交付过 DBX 兼容包。
2. **不建议第一步就做「Tauri 2 原生构建 + webkit2gtk-4.0 降级」（路线 B）**。至少要同时 vendor `webkit2gtk-sys`（pkg-config 名固定为 `webkit2gtk-4.1`）、`webkit2gtk`（soup3 类型）、`wry`（cookie 桥接代码），并把 `tauri` 的 `v2_40` 特性降到 `v2_38`，每次上游升级都要 rebase 三到四个 crate。
3. **不建议自建 WebKitGTK 2.44 镜像（路线 C）**：可行但单架构镜像 2–3 小时，且需要把 `libsoup3`/`libwebkit2gtk-4.1` 一起塞进包里，安装体积和维护成本都不可控。
4. 工时估算：POC 2–3 人日（含麒麟虚机装机和首轮实机联调），生产化（CI + 安装器 + 门禁 + 文档）约 1–1.5 人周。

## 2. 目标环境基线（已核实）

| 项目 | 银河麒麟桌面 V10 SP1（2303/2403/2503） | 统信 UOS 20（专业版部分版本） | 说明 |
| --- | --- | --- | --- |
| glibc | 2.31（x86_64/aarch64）；龙芯 3A5000/3A6000 为 2.28 | 2.28 或 2.31，随版本/底座不同 | 取 **2.31 作为主基线，2.28 作为 UOS 兼容底线** |
| gcc | 9.3.0 | 8.3+ | 只影响实机侧编译工具 |
| WebKitGTK | `libwebkit2gtk-4.0-37` ≈ 2.38.x | 2.38.6（UOS V20-1070） | **没有 4.1，也没有 libsoup3** |
| GTK | 3.24 | 3.24 | 外壳唯一依赖 |
| 桌面 | X11 为主，Wayland 部分版本 | X11 | 输入法 fcitx/ibus 走 GTK3 IM module |

来源：[麒麟 V10 SP1 2403 发布说明（glibc 2.31/2.28）](https://www.kylinos.cn/upload/product/20240703/3c23ce555ba7573852b21cdbc09c364b.pdf)、[麒麟桌面版 glibc 版本汇总](https://www.cnblogs.com/zjek/articles/23719788)、[UOS V20 的 libwebkit2gtk-4.0-37 = 2.38.6](https://pkgseek.com/pkg/uos/V20-1070/installed/libwebkit2gtk-4.0-37?source=iso)、[Debian bullseye 的 libwebkit2gtk-4.0-37 使用 libsoup2.4 + GTK3](https://packages.debian.org/bullseye/libwebkit2gtk-4.0-37)。

## 3. dbx 现状盘点（决定成本的关键事实）

**已经具备的**：

- **后端已无 glibc 问题**：release 流水线本来就产全静态 musl 的浏览器版运行时，`.github/workflows/release.yml:833-836` 明确写「No glibc dependency」，并在 `ubuntu:14.04/16.04` 容器里跑 `scripts/verify-web-static.sh` 验证；产物为 `DBX_<version>_<arch>-browser-static.tar.gz`，内含 `dbx-web-bin` + `dist/`。
- **仓库已有 glibc 2.31 基线实践**：CLI/MCP 用 `cargo zigbuild --target "$target.2.31"` 构建（`.github/workflows/mcp-release.yml:422`、`:658`）；驱动 agent 走 `manylinux_2_28`（glibc 2.28）。适配桌面端与既有策略一致，不是新开特例。
- **前端已有遗留 WebView 兜底**：`apps/desktop/src/lib/ui/legacyWebView.ts` 会探测 `oklch`/`color-mix`/`:has()`/`100dvh`/媒体范围语法，缺失即给 `<html>` 挂 `dbx-legacy-webview`；`styles/globals.css` 有对应降级规则且有 `legacyWebviewFallback.spec.ts` 守护；`supportsRegExpLookbehind()` 已为老 JSC 准备 Shiki WASM 兜底。
- **`dbx-web` 已是一等形态**：`crates/dbx-web`（axum）支持 `DBX_PORT`、`DBX_DATA_DIR`、`DBX_STATIC_DIR`、`DBX_PASSWORD`、`DBX_DISABLE_PASSWORD`、`DBX_PUBLIC_BASE_PATH`；前端 300+ 处 `isTauriRuntime()` 分支意味着 Web 形态是被支持的。
- **桌面侧不直接调 WebKit API**：`src-tauri` 里只有 `WEBKIT_DISABLE_DMABUF_RENDERER` 一类环境变量 workaround，没有任何 `webkit2gtk` 绑定调用。

**卡点**：

- **Tauri 桌面包不可能在 glibc 2.31 上跑**：Linux 产物在 `ubuntu-22.04`（glibc 2.35）构建（`.github/workflows/release.yml:137-143`），deb/rpm 还会写死依赖 `libwebkit2gtk-4.1-0`，麒麟/UOS 没有该包。
- **wry 走 4.1/soup3**：`vendor/wry/Cargo.toml:62-68` 的 `os-webview` 依赖 `soup3`，`:226-229` 固定 `webkit2gtk = "=2.0.2"`；而 `webkit2gtk-sys 2.0.2` 的 system-deps 名写死为 `webkit2gtk-4.1`。所以「原地改一行 Cargo.toml」是不存在的。
- **`dbx-web` 未提供回环绑定开关**：`crates/dbx-web/src/main.rs:1190-1203` 固定 `0.0.0.0:DBX_PORT`。桌面内嵌场景必须只监听 `127.0.0.1`（麒麟桌面多人共用机器时 0.0.0.0 会直接暴露数据库凭据服务）。
- **WebKit 2.38 ≈ Safari 16.0 的能力缺口**：`color-mix()` 不支持、MQ4 媒体范围语法不支持、正则 lookbehind 与 `class static {}` 属解析期错误（一出现就是整页白屏，不能靠运行时 try/catch）。`oklch()` 在 2.38.6 上可用。

## 4. 三条路线对比

| 维度 | A. musl `dbx-web` + GTK3/WebKitGTK 4.0 外壳（推荐） | B. Tauri 2 原生 + webkit2gtk-4.0 降级 | C. 自建 WebKitGTK 2.44 镜像 + 随包 4.1 |
| --- | --- | --- | --- |
| 代码改动 | 新增一个外壳 crate + 打包/门禁脚本；`dbx-web` 加 `DBX_BIND_ADDR` | vendor `webkit2gtk-sys`/`webkit2gtk`/`wry` + 降 tauri 特性，长期 rebase | 近零源码改动，只改镜像与打包 |
| 构建耗时 | 分钟级（复用静态 musl job） | 分钟级（但补丁维护成本高） | 2–3 小时/架构造镜像（可缓存 GHCR） |
| 产物体积 | ~40–60 MB（`dbx-web-bin` 静态 + dist） | ~30 MB | 150–250 MB（自带 webkit+soup3） |
| 托盘/原生对话框/单实例/文件关联 | 需在外壳里自己实现（GTK3 均可实现） | 全部继承 Tauri 现成实现 | 全部继承 |
| 应用内自动更新（Tauri updater） | 需替换为自有更新器 | 保留 | 保留 |
| 维护风险 | 低（外壳代码量小，接口稳定） | 高（跟进 tauri/wry 每次升级） | 中（webkit 安全更新要自己重编） |
| 结论 | **第一路线** | 二期备选（若托盘/更新必须与桌面版完全一致） | 不推荐 |

## 5. 推荐方案 A 设计

### 5.1 产物结构

```
DBX/
├── bin/dbx-desktop            # Rust 外壳（GTK3 + WebKitGTK 4.0，glibc ≤ 2.31）
├── libexec/dbx-web-bin        # 既有静态 musl 后端（零 glibc 依赖）
├── share/dbx/dist/            # 降级后的前端产物
├── share/icons/dbx.png
├── uninstall
└── DBX.desktop
```

### 5.2 新 crate：`crates/dbx-kylin-shell`

只依赖 gtk-rs 0.18 栈（与 Tauri 1.x 同代绑定，稳定）：

```toml
[package]
name = "dbx-kylin-shell"
edition = "2021"
rust-version = "1.88"

[[bin]]
name = "dbx-desktop"
path = "src/main.rs"

[dependencies]
gtk = { version = "0.18", features = ["v3_24"] }
gdk = "0.18"
webkit2gtk = { version = "0.18", features = ["v2_38"] }   # 4.0 + soup2
glib = "0.18"
axum = { version = "0.8", features = ["ws"] }
tokio = { version = "1", features = ["rt-multi-thread", "process", "macros", "net", "time"] }
reqwest = { version = "0.12", default-features = false, features = ["rustls-tls", "json", "cookies"] }
serde_json = "1"
rand = "0.8"
```

职责（与外部实现逐条对齐）：

1. **子进程管理**：`Command::new("dbx-web-bin")` + `DBX_DATA_DIR=$XDG_DATA_HOME/com.dbx.desktop/data`、`DBX_STATIC_DIR=.../share/dbx/dist`、`DBX_PORT=<随机空闲端口>`、`DBX_PASSWORD=<32 字节随机 hex>`、`DBX_BIND_ADDR=127.0.0.1`；`setpgid` 语义 + 进程退出时 `SIGTERM` 整个进程组（5s 后 `SIGKILL`）；后端输出进 16KB 环形缓冲，崩溃时弹 GTK 对话框附日志尾部。**不在 `/tmp` 释放后端**（麒麟常见 `/tmp` noexec）。
2. **就绪探测与免密登录**：轮询 `GET /api/auth/check` → `POST /api/auth/login`（带随机口令）→ 再 `GET /api/auth/check` 断言 `authenticated: true`；把 `dbx_session` cookie 用 `CookieManager::add_cookie` 写进 WebView（domain 映射到虚拟源）。
3. **固定源（虚拟域）**：`<app-id>.localhost`（`com.dbx.desktop` → `com-dbx-desktop.localhost`），进程内 axum 反向代理把该域路由到随机端口后端，`FlushInterval` 不缓冲（`EventSource` 用的 SSE 必须实时——`http.ts` 里有 8+ 处 `new EventSource`），并重写 `Origin`/`Referer` 与 `Set-Cookie` 的 `Domain`。WebKit 侧用 `WebsiteDataManager::set_network_proxy_settings`（0.18 绑定在 `v2_32` 起可用，2.38 满足）配置为 `CUSTOM`，忽略 `127.0.0.1`/`::1`。
   - 为什么必须固定源：前端 300+ 处 `localStorage`（主题、面板宽度、设置缓存）按源隔离，随机端口会导致每次启动配置「丢失」。若不想做代理，退化方案是固定端口（4224，被占用则随机），但配置会在端口冲突时清空，仅作 POC 兜底。
4. **窗口与桌面集成**：1400×880（min 960×620）；`gtk::Application` 唯一 ID 做单实例；窗口尺寸/位置持久化；`libappindicator3` 托盘（显示/退出，失败仅告警不致命）；`on_download` 走 `GtkFileChooser` 另存；外部链接交 `xdg-open`；`.desktop` 注册 `MimeType=text/x-sql;application/sql;x-scheme-handler/dbx;`。
5. **冒烟开关**：`--smoke-test`（起后端→登录→`auth/check`→退出，退出码即结论）、`--ui-smoke <out-dir>`（加载页面、执行 ES5 探针脚本统计 DOM 与 console error、`grab()` 截图、写 JSON 报告）。

### 5.3 前端降级（与语法门禁配套）

- 新增 `apps/desktop/vite.kylin.config.ts`：`mergeConfig` 覆盖 `build.target = ["es2020","safari15.4"]`、`build.cssTarget = "safari15.4"`，其余复用主配置。
- 产物后处理脚本 `scripts/kylin/patch-web-assets.py`（幂等，源码漂移即 fail-closed）：
  - `oklch()` → 精确 sRGB 十六进制/rgba（2.38 虽支持 oklch，但 `color-mix()` 不支持，需统一降级）；
  - `color-mix(in ..., a%, b)` → `rgba(var(--dbx-compat-<key>-rgb), α)`，并在 `@supports (color: color-mix(in srgb, red, blue))` 里保留原始值做渐进增强；
  - MQ4 范围语法 `(width >= 40rem)` → `(min-width: 40rem)`，严格 `>` 用 `calc(val + 0.02px)`；
  - `@media (min-width: ...)` 里不得新增 `dbx-legacy-webview` 兜底规则（已有单测 `legacyWebviewFallback.spec.ts` 守护，压缩器会把 min-width 重写成范围语法）。
- 源码侧仅两处必要补丁（外部实现的经验值，落到我们仓库时要改成「有测试守护的显式降级」）：Web 形态下隐藏「退出登录」、禁用设置里的「安全」标签页（壳内是本地单用户，不该出现登录/登出流程）。

### 5.4 CI：`.github/workflows/kylin-compat.yml`

阶段与门禁（任一失败即阻断）：

1. `build-web`：Node 22 + pnpm 10.27（仓库当前 `engines.node >= 22.13`、`packageManager pnpm@10.27.0`），用 `vite.kylin.config.ts` 构建 → `patch-web-assets.py` → `verify-web-compat.py --dir dist` → 上传 artifact。
2. `build-web-static`：复用 release 的 `browser-static` 矩阵（`cargo zigbuild --target *-unknown-linux-musl`，已经在跑），只取 `dbx-web-bin`。
3. `build-shell`：容器 `debian:bullseye`（glibc 2.31），`apt install libgtk-3-dev libwebkit2gtk-4.0-dev libayatana-appindicator3-dev pkg-config`，`readelf` 校验 soname 只有 `libwebkit2gtk-4.0.so.37`/`libsoup-2.4.so.1` 一类系统库，**不得**出现 `libwebkit2gtk-4.1.so.0`、`libsoup-3.0.so.0`。
4. `verify`：`objdump -T bin/dbx-desktop | grep -oE 'GLIBC_[0-9.]+' | sort -V | tail -1` ≤ `GLIBC_2.31`；`dbx-web-bin` 无 interpreter 段、无 `Shared library` 依赖；`xvfb-run + dbus-run-session` 下 `--ui-smoke` 真渲染截图 + 断言 `elementCount >= 10`、`passwordInputCount == 0`、零 JS 异常。
5. `package`：先出便携包 `DBX-<ver>-linux-<arch>-kylin.tar.gz`，再拼自解压安装器（`awk '/^__PAYLOAD_BELOW__$/'` 定位 + `tail | tar -xzf`），落 `$XDG_DATA_HOME/com.dbx.desktop/app`，生成 `uninstall` 与 `DBX.desktop`，输出 `SHA256SUMS-<arch>.txt`。
6. `publish`：手动 `workflow_dispatch` 或随 tag 触发，产物名走 `DBX_<ver>_<arch>-kylin.tar.gz` / `-installer.tar.gz`。

架构矩阵：`amd64`（runner `ubuntu-22.04`，容器 `debian:bullseye`）与 `aarch64`（runner `ubuntu-24.04-arm`，容器 `debian:bullseye` 原生 arm64）各自原生编译，不交叉、不走 QEMU。

### 5.5 需要上游配合的改动（都很小）

| 位置 | 改动 | 原因 |
| --- | --- | --- |
| `crates/dbx-web/src/main.rs:1190-1203` | 新增 `DBX_BIND_ADDR`（默认仍 `0.0.0.0` 以不破坏 Docker 部署） | 桌面内嵌只允许回环监听 |
| `apps/desktop/vite.kylin.config.ts` | 新增降级构建配置 | 统一 `es2020/safari15.4` 目标 |
| `apps/desktop/src/**` | 两处 `isWeb` 分支加显式降级开关（由运行时注入的 `window.__DBX_EMBEDDED_SHELL__` 判定，不要用 `!isTauriRuntime()` 一刀切） | 保留浏览器版行为，只在壳内隐藏登录/登出 |
| `scripts/package-web-static.sh` | 抽公共函数供 kylin 打包复用（可选） | 减少重复 |

## 6. 验收标准（硬性）

1. `readelf -d bin/dbx-desktop` 与 `libexec/dbx-web-bin` 都不含 `libwebkit2gtk-4.1`/`libsoup-3.0`。
2. `GLIBC_*` 最高符号 ≤ 2.31；`dbx-web-bin` 完全静态。
3. 前端产物扫描：无 `(?<=`/`(?<!`、无 `class ... { static {`、无裸 `color-mix(`/`oklch(`（`@supports` 内除外）、无 MQ4 范围语法。
4. Xvfb + WebKitGTK 4.0 真渲染：无 JS error、DOM 挂载 ≥10 元素、截图 ≥1KB 且 PNG 魔数正确、无密码输入框。
5. 安装器闭环：安装 → 四路径存在 → `--smoke-test` 通过 → `--uninstall` → 三处（app 目录、desktop 文件、bin 链接）清理干净。
6. 麒麟实机：输入法（fcitx/ibus）可输入中文、托盘图标可见、文件另存对话框中文正常、SQL 里 SELECT 结果表格滚动不花屏。

## 7. 麒麟 V10 虚机准备与验证

**装机**（见 `scripts/kylin-baseline-check.sh` 内置检查）：

- 版本：银河麒麟桌面 V10 SP1 2303 或 2403，`x86_64`（与现有 CI 主架构一致；arm64 第二轮）。
- 规格：4 vCPU / 8 GB / 60 GB（WebKit 渲染 + 后端编译不会跑，但 xvfb 冒烟与解包需要空间）。
- 安装时打开「开发者模式」，`sudo apt install -y build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.0-dev xvfb dbus-x11 fonts-noto-cjk fcitx5-frontend-gtk3`（若源里没有 `libwebkit2gtk-4.0-dev`，只装运行时 `libwebkit2gtk-4.0-37` 即可，外壳在 CI 里编译）。
- 校验命令：`ldd --version | head -1`、`pkg-config --modversion webkit2gtk-4.0`、`dpkg -l | grep -E 'libwebkit2gtk|libsoup'`、`sysctl kernel.unprivileged_userns_clone`、`findmnt -no OPTIONS /tmp`。

**实机验收顺序**：便携包直接跑（`./DBX/bin/dbx-desktop`）→ 观察白屏/花屏/输入法 → 连一个 MySQL/PostgreSQL → 导出 CSV/Excel、导入 SQL 文件、下载对话框 → 托盘与单实例 → 安装器往返。

## 8. 风险登记

| 风险 | 影响 | 处置 |
| --- | --- | --- |
| WebKit 2.38 解析期语法（lookbehind、`static {}`）导致整页白屏 | 高 | 构建期扫描门禁（fail-closed），不依赖运行时探测 |
| `color-mix()` 缺失导致主题色变透明/黑块 | 中 | 产物改写 + `@supports` 渐进增强 |
| WebKit 沙箱 `bwrap` 在麒麟缺非特权 userns | 高（起不来） | 外壳在 `--ui-smoke`/检测失败时设 `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1`，并在文档里说明 |
| EGL/DMABUF 在信创显卡驱动上花屏 | 中 | 复用 `src-tauri` 既有 workaround：`WEBKIT_DISABLE_DMABUF_RENDERER=1`、必要时 `WEBKIT_DISABLE_COMPOSITING_MODE=1`；用户环境变量优先 |
| 输入法无法输入中文 | 高（不可用） | GTK3 IM module 由系统提供，虚机必须实测 fcitx5/ibus 两种 |
| 托盘（appindicator）在麒麟面板不显示 | 中 | 失败降级为无托盘 + 关闭即退出，不阻断启动 |
| 应用内自动更新缺失 | 中 | 一期文档说明「整包覆盖升级」，二期做 sha256 + latest.json 自更新 |
| 上游前端结构漂移导致补丁失效 | 中 | 补丁脚本 fail-closed，CI 报错即修，绝不静默跳过 |
| 42 个驱动 agent 的 JAR/JRE 依赖 | 低-中 | agent 走 `manylinux_2_28`（glibc 2.28）；JRE 需在麒麟实测 Java 类驱动（达梦/Oracle 等）能否加载 |
| 龙芯 LoongArch | 低 | 本轮不支持；如需要，仅后端 musl 需换 loongarch64 目标，外壳与 WebKit 另议 |

## 9. 分期计划

| 阶段 | 内容 | 产出 | 估算 |
| --- | --- | --- | --- |
| P0 | 麒麟虚机装机 + `kylin-baseline-check.sh` 基线留档；用现有 `browser-static` 包 + 系统浏览器验证后端与前端降级是否可用 | 基线报告 + 首批已知问题 | 0.5 人日 |
| P1 | `dbx-kylin-shell` crate（窗口/子进程/登录/虚拟源）+ 本地 bullseye 容器构建 | 可运行的外壳，虚机上跑通主流程 | 1.5–2 人日 |
| P2 | 前端降级配置 + 产物改写 + 语法门禁脚本 + xvfb 冒烟 | `kylin-compat.yml` 全绿，可下载便携包 | 2–3 人日 |
| P3 | 安装器/卸载/SHA256/文档/发布接入 | 可发布产物 | 1–2 人日 |
| P4（可选） | 托盘、外部链接、自更新、`.sql` 关联；评估路线 B | 体验对齐 | 按需 |

## 10. 待决策

1. **发布形态**：作为 `release.yml` 的附加 job 跟随主版本发（推荐，避免版本漂移），还是独立 `kylin-v*` tag 独立节奏？
2. **产物承载**：只要 `x86_64`（覆盖绝大多数信创 PC），还是同时出 `aarch64`（飞腾/鲲鹏机器，成本约 +30%）？
3. **托盘与自更新是否进一期**：进一期会引入 appindicator 依赖与自研更新器（+2 人日）。

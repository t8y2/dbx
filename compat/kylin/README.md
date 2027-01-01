# 麒麟 V10 / UOS 兼容桌面包（A 方案）

把 dbx 装进国产信创桌面（银河麒麟 V10 SP1、统信 UOS 20）的运行方案：

```
/usr/lib/dbx-kylin/
├── bin/dbx-desktop      GTK3 + WebKitGTK 4.0 外壳（最低 glibc 2.28、GTK 3.24、WebKitGTK 4.0 ≥ 2.36）
├── libexec/dbx-web-bin  静态 musl 的 dbx-web 后端（零 glibc 依赖）
├── share/dbx/dist/      WebKit 2.38 降级后的前端产物
└── share/icons/dbx.png
```

桌面壳负责：固定回环端口起后端（`DBX_BIND_ADDR=127.0.0.1` + 一次性随机口令）、用会话 cookie 免密进入、外链交系统浏览器、下载走 GTK 另存对话框、单实例（`com.dbx.desktop`）。
后端能力、数据库驱动、AI、MCP 全部来自既有 `dbx-web`，与桌面版同一套代码。

## 为什么不是「直接编译 Tauri 包」

Tauri 2 在 Linux 上绑定 `webkit2gtk-4.1` + `libsoup3`，部分麒麟 V10 / UOS 桌面系统只有 `webkit2gtk-4.0` + `libsoup2.4`；官方 Linux 产物还在 Ubuntu 22.04（glibc 2.35）上构建。要原样跑起来必须 vendor 并降级 `webkit2gtk-sys`/`webkit2gtk`/`wry`/`tauri`，长期 rebase 成本高。A 方案改成「静态后端 + 系统 WebKit 外壳」，构建是分钟级，且后端零 glibc 依赖。

## 目录

| 路径 | 作用 |
| --- | --- |
| `shell/` | 独立 workspace 的 Rust 外壳（不能进根 workspace：`webkit2gtk-sys` 与 vendored wry 的 `links` 冲突） |
| `build-shell.sh` | 在 `debian:bullseye` 容器里编译外壳 + ELF 门禁 |
| `package.sh` | 执行 ELF 检查，生成系统级 DEB 和 SHA256 校验文件 |
| `package-deb.sh` | 将同一套已检查的程序文件打成系统级 DEB |
| `../../scripts/kylin/` | 前端降级构建链（`vite.kylin.config.ts` + 产物改写 + JSC 门禁） |

## 构建环境要点（踩过的坑）

- **gtk-rs 0.15 / webkit2gtk 0.18 的 API 与新版差异**：`webkit2gtk` 没有 `prelude`（trait 直接在 crate 根）；`WebContext::default()` 是「取默认上下文」的 getter，返回 `Option`，要用 `WebContext::new()`；`soup2` 的库名是 `soup`；`PolicyDecision` 只能 downcast 到 `NavigationPolicyDecision`（`NavigationAction` 不是 GObject）；`glib 0.15` 没有 `Propagation`，信号用 `glib::signal::Inhibit(bool)`。
- **GApplication 会解析 argv**：外壳参数（`--ui-smoke` 等）必须先自己消化，再 `app.run_with_args(&["dbx-desktop"])`，否则 GApplication 会以 `Unknown option` 退出；退出也必须用 `app.quit()`，`gtk::main_quit()` 对 GtkApplication 不生效（CI 上表现为超时挂死）。
- **无头冒烟**：`xvfb-run + dbus-run-session`，探针结果通过 `document.title` 回传（不依赖 javascriptcore 绑定），并带 45s watchdog。

## 本地出包

在独立的源码副本里运行以下命令。`pnpm kylin:build` 会直接改写该副本中的前端文件。请勿在同一副本中接着构建标准客户端或 Web 版。

以下为 Linux amd64 示例。构建机需要 Docker、pnpm、Rust、cargo-zigbuild、binutils 和 dpkg-deb。ARM64 使用同架构构建机，将 `amd64` 改为 `aarch64`，使用 `aarch64-unknown-linux-musl` 目标和 CI 中的 ARM64 链接参数。

```bash
pnpm install --frozen-lockfile
pnpm kylin:build
bash compat/kylin/build-shell.sh amd64 out/dbx-desktop.amd64
RUSTFLAGS="-C target-feature=+crt-static" cargo zigbuild --release -p dbx-web \
  --target x86_64-unknown-linux-musl --no-default-features \
  --features "duckdb-sidecar,dynamodb,mq-admin,dbx-core/sqlite-bundled"
bash compat/kylin/package.sh --version "$(bash compat/kylin/version.sh)" --arch amd64 \
  --shell out/dbx-desktop.amd64 --web-bin target/x86_64-unknown-linux-musl/release/dbx-web \
  --dist dist-kylin --icon src-tauri/icons/128x128.png --out out/kylin
```

本地构建默认读取根目录 `package.json`，每个架构生成一个 `dbx-kylin_<版本>_<架构>.deb` 和对应的 SHA256 校验文件。主线发布以发布标签为准，CI 内部使用校验文件验证完整性，公开下载附件仅包含 amd64 和 arm64 两个 DEB。

## 主线发布

- 每日 Beta 由 `release.yml` 构建，随对应的 GitHub Pre-release 提供 amd64 和 arm64 安装包。例如文件名为 `dbx-kylin_0.6.84-beta.20261219.1_arm64.deb`，包内 Debian 版本为 `0.6.84~beta.20261219.1`，可直接升级到 `0.6.84`。Beta 不写入官网与应用内更新使用的稳定清单。
- Beta 转正和直接发布正式标签都由 `publish-packages.yml` 在主线转正成功后触发。信创包从核验过的提交重新构建，使用正式版本号，上传到 `vX.Y.Z` 并保留 `kylin-vX.Y.Z` 下载地址，随后更新签名清单。转正时原有 Beta 文件仍保留在 GitHub Release 中。
- 信创构建独立运行，其他平台无需等待。若出现失败，在对应工作流重跑失败的任务。手动构建默认仅上传 Actions 产物。同一正式版本的独立修订仍使用 `kylin-vX.Y.Z-N`。

## DEB 安装与升级

先处理未提交事务和未保存文件，正常退出 DBX。在下载目录校验来自可信渠道的安装包后，用系统安装器打开，或在仅存有一个匹配版本的目录执行以下命令。

```bash
sudo apt install ./dbx-kylin_*_"$(dpkg --print-architecture)".deb
dpkg-query -W dbx-kylin
dbx-kylin
```

程序在 `/usr/lib/dbx-kylin`，启动入口为 `/usr/bin/dbx-kylin` 和应用菜单中的「DBX 信创版」。升级时用同一包名直接安装新版，无需先卸载。首次安装时，若能识别发起安装的普通用户，安装脚本会以该用户身份尝试在已有桌面目录创建快捷方式。不会覆盖已有文件，升级时也不会重建已删除的图标。若桌面没有图标，可从应用菜单启动，或在终端运行 `dbx-kylin`。默认数据目录为 `$XDG_DATA_HOME/com.dbx.desktop/data`，未设置 XDG 时为 `~/.local/share/com.dbx.desktop/data`。沿用相同用户、数据目录和 WebKit 配置，保留 `shell-port`。使用过自定义 `DBX_DATA_DIR`、独立测试 HOME 或 `trydata` 的工作区需要沿用原有启动环境，安装器不会自动合并多个工作区。

离线安装前需备齐 GTK 3、WebKitGTK 4.0 等依赖。若系统要求本地软件包签名，请先按单位或发行版要求完成签名和授权。当前构建不注册 APT 软件源。

## 官网下载入口

Linux 用户可从首页下载按钮下方或下载菜单进入 DEB 选择页。标准版使用主线稳定版目录，信创版按架构读取 `kylin-stable` 清单。官网 Worker 只从固定仓库读取包名、架构和版本，拼出对应版本的下载地址。清单尚未发布或暂时无法获取时，该架构显示暂不可用，标准版和浏览器版仍可下载。

下图使用示例清单展示两个架构均可用时的界面。

![标准版和信创版 DEB 的依赖与下载入口](./linux-deb.png)

## 应用内更新

通过系统 DEB 安装且存在 `/usr/bin/pkexec` 时，更新中心提供稳定版下载、取消和「重启并更新」。启用自动更新时可在后台下载，安装由用户确认并通过系统授权。旧的用户目录安装方式提供手动下载。旧客户端没有这个更新器，首次切换需手动安装 DEB。

更新源为 GitHub 的 `t8y2/dbx`，客户端从 `kylin-stable` Release 获取适合本机的 `latest-arm64.json` 或 `latest-amd64.json`。只有在对应 `kylin-v<版本>` Release 的安装包上传成功后才更新清单。正式发布使用主仓库的 `TAURI_SIGNING_PRIVATE_KEY_BASE64` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，公钥来自 `src-tauri/tauri.conf.json`。未发布清单时检查会失败。仅运行构建不会发布更新。

安装前请关闭其他 DBX 窗口和终端，处理事务、后台任务和未保存的表格修改。授权进程从标准输入读取签名清单与包字节，在独立临时目录再次验签、校验 SHA-256、包名、版本和架构，拒绝降级。成功安装后由原用户重启。应用更新签名与发行版对 DEB 的签名要求相互独立。遇到系统策略拦截，请走管理员认可的安装渠道。

## CI

- `.github/workflows/kylin-shell.yml`：只编译外壳（双架构），用于快速迭代
- `.github/workflows/kylin-compat.yml`：前端降级 → 静态 musl 后端 → 外壳 → 打包 → 容器内 `--smoke-test`/`--ui-smoke` → 上传/发布

> fork 仓库需要在 Settings → Actions 里启用 Actions，否则 `workflow_dispatch` 会返回 `Actions has been disabled for this repository`。

## 实机验收

```bash
# 在安装前对本机架构的可信 DEB 解包自检，使用临时数据目录。
./scripts/kylin-baseline-check.sh --deb ./out/kylin/dbx-kylin_*_"$(dpkg --print-architecture)".deb
```

要点：麒麟上 `bubblewrap` 常缺非特权 userns，外壳冒烟会带 `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1`；显卡驱动异常时加 `WEBKIT_DISABLE_DMABUF_RENDERER=1`（与 `src-tauri` 既有 workaround 一致）。

## 已知边界

- 固定端口优先（47100..47199）：源稳定才能保住 `localStorage` 里的主题与面板设置；端口被占用时退到临时端口，配置缓存会重置。
- 前端降级只静态化可求值的 `color-mix()`；9 条运行期变量的 mix 只剩 `@supports` 守卫值（麒麟上为缺省而非错色）。
- `@container`（15 处）在 JSC 2.38 不支持，容器查询样式会退化为「不分容器」。

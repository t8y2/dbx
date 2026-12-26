# CNB 云原生开发环境，配合根目录 .cnb.yml 的 vscode 事件使用。
# 继承 cnbcool/default-dev-env，保留 WebIDE、SSH、Node.js、docker CLI 等 CNB 集成。
FROM cnbcool/default-dev-env:latest

ENV DEBIAN_FRONTEND=noninteractive

# DBX 的 Linux Tauri 构建依赖；与 README.md 和
# .github/scripts/ci-install-system-deps.py（release 组）保持同步。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        cmake \
        ninja-build \
        pkg-config \
        libwebkit2gtk-4.1-dev \
        libgtk-3-dev \
        libappindicator3-dev \
        libayatana-appindicator3-dev \
        librsvg2-dev \
        libssl-dev \
        libsecret-1-dev \
        libdbus-1-dev \
        libxdo-dev \
        libfontconfig1-dev \
        patchelf \
        xdg-utils \
        mold \
        lld \
        zstd \
        gh \
    && rm -rf /var/lib/apt/lists/*

# Rust 版本与发布工作流一致（README 只要求 >= 1.88）；同时装好 fmt / clippy。
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:$PATH
ARG RUST_VERSION=1.97.1
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" \
    && rustup component add rustfmt clippy rust-analyzer --toolchain "${RUST_VERSION}" \
    && rustc --version && cargo --version && rustfmt --version && cargo clippy --version

# 非登录 SSH 会话不会继承镜像的 ENV（RUSTUP_HOME / CARGO_HOME）。
# 链接到 rustup 默认的 ~/.rustup、~/.cargo，并把 shim 放进 PATH，
# 让 WebIDE 和 Remote-SSH 两种客户端都能直接使用 cargo/rustc。
RUN rm -rf /root/.cargo /root/.rustup \
    && ln -s /usr/local/rustup /root/.rustup \
    && ln -s /usr/local/cargo /root/.cargo \
    && ln -sf /usr/local/cargo/bin/* /usr/local/bin/ \
    && env -u RUSTUP_HOME -u CARGO_HOME -u CARGO_TERM_COLOR PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin cargo --version \
    && env -u RUSTUP_HOME -u CARGO_HOME -u CARGO_TERM_COLOR PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin rustc --version

# package.json 的 packageManager 固定 pnpm@10.34.7。
ARG PNPM_VERSION=10.34.7
RUN npm install -g "pnpm@${PNPM_VERSION}" \
    && node --version && pnpm --version

ARG NEXTEST_VERSION=0.9.137
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in amd64) nextest_arch=x86_64-unknown-linux-gnu ;; arm64) nextest_arch=aarch64-unknown-linux-gnu ;; *) echo "unsupported arch: $arch"; exit 1 ;; esac; \
    curl -fsSL "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-${nextest_arch}.tar.gz" \
      | tar -xz -C /usr/local/cargo/bin; \
    ln -sf /usr/local/cargo/bin/cargo-nextest /usr/local/bin/cargo-nextest; \
    cargo nextest --version \
    && gh --version | head -1

# The Rust runner opts in per command. Keep incremental compilation enabled.
ARG SCCACHE_VERSION=0.22.0
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
        amd64) arch=x86_64; sha=4b3f16ecc0fb2062961848ec79443fe1a925be80b9d1f9a6985a4fbd839e357c ;; \
        arm64) arch=aarch64; sha=cacd62d3ca19167f6ab9a0aeb571bef7b1da368ef008817f3f40074ffa5aceb0 ;; \
        *) exit 1 ;; \
    esac; \
    package="sccache-v${SCCACHE_VERSION}-${arch}-unknown-linux-musl"; \
    file="$(mktemp)"; \
    curl -fsSL --retry 3 --max-time 120 "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/${package}.tar.gz" -o "$file"; \
    echo "$sha  $file" | sha256sum -c -; \
    tar xzf "$file" --strip-components=1 -C /usr/local/bin "$package/sccache"; \
    rm -f "$file"; \
    sccache --version && mold --version && python3 --version

# vue-tsc 需要 >4 GB Node 堆（CI 里也设置 --max-old-space-size=8192）。
# sshd 的会话不继承镜像 ENV，因此同时写入 zsh 的全局启动文件。
RUN printf '%s\n' 'export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=8192"' >> /etc/zsh/zshenv

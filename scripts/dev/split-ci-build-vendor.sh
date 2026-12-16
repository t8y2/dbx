#!/usr/bin/env bash
#
# 把 PR #14905 里三笔与功能无关的提交拆成独立分支 / PR：
#   aeb08882a  fix(ci): i18n 自动补全在响应不可用时按半拆分重试
#   a4ed66e58  fix(build): macOS 构建关闭 compact unwind 表
#   7e615fb3d  fix(drivers): 清理 Rust 弃用 API 并按需编译 DuckDB 辅助函数
#
# 做法：以 upstream/main 为基点新建 chore/ci-build-vendor，cherry-pick 这三笔，
# 推到 fork。原分支不 rewrite、不 revert —— 等独立 PR 合入 upstream 后，
# 在 main 上 `git rebase upstream/main` 时这三笔会被自动识别为已应用而丢弃。
#
# 用法：
#   ./scripts/dev/split-ci-build-vendor.sh            # 只预览将执行的动作
#   ./scripts/dev/split-ci-build-vendor.sh --apply    # 实际创建分支并推送
#
# 前置：工作区干净（git status 无改动）；已配置 origin（fork）与 upstream（t8y2/dbx）。

set -euo pipefail

BRANCH="chore/ci-build-vendor"
COMMITS=(7e615fb3d a4ed66e58 aeb08882a)
APPLY=0

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help) sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(git -C "$(cd "$(dirname "$0")" && pwd)" rev-parse --show-toplevel)"
cd "$REPO_ROOT"

command -v git >/dev/null || { echo "缺少 git" >&2; exit 1; }
git remote get-url upstream >/dev/null 2>&1 || { echo "没有 upstream 远端，请先 git remote add upstream https://github.com/t8y2/dbx.git" >&2; exit 1; }

if [ -n "$(git status --porcelain -uno)" ]; then
  echo "有未提交的已跟踪改动，先提交或 stash：" >&2
  git status --short -uno >&2
  exit 1
fi

if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  echo "分支 $BRANCH 已存在，直接复用。" >&2
else
  echo "将执行："
  echo "  git fetch upstream"
  echo "  git switch -c $BRANCH upstream/main"
  echo "  git cherry-pick ${COMMITS[*]}"
  echo "  git push -u origin $BRANCH"
  echo
  if [ "$APPLY" != 1 ]; then
    echo "（预览模式，加 --apply 才会落盘）"
    exit 0
  fi

  git fetch upstream
  git switch -c "$BRANCH" upstream/main
  for c in "${COMMITS[@]}"; do
    if ! git cherry-pick "$c"; then
      echo >&2
      echo "cherry-pick $c 冲突。处理冲突后 git cherry-pick --continue，" >&2
      echo "或 git cherry-pick --abort 退出。" >&2
      exit 1
    fi
  done
fi

if [ "$APPLY" = 1 ]; then
  git push -u origin "$BRANCH"
  echo
  echo "分支已推送。用下面链接开 PR（base 选 t8y2:main）："
  echo "  https://github.com/t8y2/dbx/compare/main...A-noble:dbx:$BRANCH?expand=1"
  echo
  echo "独立 PR 合入 upstream 后，回到 main 收敛（这三笔会被自动丢弃）："
  echo "  git switch main && git fetch upstream && git rebase upstream/main && git push --force-with-lease origin main"
fi

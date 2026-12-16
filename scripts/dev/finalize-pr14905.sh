#!/usr/bin/env bash
#
# 在【系统终端】执行（不要经 WorkBuddy 沙箱）：提交本轮回归用例 -> 拆出独立分支并推送。
#
# 用法：
#   ./scripts/dev/finalize-pr14905.sh            # 预览
#   ./scripts/dev/finalize-pr14905.sh --apply    # 执行
#
# 之所以要脱离沙箱：git 每次写索引/引用都要创建并删除 *.lock，
# 沙箱层拒绝删除时 git 会报 "unable to write new index file"。

set -euo pipefail

APPLY=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help) sed -n '3,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

cd "$(git -C "$(cd "$(dirname "$0")" && pwd)" rev-parse --show-toplevel)"

FILES=(
  apps/desktop/src/lib/table/tableTree.ts
  apps/desktop/src/lib/__tests__/table/tableTree.spec.ts
  apps/desktop/src/components/objects/__tests__/ObjectBrowser.statisticsRefresh.component.spec.ts
)

echo "1) 提交回归用例"
echo "   git add ${FILES[*]}"
echo "   git commit -F .workbuddy/commit-msg.txt"
echo "2) 拆出 chore/ci-build-vendor（三笔与功能无关的提交）"
echo "   ./scripts/dev/split-ci-build-vendor.sh --apply"
echo "3) 推送 PR 分支"
echo "   git push origin main"
echo

if [ "$APPLY" != 1 ]; then
  echo "（预览模式，加 --apply 才会落盘）"
  exit 0
fi

for f in "${FILES[@]}"; do [ -f "$f" ] || { echo "缺少文件 $f" >&2; exit 1; }; done
[ -f .workbuddy/commit-msg.txt ] || { echo "缺少提交信息 .workbuddy/commit-msg.txt" >&2; exit 1; }

git add "${FILES[@]}"
if git diff --cached --quiet; then
  echo "没有待提交改动，跳过提交。"
else
  git commit -F .workbuddy/commit-msg.txt
fi

./scripts/dev/split-ci-build-vendor.sh --apply

git push origin main
echo
echo "完成。PR #14905 已更新，独立 PR 用上面打印的链接创建。"

#!/usr/bin/env bash
#
# 关闭 WorkBuddy 对「构建产物目录（target/）」与「临时目录（$TMPDIR）」的删除保护。
#
# 只改两份东西，其余沙箱规则一条不动：
#   1. ~/.workbuddy/settings.json 的 sandbox 段
#        - deleteProtection          = false   工作区删除不再走废纸篓
#        - safeDeleteRuntimeEnabled   = false   关掉安全删除运行时
#        - safeDeleteBulkThreshold    = 99999   批量删除不再触发审批（默认 50，rm -rf target 必中）
#        - orderedRules.file.rules    追加 target/ 与 $TMPDIR 的 read/write/delete=allow 规则
#   2. $TMPDIR/codebuddy-safe-delete-bulk/ 下残留的 .lock（超时才清，防止下一次删除继续卡死）
#
# 用法：
#   ./scripts/dev/disable-delete-protection.sh              # 预览 + 应用
#   ./scripts/dev/disable-delete-protection.sh --dry-run    # 只预览，不落盘
#   ./scripts/dev/disable-delete-protection.sh --revert     # 用最近一次备份还原
#
# 可选开关：
#   --repo <dir>              指定要放行的 target 所属仓库（默认取脚本所在仓库根目录）
#   --settings <file>         指定 settings.json（默认 ~/.workbuddy/settings.json）
#   --unlink-policy-allow     额外把 macosUnlinkPolicy 设为 allow（全局放开无规则路径的删除，
#                             影响面大，只在 $TMPDIR 规则仍不够时用）
#   --purge-staging           删除暂存目录里的全部残留（默认只清超时的 .lock）
#
# 注意：settings.json 在 WorkBuddy 会话内是写保护的，请在系统终端里执行本脚本，
#       执行后重启 WorkBuddy 会话（沙箱 profile 是会话级快照）。

set -euo pipefail

SETTINGS="${WORKBUDDY_SETTINGS:-$HOME/.workbuddy/settings.json}"
REPO_ROOT=""
DRY_RUN=0
REVERT=0
UNLINK_ALLOW=0
PURGE_STAGING=0
BULK_THRESHOLD=99999

usage() {
  sed -n '3,32p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --settings)      SETTINGS="${2:?--settings 需要参数}"; shift 2 ;;
    --repo)          REPO_ROOT="${2:?--repo 需要参数}"; shift 2 ;;
    --dry-run)       DRY_RUN=1; shift ;;
    --revert)        REVERT=1; shift ;;
    --unlink-policy-allow) UNLINK_ALLOW=1; shift ;;
    --purge-staging) PURGE_STAGING=1; shift ;;
    -h|--help)       usage; exit 0 ;;
    *)               echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -f "$SETTINGS" ] || { echo "找不到 settings.json: $SETTINGS" >&2; exit 1; }
SETTINGS="${SETTINGS%/}"

# ---------- --revert ----------
if [ "$REVERT" = 1 ]; then
  latest=""
  for f in "$SETTINGS".bak.*; do
    [ -f "$f" ] || continue
    if [ -z "$latest" ] || [ "$f" -nt "$latest" ]; then latest="$f"; fi
  done
  [ -n "$latest" ] || { echo "没有可用的备份（$SETTINGS.bak.* 不存在）" >&2; exit 1; }
  echo "从备份还原：$latest"
  cp -p "$latest" "$SETTINGS"
  echo "已还原 ${SETTINGS}，重启 WorkBuddy 会话后生效。"
  exit 0
fi

# ---------- 解析仓库根目录 ----------
if [ -z "$REPO_ROOT" ]; then
  REPO_ROOT="$(git -C "$(cd "$(dirname "$0")" && pwd)" rev-parse --show-toplevel 2>/dev/null || true)"
fi
if [ -z "$REPO_ROOT" ] || [ ! -d "$REPO_ROOT" ]; then
  echo "定位仓库根目录失败，请用 --repo <dir> 指定。" >&2
  exit 1
fi
REPO_ROOT="$(cd "$REPO_ROOT" && pwd -P)"
TARGET_DIR="$REPO_ROOT/target"

# ---------- 解析临时目录 ----------
TMP_ROOT="${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)}"
TMP_ROOT="${TMP_ROOT%/}"
[ -d "$TMP_ROOT" ] || { echo "临时目录不存在: $TMP_ROOT" >&2; exit 1; }

# /var 与 /private/var 在 macOS 上是同一位置的两条路径，两条都放行才不会漏
TMP_VARIANTS="$TMP_ROOT"
case "$TMP_ROOT" in
  /private/var/*) TMP_VARIANTS="$TMP_ROOT"$'\n'"${TMP_ROOT#/private}" ;;
  /var/*)         TMP_VARIANTS="$TMP_ROOT"$'\n'"/private$TMP_ROOT" ;;
esac

command -v python3 >/dev/null 2>&1 || { echo "需要 python3 来安全改写 JSON。" >&2; exit 1; }

echo "settings.json : $SETTINGS"
echo "仓库 target/   : $TARGET_DIR"
echo "临时目录       : $TMP_ROOT"
if [ "$DRY_RUN" = 1 ]; then echo "模式           : 仅预览（--dry-run）"; fi
echo

# ---------- 改写 settings.json ----------
WB_SETTINGS="$SETTINGS" \
WB_DRY_RUN="$DRY_RUN" \
WB_TARGET_DIR="$TARGET_DIR" \
WB_TMP_VARIANTS="$TMP_VARIANTS" \
WB_UNLINK_ALLOW="$UNLINK_ALLOW" \
WB_BULK_THRESHOLD="$BULK_THRESHOLD" \
python3 - <<'PY'
import json, os, shutil, sys, time

settings_path = os.environ["WB_SETTINGS"]
dry = os.environ["WB_DRY_RUN"] == "1"
target_dir = os.environ["WB_TARGET_DIR"].rstrip("/") + "/"
tmp_variants = [p.strip() for p in os.environ["WB_TMP_VARIANTS"].splitlines() if p.strip()]
unlink_allow = os.environ["WB_UNLINK_ALLOW"] == "1"
bulk_threshold = int(os.environ["WB_BULK_THRESHOLD"])

with open(settings_path, encoding="utf-8") as fh:
    original_text = fh.read()
try:
    data = json.loads(original_text)
except json.JSONDecodeError as exc:
    sys.exit("settings.json 不是合法 JSON，已中止：%s" % exc)

if not isinstance(data, dict):
    sys.exit("settings.json 顶层不是对象，已中止。")

sandbox = data.get("sandbox")
if not isinstance(sandbox, dict):
    sandbox = {}
    data["sandbox"] = sandbox

changes = []

def set_scalar(key, value):
    old = sandbox.get(key, "<未设置>")
    if old != value:
        sandbox[key] = value
        changes.append(f"  • sandbox.{key}: {old} -> {json.dumps(value, ensure_ascii=False)}")

set_scalar("deleteProtection", False)
set_scalar("safeDeleteRuntimeEnabled", False)
set_scalar("safeDeleteBulkThreshold", bulk_threshold)
if unlink_allow:
    set_scalar("macosUnlinkPolicy", "allow")

ordered = sandbox.get("orderedRules")
if not isinstance(ordered, dict):
    ordered = {}
    sandbox["orderedRules"] = ordered
file_block = ordered.get("file")
if not isinstance(file_block, dict):
    file_block = {"presetVersion": 0, "customized": False, "rules": []}
    ordered["file"] = file_block
rules = file_block.get("rules")
if not isinstance(rules, list):
    rules = []
    file_block["rules"] = rules

def norm(path):
    return os.path.expanduser(str(path)).rstrip("/")

def upsert(rule_id, path, label):
    """按 id 或同路径去重后写入允许规则，保证脚本可重复执行。"""
    global rules
    payload = {
        "id": rule_id,
        "source": "custom",
        "path": path,
        "isDirectory": True,
        "read": "allow",
        "write": "allow",
        "delete": "allow",
    }
    for idx, rule in enumerate(rules):
        if not isinstance(rule, dict):
            continue
        if rule.get("id") == rule_id or norm(rule.get("path", "")) == norm(path):
            if rule == payload:
                print(f"  = {label} 规则已存在，跳过")
                return
            rules[idx] = payload
            changes.append(f"  • 更新文件规则 {label}: {path}")
            return
    rules.append(payload)
    changes.append(f"  • 新增文件规则 {label}: {path} (read/write/delete=allow)")

upsert("file-custom-target-delete", target_dir, "target/")
for i, tmp in enumerate(tmp_variants):
    upsert("file-custom-tmpdir-delete" + ("" if i == 0 else f"-{i}"), tmp.rstrip("/") + "/", "临时目录")

if file_block.get("customized") is not True:
    file_block["customized"] = True
    changes.append("  • orderedRules.file.customized: false -> true（表示用户自定义过，后续预设升级不会整段覆盖）")

if not changes:
    print("  无需改动，当前配置已满足要求。")
    sys.exit(0)

print("将要应用的改动：")
for line in changes:
    print(line)

if dry:
    print("\n（--dry-run：未写入文件）")
    sys.exit(0)

backup = settings_path + ".bak." + time.strftime("%Y%m%d-%H%M%S")
shutil.copy2(settings_path, backup)
print(f"\n已备份：{backup}")

tmp_path = settings_path + ".tmp"
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
shutil.copymode(settings_path, tmp_path)
os.replace(tmp_path, settings_path)
print(f"已写入：{settings_path}")
PY

# ---------- 清理残留锁 ----------
STAGING="$TMP_ROOT/codebuddy-safe-delete-bulk"
if [ "$DRY_RUN" = 1 ]; then
  echo
  echo "（--dry-run：跳过残留锁清理）"
elif [ -d "$STAGING" ]; then
  echo
  if [ "$PURGE_STAGING" = 1 ]; then
    echo "清理暂存目录：${STAGING}（--purge-staging，全部删除）"
    find "$STAGING" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
  else
    # 只清 60 分钟以上未变动的锁，避免误伤正在进行的删除
    stale=$(find "$STAGING" -name '.lock' -type f -mmin +60 -print 2>/dev/null | wc -l | tr -d ' ')
    find "$STAGING" -name '.lock' -type f -mmin +60 -delete 2>/dev/null || true
    echo "清理过期锁文件：$stale 个（暂存目录保留，需要整体清空请加 --purge-staging）"
  fi
fi

cat <<'DONE'

完成。让改动生效需要重启 WorkBuddy 会话（沙箱 profile 是会话级快照，不重启仍是旧规则）。

回滚：./scripts/dev/disable-delete-protection.sh --revert
DONE

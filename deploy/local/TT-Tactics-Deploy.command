#!/usr/bin/env bash
# macOS Finder 双击启动入口：TT-Tactics 独立自托管站本机部署工具
# 兼容含空格路径；仅调用仓库内 deploy/scripts/tt-deploy，不含任何硬编码 SSH 别名或域名。

set -u

export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"

SCRIPT_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
TT_DEPLOY="${SCRIPT_DIR}/../scripts/tt-deploy"

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未找到 node（需要 Node.js >= 22.13）。请先安装 Node.js 或检查 PATH。"
  printf '\n按回车键关闭窗口...'
  read -r _
  exit 1
fi

if [ ! -f "${TT_DEPLOY}" ]; then
  echo "[错误] 未找到部署入口脚本：${TT_DEPLOY}"
  printf '\n按回车键关闭窗口...'
  read -r _
  exit 1
fi

while true; do
  echo ""
  echo "=========================================="
  echo "  TT-Tactics 独立自托管站本机部署助手"
  echo "=========================================="
  echo "  1) 查看线上状态 (status · 只读)"
  echo "  2) 预览待发布变更与 PR (preview · 只读)"
  echo "  3) 发布最新已过 CI 的 main (deploy · 需人工确认)"
  echo "  4) 查看发布与回退历史 (history · 只读)"
  echo "  5) 回退兼容的前后端版本 (rollback · 需单独确认)"
  echo "  0) 退出"
  echo "=========================================="
  printf "请选择操作 [0-5]: "
  if ! read -r choice; then
    break
  fi

  case "${choice}" in
    1)
      node "${TT_DEPLOY}" status
      ;;
    2)
      node "${TT_DEPLOY}" preview
      ;;
    3)
      node "${TT_DEPLOY}" deploy
      ;;
    4)
      node "${TT_DEPLOY}" history
      ;;
    5)
      printf "输入目标 7 位 SHA（留空则自动推断上一兼容版本）: "
      read -r target_sha || target_sha=""
      if [ -n "${target_sha}" ]; then
        node "${TT_DEPLOY}" rollback --to "${target_sha}"
      else
        node "${TT_DEPLOY}" rollback
      fi
      ;;
    0)
      break
      ;;
    *)
      echo "无效选项：${choice}"
      ;;
  esac

  printf '\n操作已结束，按回车键返回菜单...'
  read -r _ || break
done

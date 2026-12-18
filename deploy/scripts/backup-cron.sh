#!/usr/bin/env sh
# 宿主机定时 SQLite 在线一致性热备入口脚本（供 cron / systemd timer 调用）
# 约束：
# - 绝不直接复制正在写入的 SQLite WAL 文件，统一调用 server/scripts/run-backup.mjs 使用在线 .backup API
# - 本机默认保留 7 天，异地加密 30 天存储与告警仅在另行授权配置环境变量后启用
# - 不输出密钥或宿主机敏感路径

set -eu

# 仅收紧 umask 至至少 0027（新文件不宽于 0640、新目录不宽于 0750），绝不放宽已有更严格 umask（如 0077）。
current_umask="$(umask)"
case "${current_umask}" in
  [0-7]|[0-7][0-7]|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7])
    umask "$(printf '%04o' $(( 0${current_umask} | 0027 )))"
    ;;
  *)
    umask 0027
    ;;
esac

APP_DIR="${TT_APP_DIR:-/srv/tt-tactics/app}"
DB_PATH="${DB_PATH:-/srv/tt-tactics/data/tt-tactics.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-/srv/tt-tactics/backups}"
# 状态文件默认写入独立于备份卷的 /srv/tt-tactics/logs/backup-status/（供容器单独只读挂载）
BACKUP_STATUS_DIR="${BACKUP_STATUS_DIR:-/srv/tt-tactics/logs/backup-status}"
BACKUP_STATUS_PATH="${BACKUP_STATUS_PATH:-${BACKUP_STATUS_DIR}/backup-status.json}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
LOCK_FILE="${TT_BACKUP_LOCK:-/tmp/tt-tactics-backup.lock}"

run_cmd() {
  node "${APP_DIR}/server/scripts/run-backup.mjs" \
    --db-path "${DB_PATH}" \
    --backup-dir "${BACKUP_DIR}" \
    --status-path "${BACKUP_STATUS_PATH}" \
    --retention-days "${BACKUP_RETENTION_DAYS}"
}

if command -v flock >/dev/null 2>&1; then
  flock -n "${LOCK_FILE}" \
    node "${APP_DIR}/server/scripts/run-backup.mjs" \
      --db-path "${DB_PATH}" \
      --backup-dir "${BACKUP_DIR}" \
      --status-path "${BACKUP_STATUS_PATH}" \
      --retention-days "${BACKUP_RETENTION_DAYS}"
else
  run_cmd
fi

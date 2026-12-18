#!/usr/bin/env sh
# 独立站静态前端产物（web/dist）原子切换与快速回滚脚本
# 用法：
#   sh deploy/scripts/switch-web-release.sh deploy <source-dist-dir> [release-id]
#   sh deploy/scripts/switch-web-release.sh rollback [release-id]
#   sh deploy/scripts/switch-web-release.sh status
#
# 可通过环境变量覆盖路径（便于本地演练与测试）：
#   TT_WEB_LINK=/srv/tt-tactics/web
#   TT_WEB_RELEASES_DIR=/srv/tt-tactics/releases/web
#   TT_WEB_KEEP_RELEASES=5

set -eu

WEB_LINK="${TT_WEB_LINK:-/srv/tt-tactics/web}"
RELEASES_DIR="${TT_WEB_RELEASES_DIR:-/srv/tt-tactics/releases/web}"
KEEP_RELEASES="${TT_WEB_KEEP_RELEASES:-5}"
HISTORY_FILE="${RELEASES_DIR}/.release-history"

usage() {
  echo "Usage:" >&2
  echo "  $0 deploy <source-dist-dir> [release-id]" >&2
  echo "  $0 rollback [release-id]" >&2
  echo "  $0 status" >&2
  exit 2
}

validate_release_id() {
  case "$1" in
    ""|*/*|*..*|*[![:alnum:]._-]*)
      echo "Invalid release id: $1" >&2
      exit 1
      ;;
  esac
}

atomic_symlink_swap() {
  target_dir="$1"
  link_path="$2"
  link_parent="$(dirname "${link_path}")"
  link_base="$(basename "${link_path}")"
  tmp_link="${link_parent}/.${link_base}.next.$$"

  mkdir -p "${link_parent}"
  rm -f "${tmp_link}"
  ln -s "${target_dir}" "${tmp_link}"

  # If link_path is a plain directory from initial setup, archive it safely before switching to symlink.
  if [ -d "${link_path}" ] && [ ! -L "${link_path}" ]; then
    archive_id="pre-atomic-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    archive_dir="${RELEASES_DIR}/${archive_id}"
    mkdir -p "${RELEASES_DIR}"
    mv "${link_path}" "${archive_dir}"
  fi

  # Prefer GNU mv -Tf (atomic rename over symlink); fallback to POSIX ln -sfn on BSD/macOS.
  if mv -Tf "${tmp_link}" "${link_path}" 2>/dev/null; then
    return 0
  fi
  rm -f "${tmp_link}"
  ln -sfn "${target_dir}" "${link_path}"
}

current_release_id() {
  if [ -L "${WEB_LINK}" ]; then
    basename "$(readlink "${WEB_LINK}")"
  else
    echo ""
  fi
}

record_history() {
  rel_id="$1"
  mkdir -p "${RELEASES_DIR}"
  printf '%s\n' "${rel_id}" >> "${HISTORY_FILE}"
}

prune_old_releases() {
  cur_id="$(current_release_id)"
  prev_id=""
  if [ -f "${HISTORY_FILE}" ]; then
    prev_id="$(awk -v cur="${cur_id}" '$0 != "" && $0 != cur { last = $0 } END { print last }' "${HISTORY_FILE}")"
  fi
  case "${KEEP_RELEASES}" in
    *[!0-9]*|"") KEEP_RELEASES=5 ;;
  esac
  if [ "${KEEP_RELEASES}" -lt 2 ]; then
    KEEP_RELEASES=2
  fi

  # List release directories newest-first by mtime and keep KEEP_RELEASES plus current/previous.
  count=0
  for entry in $(ls -1dt "${RELEASES_DIR}"/*/ 2>/dev/null || true); do
    dir_path="${entry%/}"
    name="$(basename "${dir_path}")"
    case "${name}" in
      .*) continue ;;
    esac
    count=$((count + 1))
    if [ "${count}" -le "${KEEP_RELEASES}" ] || [ "${name}" = "${cur_id}" ] || [ "${name}" = "${prev_id}" ]; then
      continue
    fi
    rm -rf "${dir_path}"
  done
}

cmd="${1:-}"
case "${cmd}" in
  deploy)
    src_dir="${2:-}"
    [ -n "${src_dir}" ] || usage
    if [ ! -d "${src_dir}" ]; then
      echo "Source dist directory does not exist." >&2
      exit 1
    fi
    for required in index.html sw.js build-meta.json; do
      if [ ! -f "${src_dir}/${required}" ]; then
        echo "Source dist directory missing required file: ${required}" >&2
        exit 1
      fi
    done
    if [ ! -d "${src_dir}/web-assets" ]; then
      echo "Source dist directory missing required directory: web-assets" >&2
      exit 1
    fi

    rel_id="${3:-}"
    if [ -z "${rel_id}" ]; then
      rel_id="web-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    fi
    validate_release_id "${rel_id}"

    mkdir -p "${RELEASES_DIR}"
    stage_dir="${RELEASES_DIR}/.${rel_id}.staging.$$"
    final_dir="${RELEASES_DIR}/${rel_id}"
    if [ -e "${final_dir}" ]; then
      echo "Release already exists: ${rel_id}" >&2
      exit 1
    fi

    rm -rf "${stage_dir}"
    mkdir -p "${stage_dir}"
    cp -R "${src_dir}/." "${stage_dir}/"

    # Set clean read permissions for Caddy service user without making anything world-writable.
    find "${stage_dir}" -type d -exec chmod 0755 {} +
    find "${stage_dir}" -type f -exec chmod 0644 {} +

    mv "${stage_dir}" "${final_dir}"
    atomic_symlink_swap "${final_dir}" "${WEB_LINK}"
    record_history "${rel_id}"
    prune_old_releases

    echo "{\"ok\":true,\"action\":\"deploy\",\"release\":\"${rel_id}\"}"
    ;;

  rollback)
    target_id="${2:-}"
    cur_id="$(current_release_id)"
    if [ -z "${target_id}" ]; then
      if [ -f "${HISTORY_FILE}" ]; then
        target_id="$(awk -v cur="${cur_id}" '$0 != "" && $0 != cur { last = $0 } END { print last }' "${HISTORY_FILE}")"
      fi
    fi
    if [ -z "${target_id}" ]; then
      echo "No previous release found to roll back to." >&2
      exit 1
    fi
    validate_release_id "${target_id}"

    target_dir="${RELEASES_DIR}/${target_id}"
    if [ ! -d "${target_dir}" ] || [ ! -f "${target_dir}/index.html" ]; then
      echo "Target rollback release is missing or incomplete: ${target_id}" >&2
      exit 1
    fi

    atomic_symlink_swap "${target_dir}" "${WEB_LINK}"
    record_history "${target_id}"
    echo "{\"ok\":true,\"action\":\"rollback\",\"release\":\"${target_id}\",\"previous\":\"${cur_id}\"}"
    ;;

  status)
    cur_id="$(current_release_id)"
    echo "{\"ok\":true,\"current\":\"${cur_id}\"}"
    ;;

  *)
    usage
    ;;
esac

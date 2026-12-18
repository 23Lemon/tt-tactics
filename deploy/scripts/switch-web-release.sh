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
#
# 安全与权限约定：
# - 仅管理自身创建并带 .tt-web-release 标记的直接子目录，绝不清理无关目录或符号链接。
# - 全程避免 $(ls ...) 空格断词；兼容含空格路径且拒绝单点/双点/前导点/特殊字符 release ID。
# - 发布目录使用 0755、文件使用 0644（非全局可写），确保 caddy 服务用户可遍历与只读访问；
#   宿主机父目录（如 /srv/tt-tactics 与 /srv/tt-tactics/releases）亦须对 caddy 具备遍历权限（如 0751/0755 或同组 0750）。

set -eu

WEB_LINK="${TT_WEB_LINK:-/srv/tt-tactics/web}"
RELEASES_DIR="${TT_WEB_RELEASES_DIR:-/srv/tt-tactics/releases/web}"
KEEP_RELEASES="${TT_WEB_KEEP_RELEASES:-5}"
HISTORY_FILE="${RELEASES_DIR}/.release-history"
MARKER_FILE=".tt-web-release"
MANAGED_SIGNATURE="managed_by=tt-tactics-switch-web-release"

usage() {
  echo "Usage:" >&2
  echo "  $0 deploy <source-dist-dir> [release-id]" >&2
  echo "  $0 rollback [release-id]" >&2
  echo "  $0 status" >&2
  exit 2
}

safe_path() {
  case "$1" in
    -*) printf './%s' "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

is_valid_release_id() {
  id="$1"
  case "${id}" in
    ""|"."|".."|[!A-Za-z0-9]*|*[![:alnum:]._-]*|*..* )
      return 1
      ;;
  esac
  if [ "${#id}" -gt 80 ]; then
    return 1
  fi
  return 0
}

validate_release_id() {
  if ! is_valid_release_id "$1"; then
    echo "Invalid release id: $1" >&2
    exit 1
  fi
}

assert_safe_releases_dir() {
  if [ -L "${RELEASES_DIR}" ]; then
    echo "Refusing to operate on symlinked RELEASES_DIR." >&2
    exit 1
  fi
  if [ -e "${RELEASES_DIR}" ] && [ ! -d "${RELEASES_DIR}" ]; then
    echo "RELEASES_DIR exists and is not a directory." >&2
    exit 1
  fi
}

is_managed_release_dir() {
  dir_path="$1"
  expected_name="$2"
  [ -d "${dir_path}" ] && [ ! -L "${dir_path}" ] || return 1
  is_valid_release_id "${expected_name}" || return 1
  marker="${dir_path}/${MARKER_FILE}"
  [ -f "${marker}" ] && [ ! -L "${marker}" ] || return 1
  grep -qx "${MANAGED_SIGNATURE}" "${marker}" 2>/dev/null || return 1
  grep -qx "release=${expected_name}" "${marker}" 2>/dev/null || return 1
  return 0
}

atomic_symlink_swap() {
  target_dir="$1"
  link_path="$2"
  link_parent="$(dirname -- "${link_path}")"
  link_base="$(basename -- "${link_path}")"
  tmp_link="${link_parent}/.${link_base}.next.$$"

  mkdir -p -- "${link_parent}"
  rm -f -- "${tmp_link}"
  ln -s -- "${target_dir}" "${tmp_link}"

  # If link_path is a plain directory from initial setup, archive it safely before switching to symlink.
  # Archived legacy directories intentionally lack .tt-web-release so prune never auto-deletes them.
  if [ -d "${link_path}" ] && [ ! -L "${link_path}" ]; then
    archive_id="pre-atomic-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    archive_dir="${RELEASES_DIR}/${archive_id}"
    mkdir -p -- "${RELEASES_DIR}"
    chmod -- 0755 "$(safe_path "${RELEASES_DIR}")"
    mv -- "${link_path}" "${archive_dir}"
  fi

  # Prefer GNU mv -Tf (atomic rename over symlink); fallback to POSIX ln -sfn on BSD/macOS.
  if mv -Tf -- "${tmp_link}" "${link_path}" 2>/dev/null; then
    return 0
  fi
  rm -f -- "${tmp_link}"
  ln -sfn -- "${target_dir}" "${link_path}"
}

current_release_id() {
  if [ -L "${WEB_LINK}" ]; then
    target_path="$(readlink "$(safe_path "${WEB_LINK}")")"
    base_name="$(basename -- "${target_path}")"
    if is_valid_release_id "${base_name}"; then
      printf '%s\n' "${base_name}"
      return 0
    fi
  fi
  printf '\n'
}

record_history() {
  rel_id="$1"
  mkdir -p -- "${RELEASES_DIR}"
  printf '%s\n' "${rel_id}" >> "${HISTORY_FILE}"
  chmod -- 0644 "$(safe_path "${HISTORY_FILE}")"
}

next_release_seq() {
  if [ -f "${HISTORY_FILE}" ] && [ ! -L "${HISTORY_FILE}" ]; then
    lines="$(wc -l < "${HISTORY_FILE}" | tr -d '[:space:]')"
    case "${lines}" in
      ""|*[!0-9]*) echo 1 ;;
      *) echo $((lines + 1)) ;;
    esac
  else
    echo 1
  fi
}

prune_old_releases() {
  assert_safe_releases_dir
  [ -d "${RELEASES_DIR}" ] || return 0

  cur_id="$(current_release_id)"
  prev_id=""
  if [ -f "${HISTORY_FILE}" ] && [ ! -L "${HISTORY_FILE}" ]; then
    prev_id="$(awk -v cur="${cur_id}" '$0 != "" && $0 != cur { last = $0 } END { print last }' "${HISTORY_FILE}")"
  fi
  case "${KEEP_RELEASES}" in
    *[!0-9]*|"") KEEP_RELEASES=5 ;;
  esac
  if [ "${KEEP_RELEASES}" -lt 2 ]; then
    KEEP_RELEASES=2
  fi

  # Collect ONLY direct, non-symlink, marker-verified managed release subdirectories (zero word splitting).
  list_tmp="${RELEASES_DIR}/.prune-list.$$"
  rm -f -- "${list_tmp}"
  : > "${list_tmp}"

  for entry in "${RELEASES_DIR}"/*; do
    [ -e "${entry}" ] || continue
    [ ! -L "${entry}" ] || continue
    [ -d "${entry}" ] || continue
    name="$(basename -- "${entry}")"
    if ! is_managed_release_dir "${entry}" "${name}"; then
      continue
    fi
    seq_val="$(awk -F= '$1 == "created_seq" { print $2; exit }' "${entry}/${MARKER_FILE}" 2>/dev/null || echo 0)"
    epoch_val="$(awk -F= '$1 == "created_epoch" { print $2; exit }' "${entry}/${MARKER_FILE}" 2>/dev/null || echo 0)"
    case "${seq_val}" in ""|*[!0-9]*) seq_val=0 ;; esac
    case "${epoch_val}" in ""|*[!0-9]*) epoch_val=0 ;; esac
    printf '%012d %012d %s\n' "${epoch_val}" "${seq_val}" "${name}" >> "${list_tmp}"
  done

  count=0
  # Read sorted safe release IDs (strictly [A-Za-z0-9._-] without spaces/slashes).
  sort -r -- "${list_tmp}" | while IFS=' ' read -r _epoch _seq rel_name; do
    [ -n "${rel_name}" ] || continue
    is_valid_release_id "${rel_name}" || continue
    count=$((count + 1))
    if [ "${count}" -le "${KEEP_RELEASES}" ] || [ "${rel_name}" = "${cur_id}" ] || [ "${rel_name}" = "${prev_id}" ]; then
      continue
    fi
    target_path="${RELEASES_DIR}/${rel_name}"
    if is_managed_release_dir "${target_path}" "${rel_name}"; then
      rm -rf -- "${target_path}"
    fi
  done

  rm -f -- "${list_tmp}"
}

cmd="${1:-}"
case "${cmd}" in
  deploy)
    src_dir="${2:-}"
    [ -n "${src_dir}" ] || usage
    assert_safe_releases_dir

    if [ -L "${src_dir}" ] || [ ! -d "${src_dir}" ]; then
      echo "Source dist directory must be a real directory (symlinks rejected)." >&2
      exit 1
    fi
    if [ -n "$(find "$(safe_path "${src_dir}")" -type l 2>/dev/null | head -n 1)" ]; then
      echo "Source dist directory must not contain symbolic links." >&2
      exit 1
    fi
    for required in index.html sw.js build-meta.json; do
      if [ ! -f "${src_dir}/${required}" ] || [ -L "${src_dir}/${required}" ]; then
        echo "Source dist directory missing required file: ${required}" >&2
        exit 1
      fi
    done
    if [ ! -d "${src_dir}/web-assets" ] || [ -L "${src_dir}/web-assets" ]; then
      echo "Source dist directory missing required directory: web-assets" >&2
      exit 1
    fi

    rel_id="${3:-}"
    if [ -z "${rel_id}" ]; then
      rel_id="web-$(date -u +%Y%m%dT%H%M%SZ)-$$"
    fi
    validate_release_id "${rel_id}"

    mkdir -p -- "${RELEASES_DIR}"
    chmod -- 0755 "$(safe_path "${RELEASES_DIR}")"
    stage_dir="${RELEASES_DIR}/.${rel_id}.staging.$$"
    final_dir="${RELEASES_DIR}/${rel_id}"
    if [ -e "${final_dir}" ] || [ -L "${final_dir}" ]; then
      echo "Release already exists: ${rel_id}" >&2
      exit 1
    fi

    rm -rf -- "${stage_dir}"
    mkdir -p -- "${stage_dir}"
    cp -R -- "${src_dir}/." "${stage_dir}/"

    created_epoch="$(date -u +%s)"
    created_seq="$(next_release_seq)"
    cat > "${stage_dir}/${MARKER_FILE}" <<EOF
${MANAGED_SIGNATURE}
release=${rel_id}
created_epoch=${created_epoch}
created_seq=${created_seq}
EOF

    # Set clean read permissions for Caddy service user without making anything world-writable.
    find "$(safe_path "${stage_dir}")" -type d -exec chmod -- 0755 {} +
    find "$(safe_path "${stage_dir}")" -type f -exec chmod -- 0644 {} +

    mv -- "${stage_dir}" "${final_dir}"
    atomic_symlink_swap "${final_dir}" "${WEB_LINK}"
    record_history "${rel_id}"
    prune_old_releases

    echo "{\"ok\":true,\"action\":\"deploy\",\"release\":\"${rel_id}\"}"
    ;;

  rollback)
    assert_safe_releases_dir
    target_id="${2:-}"
    cur_id="$(current_release_id)"
    if [ -z "${target_id}" ]; then
      if [ -f "${HISTORY_FILE}" ] && [ ! -L "${HISTORY_FILE}" ]; then
        target_id="$(awk -v cur="${cur_id}" '$0 != "" && $0 != cur { last = $0 } END { print last }' "${HISTORY_FILE}")"
      fi
    fi
    if [ -z "${target_id}" ]; then
      echo "No previous release found to roll back to." >&2
      exit 1
    fi
    validate_release_id "${target_id}"

    target_dir="${RELEASES_DIR}/${target_id}"
    if ! is_managed_release_dir "${target_dir}" "${target_id}" || [ ! -f "${target_dir}/index.html" ] || [ ! -f "${target_dir}/sw.js" ] || [ ! -f "${target_dir}/build-meta.json" ]; then
      echo "Target rollback release is missing, unmanaged, or incomplete: ${target_id}" >&2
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

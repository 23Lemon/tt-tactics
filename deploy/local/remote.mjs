import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { shellQuote } from "./config.mjs"
import { parseJsonlHistory, sanitizeHistoryRecord } from "./history.mjs"

export function runSshScript(config, script, { maxBuffer = 20 * 1024 * 1024 } = {}) {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", config.sshHost, "sh -s"]
  try {
    return execFileSync(config.sshBin, args, {
      input: script,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer,
    })
  } catch (error) {
    const stderr = String(error?.stderr || "").trim()
    const stdout = String(error?.stdout || "").trim()
    const detail = stderr || stdout || error?.message || "SSH 命令执行失败"
    const err = new Error(detail)
    err.exitCode = error?.status ?? 1
    err.stdout = stdout
    err.stderr = stderr
    throw err
  }
}

export function createRemoteTempDir(config) {
  const script = `set -eu
umask 0077
BASE="\${TMPDIR:-/tmp}"
BASE="\${BASE%/}"
DIR="$(mktemp -d "$BASE/tt-deploy.XXXXXX")"
chmod -- 0700 "$DIR"
printf '%s\n' "$DIR"
`
  const dir = runSshScript(config, script).trim()
  if (!dir || !dir.includes("/tt-deploy.") || dir.includes("..")) {
    throw new Error(`创建远端私有临时目录失败：${dir}`)
  }
  return dir
}

export function removeRemoteTempDir(config, remoteTmpDir) {
  if (!remoteTmpDir || !remoteTmpDir.includes("/tt-deploy.") || remoteTmpDir.includes("..")) {
    return
  }
  const script = `set -eu
TARGET=${shellQuote(remoteTmpDir)}
case "$TARGET" in
  */tt-deploy.[A-Za-z0-9._-]*)
    if [ -d "$TARGET" ] && [ ! -L "$TARGET" ]; then
      rm -rf -- "$TARGET"
    fi
    ;;
esac
`
  try {
    runSshScript(config, script)
  } catch {
    // Best-effort cleanup of our own temp dir only
  }
}

export function uploadFileWithChecksum(config, localFilePath, remoteFilePath) {
  const buf = fs.readFileSync(localFilePath)
  const localSha256 = createHash("sha256").update(buf).digest("hex")
  const uploadCmd = `umask 0077 && mkdir -p -- "$(dirname -- ${shellQuote(remoteFilePath)})" && cat > ${shellQuote(remoteFilePath)}`

  execFileSync(
    config.sshBin,
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", config.sshHost, uploadCmd],
    {
      input: buf,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 20 * 1024 * 1024,
    },
  )

  const verifyScript = `set -eu
RAW_SUM="$(sha256sum -- ${shellQuote(remoteFilePath)})"
printf '%s\n' "$RAW_SUM" | awk '{print $1}'
`
  const remoteSha256 = runSshScript(config, verifyScript).trim().toLowerCase()
  if (remoteSha256 !== localSha256.toLowerCase()) {
    try {
      runSshScript(config, `rm -f -- ${shellQuote(remoteFilePath)}\n`)
    } catch {
      // Best-effort cleanup
    }
    throw new Error(`上传校验失败（SHA-256 不一致）：本地 ${localSha256.slice(0, 12)} vs 远端 ${remoteSha256.slice(0, 12) || "empty"}`)
  }
  return { localSha256, remoteSha256, sizeBytes: buf.length }
}

export function extractShortShaFromTag(imageOrPath) {
  const text = String(imageOrPath || "").trim()
  if (!text) return null
  // e.g. tt-tactics-server:30d87d5 or /srv/tt-tactics/releases/web/30d87d5 or 30d87d5-20261219T000000Z
  const tail = text.includes(":") ? text.split(":").pop() : path.basename(text)
  const match = String(tail || "").match(/^([a-f0-9]{7,40})(?:[-.]|$)/i)
  return match ? match[1].slice(0, 7).toLowerCase() : null
}

export function inspectRemoteState(config) {
  const root = config.remoteRoot
  const container = config.containerName
  const script = `set -eu
ROOT=${shellQuote(root)}
CONTAINER=${shellQuote(container)}

WEB_LINK=""
if [ -L "$ROOT/web" ]; then
  WEB_LINK="$(readlink "$ROOT/web" 2>/dev/null || true)"
fi

WEB_META=""
if [ -f "$ROOT/web/build-meta.json" ]; then
  WEB_META="$(cat "$ROOT/web/build-meta.json" 2>/dev/null | tr '\n' ' ' || true)"
fi

WEB_RELEASES=""
if [ -d "$ROOT/releases/web" ]; then
  for d in "$ROOT/releases/web"/*; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    name="$(basename -- "$d")"
    managed="0"
    if [ -f "$d/.tt-web-release" ] && grep -qx "managed_by=tt-tactics-switch-web-release" "$d/.tt-web-release" 2>/dev/null; then
      managed="1"
    fi
    WEB_RELEASES="\${WEB_RELEASES}\${name}:\${managed},"
  done
fi

CONTAINER_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$CONTAINER" 2>/dev/null || true)"
CONTAINER_STATUS="$(docker inspect --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || true)"
CONTAINER_HEALTH="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2>/dev/null || true)"
CONTAINER_USER="$(docker inspect --format '{{.Config.User}}' "$CONTAINER" 2>/dev/null || true)"
CONTAINER_PORT="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" 2>/dev/null | awk -F= '$1=="PORT"{print $2; exit}' || true)"
if [ -z "$CONTAINER_PORT" ]; then
  CONTAINER_PORT="3001"
fi

CONTAINER_UID=""
CONTAINER_GID=""
case "$CONTAINER_USER" in
  [0-9]*:[0-9]*)
    CONTAINER_UID="\${CONTAINER_USER%%:*}"
    CONTAINER_GID="\${CONTAINER_USER#*:}"
    ;;
esac
if [ -z "$CONTAINER_UID" ] || [ -z "$CONTAINER_GID" ]; then
  if [ "$CONTAINER_STATUS" = "running" ]; then
    CONTAINER_UID="$(docker exec "$CONTAINER" id -u 2>/dev/null || true)"
    CONTAINER_GID="$(docker exec "$CONTAINER" id -g 2>/dev/null || true)"
  fi
fi

APP_DIRS=""
if [ -d "$ROOT/app" ]; then
  for d in "$ROOT/app"/*; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    APP_DIRS="\${APP_DIRS}$(basename -- "$d"),"
  done
fi

DOCKER_IMAGES="$(docker images --format '{{.Repository}}:{{.Tag}}' tt-tactics-server 2>/dev/null | tr '\n' ',' || true)"
DISK_FREE_MB="$(df -Pm "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
HAS_DB="0"
[ -f "$ROOT/data/tt-tactics.sqlite" ] && HAS_DB="1"
HAS_LEDGER="0"
[ -f "$ROOT/data/revocation-ledger.sqlite" ] && HAS_LEDGER="1"
HAS_ENV="0"
[ -f "$ROOT/env/server.env" ] && HAS_ENV="1"

LOOPBACK_HEALTH="$(curl -fsS --max-time 5 "http://127.0.0.1:\${CONTAINER_PORT}/api/health" 2>/dev/null || true)"

HAS_SQLITE3="0"
command -v sqlite3 >/dev/null 2>&1 && HAS_SQLITE3="1"
HAS_DOCKER="0"
command -v docker >/dev/null 2>&1 && HAS_DOCKER="1"
HAS_SHA256="0"
command -v sha256sum >/dev/null 2>&1 && HAS_SHA256="1"
HAS_SUDO_N="0"
sudo -n true >/dev/null 2>&1 && HAS_SUDO_N="1"

LOCK_EXISTS="0"
LOCK_INFO=""
if [ -d "$ROOT/logs/.tt-deploy.lock" ]; then
  LOCK_EXISTS="1"
  if [ -f "$ROOT/logs/.tt-deploy.lock/owner.json" ]; then
    LOCK_INFO="$(cat "$ROOT/logs/.tt-deploy.lock/owner.json" 2>/dev/null | tr '\n' ' ' || true)"
  fi
fi

printf 'WEB_LINK=%s\n' "$WEB_LINK"
printf 'WEB_META=%s\n' "$WEB_META"
printf 'WEB_RELEASES=%s\n' "$WEB_RELEASES"
printf 'CONTAINER_IMAGE=%s\n' "$CONTAINER_IMAGE"
printf 'CONTAINER_STATUS=%s\n' "$CONTAINER_STATUS"
printf 'CONTAINER_HEALTH=%s\n' "$CONTAINER_HEALTH"
printf 'CONTAINER_USER=%s\n' "$CONTAINER_USER"
printf 'CONTAINER_UID=%s\n' "$CONTAINER_UID"
printf 'CONTAINER_GID=%s\n' "$CONTAINER_GID"
printf 'CONTAINER_PORT=%s\n' "$CONTAINER_PORT"
printf 'APP_DIRS=%s\n' "$APP_DIRS"
printf 'DOCKER_IMAGES=%s\n' "$DOCKER_IMAGES"
printf 'DISK_FREE_MB=%s\n' "$DISK_FREE_MB"
printf 'HAS_DB=%s\n' "$HAS_DB"
printf 'HAS_LEDGER=%s\n' "$HAS_LEDGER"
printf 'HAS_ENV=%s\n' "$HAS_ENV"
printf 'LOOPBACK_HEALTH=%s\n' "$LOOPBACK_HEALTH"
printf 'HAS_SQLITE3=%s\n' "$HAS_SQLITE3"
printf 'HAS_DOCKER=%s\n' "$HAS_DOCKER"
printf 'HAS_SHA256=%s\n' "$HAS_SHA256"
printf 'HAS_SUDO_N=%s\n' "$HAS_SUDO_N"
printf 'LOCK_EXISTS=%s\n' "$LOCK_EXISTS"
printf 'LOCK_INFO=%s\n' "$LOCK_INFO"
`
  const raw = runSshScript(config, script)
  const kv = {}
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf("=")
    if (idx <= 0) continue
    kv[line.slice(0, idx)] = line.slice(idx + 1)
  }

  let webBuildMeta = null
  if (kv.WEB_META) {
    try {
      webBuildMeta = JSON.parse(kv.WEB_META)
    } catch {
      webBuildMeta = null
    }
  }

  const webReleaseId = kv.WEB_LINK ? path.basename(kv.WEB_LINK) : null
  const webShortSha =
    (webBuildMeta?.gitSha && /^[a-f0-9]{7,40}$/i.test(webBuildMeta.gitSha)
      ? webBuildMeta.gitSha.slice(0, 7).toLowerCase()
      : null) || extractShortShaFromTag(kv.WEB_LINK)

  const backendShortSha = extractShortShaFromTag(kv.CONTAINER_IMAGE)

  const appUid = /^\d+$/.test(kv.CONTAINER_UID || "") ? Number(kv.CONTAINER_UID) : null
  const appGid = /^\d+$/.test(kv.CONTAINER_GID || "") ? Number(kv.CONTAINER_GID) : null
  const diskFreeMb = /^\d+$/.test(kv.DISK_FREE_MB || "") ? Number(kv.DISK_FREE_MB) : null
  const port = /^\d+$/.test(kv.CONTAINER_PORT || "") ? Number(kv.CONTAINER_PORT) : 3001

  let loopbackHealthOk = false
  if (kv.LOOPBACK_HEALTH) {
    try {
      const parsed = JSON.parse(kv.LOOPBACK_HEALTH)
      loopbackHealthOk = parsed?.status === "ok"
    } catch {
      loopbackHealthOk = false
    }
  }

  const webReleases = String(kv.WEB_RELEASES || "")
    .split(",")
    .filter(Boolean)
    .map((entry) => {
      const [id, managed] = entry.split(":")
      return { id, managed: managed === "1" }
    })

  const appDirs = String(kv.APP_DIRS || "")
    .split(",")
    .filter(Boolean)

  const dockerImages = String(kv.DOCKER_IMAGES || "")
    .split(",")
    .filter(Boolean)

  return {
    webLink: kv.WEB_LINK || null,
    webReleaseId,
    webShortSha,
    webBuildMeta,
    webReleases,
    containerImage: kv.CONTAINER_IMAGE || null,
    containerStatus: kv.CONTAINER_STATUS || null,
    containerHealth: kv.CONTAINER_HEALTH || null,
    containerUser: kv.CONTAINER_USER || null,
    appUid,
    appGid,
    port,
    backendShortSha,
    appDirs,
    dockerImages,
    diskFreeMb,
    hasDb: kv.HAS_DB === "1",
    hasLedger: kv.HAS_LEDGER === "1",
    hasEnv: kv.HAS_ENV === "1",
    loopbackHealthOk,
    tools: {
      sqlite3: kv.HAS_SQLITE3 === "1",
      docker: kv.HAS_DOCKER === "1",
      sha256sum: kv.HAS_SHA256 === "1",
      sudoNoPass: kv.HAS_SUDO_N === "1",
    },
    lockExists: kv.LOCK_EXISTS === "1",
    lockInfo: kv.LOCK_INFO || null,
  }
}

export function acquireRemoteLock(config, { runId, action, targetShortSha }) {
  const lockDir = `${config.remoteRoot}/logs/.tt-deploy.lock`
  const ownerJson = JSON.stringify({
    lockId: runId,
    action,
    targetShortSha,
    acquiredAt: new Date().toISOString(),
  })
  const script = `set -eu
mkdir -p -- ${shellQuote(`${config.remoteRoot}/logs`)}
LOCK_DIR=${shellQuote(lockDir)}
if mkdir -- "$LOCK_DIR" 2>/dev/null; then
  printf '%s\n' ${shellQuote(ownerJson)} > "$LOCK_DIR/owner.json"
  echo "ACQUIRED"
  exit 0
else
  if [ -f "$LOCK_DIR/owner.json" ]; then
    cat "$LOCK_DIR/owner.json" >&2
  fi
  echo "LOCK_HELD" >&2
  exit 73
fi
`
  try {
    runSshScript(config, script)
  } catch (error) {
    throw new Error(`远端部署锁已被占用（防并发竞态），拒绝执行：${error.message}`)
  }
}

export function releaseRemoteLock(config, runId) {
  const lockDir = `${config.remoteRoot}/logs/.tt-deploy.lock`
  const script = `set -eu
LOCK_DIR=${shellQuote(lockDir)}
if [ -d "$LOCK_DIR" ] && [ -f "$LOCK_DIR/owner.json" ]; then
  if grep -Fq ${shellQuote(`"lockId":"${runId}"`)} "$LOCK_DIR/owner.json" 2>/dev/null; then
    rm -rf -- "$LOCK_DIR"
  fi
fi
`
  try {
    runSshScript(config, script)
  } catch {
    // Best effort on cleanup
  }
}

export function prepareBackendOnRemote(config, { remoteTarPath, targetShortSha, appUid, appGid, buildDate }) {
  const appBase = `${config.remoteRoot}/app`
  const targetDir = `${appBase}/${targetShortSha}`
  const stageDir = `${appBase}/.${targetShortSha}.staging.${Date.now()}`
  const backupOldDir = `${appBase}/.${targetShortSha}.prev.${Date.now()}`
  const imageTag = `tt-tactics-server:${targetShortSha}`

  const script = `set -eu
mkdir -p -- ${shellQuote(appBase)}
STAGE_DIR=${shellQuote(stageDir)}
TARGET_DIR=${shellQuote(targetDir)}
BACKUP_OLD=${shellQuote(backupOldDir)}
TAR_PATH=${shellQuote(remoteTarPath)}

rm -rf -- "$STAGE_DIR"
mkdir -p -- "$STAGE_DIR"
tar -xzf "$TAR_PATH" -C "$STAGE_DIR"
rm -f -- "$TAR_PATH"

for req in deploy/docker-compose.yml server/Dockerfile server/package.json lib/table-tennis/catalog.mjs; do
  if [ ! -f "$STAGE_DIR/$req" ]; then
    rm -rf -- "$STAGE_DIR"
    echo "Missing required backend artifact: $req" >&2
    exit 1
  fi
done

if [ -d "$TARGET_DIR" ]; then
  mv -- "$TARGET_DIR" "$BACKUP_OLD"
fi
if ! mv -- "$STAGE_DIR" "$TARGET_DIR"; then
  if [ -d "$BACKUP_OLD" ]; then
    mv -- "$BACKUP_OLD" "$TARGET_DIR" || true
  fi
  exit 1
fi
rm -rf -- "$BACKUP_OLD"

docker build \
  -f "$TARGET_DIR/server/Dockerfile" \
  --build-arg APP_UID=${shellQuote(String(appUid))} \
  --build-arg APP_GID=${shellQuote(String(appGid))} \
  --build-arg APP_VERSION=${shellQuote(targetShortSha)} \
  --build-arg GIT_SHA=${shellQuote(targetShortSha)} \
  --build-arg BUILD_DATE=${shellQuote(buildDate)} \
  -t ${shellQuote(imageTag)} \
  "$TARGET_DIR"
`
  runSshScript(config, script, { maxBuffer: 50 * 1024 * 1024 })
  return { targetDir, imageTag }
}

export function runRemoteSqliteHotBackup(config, { targetShortSha }) {
  const dbPath = `${config.remoteRoot}/data/tt-tactics.sqlite`
  const ledgerPath = `${config.remoteRoot}/data/revocation-ledger.sqlite`
  const backupDir = `${config.remoteRoot}/backups`
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
  const backupId = `${stamp}-predeploy-${targetShortSha}`
  const fileName = `tt-tactics-backup-${backupId}.sqlite`
  const backupPath = `${backupDir}/${fileName}`
  const manifestPath = `${backupPath}.manifest.json`

  const script = `set -eu
current_umask="$(umask)"
case "$current_umask" in
  [0-7]|[0-7][0-7]|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7])
    umask "$(printf '%04o' $(( 0$current_umask | 0027 )))"
    ;;
  *)
    umask 0027
    ;;
esac

DB_PATH=${shellQuote(dbPath)}
LEDGER_PATH=${shellQuote(ledgerPath)}
BACKUP_DIR=${shellQuote(backupDir)}
BACKUP_PATH=${shellQuote(backupPath)}
MANIFEST_PATH=${shellQuote(manifestPath)}
TMP_BACKUP_PATH="$BACKUP_PATH.tmp.$$"
TMP_MANIFEST_PATH="$MANIFEST_PATH.tmp.$$"

cleanup_tmp() {
  rm -f -- "$TMP_BACKUP_PATH" "$TMP_MANIFEST_PATH"
}
trap cleanup_tmp EXIT

if [ ! -f "$DB_PATH" ]; then
  echo "Main SQLite database missing" >&2
  exit 1
fi
if [ ! -f "$LEDGER_PATH" ]; then
  echo "Revocation ledger missing; refusing upgrade" >&2
  exit 1
fi

RAW_LEDGER_BEFORE="$(sha256sum -- "$LEDGER_PATH")"
LEDGER_SHA_BEFORE="$(printf '%s\n' "$RAW_LEDGER_BEFORE" | awk '{print $1}')"
mkdir -p -- "$BACKUP_DIR"

# SQLite online hot backup via .backup API into temp file first, verified before atomic rename
sqlite3 "$DB_PATH" ".timeout 10000" ".backup '$TMP_BACKUP_PATH'"

# Capture sqlite3 output directly into variables so non-zero sqlite3 exit codes are NEVER masked by pipes!
RAW_INTEGRITY="$(sqlite3 "$TMP_BACKUP_PATH" "PRAGMA integrity_check;")"
INTEGRITY="$(printf '%s' "$RAW_INTEGRITY" | tr '[:upper:]' '[:lower:]' | tr -d '\r\n')"
if [ "$INTEGRITY" != "ok" ]; then
  echo "Backup integrity_check failed: $INTEGRITY" >&2
  exit 1
fi

RAW_FK="$(sqlite3 "$TMP_BACKUP_PATH" "PRAGMA foreign_key_check;")"
FK_ISSUES="$(printf '%s' "$RAW_FK" | tr -d '\r\n')"
if [ -n "$FK_ISSUES" ]; then
  echo "Backup foreign_key_check failed" >&2
  exit 1
fi

RAW_CORE="$(sqlite3 "$TMP_BACKUP_PATH" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('routines','player_preferences');")"
CORE_TABLES="$(printf '%s' "$RAW_CORE" | tr -d '[:space:]')"
if [ "$CORE_TABLES" != "2" ]; then
  echo "Backup missing core tables (found $CORE_TABLES/2)" >&2
  exit 1
fi

RAW_TABLE_COUNT="$(sqlite3 "$TMP_BACKUP_PATH" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';")"
TABLE_COUNT="$(printf '%s' "$RAW_TABLE_COUNT" | tr -d '[:space:]')"

RAW_BACKUP_SHA="$(sha256sum -- "$TMP_BACKUP_PATH")"
BACKUP_SHA="$(printf '%s\n' "$RAW_BACKUP_SHA" | awk '{print $1}')"
BACKUP_SIZE="$(wc -c < "$TMP_BACKUP_PATH" | tr -d '[:space:]')"
CREATED_AT="$(date -u +%s)000"

mv -- "$TMP_BACKUP_PATH" "$BACKUP_PATH"

# Exact manifest schema matching server/src/backup-runner.mjs
cat > "$TMP_MANIFEST_PATH" <<EOF
{
  "schemaVersion": 1,
  "backupId": ${JSON.stringify(backupId)},
  "fileName": ${JSON.stringify(fileName)},
  "createdAt": $CREATED_AT,
  "sizeBytes": $BACKUP_SIZE,
  "sha256": "$BACKUP_SHA",
  "verified": true,
  "tableCount": $TABLE_COUNT,
  "ledgerBundled": false
}
EOF
mv -- "$TMP_MANIFEST_PATH" "$MANIFEST_PATH"

RAW_LEDGER_AFTER="$(sha256sum -- "$LEDGER_PATH")"
LEDGER_SHA_AFTER="$(printf '%s\n' "$RAW_LEDGER_AFTER" | awk '{print $1}')"
if [ "$LEDGER_SHA_BEFORE" != "$LEDGER_SHA_AFTER" ]; then
  echo "Revocation ledger unexpectedly changed during backup" >&2
  exit 1
fi

printf '{"ok":true,"fileName":"%s","sha256":"%s","sizeBytes":%s,"tableCount":%s,"verified":true,"ledgerPreserved":true}\n' \
  ${shellQuote(fileName)} "$BACKUP_SHA" "$BACKUP_SIZE" "$TABLE_COUNT"
`
  const out = runSshScript(config, script).trim()
  const parsed = JSON.parse(out)
  if (!parsed?.ok || !parsed?.verified || !parsed?.ledgerPreserved) {
    throw new Error(`在线热备验证未通过：${out}`)
  }
  return parsed
}

export function runRemoteMigration(config, { targetShortSha, appUid, appGid }) {
  const composeFile = `${config.remoteRoot}/app/${targetShortSha}/deploy/docker-compose.yml`
  const imageTag = `tt-tactics-server:${targetShortSha}`
  const script = `set -eu
TT_SERVER_IMAGE=${shellQuote(imageTag)} \
APP_UID=${shellQuote(String(appUid))} \
APP_GID=${shellQuote(String(appGid))} \
APP_VERSION=${shellQuote(targetShortSha)} \
GIT_SHA=${shellQuote(targetShortSha)} \
docker compose -p ${shellQuote(config.composeProject)} -f ${shellQuote(composeFile)} \
  run --rm --no-deps tt-tactics-api node scripts/migrate.mjs
`
  const out = runSshScript(config, script).trim()
  const lines = out.split(/\r?\n/).filter(Boolean)
  const lastLine = lines[lines.length - 1] || ""
  const parsed = JSON.parse(lastLine)
  if (!parsed?.ok || parsed?.integrity !== "ok") {
    throw new Error(`数据库迁移校验未通过：${lastLine}`)
  }
  return parsed
}

export function switchBackendContainer(config, { targetShortSha, appUid, appGid }) {
  const composeFile = `${config.remoteRoot}/app/${targetShortSha}/deploy/docker-compose.yml`
  const imageTag = `tt-tactics-server:${targetShortSha}`
  const container = config.containerName
  const timeoutSec = config.healthTimeoutSec

  const script = `set -eu
TT_SERVER_IMAGE=${shellQuote(imageTag)} \
APP_UID=${shellQuote(String(appUid))} \
APP_GID=${shellQuote(String(appGid))} \
APP_VERSION=${shellQuote(targetShortSha)} \
GIT_SHA=${shellQuote(targetShortSha)} \
docker compose -p ${shellQuote(config.composeProject)} -f ${shellQuote(composeFile)} \
  up -d --no-build

deadline=$(( $(date +%s) + ${timeoutSec} ))
while :; do
  status="$(docker inspect --format '{{.State.Status}}' ${shellQuote(container)} 2>/dev/null || true)"
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' ${shellQuote(container)} 2>/dev/null || true)"
  if [ "$status" = "running" ] && [ "$health" = "healthy" ]; then
    echo "HEALTHY"
    exit 0
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Container failed to become healthy within ${timeoutSec}s (status=$status, health=$health)" >&2
    exit 1
  fi
  sleep 1
done
`
  runSshScript(config, script)
  return { imageTag }
}

export function prepareWebOnRemote(config, { remoteTarPath, remoteTmpDir }) {
  const remoteStageDir = `${remoteTmpDir}/web-stage`
  const script = `set -eu
umask 0077
STAGE_DIR=${shellQuote(remoteStageDir)}
TAR_PATH=${shellQuote(remoteTarPath)}
rm -rf -- "$STAGE_DIR"
mkdir -p -- "$STAGE_DIR"
tar -xzf "$TAR_PATH" -C "$STAGE_DIR"
rm -f -- "$TAR_PATH"

for req in index.html sw.js build-meta.json; do
  if [ ! -f "$STAGE_DIR/$req" ] || [ -L "$STAGE_DIR/$req" ]; then
    rm -rf -- "$STAGE_DIR"
    echo "Uploaded web dist missing required file: $req" >&2
    exit 1
  fi
done
if [ ! -d "$STAGE_DIR/web-assets" ] || [ -L "$STAGE_DIR/web-assets" ]; then
  rm -rf -- "$STAGE_DIR"
  echo "Uploaded web dist missing web-assets directory" >&2
  exit 1
fi
echo "WEB_STAGED"
`
  runSshScript(config, script)
  return { remoteStageDir }
}

export function switchWebRelease(
  config,
  { remoteStageDir, targetShortSha, expectedBuildHash, switchScriptPath },
) {
  const webLink = `${config.remoteRoot}/web`
  const releasesDir = `${config.remoteRoot}/releases/web`
  const fallbackId = `${targetShortSha}-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`

  const script = `set -eu
WEB_LINK=${shellQuote(webLink)}
RELEASES_DIR=${shellQuote(releasesDir)}
SWITCH_SCRIPT=${shellQuote(switchScriptPath)}
STAGE_DIR=${shellQuote(remoteStageDir)}
TARGET_ID=${shellQuote(targetShortSha)}
FALLBACK_ID=${shellQuote(fallbackId)}
EXPECTED_HASH=${shellQuote(expectedBuildHash || "")}

cleanup() {
  rm -rf -- "$STAGE_DIR"
}
trap cleanup EXIT

if [ ! -f "$SWITCH_SCRIPT" ]; then
  echo "switch-web-release.sh not found at $SWITCH_SCRIPT" >&2
  exit 1
fi

EXISTING_DIR="$RELEASES_DIR/$TARGET_ID"
if [ -e "$EXISTING_DIR" ] || [ -L "$EXISTING_DIR" ]; then
  # Re-deploying a version whose directory already exists (e.g. after rollback):
  # If it is managed by switch-web-release.sh AND matches expected buildHash + gitSha, switch atomically via rollback!
  IS_MANAGED="0"
  if [ -d "$EXISTING_DIR" ] && [ ! -L "$EXISTING_DIR" ] \
    && [ -f "$EXISTING_DIR/.tt-web-release" ] \
    && grep -qx "managed_by=tt-tactics-switch-web-release" "$EXISTING_DIR/.tt-web-release" 2>/dev/null \
    && grep -qx "release=$TARGET_ID" "$EXISTING_DIR/.tt-web-release" 2>/dev/null \
    && [ -f "$EXISTING_DIR/build-meta.json" ]; then
    IS_MANAGED="1"
  fi

  MATCHES_BUILD="0"
  if [ "$IS_MANAGED" = "1" ] && grep -Fq ${shellQuote(`"gitSha": "${targetShortSha}`)} "$EXISTING_DIR/build-meta.json" 2>/dev/null; then
    if [ -z "$EXPECTED_HASH" ] || grep -Fq ${shellQuote(`"buildHash": "${expectedBuildHash || ""}"`)} "$EXISTING_DIR/build-meta.json" 2>/dev/null; then
      MATCHES_BUILD="1"
    fi
  fi

  if [ "$MATCHES_BUILD" = "1" ]; then
    sudo -n env TT_WEB_LINK="$WEB_LINK" TT_WEB_RELEASES_DIR="$RELEASES_DIR" \
      sh "$SWITCH_SCRIPT" rollback "$TARGET_ID"
  else
    sudo -n env TT_WEB_LINK="$WEB_LINK" TT_WEB_RELEASES_DIR="$RELEASES_DIR" \
      sh "$SWITCH_SCRIPT" deploy "$STAGE_DIR" "$FALLBACK_ID"
  fi
else
  sudo -n env TT_WEB_LINK="$WEB_LINK" TT_WEB_RELEASES_DIR="$RELEASES_DIR" \
    sh "$SWITCH_SCRIPT" deploy "$STAGE_DIR" "$TARGET_ID"
fi
`
  const out = runSshScript(config, script).trim()
  const lines = out.split(/\r?\n/).filter(Boolean)
  const lastLine = lines[lines.length - 1]
  if (!lastLine) {
    throw new Error("switch-web-release.sh 未返回有效 JSON 输出")
  }
  return JSON.parse(lastLine)
}

export function rollbackWebRelease(config, { targetReleaseId, switchScriptPath }) {
  const webLink = `${config.remoteRoot}/web`
  const releasesDir = `${config.remoteRoot}/releases/web`
  const script = `set -eu
sudo -n env TT_WEB_LINK=${shellQuote(webLink)} TT_WEB_RELEASES_DIR=${shellQuote(releasesDir)} \
  sh ${shellQuote(switchScriptPath)} rollback ${shellQuote(targetReleaseId)}
`
  const out = runSshScript(config, script).trim()
  const lines = out.split(/\r?\n/).filter(Boolean)
  const lastLine = lines[lines.length - 1]
  if (!lastLine) {
    throw new Error("switch-web-release.sh rollback 未返回有效 JSON 输出")
  }
  return JSON.parse(lastLine)
}

function getContentType(res) {
  const headers = res?.headers
  if (!headers) return ""
  if (typeof headers.get === "function") return String(headers.get("content-type") || "").toLowerCase()
  return String(headers["content-type"] || headers["Content-Type"] || "").toLowerCase()
}

function looksLikeHtmlDocument(text) {
  const trimmed = String(text || "").trimStart().toLowerCase()
  return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")
}

export async function verifyPostDeploy(
  config,
  { expectedWebShortSha, expectedBackendShortSha, port = 3001, fetchImpl = globalThis.fetch },
) {
  const checks = []

  // 1. Remote loopback health & container image/health check
  const remoteCheckScript = `set -eu
HEALTH_JSON="$(curl -fsS --max-time 5 "http://127.0.0.1:${port}/api/health")"
IMG="$(docker inspect --format '{{.Config.Image}}' ${shellQuote(config.containerName)})"
STATUS="$(docker inspect --format '{{.State.Status}}' ${shellQuote(config.containerName)})"
HEALTH="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' ${shellQuote(config.containerName)})"
printf 'HEALTH_JSON=%s\nIMG=%s\nSTATUS=%s\nHEALTH=%s\n' "$HEALTH_JSON" "$IMG" "$STATUS" "$HEALTH"
`
  const remoteRaw = runSshScript(config, remoteCheckScript)
  const rkv = {}
  for (const line of remoteRaw.split(/\r?\n/)) {
    const idx = line.indexOf("=")
    if (idx > 0) rkv[line.slice(0, idx)] = line.slice(idx + 1)
  }
  const loopbackParsed = JSON.parse(rkv.HEALTH_JSON || "{}")
  if (loopbackParsed?.status !== "ok") {
    throw new Error(`远端回环健康检查失败：${rkv.HEALTH_JSON}`)
  }
  checks.push({ name: "loopback_health", ok: true })

  if (rkv.STATUS !== "running" || rkv.HEALTH !== "healthy") {
    throw new Error(`容器状态异常：status=${rkv.STATUS}, health=${rkv.HEALTH}`)
  }
  const actualBackendSha = extractShortShaFromTag(rkv.IMG)
  if (expectedBackendShortSha && actualBackendSha !== expectedBackendShortSha) {
    throw new Error(`后端容器版本不匹配：期望 ${expectedBackendShortSha}，实际 ${rkv.IMG}`)
  }
  checks.push({ name: "container_version_and_health", ok: true, image: rkv.IMG })

  // 2. Public HTTPS /api/health
  const apiHealthRes = await fetchImpl(`${config.origin}/api/health`, { signal: AbortSignal.timeout(15000) })
  if (!apiHealthRes.ok) {
    throw new Error(`公网 ${config.origin}/api/health 返回 HTTP ${apiHealthRes.status}`)
  }
  const apiCt = getContentType(apiHealthRes)
  if (apiCt && apiCt.includes("text/html")) {
    throw new Error(`公网 /api/health 返回了 HTML（疑似 SPA fallback），Content-Type=${apiCt}`)
  }
  const apiHealthJson = await apiHealthRes.json().catch(() => null)
  if (apiHealthJson?.status !== "ok") {
    throw new Error(`公网 /api/health 响应内容异常：${JSON.stringify(apiHealthJson)}`)
  }
  checks.push({ name: "https_api_health", ok: true })

  // 3. Public HTTPS /build-meta.json version check (reject HTML SPA fallback!)
  const metaRes = await fetchImpl(`${config.origin}/build-meta.json`, { signal: AbortSignal.timeout(15000) })
  if (!metaRes.ok) {
    throw new Error(`公网 ${config.origin}/build-meta.json 返回 HTTP ${metaRes.status}`)
  }
  const metaCt = getContentType(metaRes)
  if (metaCt && metaCt.includes("text/html")) {
    throw new Error(`公网 /build-meta.json 返回了 HTML（疑似 SPA fallback），Content-Type=${metaCt}`)
  }
  const metaJson = await metaRes.json().catch(() => null)
  const actualWebSha = String(metaJson?.gitSha || "").slice(0, 7).toLowerCase()
  if (expectedWebShortSha && actualWebSha !== expectedWebShortSha) {
    throw new Error(`公网前端版本不匹配：期望 ${expectedWebShortSha}，实际 ${metaJson?.gitSha || "unknown"}`)
  }
  checks.push({ name: "https_build_meta", ok: true, gitSha: metaJson?.gitSha, version: metaJson?.version })

  // 4. Public HTTPS / HTML and static web-assets resource check (reject HTML SPA fallback!)
  const indexRes = await fetchImpl(`${config.origin}/`, { signal: AbortSignal.timeout(15000) })
  if (!indexRes.ok) {
    throw new Error(`公网首页 ${config.origin}/ 返回 HTTP ${indexRes.status}`)
  }
  const html = await indexRes.text()
  const assetMatch = html.match(/(?:\.?\/)?(web-assets\/[A-Za-z0-9._-]+\.(?:js|css))/i)
  if (!assetMatch) {
    throw new Error("公网首页 HTML 未包含预期的 web-assets 静态资源引用。")
  }
  const assetUrl = `${config.origin}/${assetMatch[1]}`
  const assetRes = await fetchImpl(assetUrl, { signal: AbortSignal.timeout(15000) })
  if (!assetRes.ok) {
    throw new Error(`公网静态资源 ${assetUrl} 返回 HTTP ${assetRes.status}`)
  }
  const assetCt = getContentType(assetRes)
  const assetBody = await assetRes.text()
  if ((assetCt && assetCt.includes("text/html")) || looksLikeHtmlDocument(assetBody) || !assetBody.trim()) {
    throw new Error(`公网静态资源 ${assetMatch[1]} 返回异常内容（疑似 SPA fallback 或空响应，Content-Type=${assetCt || "unknown"}）`)
  }
  checks.push({ name: "https_index_and_asset", ok: true, asset: assetMatch[1] })

  // 5. Public HTTPS /sw.js (reject HTML SPA fallback!)
  const swRes = await fetchImpl(`${config.origin}/sw.js`, { signal: AbortSignal.timeout(15000) })
  if (!swRes.ok) {
    throw new Error(`公网 ${config.origin}/sw.js 返回 HTTP ${swRes.status}`)
  }
  const swCt = getContentType(swRes)
  const swBody = await swRes.text()
  if ((swCt && swCt.includes("text/html")) || looksLikeHtmlDocument(swBody) || !swBody.trim()) {
    throw new Error(`公网 /sw.js 返回异常内容（疑似 SPA fallback 或空响应，Content-Type=${swCt || "unknown"}）`)
  }
  checks.push({ name: "https_sw", ok: true })

  return { ok: true, checks }
}

export function appendRemoteHistory(config, record) {
  const historyPath = `${config.remoteRoot}/logs/deploy-history.jsonl`
  const line = JSON.stringify(sanitizeHistoryRecord(record))
  const script = `set -eu
mkdir -p -- ${shellQuote(`${config.remoteRoot}/logs`)}
printf '%s\n' ${shellQuote(line)} >> ${shellQuote(historyPath)}
`
  try {
    runSshScript(config, script)
    return true
  } catch {
    return false
  }
}

export function readRemoteHistory(config) {
  const historyPath = `${config.remoteRoot}/logs/deploy-history.jsonl`
  const script = `set -eu
if [ -f ${shellQuote(historyPath)} ]; then
  cat -- ${shellQuote(historyPath)}
fi
`
  const raw = runSshScript(config, script)
  return parseJsonlHistory(raw)
}

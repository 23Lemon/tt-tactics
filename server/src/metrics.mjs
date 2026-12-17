import fs from "node:fs"
import path from "node:path"

const BACKUP_FILE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db", ".bak", ".gz", ".zst", ".enc"])
const VALID_BACKUP_STATUSES = new Set(["ok", "failed", "unknown"])
const VALID_OFFSITE_STATUSES = new Set(["disabled", "ok", "failed", "skipped"])
export const DEFAULT_BACKUP_STATUS_FILENAME = "backup-status.json"

function percentile(sortedValues, p) {
  if (!sortedValues.length) return null
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(sortedValues.length * p) - 1))
  return Number(sortedValues[idx].toFixed(2))
}

export function createMetricsCollector({
  now = () => Date.now(),
  maxSamples = 2000,
  windowMs = 60 * 60 * 1000,
} = {}) {
  const startedAt = now()
  const samples = []
  let totalRequestsSinceStart = 0

  function prune(currentTime) {
    const cutoff = currentTime - windowMs
    while (samples.length > 0 && samples[0].ts < cutoff) {
      samples.shift()
    }
    if (samples.length > maxSamples) {
      samples.splice(0, samples.length - maxSamples)
    }
  }

  return {
    record({ status, durationMs, pathname = "" } = {}) {
      const currentTime = now()
      const numericStatus = Number.isInteger(status) ? status : 500
      const numericDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
      totalRequestsSinceStart += 1
      samples.push({
        ts: currentTime,
        status: numericStatus,
        durationMs: numericDuration,
        pathname: String(pathname || ""),
      })
      prune(currentTime)
    },

    getPerformanceSummary() {
      const currentTime = now()
      prune(currentTime)
      const count = samples.length
      let error4xxCount = 0
      let error5xxCount = 0
      let durationSum = 0
      const durations = []

      for (const sample of samples) {
        if (sample.status >= 500) error5xxCount += 1
        else if (sample.status >= 400) error4xxCount += 1
        durationSum += sample.durationMs
        durations.push(sample.durationMs)
      }

      durations.sort((a, b) => a - b)

      return {
        scope: "in_memory_process",
        uptimeSeconds: Math.max(0, Math.floor((currentTime - startedAt) / 1000)),
        windowMinutes: Math.max(1, Math.round(windowMs / 60_000)),
        totalRequestsSinceStart,
        windowRequestCount: count,
        error4xxCount,
        error5xxCount,
        serverErrorRate: count > 0 ? Number((error5xxCount / count).toFixed(4)) : null,
        clientErrorRate: count > 0 ? Number((error4xxCount / count).toFixed(4)) : null,
        avgLatencyMs: count > 0 ? Number((durationSum / count).toFixed(2)) : null,
        p50LatencyMs: percentile(durations, 0.5),
        p95LatencyMs: percentile(durations, 0.95),
        maxLatencyMs: count > 0 ? Number(durations[count - 1].toFixed(2)) : null,
        sampledAt: currentTime,
      }
    },
  }
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw)
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return null
}

function sanitizeBasename(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null
  const base = path.basename(raw.trim())
  if (!base || base === "." || base === "..") return null
  return base.slice(0, 128)
}

export function sanitizeBackupMessage(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null
  // Never expose absolute POSIX/Windows host paths in admin API responses.
  const stripped = raw
    .trim()
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|srv|var|tmp|etc|opt|private|mnt|root)\/)[^\s"'`,;)\]}]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
  return stripped ? stripped.slice(0, 160) : null
}

function scanNewestBackupFile(resolvedDir) {
  if (!resolvedDir || !fs.existsSync(resolvedDir)) return null
  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true })
  let newest = null
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (name.endsWith("-wal") || name.endsWith("-shm") || name.endsWith(".tmp")) continue
    const ext = path.extname(name).toLowerCase()
    if (!BACKUP_FILE_EXTENSIONS.has(ext)) continue
    const fullPath = path.join(resolvedDir, name)
    const stat = fs.statSync(fullPath)
    if (!newest || stat.mtimeMs > newest.mtimeMs) {
      newest = { name: sanitizeBasename(name), mtimeMs: stat.mtimeMs, size: stat.size }
    }
  }
  return newest
}

function parseStatusFile(resolvedPath, { source, resolvedBackupDir = null, currentTime }) {
  try {
    const rawText = fs.readFileSync(resolvedPath, "utf8")
    const parsed = JSON.parse(rawText)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid backup status JSON object.")
    }
    const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "unknown"
    const status = VALID_BACKUP_STATUSES.has(rawStatus) ? rawStatus : "unknown"

    const completedAt = parseTimestampMs(parsed.completedAt ?? parsed.lastBackupAt)
    const lastAttemptAt = parseTimestampMs(
      parsed.lastAttemptAt ?? parsed.attemptedAt ?? parsed.failedAt ?? completedAt,
    )
    let lastSuccessAt =
      status === "ok"
        ? completedAt ?? parseTimestampMs(parsed.lastSuccessAt)
        : parseTimestampMs(parsed.lastSuccessAt)

    const rawFileSizeBytes =
      Number.isSafeInteger(parsed.sizeBytes) && parsed.sizeBytes >= 0
        ? parsed.sizeBytes
        : Number.isSafeInteger(parsed.fileSizeBytes) && parsed.fileSizeBytes >= 0
          ? parsed.fileSizeBytes
          : null
    let lastSuccessSizeBytes =
      status === "ok"
        ? rawFileSizeBytes
        : Number.isSafeInteger(parsed.lastSuccessSizeBytes) && parsed.lastSuccessSizeBytes >= 0
          ? parsed.lastSuccessSizeBytes
          : null

    const parsedFileName = sanitizeBasename(parsed.fileName)
    let lastSuccessFileName =
      status === "ok"
        ? parsedFileName ?? sanitizeBasename(parsed.lastSuccessFileName)
        : sanitizeBasename(parsed.lastSuccessFileName)

    // If latest attempt failed and older successful backup files still exist in backupDir,
    // surface the historical file only under lastSuccess* while strictly preserving status="failed".
    if (status === "failed" && (!lastSuccessFileName || lastSuccessAt === null) && resolvedBackupDir) {
      try {
        const newestHistorical = scanNewestBackupFile(resolvedBackupDir)
        if (newestHistorical) {
          if (!lastSuccessFileName) lastSuccessFileName = newestHistorical.name
          if (lastSuccessAt === null) lastSuccessAt = Math.trunc(newestHistorical.mtimeMs)
          if (lastSuccessSizeBytes === null) lastSuccessSizeBytes = newestHistorical.size
        }
      } catch {
        // Ignore directory scan errors; failure status remains authoritative.
      }
    }

    const lastBackupAt = status === "ok" ? lastSuccessAt : lastSuccessAt ?? completedAt
    const ageSeconds =
      lastBackupAt !== null ? Math.max(0, Math.floor((currentTime - lastBackupAt) / 1000)) : null
    const fileSizeBytes = status === "ok" ? rawFileSizeBytes : lastSuccessSizeBytes
    const fileName = status === "ok" ? parsedFileName : null
    const verified =
      status === "ok"
        ? typeof parsed.verified === "boolean"
          ? parsed.verified
          : null
        : status === "failed"
          ? false
          : null
    const errorSummary = sanitizeBackupMessage(parsed.errorSummary)
    const retainedCount =
      Number.isSafeInteger(parsed.retainedCount) && parsed.retainedCount >= 0
        ? parsed.retainedCount
        : null
    const rawOffsiteStatus =
      typeof parsed.offsiteStatus === "string" ? parsed.offsiteStatus.trim().toLowerCase() : null
    const offsiteStatus =
      rawOffsiteStatus && VALID_OFFSITE_STATUSES.has(rawOffsiteStatus) ? rawOffsiteStatus : null

    return {
      status,
      configured: true,
      source,
      lastBackupAt,
      lastAttemptAt,
      lastSuccessAt,
      lastSuccessFileName,
      ageSeconds,
      fileSizeBytes,
      fileName,
      verified,
      errorSummary: status === "failed" ? errorSummary : null,
      retainedCount,
      offsiteStatus,
      message:
        status === "ok"
          ? verified === true
            ? "最近一次热备成功且已通过校验。"
            : "最近一次热备已记录（未附带恢复演练校验标记）。"
          : status === "failed"
            ? errorSummary
              ? `最近一次热备失败：${errorSummary}`
              : "最近一次热备执行失败，请及时排查。"
            : "备份状态记录未提供明确成功/失败状态。",
    }
  } catch {
    return {
      status: "error",
      configured: true,
      source,
      lastBackupAt: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastSuccessFileName: null,
      ageSeconds: null,
      fileSizeBytes: null,
      fileName: null,
      verified: false,
      errorSummary: "备份状态文件读取失败或格式无效。",
      retainedCount: null,
      offsiteStatus: null,
      message: "备份状态文件读取失败或格式无效。",
    }
  }
}

export function readBackupStatus({
  backupStatusPath = null,
  backupDir = null,
  now = () => Date.now(),
} = {}) {
  const currentTime = now()
  const resolvedBackupDir =
    typeof backupDir === "string" && backupDir.trim() ? path.resolve(backupDir.trim()) : null

  if (typeof backupStatusPath === "string" && backupStatusPath.trim()) {
    const resolved = path.resolve(backupStatusPath.trim())
    if (!fs.existsSync(resolved)) {
      return {
        status: "unknown",
        configured: true,
        source: "status_file",
        lastBackupAt: null,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastSuccessFileName: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        errorSummary: null,
        retainedCount: null,
        offsiteStatus: null,
        message: "已配置备份状态文件，但当前尚未检测到备份记录。",
      }
    }
    return parseStatusFile(resolved, {
      source: "status_file",
      resolvedBackupDir,
      currentTime,
    })
  }

  if (resolvedBackupDir) {
    if (!fs.existsSync(resolvedBackupDir)) {
      return {
        status: "unknown",
        configured: true,
        source: "backup_dir",
        lastBackupAt: null,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastSuccessFileName: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        errorSummary: null,
        retainedCount: null,
        offsiteStatus: null,
        message: "已配置备份目录，但目录尚不存在或尚未生成备份。",
      }
    }

    // Authoritative status file inside backupDir ALWAYS takes precedence over older backup files
    // so a failed backup attempt is never masked as "ok" by a stale successful .sqlite file.
    const dirStatusPath = path.join(resolvedBackupDir, DEFAULT_BACKUP_STATUS_FILENAME)
    if (fs.existsSync(dirStatusPath)) {
      return parseStatusFile(dirStatusPath, {
        source: "backup_dir_status",
        resolvedBackupDir,
        currentTime,
      })
    }

    try {
      const newest = scanNewestBackupFile(resolvedBackupDir)
      if (!newest) {
        return {
          status: "unknown",
          configured: true,
          source: "backup_dir",
          lastBackupAt: null,
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastSuccessFileName: null,
          ageSeconds: null,
          fileSizeBytes: null,
          fileName: null,
          verified: null,
          errorSummary: null,
          retainedCount: null,
          offsiteStatus: null,
          message: "备份目录中尚未发现备份文件。",
        }
      }
      const lastBackupAt = Math.trunc(newest.mtimeMs)
      return {
        status: "ok",
        configured: true,
        source: "backup_dir",
        lastBackupAt,
        lastAttemptAt: lastBackupAt,
        lastSuccessAt: lastBackupAt,
        lastSuccessFileName: newest.name,
        ageSeconds: Math.max(0, Math.floor((currentTime - lastBackupAt) / 1000)),
        fileSizeBytes: newest.size,
        fileName: newest.name,
        verified: null,
        errorSummary: null,
        retainedCount: null,
        offsiteStatus: null,
        message: "已检测到最近备份文件（未附带状态文件，建议通过热备脚本写入状态与校验结果）。",
      }
    } catch {
      return {
        status: "error",
        configured: true,
        source: "backup_dir",
        lastBackupAt: null,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastSuccessFileName: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: false,
        errorSummary: "备份目录读取失败，无法确认备份状态。",
        retainedCount: null,
        offsiteStatus: null,
        message: "备份目录读取失败，无法确认备份状态。",
      }
    }
  }

  return {
    status: "unknown",
    configured: false,
    source: "unconfigured",
    lastBackupAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastSuccessFileName: null,
    ageSeconds: null,
    fileSizeBytes: null,
    fileName: null,
    verified: null,
    errorSummary: null,
    retainedCount: null,
    offsiteStatus: null,
    message: "当前未配置热备状态文件或备份目录（真实状态未知）。",
  }
}

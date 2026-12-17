import fs from "node:fs"
import path from "node:path"

const BACKUP_FILE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db", ".bak", ".gz", ".zst", ".enc"])
const VALID_BACKUP_STATUSES = new Set(["ok", "failed", "unknown"])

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

export function readBackupStatus({
  backupStatusPath = null,
  backupDir = null,
  now = () => Date.now(),
} = {}) {
  const currentTime = now()

  if (typeof backupStatusPath === "string" && backupStatusPath.trim()) {
    const resolved = path.resolve(backupStatusPath.trim())
    if (!fs.existsSync(resolved)) {
      return {
        status: "unknown",
        configured: true,
        source: "status_file",
        lastBackupAt: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        message: "已配置备份状态文件，但当前尚未检测到备份记录。",
      }
    }
    try {
      const rawText = fs.readFileSync(resolved, "utf8")
      const parsed = JSON.parse(rawText)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid backup status JSON object.")
      }
      const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "unknown"
      const status = VALID_BACKUP_STATUSES.has(rawStatus) ? rawStatus : "unknown"
      const lastBackupAt = parseTimestampMs(parsed.completedAt ?? parsed.lastBackupAt)
      const ageSeconds =
        lastBackupAt !== null ? Math.max(0, Math.floor((currentTime - lastBackupAt) / 1000)) : null
      const fileSizeBytes =
        Number.isSafeInteger(parsed.sizeBytes) && parsed.sizeBytes >= 0
          ? parsed.sizeBytes
          : Number.isSafeInteger(parsed.fileSizeBytes) && parsed.fileSizeBytes >= 0
            ? parsed.fileSizeBytes
            : null
      const verified = typeof parsed.verified === "boolean" ? parsed.verified : null
      const fileName = sanitizeBasename(parsed.fileName)
      const errorSummary =
        typeof parsed.errorSummary === "string" && parsed.errorSummary.trim()
          ? parsed.errorSummary.trim().slice(0, 160)
          : null

      return {
        status,
        configured: true,
        source: "status_file",
        lastBackupAt,
        ageSeconds,
        fileSizeBytes,
        fileName,
        verified,
        message:
          status === "ok"
            ? verified === true
              ? "最近一次热备成功且已通过校验。"
              : "最近一次热备已记录（未附带恢复演练校验标记）。"
            : status === "failed"
              ? errorSummary || "最近一次热备执行失败，请及时排查。"
              : "备份状态记录未提供明确成功/失败状态。",
      }
    } catch {
      return {
        status: "error",
        configured: true,
        source: "status_file",
        lastBackupAt: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        message: "备份状态文件读取失败或格式无效。",
      }
    }
  }

  if (typeof backupDir === "string" && backupDir.trim()) {
    const resolvedDir = path.resolve(backupDir.trim())
    if (!fs.existsSync(resolvedDir)) {
      return {
        status: "unknown",
        configured: true,
        source: "backup_dir",
        lastBackupAt: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        message: "已配置备份目录，但目录尚不存在或尚未生成备份。",
      }
    }
    try {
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
      if (!newest) {
        return {
          status: "unknown",
          configured: true,
          source: "backup_dir",
          lastBackupAt: null,
          ageSeconds: null,
          fileSizeBytes: null,
          fileName: null,
          verified: null,
          message: "备份目录中尚未发现备份文件。",
        }
      }
      const lastBackupAt = Math.trunc(newest.mtimeMs)
      return {
        status: "ok",
        configured: true,
        source: "backup_dir",
        lastBackupAt,
        ageSeconds: Math.max(0, Math.floor((currentTime - lastBackupAt) / 1000)),
        fileSizeBytes: newest.size,
        fileName: newest.name,
        verified: null,
        message: "已检测到最近备份文件（未附带校验清单，完整性待第 8 批恢复演练校验）。",
      }
    } catch {
      return {
        status: "error",
        configured: true,
        source: "backup_dir",
        lastBackupAt: null,
        ageSeconds: null,
        fileSizeBytes: null,
        fileName: null,
        verified: null,
        message: "备份目录读取失败，无法确认备份状态。",
      }
    }
  }

  return {
    status: "unknown",
    configured: false,
    source: "unconfigured",
    lastBackupAt: null,
    ageSeconds: null,
    fileSizeBytes: null,
    fileName: null,
    verified: null,
    message: "当前未配置热备状态文件或备份目录（真实状态未知，待第 8 批接入热备脚本）。",
  }
}

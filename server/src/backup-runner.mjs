import Database from "better-sqlite3"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createDisabledOffsiteAdapter, OFFSITE_RETENTION_DAYS_DEFAULT, sha256File } from "./backup-offsite.mjs"
import { tightenProcessUmask } from "./config.mjs"
import { DEFAULT_BACKUP_STATUS_FILENAME, sanitizeBackupMessage } from "./metrics.mjs"

export const DEFAULT_LOCAL_RETENTION_DAYS = 7
export const BACKUP_FILENAME_PREFIX = "tt-tactics-backup-"
const DAY_MS = 24 * 60 * 60 * 1000
const REQUIRED_CORE_TABLES = ["routines", "player_preferences"]

function formatUtcStamp(ms) {
  const iso = new Date(ms).toISOString()
  return iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
}

function safeRmSync(targetPath) {
  if (!targetPath) return false
  try {
    fs.rmSync(targetPath, { force: true })
    return true
  } catch {
    return false
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o640 })
    fs.renameSync(tmpPath, filePath)
  } catch (error) {
    safeRmSync(tmpPath)
    throw error
  }
}

function safeWriteJsonAtomic(filePath, data) {
  try {
    writeJsonAtomic(filePath, data)
    return { ok: true, errorSummary: null }
  } catch (error) {
    return {
      ok: false,
      errorSummary: sanitizeBackupMessage(error?.message) || "备份状态文件写入失败",
    }
  }
}

function listLocalBackupFiles(backupDir) {
  if (!fs.existsSync(backupDir)) return []
  const entries = fs.readdirSync(backupDir, { withFileTypes: true })
  const backups = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const name = entry.name
    if (!name.startsWith(BACKUP_FILENAME_PREFIX) || !name.endsWith(".sqlite")) continue
    const fullPath = path.join(backupDir, name)
    let stat
    try {
      stat = fs.statSync(fullPath)
    } catch {
      continue
    }
    const manifestPath = `${fullPath}.manifest.json`
    let createdAt = Math.trunc(stat.mtimeMs)
    let sha256 = null
    try {
      if (fs.existsSync(manifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        if (Number.isFinite(parsed?.createdAt)) createdAt = Math.trunc(parsed.createdAt)
        if (typeof parsed?.sha256 === "string") sha256 = parsed.sha256
      }
    } catch {
      // Fallback to stat mtimeMs.
    }
    backups.push({
      fileName: name,
      filePath: fullPath,
      manifestPath,
      createdAt,
      sizeBytes: stat.size,
      sha256,
    })
  }
  backups.sort((a, b) => b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName))
  return backups
}

function safeListLocalBackupFiles(backupDir) {
  try {
    return { ok: true, items: listLocalBackupFiles(backupDir), errorSummary: null }
  } catch (error) {
    return {
      ok: false,
      items: [],
      errorSummary: sanitizeBackupMessage(error?.message) || "读取备份目录失败",
    }
  }
}

function safeReadPreviousSuccessMetadata(statusPath, backupDir) {
  let prev = {
    lastSuccessAt: null,
    lastSuccessFileName: null,
    lastSuccessSizeBytes: null,
  }
  if (statusPath) {
    try {
      if (fs.existsSync(statusPath)) {
        const parsed = JSON.parse(fs.readFileSync(statusPath, "utf8"))
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (parsed.status === "ok") {
            prev = {
              lastSuccessAt: Number.isFinite(parsed.completedAt)
                ? Math.trunc(parsed.completedAt)
                : Number.isFinite(parsed.lastSuccessAt)
                  ? Math.trunc(parsed.lastSuccessAt)
                  : null,
              lastSuccessFileName:
                typeof parsed.fileName === "string"
                  ? path.basename(parsed.fileName)
                  : typeof parsed.lastSuccessFileName === "string"
                    ? path.basename(parsed.lastSuccessFileName)
                    : null,
              lastSuccessSizeBytes: Number.isSafeInteger(parsed.sizeBytes) ? parsed.sizeBytes : null,
            }
          } else if (Number.isFinite(parsed.lastSuccessAt) || typeof parsed.lastSuccessFileName === "string") {
            prev = {
              lastSuccessAt: Number.isFinite(parsed.lastSuccessAt) ? Math.trunc(parsed.lastSuccessAt) : null,
              lastSuccessFileName:
                typeof parsed.lastSuccessFileName === "string" ? path.basename(parsed.lastSuccessFileName) : null,
              lastSuccessSizeBytes: Number.isSafeInteger(parsed.lastSuccessSizeBytes)
                ? parsed.lastSuccessSizeBytes
                : null,
            }
          }
        }
      }
    } catch {
      // Fall back to existing directory files below without throwing.
    }
  }
  if ((!prev.lastSuccessFileName || prev.lastSuccessAt === null) && backupDir) {
    const listed = safeListLocalBackupFiles(backupDir)
    if (listed.ok && listed.items.length > 0) {
      if (!prev.lastSuccessFileName) prev.lastSuccessFileName = listed.items[0].fileName
      if (prev.lastSuccessAt === null) prev.lastSuccessAt = listed.items[0].createdAt
      if (prev.lastSuccessSizeBytes === null) prev.lastSuccessSizeBytes = listed.items[0].sizeBytes
    }
  }
  return prev
}

async function safeEmitAlert(alertDispatcher, payload) {
  if (!alertDispatcher) return null
  try {
    return await alertDispatcher.emit(payload)
  } catch (error) {
    return {
      sent: false,
      suppressed: false,
      errorSummary: sanitizeBackupMessage(error?.message) || "告警发送失败",
    }
  }
}

async function safeResolveAlert(alertDispatcher, payload) {
  if (!alertDispatcher) return null
  try {
    return await alertDispatcher.resolve(payload)
  } catch {
    return null
  }
}

export function verifyBackupIntegrity(backupFilePath) {
  if (!fs.existsSync(backupFilePath)) {
    throw new Error("Backup file does not exist for integrity check.")
  }
  const db = new Database(backupFilePath, { readonly: true, fileMustExist: true })
  try {
    const integrity = String(db.pragma("integrity_check", { simple: true })).toLowerCase()
    if (integrity !== "ok") {
      throw new Error(`SQLite integrity_check failed: ${integrity}`)
    }
    const fkIssues = db.pragma("foreign_key_check")
    if (Array.isArray(fkIssues) && fkIssues.length > 0) {
      throw new Error(`SQLite foreign_key_check failed (${fkIssues.length} violation(s)).`)
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name)
    const tableSet = new Set(tables)
    for (const required of REQUIRED_CORE_TABLES) {
      if (!tableSet.has(required)) {
        throw new Error(`Backup missing required table: ${required}`)
      }
    }
    return {
      ok: true,
      tableCount: tables.length,
      tables,
    }
  } finally {
    db.close()
  }
}

export function pruneLocalBackups({
  backupDir,
  retentionDays = DEFAULT_LOCAL_RETENTION_DAYS,
  minKeep = 1,
  nowMs = Date.now(),
} = {}) {
  const backups = listLocalBackupFiles(backupDir)
  const cutoffMs = nowMs - retentionDays * DAY_MS
  const deletedFiles = []
  let keptCount = 0

  for (let i = 0; i < backups.length; i += 1) {
    const item = backups[i]
    const isExpired = item.createdAt < cutoffMs
    if (isExpired && i >= minKeep) {
      fs.rmSync(item.filePath, { force: true })
      fs.rmSync(item.manifestPath, { force: true })
      deletedFiles.push(item.fileName)
    } else {
      keptCount += 1
    }
  }

  return {
    deletedFiles,
    keptCount,
  }
}

/**
 * Executes an online consistent SQLite hot backup (via better-sqlite3 `.backup()`),
 * validates integrity, enforces 7-day local retention, invokes the optional encrypted
 * 30-day offsite adapter, updates the authoritative backup status JSON, and dispatches
 * deduplicated alerts on failure.
 *
 * Resilience & isolation guarantees:
 * - Never backs up or bundles the independent revocation ledger into the main DB backup.
 * - Default deployment places `statusPath` on an independent directory/volume separate from
 *   `backupDir` so backup-volume EACCES/EROFS/ENOSPC cannot block writing `status: "failed"`.
 * - Filesystem exceptions in mkdir, directory listing, cleanup, or even status-file writing
 *   NEVER suppress alert dispatch; if status-file writing itself fails (e.g. dual-volume
 *   outage or legacy co-located read-only dir), a dedicated `sqlite-backup-status-write`
 *   critical alert is also emitted.
 */
export async function runSqliteHotBackup({
  dbPath,
  backupDir,
  statusPath = null,
  busyTimeoutMs = 5000,
  retentionDays = DEFAULT_LOCAL_RETENTION_DAYS,
  minKeep = 1,
  offsiteAdapter = createDisabledOffsiteAdapter(),
  offsiteRetentionDays = OFFSITE_RETENTION_DAYS_DEFAULT,
  strictOffsite = false,
  alertDispatcher = null,
  simulateFailureReason = null,
  now = () => Date.now(),
} = {}) {
  if (typeof dbPath !== "string" || !dbPath.trim()) {
    throw new Error("dbPath is required.")
  }
  if (typeof backupDir !== "string" || !backupDir.trim()) {
    throw new Error("backupDir is required.")
  }

  tightenProcessUmask()
  const resolvedDbPath = path.resolve(dbPath.trim())
  const resolvedBackupDir = path.resolve(backupDir.trim())
  const resolvedStatusPath =
    typeof statusPath === "string" && statusPath.trim()
      ? path.resolve(statusPath.trim())
      : path.join(resolvedBackupDir, DEFAULT_BACKUP_STATUS_FILENAME)

  const currentTime = now()
  const previousSuccess = safeReadPreviousSuccessMetadata(resolvedStatusPath, resolvedBackupDir)

  const backupId = `${BACKUP_FILENAME_PREFIX}${formatUtcStamp(currentTime)}-${randomBytes(3).toString("hex")}`
  const fileName = `${backupId}.sqlite`
  const finalBackupPath = path.join(resolvedBackupDir, fileName)
  const tmpBackupPath = path.join(resolvedBackupDir, `.${fileName}.tmp-${process.pid}`)

  let sourceDb = null
  let offsiteStatus = offsiteAdapter?.enabled ? "skipped" : "disabled"
  let offsiteResult = null

  try {
    if (simulateFailureReason) {
      throw new Error(String(simulateFailureReason))
    }
    fs.mkdirSync(resolvedBackupDir, { recursive: true })
    if (!fs.existsSync(resolvedDbPath)) {
      throw new Error("主数据库文件不存在，无法执行在线热备。")
    }

    sourceDb = new Database(resolvedDbPath, { fileMustExist: true })
    sourceDb.pragma(`busy_timeout = ${busyTimeoutMs}`)
    await sourceDb.backup(tmpBackupPath)
    sourceDb.close()
    sourceDb = null

    const verification = verifyBackupIntegrity(tmpBackupPath)
    const sha256 = sha256File(tmpBackupPath)
    const sizeBytes = fs.statSync(tmpBackupPath).size

    fs.renameSync(tmpBackupPath, finalBackupPath)
    const timestampDate = new Date(currentTime)
    fs.utimesSync(finalBackupPath, timestampDate, timestampDate)

    const manifest = {
      schemaVersion: 1,
      backupId,
      fileName,
      createdAt: currentTime,
      sizeBytes,
      sha256,
      verified: true,
      tableCount: verification.tableCount,
      ledgerBundled: false,
    }
    writeJsonAtomic(`${finalBackupPath}.manifest.json`, manifest)

    const pruneResult = pruneLocalBackups({
      backupDir: resolvedBackupDir,
      retentionDays,
      minKeep,
      nowMs: currentTime,
    })

    if (offsiteAdapter?.enabled) {
      try {
        offsiteResult = await offsiteAdapter.upload({
          backupId,
          filePath: finalBackupPath,
          manifest,
          createdAt: currentTime,
          retentionDays: offsiteRetentionDays,
        })
        await offsiteAdapter.prune({
          retentionDays: offsiteRetentionDays,
          nowMs: currentTime,
          minKeep: 1,
        })
        offsiteStatus = "ok"
      } catch (offsiteError) {
        offsiteStatus = "failed"
        const offsiteReason = sanitizeBackupMessage(offsiteError?.message) || "异地加密备份上传失败"
        await safeEmitAlert(alertDispatcher, {
          category: "backup_failed",
          fingerprint: "sqlite-offsite-backup",
          severity: "warn",
          title: "异地加密备份失败",
          summary: offsiteReason,
          details: { fileName, offsiteStatus },
        })
        if (strictOffsite) {
          throw new Error(`异地加密备份失败：${offsiteReason}`)
        }
      }
    }

    const statusPayload = {
      version: 1,
      status: "ok",
      completedAt: currentTime,
      lastAttemptAt: currentTime,
      lastSuccessAt: currentTime,
      fileName,
      lastSuccessFileName: fileName,
      sizeBytes,
      lastSuccessSizeBytes: sizeBytes,
      sha256,
      verified: true,
      retentionDays,
      retainedCount: pruneResult.keptCount,
      prunedCount: pruneResult.deletedFiles.length,
      offsiteStatus,
      offsiteRemoteKey: offsiteResult?.remoteKey ?? null,
      errorSummary: null,
    }
    const statusWrite = safeWriteJsonAtomic(resolvedStatusPath, statusPayload)
    if (!statusWrite.ok) {
      const statusWriteAlert = await safeEmitAlert(alertDispatcher, {
        category: "backup_failed",
        fingerprint: "sqlite-backup-status-write",
        severity: "critical",
        title: "热备状态文件写入失败",
        summary: statusWrite.errorSummary,
        details: {
          backupCreated: true,
          fileName,
          statusWriteOk: false,
        },
      })
      return {
        ok: false,
        status: "failed",
        backupId,
        fileName,
        filePath: finalBackupPath,
        manifestPath: `${finalBackupPath}.manifest.json`,
        statusPath: resolvedStatusPath,
        statusWriteOk: false,
        statusWriteError: statusWrite.errorSummary,
        errorSummary: `热备文件已生成，但状态文件写入失败：${statusWrite.errorSummary}`,
        sizeBytes,
        sha256,
        verified: true,
        verification,
        pruneResult,
        offsiteStatus,
        offsiteResult,
        statusPayload,
        alertResult: statusWriteAlert,
        statusWriteAlertResult: statusWriteAlert,
      }
    }

    await safeResolveAlert(alertDispatcher, {
      category: "backup_failed",
      fingerprint: "sqlite-hot-backup",
      summary: `在线热备已恢复正常（${fileName}）。`,
      details: { fileName, sizeBytes },
    })
    await safeResolveAlert(alertDispatcher, {
      category: "backup_failed",
      fingerprint: "sqlite-backup-status-write",
      summary: `热备状态文件写入已恢复正常（${fileName}）。`,
      details: { fileName },
    })

    return {
      ok: true,
      status: "ok",
      backupId,
      fileName,
      filePath: finalBackupPath,
      manifestPath: `${finalBackupPath}.manifest.json`,
      statusPath: resolvedStatusPath,
      statusWriteOk: true,
      statusWriteError: null,
      sizeBytes,
      sha256,
      verified: true,
      verification,
      pruneResult,
      offsiteStatus,
      offsiteResult,
      statusPayload,
    }
  } catch (error) {
    if (sourceDb) {
      try {
        sourceDb.close()
      } catch {
        // ignore close error
      }
    }
    // Cleanup and directory scan MUST NEVER throw and block failure status or alerting.
    safeRmSync(tmpBackupPath)

    const errorSummary = sanitizeBackupMessage(error?.message) || "在线热备执行失败"
    const listedExisting = safeListLocalBackupFiles(resolvedBackupDir)
    const existingCount = listedExisting.ok ? listedExisting.items.length : null

    const failedStatusPayload = {
      version: 1,
      status: "failed",
      completedAt: null,
      lastAttemptAt: currentTime,
      lastSuccessAt: previousSuccess.lastSuccessAt,
      fileName: null,
      lastSuccessFileName: previousSuccess.lastSuccessFileName,
      sizeBytes: previousSuccess.lastSuccessSizeBytes,
      lastSuccessSizeBytes: previousSuccess.lastSuccessSizeBytes,
      verified: false,
      retentionDays,
      retainedCount: existingCount,
      offsiteStatus,
      errorSummary,
    }

    const statusWrite = safeWriteJsonAtomic(resolvedStatusPath, failedStatusPayload)

    const alertResult = await safeEmitAlert(alertDispatcher, {
      category: "backup_failed",
      fingerprint: "sqlite-hot-backup",
      severity: "critical",
      title: "SQLite 在线热备失败",
      summary: errorSummary,
      details: {
        retainedCount: existingCount,
        lastSuccessFileName: previousSuccess.lastSuccessFileName,
        statusWriteOk: statusWrite.ok,
        ...(statusWrite.ok ? {} : { statusWriteError: statusWrite.errorSummary }),
      },
    })

    let statusWriteAlertResult = null
    if (!statusWrite.ok) {
      statusWriteAlertResult = await safeEmitAlert(alertDispatcher, {
        category: "backup_failed",
        fingerprint: "sqlite-backup-status-write",
        severity: "critical",
        title: "热备失败且状态文件写入失败",
        summary: `${errorSummary}；状态文件写入失败：${statusWrite.errorSummary}`,
        details: {
          statusWriteOk: false,
          statusWriteError: statusWrite.errorSummary,
          lastSuccessFileName: previousSuccess.lastSuccessFileName,
        },
      })
    }

    return {
      ok: false,
      status: "failed",
      statusPath: resolvedStatusPath,
      statusWriteOk: statusWrite.ok,
      statusWriteError: statusWrite.errorSummary,
      errorSummary,
      statusPayload: failedStatusPayload,
      alertResult,
      statusWriteAlertResult,
    }
  }
}

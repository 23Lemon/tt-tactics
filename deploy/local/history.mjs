import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function sanitizeErrorSummary(rawMessage) {
  if (!rawMessage) return null
  let text = String(rawMessage).replace(/[\r\n]+/g, " ").trim()
  const home = os.homedir()
  if (home) {
    text = text.split(home).join("~")
  }
  // Redact bearer tokens, GitHub tokens, URL credentials, private keys, IPv4 addresses, and host paths under /Users or /home
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+\b/g, "[REDACTED_TOKEN]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/(?:\/Users|\/home)\/[^/\s'"]+/g, "~")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[REDACTED_IP]")
  return text.slice(0, 300)
}

export function sanitizeHistoryRecord(record) {
  return {
    runId: String(record.runId || ""),
    timestamp: record.timestamp || new Date().toISOString(),
    action: record.action || "deploy", // "deploy" | "rollback"
    status: record.status || "failed", // "success" | "partial_failure" | "failed" | "skipped"
    skipReason: record.skipReason ?? null,
    targetSha: record.targetSha ?? null,
    targetShortSha: record.targetShortSha ?? null,
    previousWebSha: record.previousWebSha ?? null,
    previousWebReleaseId: record.previousWebReleaseId ?? null,
    previousBackendSha: record.previousBackendSha ?? null,
    resultingWebSha: record.resultingWebSha ?? null,
    resultingWebReleaseId: record.resultingWebReleaseId ?? null,
    resultingBackendSha: record.resultingBackendSha ?? null,
    stateVerifiedAfterFailure:
      record.stateVerifiedAfterFailure === undefined ? true : Boolean(record.stateVerifiedAfterFailure),
    components: Array.isArray(record.components) ? record.components : [],
    migrationApproved: Boolean(record.migrationApproved),
    migrationAttempted: Boolean(record.migrationAttempted),
    backupFile: record.backupFile ? path.basename(String(record.backupFile)) : null,
    failedStep: record.failedStep ?? null,
    errorSummary: sanitizeErrorSummary(record.errorSummary),
    rollbackHint: sanitizeErrorSummary(record.rollbackHint),
  }
}

export function appendLocalHistory(historyPath, record) {
  if (!historyPath) return
  const clean = sanitizeHistoryRecord(record)
  fs.mkdirSync(path.dirname(historyPath), { recursive: true })
  fs.appendFileSync(historyPath, `${JSON.stringify(clean)}\n`, { encoding: "utf8", mode: 0o600 })
}

export function parseJsonlHistory(rawText) {
  const items = []
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        items.push(parsed)
      }
    } catch {
      // Ignore malformed lines
    }
  }
  return items
}

export function readLocalHistory(historyPath) {
  if (!historyPath || !fs.existsSync(historyPath)) return []
  return parseJsonlHistory(fs.readFileSync(historyPath, "utf8"))
}

export function mergeHistories(remoteItems = [], localItems = []) {
  const byRunId = new Map()
  for (const item of localItems) {
    const key = item.runId || `${item.timestamp}:${item.action}:${item.targetShortSha}`
    byRunId.set(key, { ...item, source: "local" })
  }
  for (const item of remoteItems) {
    const key = item.runId || `${item.timestamp}:${item.action}:${item.targetShortSha}`
    byRunId.set(key, { ...item, source: byRunId.has(key) ? "remote+local" : "remote" })
  }
  return [...byRunId.values()].sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")))
}

/**
 * Finds the paired rollback target from trusted REMOTE history ONLY.
 * Matches the most recent remote deploy record (status === "success" or verified "partial_failure")
 * whose resulting web/backend state matches the server's current live state.
 */
export function findPairedRollbackTarget(remoteHistory = [], { currentWebSha, currentWebReleaseId, currentBackendSha }) {
  const ordered = [...remoteHistory].sort((a, b) =>
    String(b.timestamp || "").localeCompare(String(a.timestamp || "")),
  )
  for (const item of ordered) {
    if (item.action !== "deploy") continue
    if (item.status !== "success" && item.status !== "partial_failure") continue
    if (item.status === "partial_failure" && item.stateVerifiedAfterFailure === false) continue

    const matchesWeb =
      item.resultingWebSha === currentWebSha &&
      (!item.resultingWebReleaseId || !currentWebReleaseId || item.resultingWebReleaseId === currentWebReleaseId)
    const matchesBackend = item.resultingBackendSha === currentBackendSha
    if (!matchesWeb || !matchesBackend) continue

    const prevWebSha = item.previousWebSha || null
    const prevWebReleaseId = item.previousWebReleaseId || prevWebSha
    const prevBackendSha = item.previousBackendSha || null
    const webChanged = Boolean(prevWebSha && (prevWebSha !== currentWebSha || (prevWebReleaseId && prevWebReleaseId !== currentWebReleaseId)))
    const backendChanged = Boolean(prevBackendSha && prevBackendSha !== currentBackendSha)
    if (!webChanged && !backendChanged) continue

    return {
      sourceRunId: item.runId || null,
      sourceStatus: item.status,
      targetWebSha: webChanged ? prevWebSha : null,
      targetWebReleaseId: webChanged ? prevWebReleaseId : null,
      targetBackendSha: backendChanged ? prevBackendSha : null,
    }
  }
  return null
}

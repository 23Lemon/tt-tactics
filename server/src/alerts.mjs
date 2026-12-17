import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { sanitizeBackupMessage } from "./metrics.mjs"

export const ALERT_CATEGORIES = Object.freeze([
  "downtime",
  "tls_cert",
  "resource_traffic",
  "service_error",
  "deploy_failed",
  "backup_failed",
])

const VALID_CATEGORIES = new Set(ALERT_CATEGORIES)
const SEVERITY_RANK = Object.freeze({
  info: 0,
  warn: 1,
  critical: 2,
})

const SENSITIVE_DETAIL_KEY = /(secret|token|password|cookie|authorization|private|key|credential)/i

function sanitizeDetails(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (SENSITIVE_DETAIL_KEY.test(k)) continue
    if (typeof v === "string") {
      out[k] = sanitizeBackupMessage(v) ?? ""
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v
    }
  }
  return out
}

export function createNoopAlertNotifier() {
  return {
    name: "noop",
    async send() {
      return { ok: true, deliveryId: null }
    },
  }
}

export function createMemoryAlertNotifier() {
  const events = []
  return {
    name: "memory",
    events,
    async send(event) {
      const deliveryId = randomUUID()
      events.push({ deliveryId, ...event })
      return { ok: true, deliveryId }
    },
  }
}

export function createJsonlFileAlertNotifier({ logPath }) {
  if (typeof logPath !== "string" || !logPath.trim()) {
    throw new Error("JSONL alert notifier requires a logPath.")
  }
  const resolved = path.resolve(logPath.trim())
  return {
    name: "jsonl-file",
    logPath: resolved,
    async send(event) {
      fs.mkdirSync(path.dirname(resolved), { recursive: true })
      const deliveryId = randomUUID()
      fs.appendFileSync(resolved, `${JSON.stringify({ deliveryId, ...event })}\n`, { mode: 0o600 })
      return { ok: true, deliveryId }
    },
  }
}

export function createAlertDispatcher({
  notifier = createNoopAlertNotifier(),
  statePath = null,
  defaultCooldownMs = 30 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  const resolvedStatePath =
    typeof statePath === "string" && statePath.trim() ? path.resolve(statePath.trim()) : null
  const active = new Map()

  function loadState() {
    if (!resolvedStatePath || !fs.existsSync(resolvedStatePath)) return
    try {
      const raw = JSON.parse(fs.readFileSync(resolvedStatePath, "utf8"))
      if (raw && typeof raw === "object" && raw.active && typeof raw.active === "object") {
        for (const [k, entry] of Object.entries(raw.active)) {
          if (entry && typeof entry === "object" && Number.isFinite(entry.lastSentAt)) {
            active.set(k, entry)
          }
        }
      }
    } catch {
      // Ignore corrupt state file and re-initialize cleanly on next write.
    }
  }

  function saveState() {
    if (!resolvedStatePath) return { ok: true }
    let tmpPath = null
    try {
      fs.mkdirSync(path.dirname(resolvedStatePath), { recursive: true })
      tmpPath = `${resolvedStatePath}.tmp-${process.pid}-${Date.now()}`
      const payload = {
        version: 1,
        updatedAt: now(),
        active: Object.fromEntries(active.entries()),
      }
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 })
      fs.renameSync(tmpPath, resolvedStatePath)
      return { ok: true }
    } catch (error) {
      if (tmpPath) {
        try {
          fs.rmSync(tmpPath, { force: true })
        } catch {
          // ignore cleanup failure
        }
      }
      return { ok: false, errorSummary: sanitizeBackupMessage(error?.message) || "告警状态持久化失败" }
    }
  }

  loadState()

  return {
    async emit({
      category,
      fingerprint = "default",
      severity = "critical",
      title,
      summary = "",
      details = {},
      cooldownMs = defaultCooldownMs,
    } = {}) {
      if (!VALID_CATEGORIES.has(category)) {
        throw new Error(`Unsupported alert category: ${String(category)}`)
      }
      if (!(severity in SEVERITY_RANK)) {
        throw new Error(`Unsupported alert severity: ${String(severity)}`)
      }
      const cleanFingerprint = String(fingerprint || "default").trim().slice(0, 128) || "default"
      const dedupKey = `${category}:${cleanFingerprint}`
      const currentTime = now()
      const effectiveCooldown =
        Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : defaultCooldownMs

      const existing = active.get(dedupKey) ?? null
      const incomingRank = SEVERITY_RANK[severity]
      const existingRank = existing ? (SEVERITY_RANK[existing.severity] ?? 0) : -1

      if (
        existing &&
        currentTime - existing.lastSentAt < effectiveCooldown &&
        incomingRank <= existingRank
      ) {
        existing.suppressedCount = (existing.suppressedCount || 0) + 1
        existing.lastSeenAt = currentTime
        saveState()
        return {
          sent: false,
          suppressed: true,
          dedupKey,
          suppressedCount: existing.suppressedCount,
        }
      }

      const event = {
        id: randomUUID(),
        state: "firing",
        category,
        fingerprint: cleanFingerprint,
        dedupKey,
        severity,
        title: sanitizeBackupMessage(title || `${category} alert`) || `${category} alert`,
        summary: sanitizeBackupMessage(summary) || "",
        details: sanitizeDetails(details),
        previousSuppressedCount: existing?.suppressedCount ?? 0,
        timestamp: currentTime,
      }

      const delivery = await notifier.send(event)
      active.set(dedupKey, {
        category,
        fingerprint: cleanFingerprint,
        severity,
        firstSentAt: existing?.firstSentAt ?? currentTime,
        lastSentAt: currentTime,
        lastSeenAt: currentTime,
        suppressedCount: 0,
      })
      saveState()

      return {
        sent: true,
        suppressed: false,
        dedupKey,
        delivery,
        event,
      }
    },

    async resolve({ category, fingerprint = "default", summary = "故障已恢复。", details = {} } = {}) {
      if (!VALID_CATEGORIES.has(category)) {
        throw new Error(`Unsupported alert category: ${String(category)}`)
      }
      const cleanFingerprint = String(fingerprint || "default").trim().slice(0, 128) || "default"
      const dedupKey = `${category}:${cleanFingerprint}`
      const existing = active.get(dedupKey)
      if (!existing) {
        return { sent: false, resolved: false, dedupKey }
      }

      const currentTime = now()
      const event = {
        id: randomUUID(),
        state: "resolved",
        category,
        fingerprint: cleanFingerprint,
        dedupKey,
        severity: "info",
        title: `${category} recovered`,
        summary: sanitizeBackupMessage(summary) || "故障已恢复。",
        details: sanitizeDetails(details),
        suppressedCountDuringIncident: existing.suppressedCount || 0,
        durationMs: Math.max(0, currentTime - existing.firstSentAt),
        timestamp: currentTime,
      }
      const delivery = await notifier.send(event)
      active.delete(dedupKey)
      saveState()
      return {
        sent: true,
        resolved: true,
        dedupKey,
        delivery,
        event,
      }
    },

    getActiveAlerts() {
      return Array.from(active.entries()).map(([dedupKey, state]) => ({ dedupKey, ...state }))
    },
  }
}

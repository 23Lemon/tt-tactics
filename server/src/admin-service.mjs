import { eq, sql } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import { deriveSubkey, hmacSha256Hex } from "./crypto-utils.mjs"
import {
  accountControls,
  accountDeletions,
  adminAuditLogs,
  adminSessions,
  dailyActiveUsers,
  featureUsageDaily,
  playerPreferences,
  routineImports,
  session as sessionTable,
  siteSettings,
  user as userTable,
} from "./db/schema.mjs"
import { readBackupStatus } from "./metrics.mjs"
import { RevocationLedgerError, syncMainDbLedgerStateTx } from "./revocation-ledger.mjs"

export const REGISTRATION_MODES = new Set(["open", "invite-only", "closed"])
export const INVITE_STATUS_FILTERS = new Set(["all", "active", "disabled", "expired", "exhausted"])
export const USER_STATUS_FILTERS = new Set(["all", "active", "disabled", "pending_deletion"])
export const USER_EMAIL_STATUS_FILTERS = new Set(["all", "unbound", "pending", "verified"])

export const FEATURE_USAGE_LABELS = {
  routine_create: "创建套路",
  routine_update: "编辑套路",
  routine_batch_category: "批量修改分类",
  routine_trash: "移入回收站",
  routine_restore: "回收站恢复",
  routine_import: "备份导入",
  review_append: "新增实战复盘",
  review_update: "更新实战复盘",
  preferences_update: "更新接法偏好",
  account_export: "导出账号数据",
}

const ALLOWED_FEATURE_KEYS = new Set(Object.keys(FEATURE_USAGE_LABELS))

const DAY_MS = 24 * 60 * 60 * 1000
const SITE_SETTING_REGISTRATION_MODE = "registration_mode"

export function maskEmailAddress(email) {
  const raw = String(email ?? "").trim()
  if (!raw) return ""
  const at = raw.indexOf("@")
  if (at <= 0) return "***"
  const local = raw.slice(0, at)
  const domain = raw.slice(at + 1)
  if (!domain) return "***"
  const visiblePrefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)
  return `${visiblePrefix}***@${domain}`
}

function toTimestampMs(value) {
  if (value instanceof Date) return value.getTime()
  const num = Number(value)
  return Number.isFinite(num) ? num : 0
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

function utcMonthKey(ms) {
  return new Date(ms).toISOString().slice(0, 7)
}

function sanitizeNotificationCode(code) {
  const raw = typeof code === "string" ? code.trim() : ""
  return /^[A-Z0-9_]{1,64}$/.test(raw) ? raw : "MAIL_ALERT_FAILED"
}

function resolveEmailStatus(userRow) {
  if (userRow?.email && userRow?.emailVerified) return "verified"
  if (userRow?.pendingEmail || userRow?.email) return "pending"
  return "unbound"
}

export function createAdminService({
  db,
  authService,
  metrics = null,
  backupStatusPath = null,
  backupDir = null,
  now = () => Date.now(),
}) {
  const dauHashKey = deriveSubkey(authService.config.secret, "admin-dau-user-hmac-v1")

  function hashUserForDau(userId) {
    return hmacSha256Hex(dauHashKey, String(userId ?? ""))
  }

  function recordAuditLogTx(tx, { adminUserId, action, targetType, targetId = "", detail = {} }, currentTime) {
    tx.insert(adminAuditLogs)
      .values({
        id: randomUUID(),
        adminUserId,
        action,
        targetType,
        targetId: String(targetId ?? ""),
        detailJson: JSON.stringify(detail ?? {}),
        createdAt: currentTime,
      })
      .run()
  }

  function recordActiveUser(userId) {
    if (typeof userId !== "string" || !userId.trim()) return
    const currentTime = now()
    const dayUtc = utcDayKey(currentTime)
    const userHash = hashUserForDau(userId.trim())
    db.insert(dailyActiveUsers)
      .values({
        dayUtc,
        userHash,
        lastActiveAt: currentTime,
      })
      .onConflictDoUpdate({
        target: [dailyActiveUsers.dayUtc, dailyActiveUsers.userHash],
        set: {
          lastActiveAt: currentTime,
        },
      })
      .run()
  }

  function recordFeatureUsage(featureKey) {
    if (!ALLOWED_FEATURE_KEYS.has(featureKey)) return
    const currentTime = now()
    const dayUtc = utcDayKey(currentTime)
    db.insert(featureUsageDaily)
      .values({
        dayUtc,
        featureKey,
        count: 1,
        updatedAt: currentTime,
      })
      .onConflictDoUpdate({
        target: [featureUsageDaily.dayUtc, featureUsageDaily.featureKey],
        set: {
          count: sql`${featureUsageDaily.count} + 1`,
          updatedAt: currentTime,
        },
      })
      .run()
  }

  function getRegistrationSetting() {
    const row = db
      .select({
        value: siteSettings.value,
        updatedAt: siteSettings.updatedAt,
        updatedBy: siteSettings.updatedBy,
      })
      .from(siteSettings)
      .where(eq(siteSettings.key, SITE_SETTING_REGISTRATION_MODE))
      .get()

    if (row && REGISTRATION_MODES.has(row.value)) {
      return {
        mode: row.value,
        source: "database",
        updatedAt: row.updatedAt,
        updatedBy: row.updatedBy || null,
      }
    }
    return {
      mode: authService.config.registrationMode,
      source: "config",
      updatedAt: null,
      updatedBy: null,
    }
  }

  function setRegistrationMode({ mode, adminUserId }) {
    const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : ""
    if (!REGISTRATION_MODES.has(normalized)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REGISTRATION_MODE",
        error: "注册模式仅支持 open、invite-only 或 closed。",
      }
    }

    const currentTime = now()
    db.transaction(
      (tx) => {
        tx.insert(siteSettings)
          .values({
            key: SITE_SETTING_REGISTRATION_MODE,
            value: normalized,
            updatedAt: currentTime,
            updatedBy: adminUserId,
          })
          .onConflictDoUpdate({
            target: siteSettings.key,
            set: {
              value: normalized,
              updatedAt: currentTime,
              updatedBy: adminUserId,
            },
          })
          .run()
        recordAuditLogTx(
          tx,
          {
            adminUserId,
            action: "registration_mode_updated",
            targetType: "site_settings",
            targetId: SITE_SETTING_REGISTRATION_MODE,
            detail: { mode: normalized },
          },
          currentTime,
        )
      },
      { behavior: "immediate" },
    )
    authService.recordSecurityEvent(adminUserId, "admin_registration_mode_changed")

    return {
      ok: true,
      status: 200,
      registration: {
        mode: normalized,
        source: "database",
        updatedAt: currentTime,
        updatedBy: adminUserId,
      },
    }
  }

  function buildSanitizedUserRow(userRow, { controlRow, deletionRow, activeSessionCount }) {
    const ledgerControl = authService.ledger.getLatestAccountControlState(userRow.id)
    const ledgerDeletion = authService.ledger.getLatestDeletionLifecycle(userRow.id)

    if (ledgerControl.state === "deleted" || ledgerDeletion.state === "deleted") {
      return null
    }

    const disabledAt =
      ledgerControl.state === "disabled"
        ? ledgerControl.disabledAt
        : ledgerControl.state === "enabled"
          ? null
          : controlRow?.disabledAt ?? null
    const isDisabled = disabledAt !== null

    const pendingDeletion =
      ledgerDeletion.state === "pending"
        ? {
            requestedAt: ledgerDeletion.requestedAt,
            scheduledPurgeAt: ledgerDeletion.scheduledPurgeAt,
          }
        : ledgerDeletion.state === "canceled"
          ? null
          : deletionRow
            ? {
                requestedAt: deletionRow.requestedAt,
                scheduledPurgeAt: deletionRow.scheduledPurgeAt,
              }
            : null

    const accountStatus = isDisabled ? "disabled" : pendingDeletion ? "pending_deletion" : "active"
    const emailStatus = resolveEmailStatus(userRow)

    // Strict account-status whitelist ONLY — zero per-user routine/review counts or private content!
    return {
      id: userRow.id,
      name: userRow.name ?? "",
      username: userRow.username ?? "",
      emailMasked: maskEmailAddress(userRow.email),
      pendingEmailMasked: maskEmailAddress(userRow.pendingEmail),
      emailVerified: Boolean(userRow.emailVerified),
      emailStatus,
      isAdmin: authService.adminAuth.isConfiguredAdmin(userRow.id),
      accountStatus,
      status: accountStatus,
      disabled: isDisabled,
      disabledAt,
      disabledReason: isDisabled ? (controlRow?.disabledReason ?? "") : "",
      deletionStatus: pendingDeletion ? "pending" : "active",
      deletionScheduledPurgeAt: pendingDeletion ? pendingDeletion.scheduledPurgeAt : null,
      createdAt: toTimestampMs(userRow.createdAt),
      activeSessionCount,
    }
  }

  function listUsers({ q = "", status = "all", emailStatus = "all", limit = 50, offset = 0 } = {}) {
    const normalizedFilter = USER_STATUS_FILTERS.has(status) ? status : "all"
    const normalizedEmailFilter = USER_EMAIL_STATUS_FILTERS.has(emailStatus) ? emailStatus : "all"
    const normalizedQuery = typeof q === "string" ? q.trim().toLowerCase() : ""
    const cappedLimit = Number.isSafeInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const currentTime = now()

    const sqlite = db.$client
    const userRows = sqlite
      .prepare(
        `SELECT id, name, username, email, pending_email AS pendingEmail, email_verified AS emailVerified, created_at AS createdAt
         FROM user
         ORDER BY created_at DESC, id DESC`,
      )
      .all()

    const controlMap = new Map(
      db
        .select()
        .from(accountControls)
        .all()
        .map((row) => [row.userId, row]),
    )
    const deletionMap = new Map(
      db
        .select()
        .from(accountDeletions)
        .all()
        .map((row) => [row.userId, row]),
    )

    const sessionCounts = new Map(
      sqlite
        .prepare(
          `SELECT user_id AS userId, COUNT(*) AS cnt
           FROM session
           WHERE expires_at > ?
           GROUP BY user_id`,
        )
        .all(currentTime)
        .map((row) => [row.userId, Number(row.cnt) || 0]),
    )

    const summary = {
      total: 0,
      active: 0,
      disabled: 0,
      pendingDeletion: 0,
      emailVerified: 0,
      emailPending: 0,
      emailUnbound: 0,
    }
    const filtered = []

    for (const row of userRows) {
      const sanitized = buildSanitizedUserRow(row, {
        controlRow: controlMap.get(row.id) ?? null,
        deletionRow: deletionMap.get(row.id) ?? null,
        activeSessionCount: sessionCounts.get(row.id) ?? 0,
      })
      if (!sanitized) continue

      summary.total += 1
      if (sanitized.disabled) summary.disabled += 1
      if (sanitized.deletionStatus === "pending") summary.pendingDeletion += 1
      if (sanitized.accountStatus === "active") summary.active += 1
      if (sanitized.emailStatus === "verified") summary.emailVerified += 1
      else if (sanitized.emailStatus === "pending") summary.emailPending += 1
      else summary.emailUnbound += 1

      if (normalizedQuery) {
        const matchesId = row.id.toLowerCase().includes(normalizedQuery)
        const matchesName = String(row.name ?? "").toLowerCase().includes(normalizedQuery)
        const matchesUsername = String(row.username ?? "").toLowerCase().includes(normalizedQuery)
        const matchesEmail = String(row.email ?? "").toLowerCase().includes(normalizedQuery)
        const matchesPendingEmail = String(row.pendingEmail ?? "").toLowerCase().includes(normalizedQuery)
        if (!matchesId && !matchesName && !matchesUsername && !matchesEmail && !matchesPendingEmail) continue
      }

      if (normalizedFilter === "active" && sanitized.accountStatus !== "active") continue
      if (normalizedFilter === "disabled" && !sanitized.disabled) continue
      if (normalizedFilter === "pending_deletion" && sanitized.deletionStatus !== "pending") continue
      if (normalizedEmailFilter !== "all" && sanitized.emailStatus !== normalizedEmailFilter) continue

      filtered.push(sanitized)
    }

    return {
      items: filtered.slice(safeOffset, safeOffset + cappedLimit),
      totalMatched: filtered.length,
      limit: cappedLimit,
      offset: safeOffset,
      hasMore: safeOffset + cappedLimit < filtered.length,
      summary,
    }
  }

  async function notifySecurityAlertSafe(message) {
    if (typeof authService.sendSecurityAlertSafe === "function") {
      const outcome = await authService.sendSecurityAlertSafe(message)
      if (outcome?.ok) {
        return { attempted: true, sent: true, code: null }
      }
      return {
        attempted: true,
        sent: false,
        code: sanitizeNotificationCode(outcome?.code),
      }
    }
    if (!authService.mailer) {
      return { attempted: false, sent: false, code: null }
    }
    try {
      await authService.mailer.send(message)
      return { attempted: true, sent: true, code: null }
    } catch (error) {
      return {
        attempted: true,
        sent: false,
        code: sanitizeNotificationCode(error?.code),
      }
    }
  }

  async function disableUser({ targetUserId, adminUserId, reason = "" }) {
    const normalizedTarget = typeof targetUserId === "string" ? targetUserId.trim() : ""
    if (!normalizedTarget) {
      return { ok: false, status: 400, code: "INVALID_USER_ID", error: "请提供有效的目标账号 ID。" }
    }
    if (normalizedTarget === adminUserId) {
      return { ok: false, status: 400, code: "CANNOT_DISABLE_SELF", error: "管理员不能停用当前自己的账号。" }
    }

    const expired = await authService.accountDeletion.enforceIfExpired(normalizedTarget)
    if (expired.expired || authService.ledger.isAccountDeleted(normalizedTarget)) {
      return { ok: false, status: 410, code: "ACCOUNT_DELETED", error: "该账号已彻底注销，无法执行启停操作。" }
    }

    const targetRow = db
      .select({
        id: userTable.id,
        name: userTable.name,
        email: userTable.email,
        emailVerified: userTable.emailVerified,
        createdAt: userTable.createdAt,
      })
      .from(userTable)
      .where(eq(userTable.id, normalizedTarget))
      .get()
    if (!targetRow) {
      return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "未找到该账号。" }
    }

    const currentTime = now()
    const wallCutoffMs = Date.now()
    const normalizedReason = typeof reason === "string" ? reason.trim().slice(0, 160) : ""

    const activeSessions = db
      .select({ token: sessionTable.token })
      .from(sessionTable)
      .where(eq(sessionTable.userId, normalizedTarget))
      .all()
    const activeAdminSessions = db
      .select({ tokenHash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(eq(adminSessions.userId, normalizedTarget))
      .all()

    // Step 1 (Fail-Closed): Persist disable state + ALL active session/admin-session revocations
    // in the independent revocation ledger BEFORE touching Main DB!
    let ledgerHead
    try {
      ledgerHead = authService.ledger.recordAccountDisabled({
        userId: normalizedTarget,
        revokedSessionTokens: activeSessions.map((row) => row.token),
        revokedAdminTokenHashes: activeAdminSessions.map((row) => row.tokenHash),
        effectiveAt: currentTime,
        wallCutoffMs,
      })
    } catch (error) {
      if (error instanceof RevocationLedgerError) {
        return {
          ok: false,
          status: 503,
          code: "REVOCATION_LEDGER_UNAVAILABLE",
          error: "独立撤销记录暂不可用，为防止备份恢复后停用账号复活，已拒绝本次停用操作。",
        }
      }
      throw error
    }

    // Step 2: Update account_controls + immediately delete all sessions/admin_sessions in Main DB.
    const counts = db.transaction(
      (tx) => {
        tx.insert(accountControls)
          .values({
            userId: normalizedTarget,
            disabledAt: currentTime,
            disabledReason: normalizedReason,
            disabledBy: adminUserId,
            updatedAt: currentTime,
          })
          .onConflictDoUpdate({
            target: accountControls.userId,
            set: {
              disabledAt: currentTime,
              disabledReason: normalizedReason,
              disabledBy: adminUserId,
              updatedAt: currentTime,
            },
          })
          .run()

        const removedAdmin = tx
          .delete(adminSessions)
          .where(eq(adminSessions.userId, normalizedTarget))
          .returning({ id: adminSessions.id })
          .all()
        const removedSessions = tx
          .delete(sessionTable)
          .where(eq(sessionTable.userId, normalizedTarget))
          .returning({ id: sessionTable.id })
          .all()

        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        recordAuditLogTx(
          tx,
          {
            adminUserId,
            action: "user_disabled",
            targetType: "user",
            targetId: normalizedTarget,
            detail: {
              revokedSessions: removedSessions.length,
              revokedAdminSessions: removedAdmin.length,
            },
          },
          currentTime,
        )
        return {
          revokedSessions: removedSessions.length,
          revokedAdminSessions: removedAdmin.length,
        }
      },
      { behavior: "immediate" },
    )

    authService.recordSecurityEvent(normalizedTarget, "account_disabled")
    let notification = { attempted: false, sent: false, code: null }
    if (
      targetRow.email &&
      targetRow.emailVerified &&
      (typeof authService.sendSecurityAlertSafe === "function" || authService.mailer)
    ) {
      notification = await notifySecurityAlertSafe({
        type: "security-alert",
        to: targetRow.email,
        subject: "账号状态通知：账号已停用",
        text: "您的账号已被管理员停用，所有在线设备会话已立即下线。如有疑问请联系站点维护者。",
        meta: { event: "account_disabled" },
      })
    }

    const updatedList = listUsers({ q: normalizedTarget, limit: 1 })
    return {
      ok: true,
      status: 200,
      user: updatedList.items.find((u) => u.id === normalizedTarget) ?? null,
      revokedSessions: counts.revokedSessions,
      revokedAdminSessions: counts.revokedAdminSessions,
      notification,
    }
  }

  async function enableUser({ targetUserId, adminUserId }) {
    const normalizedTarget = typeof targetUserId === "string" ? targetUserId.trim() : ""
    if (!normalizedTarget) {
      return { ok: false, status: 400, code: "INVALID_USER_ID", error: "请提供有效的目标账号 ID。" }
    }

    const expired = await authService.accountDeletion.enforceIfExpired(normalizedTarget)
    if (expired.expired || authService.ledger.isAccountDeleted(normalizedTarget)) {
      return { ok: false, status: 410, code: "ACCOUNT_DELETED", error: "该账号已彻底注销，无法恢复启用。" }
    }

    const targetRow = db
      .select({
        id: userTable.id,
        email: userTable.email,
        emailVerified: userTable.emailVerified,
      })
      .from(userTable)
      .where(eq(userTable.id, normalizedTarget))
      .get()
    if (!targetRow) {
      return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "未找到该账号。" }
    }

    const currentTime = now()

    // Step 1 (Fail-Closed): Persist ACCOUNT_ENABLED in independent ledger BEFORE Main DB update.
    // Note: previously revoked sessions stay permanently revoked in the ledger; user must sign in fresh!
    let ledgerHead
    try {
      ledgerHead = authService.ledger.recordAccountEnabled({
        userId: normalizedTarget,
        effectiveAt: currentTime,
      })
    } catch (error) {
      if (error instanceof RevocationLedgerError) {
        return {
          ok: false,
          status: 503,
          code: "REVOCATION_LEDGER_UNAVAILABLE",
          error: "独立撤销记录暂不可用，已拒绝本次启用操作。",
        }
      }
      throw error
    }

    db.transaction(
      (tx) => {
        tx.insert(accountControls)
          .values({
            userId: normalizedTarget,
            disabledAt: null,
            disabledReason: "",
            disabledBy: "",
            updatedAt: currentTime,
          })
          .onConflictDoUpdate({
            target: accountControls.userId,
            set: {
              disabledAt: null,
              disabledReason: "",
              disabledBy: "",
              updatedAt: currentTime,
            },
          })
          .run()

        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        recordAuditLogTx(
          tx,
          {
            adminUserId,
            action: "user_enabled",
            targetType: "user",
            targetId: normalizedTarget,
            detail: {},
          },
          currentTime,
        )
      },
      { behavior: "immediate" },
    )

    authService.recordSecurityEvent(normalizedTarget, "account_enabled")
    let notification = { attempted: false, sent: false, code: null }
    if (
      targetRow.email &&
      targetRow.emailVerified &&
      (typeof authService.sendSecurityAlertSafe === "function" || authService.mailer)
    ) {
      notification = await notifySecurityAlertSafe({
        type: "security-alert",
        to: targetRow.email,
        subject: "账号状态通知：账号已恢复启用",
        text: "您的账号已恢复启用。原已下线的设备不会自动恢复，请重新登录使用。",
        meta: { event: "account_enabled" },
      })
    }

    const updatedList = listUsers({ q: normalizedTarget, limit: 1 })
    return {
      ok: true,
      status: 200,
      user: updatedList.items.find((u) => u.id === normalizedTarget) ?? null,
      notification,
    }
  }

  function createInvite({ adminUserId, label = "", maxUses = 1, expiresInHours = 168, expiresAt, code }) {
    const parsedMaxUses = Number(maxUses)
    if (!Number.isSafeInteger(parsedMaxUses) || parsedMaxUses < 1 || parsedMaxUses > 10_000) {
      return { ok: false, status: 400, code: "INVALID_MAX_USES", error: "邀请码可用次数须为 1 至 10000 的整数。" }
    }

    const currentTime = now()
    let resolvedExpiresAt
    if (expiresAt !== undefined && expiresAt !== null && expiresAt !== "") {
      const numeric = typeof expiresAt === "number" ? expiresAt : Date.parse(String(expiresAt))
      if (!Number.isFinite(numeric) || numeric <= currentTime) {
        return { ok: false, status: 400, code: "INVALID_EXPIRES_AT", error: "邀请码过期时间必须晚于当前时间。" }
      }
      resolvedExpiresAt = Math.trunc(numeric)
    } else {
      const hours = Number(expiresInHours)
      if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 365) {
        return { ok: false, status: 400, code: "INVALID_EXPIRES_IN", error: "邀请码有效期须在 1 小时至 365 天之间。" }
      }
      resolvedExpiresAt = Math.trunc(currentTime + hours * 60 * 60 * 1000)
    }

    const normalizedLabel = typeof label === "string" ? label.trim().slice(0, 64) : ""
    const hasCustomCode =
      code !== undefined && code !== null && !(typeof code === "string" && code.trim() === "")

    let created
    try {
      created = authService.invites.createInvite({
        ...(hasCustomCode ? { code } : {}),
        label: normalizedLabel,
        maxUses: parsedMaxUses,
        expiresAt: resolvedExpiresAt,
      })
    } catch (error) {
      const errorCode = typeof error?.code === "string" ? error.code : ""
      const message = error instanceof Error ? error.message : "创建邀请码失败。"
      const isUnique = errorCode === "INVITE_CODE_EXISTS" || /UNIQUE constraint/i.test(message)
      if (isUnique) {
        return {
          ok: false,
          status: 409,
          code: "INVITE_CODE_EXISTS",
          error: "该邀请码已存在（含历史已停用或已过期记录），请更换自定义码或留空自动生成。",
        }
      }
      if (errorCode === "INVITE_CODE_COLLISION") {
        return {
          ok: false,
          status: 503,
          code: "INVITE_CODE_COLLISION",
          error: "自动生成邀请码发生碰撞，请稍后重试。",
        }
      }
      return {
        ok: false,
        status: 400,
        code: errorCode === "INVALID_INVITE_CODE" ? "INVALID_INVITE_CODE" : "INVALID_INVITE_INPUT",
        error: message,
      }
    }

    db.transaction(
      (tx) => {
        recordAuditLogTx(
          tx,
          {
            adminUserId,
            action: "invite_created",
            targetType: "invite_code",
            targetId: created.id,
            detail: { maxUses: created.maxUses, expiresAt: created.expiresAt, custom: hasCustomCode },
          },
          currentTime,
        )
      },
      { behavior: "immediate" },
    )

    return {
      ok: true,
      status: 201,
      invite: {
        ...created,
        remainingUses: created.maxUses,
        status: "active",
      },
    }
  }

  function listInvites({ status = "all", limit = 50, offset = 0 } = {}) {
    const normalized = INVITE_STATUS_FILTERS.has(status) ? status : "all"
    return authService.invites.listInvites({ status: normalized, limit, offset })
  }

  function disableInvite({ inviteId, adminUserId }) {
    const normalizedId = typeof inviteId === "string" ? inviteId.trim() : ""
    if (!normalizedId) {
      return { ok: false, status: 400, code: "INVALID_INVITE_ID", error: "请提供有效的邀请码 ID。" }
    }
    const updated = authService.invites.disableInvite(normalizedId)
    if (!updated) {
      return { ok: false, status: 404, code: "INVITE_NOT_FOUND", error: "未找到该邀请码。" }
    }
    const currentTime = now()
    db.transaction(
      (tx) => {
        recordAuditLogTx(
          tx,
          {
            adminUserId,
            action: "invite_disabled",
            targetType: "invite_code",
            targetId: updated.id,
            detail: {},
          },
          currentTime,
        )
      },
      { behavior: "immediate" },
    )
    return { ok: true, status: 200, invite: updated }
  }

  function readMailQuotaSummary(currentTime) {
    const dayKey = utcDayKey(currentTime)
    const monthKey = utcMonthKey(currentTime)
    const configuredDailyLimit = Number.isSafeInteger(authService.config?.mail?.dailyLimit)
      ? authService.config.mail.dailyLimit
      : null
    const configuredMonthlyLimit = Number.isSafeInteger(authService.config?.mail?.monthlyLimit)
      ? authService.config.mail.monthlyLimit
      : null
    const provider = String(authService.mailer?.provider ?? authService.config?.mail?.provider ?? "unknown").slice(0, 32)

    if (typeof authService.mailer?.getQuotaStatus !== "function") {
      return {
        status: "unavailable",
        available: false,
        reason: provider === "mock" ? "mock_provider" : "unsupported",
        provider,
        dayKey,
        daySent: null,
        dayReserved: null,
        dayUsed: null,
        dayLimit: configuredDailyLimit,
        monthKey,
        monthSent: null,
        monthReserved: null,
        monthUsed: null,
        monthLimit: configuredMonthlyLimit,
        activePendingCount: null,
        uncertainCount: null,
        lastReconciledAt: null,
        message:
          provider === "mock"
            ? "当前为本地模拟邮件模式（mock），未接入真实发信额度统计。"
            : "当前邮件通道暂未提供真实发信额度统计。",
      }
    }

    try {
      const q = authService.mailer.getQuotaStatus()
      const daySent = Number(q?.daySent) || 0
      const dayReserved = Number(q?.dayReserved) || 0
      const dayUsed = Number.isFinite(Number(q?.dayUsed)) ? Number(q.dayUsed) : daySent + dayReserved
      const dayLimit = Number(q?.dayLimit) || configuredDailyLimit || 0
      const monthSent = Number(q?.monthSent) || 0
      const monthReserved = Number(q?.monthReserved) || 0
      const monthUsed = Number.isFinite(Number(q?.monthUsed)) ? Number(q.monthUsed) : monthSent + monthReserved
      const monthLimit = Number(q?.monthLimit) || configuredMonthlyLimit || 0
      return {
        status: "available",
        available: true,
        reason: null,
        provider: String(q?.provider ?? provider).slice(0, 32),
        dayKey: String(q?.dayKey ?? dayKey).slice(0, 16),
        daySent,
        dayReserved,
        dayUsed,
        dayLimit,
        monthKey: String(q?.monthKey ?? monthKey).slice(0, 16),
        monthSent,
        monthReserved,
        monthUsed,
        monthLimit,
        activePendingCount: Number(q?.activePendingCount) || 0,
        uncertainCount: Number(q?.uncertainCount) || 0,
        lastReconciledAt: Number.isFinite(q?.lastReconciledAt) ? q.lastReconciledAt : null,
        message: "",
      }
    } catch {
      return {
        status: "unavailable",
        available: false,
        reason: "read_error",
        provider,
        dayKey,
        daySent: null,
        dayReserved: null,
        dayUsed: null,
        dayLimit: configuredDailyLimit,
        monthKey,
        monthSent: null,
        monthReserved: null,
        monthUsed: null,
        monthLimit: configuredMonthlyLimit,
        activePendingCount: null,
        uncertainCount: null,
        lastReconciledAt: null,
        message: "邮件额度状态读取失败，暂不可用，请核查数据库与发信配置。",
      }
    }
  }

  function getOverview() {
    const currentTime = now()
    const cutoff1d = currentTime - DAY_MS
    const cutoff7d = currentTime - 7 * DAY_MS
    const cutoff30d = currentTime - 30 * DAY_MS
    const day7Utc = utcDayKey(cutoff7d)
    const day30Utc = utcDayKey(cutoff30d)
    const sqlite = db.$client

    const dauRow = sqlite
      .prepare("SELECT COUNT(DISTINCT user_hash) AS cnt FROM daily_active_users WHERE last_active_at >= ?")
      .get(cutoff1d)
    const wauRow = sqlite
      .prepare("SELECT COUNT(DISTINCT user_hash) AS cnt FROM daily_active_users WHERE last_active_at >= ?")
      .get(cutoff7d)
    const mauRow = sqlite
      .prepare("SELECT COUNT(DISTINCT user_hash) AS cnt FROM daily_active_users WHERE last_active_at >= ?")
      .get(cutoff30d)

    // Aggregate user stats using authoritative ledger awareness (skipping tombstoned accounts).
    const allUsers = sqlite
      .prepare("SELECT id, email, pending_email AS pendingEmail, email_verified AS emailVerified, created_at AS createdAt FROM user")
      .all()
    const controlMap = new Map(
      db
        .select({ userId: accountControls.userId, disabledAt: accountControls.disabledAt })
        .from(accountControls)
        .all()
        .map((row) => [row.userId, row.disabledAt]),
    )
    const deletionSet = new Set(
      db
        .select({ userId: accountDeletions.userId })
        .from(accountDeletions)
        .all()
        .map((row) => row.userId),
    )

    let totalUsers = 0
    let activeUsers = 0
    let verifiedUsers = 0
    let pendingEmailUsers = 0
    let unboundEmailUsers = 0
    let disabledUsers = 0
    let pendingDeletionUsers = 0
    let registrationsLast24h = 0
    let registrationsLast7d = 0
    let registrationsLast30d = 0

    for (const u of allUsers) {
      const ledgerControl = authService.ledger.getLatestAccountControlState(u.id)
      const ledgerDeletion = authService.ledger.getLatestDeletionLifecycle(u.id)
      if (ledgerControl.state === "deleted" || ledgerDeletion.state === "deleted") continue

      totalUsers += 1
      const emailStatus = resolveEmailStatus(u)
      if (emailStatus === "verified") verifiedUsers += 1
      else if (emailStatus === "pending") pendingEmailUsers += 1
      else unboundEmailUsers += 1

      const isDisabled =
        ledgerControl.state === "disabled"
          ? true
          : ledgerControl.state === "enabled"
            ? false
            : controlMap.get(u.id) != null
      if (isDisabled) disabledUsers += 1

      const isPendingDeletion =
        ledgerDeletion.state === "pending"
          ? true
          : ledgerDeletion.state === "canceled"
            ? false
            : deletionSet.has(u.id)
      if (isPendingDeletion) pendingDeletionUsers += 1

      if (!isDisabled && !isPendingDeletion) activeUsers += 1

      const createdAtMs = toTimestampMs(u.createdAt)
      if (createdAtMs >= cutoff1d) registrationsLast24h += 1
      if (createdAtMs >= cutoff7d) registrationsLast7d += 1
      if (createdAtMs >= cutoff30d) registrationsLast30d += 1
    }

    // Strictly aggregate SQL queries for routines & reviews — zero private text ever read!
    const routineTotals = sqlite
      .prepare(
        `SELECT
           COUNT(*) AS totalRoutineCount,
           SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS activeRoutineCount,
           SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trashedRoutineCount,
           SUM(CASE WHEN deleted_at IS NULL AND mode = 'serve' THEN 1 ELSE 0 END) AS serveRoutineCount,
           SUM(CASE WHEN deleted_at IS NULL AND mode = 'receive' THEN 1 ELSE 0 END) AS receiveRoutineCount,
           COALESCE(SUM(CASE WHEN deleted_at IS NULL AND json_valid(reviews) THEN json_array_length(reviews) ELSE 0 END), 0) AS activeReviewCount,
           COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND json_valid(reviews) THEN json_array_length(reviews) ELSE 0 END), 0) AS trashedReviewCount
         FROM routines`,
      )
      .get()

    const prefRow = db.select({ cnt: sql`COUNT(*)` }).from(playerPreferences).get()
    const importRow = db.select({ cnt: sql`COUNT(*)` }).from(routineImports).get()

    const featureRows = sqlite
      .prepare(
        `SELECT
           feature_key AS featureKey,
           SUM(count) AS totalCount,
           SUM(CASE WHEN day_utc >= ? THEN count ELSE 0 END) AS last7dCount,
           SUM(CASE WHEN day_utc >= ? THEN count ELSE 0 END) AS last30dCount
         FROM feature_usage_daily
         GROUP BY feature_key`,
      )
      .all(day7Utc, day30Utc)

    const featureMap = new Map(featureRows.map((row) => [row.featureKey, row]))
    let featureTotalEvents = 0
    let featureLast7dEvents = 0
    let featureLast30dEvents = 0
    const featureItems = Object.entries(FEATURE_USAGE_LABELS).map(([key, label]) => {
      const row = featureMap.get(key)
      const totalCount = Number(row?.totalCount) || 0
      const last7dCount = Number(row?.last7dCount) || 0
      const last30dCount = Number(row?.last30dCount) || 0
      featureTotalEvents += totalCount
      featureLast7dEvents += last7dCount
      featureLast30dEvents += last30dCount
      return {
        key,
        label,
        totalCount,
        last7dCount,
        last30dCount,
      }
    })

    const inviteSummary = authService.invites.listInvites({ status: "all", limit: 1 }).summary
    const registration = getRegistrationSetting()
    const performance = metrics
      ? metrics.getPerformanceSummary()
      : {
          scope: "unavailable",
          uptimeSeconds: 0,
          windowMinutes: 0,
          totalRequestsSinceStart: 0,
          windowRequestCount: 0,
          error4xxCount: 0,
          error5xxCount: 0,
          serverErrorRate: null,
          clientErrorRate: null,
          avgLatencyMs: null,
          p50LatencyMs: null,
          p95LatencyMs: null,
          maxLatencyMs: null,
          sampledAt: currentTime,
        }

    const backup = readBackupStatus({ backupStatusPath, backupDir, now })
    const mailQuota = readMailQuotaSummary(currentTime)

    const activeReviewCount = Number(routineTotals?.activeReviewCount) || 0
    const trashedReviewCount = Number(routineTotals?.trashedReviewCount) || 0
    const unverifiedUsers = pendingEmailUsers + unboundEmailUsers

    return {
      generatedAt: currentTime,
      activity: {
        dau: Number(dauRow?.cnt) || 0,
        wau: Number(wauRow?.cnt) || 0,
        mau: Number(mauRow?.cnt) || 0,
      },
      accounts: {
        totalUsers,
        activeUsers,
        verifiedUsers,
        pendingEmailUsers,
        unboundEmailUsers,
        unverifiedUsers,
        disabledUsers,
        pendingDeletionUsers,
        registrationsLast24h,
        registrationsLast7d,
        registrationsLast30d,
      },
      contentTotals: {
        activeRoutineCount: Number(routineTotals?.activeRoutineCount) || 0,
        trashedRoutineCount: Number(routineTotals?.trashedRoutineCount) || 0,
        totalRoutineCount: Number(routineTotals?.totalRoutineCount) || 0,
        serveRoutineCount: Number(routineTotals?.serveRoutineCount) || 0,
        receiveRoutineCount: Number(routineTotals?.receiveRoutineCount) || 0,
        activeReviewCount,
        trashedReviewCount,
        totalReviewCount: activeReviewCount + trashedReviewCount,
        preferencesConfiguredCount: Number(prefRow?.cnt) || 0,
        importRecordCount: Number(importRow?.cnt) || 0,
      },
      featureUsage: {
        totalEvents: featureTotalEvents,
        last7dEvents: featureLast7dEvents,
        last30dEvents: featureLast30dEvents,
        items: featureItems,
      },
      invites: inviteSummary,
      registration,
      performance,
      backup,
      mailQuota,
      privacyBoundaries: {
        aggregateOnly: true,
        privateContentAccessible: false,
        impersonationSupported: false,
        thirdPartyTracking: false,
      },
    }
  }

  return {
    recordActiveUser,
    recordFeatureUsage,
    getRegistrationSetting,
    setRegistrationMode,
    listUsers,
    disableUser,
    enableUser,
    createInvite,
    listInvites,
    disableInvite,
    getOverview,
  }
}

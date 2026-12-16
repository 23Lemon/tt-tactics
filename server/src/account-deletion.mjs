import { and, eq, lte, ne } from "drizzle-orm"
import { DEFAULT_DELETION_GRACE_SECONDS } from "./config.mjs"
import { exportRoutineLibrary } from "./contracts.mjs"
import {
  account,
  accountDeletions,
  adminSessions,
  session as sessionTable,
  user as userTable,
} from "./db/schema.mjs"
import {
  REVOCATION_KIND,
  RevocationLedgerError,
  purgeUserFromMainDbTx,
  syncMainDbLedgerStateTx,
} from "./revocation-ledger.mjs"

function buildRoutineLibraryObject(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      format: "tt-tactics/routine-library",
      version: 1,
      routines: [],
    }
  }
  return JSON.parse(exportRoutineLibrary(items))
}

function sanitizeTrashedRoutineForExport(item) {
  return {
    title: item.title,
    mode: item.mode,
    myHand: item.myHand ?? "right",
    hand: item.hand,
    status: item.status,
    category: item.category ?? "",
    note: item.note ?? "",
    steps: item.steps,
    reviews: Array.isArray(item.reviews) ? item.reviews : [],
    deletedAt: item.deletedAt,
    purgeAfter: item.purgeAfter,
  }
}

export function createAccountDeletionService({
  db,
  ledger,
  mailer = null,
  recordSecurityEvent = null,
  gracePeriodMs = DEFAULT_DELETION_GRACE_SECONDS * 1000,
  now = () => Date.now(),
}) {
  const effectiveGracePeriodMs =
    Number.isSafeInteger(gracePeriodMs) && gracePeriodMs > 0
      ? gracePeriodMs
      : DEFAULT_DELETION_GRACE_SECONDS * 1000

  function formatPendingRow(row, currentTime = now()) {
    if (!row) return { status: "active" }
    return {
      status: "pending",
      requestedAt: row.requestedAt,
      scheduledPurgeAt: row.scheduledPurgeAt,
      remainingMs: Math.max(0, row.scheduledPurgeAt - currentTime),
      exportDownloadedAt: row.exportDownloadedAt ?? null,
      gracePeriodMs: effectiveGracePeriodMs,
    }
  }

  async function purgeUserAccount(userId) {
    if (!userId) return { purged: false }
    const currentTime = now()

    const userRow = db
      .select({ id: userTable.id, email: userTable.email })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .get()

    const credRow = db
      .select({ password: account.password })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
      .get()

    const activeSessions = db
      .select({ token: sessionTable.token })
      .from(sessionTable)
      .where(eq(sessionTable.userId, userId))
      .all()

    const activeAdminSessions = db
      .select({ tokenHash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(eq(adminSessions.userId, userId))
      .all()

    // Step 1 (Fail-Closed Cross-DB Ordering): Persist immutable tombstone & credential revocations
    // to the independent revocation ledger FIRST. If this fails, abort BEFORE touching Main DB!
    const ledgerEntries = [
      {
        kind: REVOCATION_KIND.ACCOUNT_DELETED,
        subjectHash: ledger.hashSubject(userId),
        credentialHash: userRow?.email ? ledger.hashCredential(userRow.email.trim().toLowerCase()) : "",
        effectiveAt: currentTime,
      },
      {
        kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
        subjectHash: ledger.hashSubject(userId),
        credentialHash: "",
        effectiveAt: Math.max(currentTime, Date.now()) + 1,
      },
      {
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash: ledger.hashSubject(userId),
        credentialHash: "",
        effectiveAt: currentTime + 1,
      },
    ]

    if (credRow?.password) {
      ledgerEntries.push({
        kind: REVOCATION_KIND.PASSWORD_REVOKED,
        subjectHash: ledger.hashSubject(userId),
        credentialHash: ledger.hashCredential(credRow.password),
        effectiveAt: currentTime,
      })
    }
    for (const row of activeSessions) {
      if (row.token) {
        ledgerEntries.push({
          kind: REVOCATION_KIND.SESSION_REVOKED,
          subjectHash: ledger.hashSubject(userId),
          credentialHash: ledger.hashCredential(row.token),
          effectiveAt: currentTime,
        })
      }
    }
    for (const row of activeAdminSessions) {
      if (row.tokenHash) {
        ledgerEntries.push({
          kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
          subjectHash: ledger.hashSubject(userId),
          credentialHash: ledger.hashCredential(row.tokenHash),
          effectiveAt: currentTime,
        })
      }
    }

    const ledgerResult = ledger.appendEntries(ledgerEntries)

    // Step 2: Purge ALL user rows from Main DB in a single atomic transaction and update ledger_sync_state.
    // If Step 2 fails after Step 1 succeeded, live checks and next replay still enforce the tombstone!
    const purged = db.transaction(
      (tx) => {
        const removed = purgeUserFromMainDbTx(tx, userId)
        syncMainDbLedgerStateTx(tx, ledgerResult, currentTime)
        return removed
      },
      { behavior: "immediate" },
    )

    if (purged && mailer && userRow?.email) {
      await mailer.send({
        type: "security-alert",
        to: userRow.email,
        subject: "账号注销已完成",
        text: "您的账号已满 7 天注销冷静期，账号与全部云端业务数据已彻底清理且不可恢复。",
        meta: { event: "account_deletion_completed" },
      })
    }

    return { purged, ledgerSeq: ledgerResult.headSeq }
  }

  async function enforceIfExpired(userId) {
    if (!userId) return { expired: false, purged: false }
    const row = db
      .select({
        userId: accountDeletions.userId,
        scheduledPurgeAt: accountDeletions.scheduledPurgeAt,
      })
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, userId))
      .get()
    if (!row) return { expired: false, purged: false }
    if (now() < row.scheduledPurgeAt) {
      return { expired: false, purged: false }
    }
    const result = await purgeUserAccount(userId)
    return { expired: true, purged: result.purged }
  }

  async function getDeletionStatus(userId) {
    const expiredCheck = await enforceIfExpired(userId)
    if (expiredCheck.expired) {
      return { status: "purged", purged: true }
    }
    const row = db
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, userId))
      .get()
    return formatPendingRow(row, now())
  }

  function recordExportDownloaded(userId) {
    const currentTime = now()
    db.update(accountDeletions)
      .set({ exportDownloadedAt: currentTime, updatedAt: currentTime })
      .where(eq(accountDeletions.userId, userId))
      .run()
  }

  function buildFullAccountExport({ user, store }) {
    const currentTime = now()
    const activeRoutines = store.listRoutines(user.id)
    const trashedRoutines = store.listTrashedRoutines(user.id)
    const prefs = store.getPreferences(user.id)
    const pendingRow = db
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, user.id))
      .get()

    if (pendingRow) {
      recordExportDownloaded(user.id)
    }

    const routineLibrary = buildRoutineLibraryObject(activeRoutines)
    const exportedTrashed = trashedRoutines.map(sanitizeTrashedRoutineForExport)
    const activeReviewCount = activeRoutines.reduce(
      (sum, item) => sum + (Array.isArray(item.reviews) ? item.reviews.length : 0),
      0,
    )
    const trashedReviewCount = trashedRoutines.reduce(
      (sum, item) => sum + (Array.isArray(item.reviews) ? item.reviews.length : 0),
      0,
    )

    const userRow = db
      .select({ createdAt: userTable.createdAt })
      .from(userTable)
      .where(eq(userTable.id, user.id))
      .get()

    const createdAtMs =
      userRow?.createdAt instanceof Date
        ? userRow.createdAt.getTime()
        : Number.isFinite(Number(userRow?.createdAt))
          ? Number(userRow.createdAt)
          : null

    return {
      format: "tt-tactics/account-export",
      version: 1,
      exportedAt: new Date(currentTime).toISOString(),
      account: {
        name: user.name ?? "",
        email: user.email ?? "",
        createdAt: createdAtMs ? new Date(createdAtMs).toISOString() : null,
        deletion: pendingRow
          ? {
              status: "pending",
              requestedAt: new Date(pendingRow.requestedAt).toISOString(),
              scheduledPurgeAt: new Date(pendingRow.scheduledPurgeAt).toISOString(),
            }
          : { status: "active" },
      },
      preferences: {
        groups: Array.isArray(prefs.groups) ? prefs.groups : [],
        defaultMyHand: prefs.defaultMyHand ?? "right",
        defaultHand: prefs.defaultHand ?? "right",
        defaultRubbers: prefs.defaultRubbers ?? {},
      },
      routineLibrary,
      trashedRoutines: exportedTrashed,
      summary: {
        activeRoutineCount: activeRoutines.length,
        trashedRoutineCount: exportedTrashed.length,
        reviewCount: activeReviewCount + trashedReviewCount,
      },
    }
  }

  async function requestDeletion({
    user,
    currentSessionId,
    currentSessionStoredToken = "",
    reason = "",
  }) {
    const expiredCheck = await enforceIfExpired(user.id)
    if (expiredCheck.expired) {
      return {
        ok: false,
        status: 410,
        code: "ACCOUNT_DELETED",
        error: "该账号注销冷静期已满并已完成彻底清理。",
      }
    }

    const existing = db
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, user.id))
      .get()
    if (existing) {
      return {
        ok: true,
        status: 200,
        alreadyPending: true,
        deletion: formatPendingRow(existing, now()),
      }
    }

    const currentTime = now()
    const wallCutoffMs = Date.now()
    const scheduledPurgeAt = currentTime + effectiveGracePeriodMs

    const otherSessions = db
      .select({ token: sessionTable.token })
      .from(sessionTable)
      .where(and(eq(sessionTable.userId, user.id), ne(sessionTable.id, currentSessionId)))
      .all()

    const userAdminSessions = db
      .select({ tokenHash: adminSessions.tokenHash })
      .from(adminSessions)
      .where(eq(adminSessions.userId, user.id))
      .all()

    // Persist revocations of all other device sessions & admin sessions to the independent ledger FIRST.
    let ledgerResult
    try {
      ledgerResult = ledger.recordSessionsRevoked({
        userId: user.id,
        revokedSessionTokens: otherSessions.map((row) => row.token),
        revokedAdminTokenHashes: userAdminSessions.map((row) => row.tokenHash),
        includeWatermark: true,
        keepStoredSessionToken: currentSessionStoredToken,
        revokeAdminWatermark: true,
        effectiveAt: currentTime,
        wallCutoffMs,
      })
    } catch (error) {
      if (error instanceof RevocationLedgerError) {
        return {
          ok: false,
          status: 503,
          code: "REVOCATION_LEDGER_UNAVAILABLE",
          error: "独立撤销记录暂不可用，为保障安全已中止账号注销请求。",
        }
      }
      throw error
    }

    const saved = db.transaction(
      (tx) => {
        const already = tx
          .select()
          .from(accountDeletions)
          .where(eq(accountDeletions.userId, user.id))
          .get()
        if (already) return already

        tx.delete(sessionTable)
          .where(and(eq(sessionTable.userId, user.id), ne(sessionTable.id, currentSessionId)))
          .run()
        tx.delete(adminSessions).where(eq(adminSessions.userId, user.id)).run()

        const inserted = tx
          .insert(accountDeletions)
          .values({
            userId: user.id,
            status: "pending",
            requestedAt: currentTime,
            scheduledPurgeAt,
            exportDownloadedAt: null,
            reason: String(reason ?? "").trim().slice(0, 200),
            updatedAt: currentTime,
          })
          .returning()
          .get()

        syncMainDbLedgerStateTx(tx, ledgerResult, currentTime)
        return inserted
      },
      { behavior: "immediate" },
    )

    recordSecurityEvent?.(user.id, "account_deletion_requested")

    if (mailer && user.email) {
      await mailer.send({
        type: "security-alert",
        to: user.email,
        subject: "安全提醒：已提交账号注销申请（7 天冷静期）",
        text: "您的账号已进入 7 天注销冷静期，其他设备会话已下线。在冷静期满前您随时可登录并撤销注销或导出完整数据。",
        meta: {
          event: "account_deletion_requested",
          scheduledPurgeAt,
        },
      })
    }

    return {
      ok: true,
      status: 200,
      alreadyPending: false,
      deletion: formatPendingRow(saved, currentTime),
    }
  }

  async function cancelDeletion({ user }) {
    const expiredCheck = await enforceIfExpired(user.id)
    if (expiredCheck.expired) {
      return {
        ok: false,
        status: 410,
        code: "ACCOUNT_DELETION_EXPIRED",
        error: "7 天冷静期已满，账号已完成彻底清理，无法撤销注销。",
      }
    }

    const currentTime = now()
    const outcome = db.transaction(
      (tx) => {
        const existing = tx
          .select()
          .from(accountDeletions)
          .where(eq(accountDeletions.userId, user.id))
          .get()
        if (!existing) {
          return { state: "missing" }
        }
        if (currentTime >= existing.scheduledPurgeAt) {
          return { state: "expired" }
        }
        tx.delete(accountDeletions).where(eq(accountDeletions.userId, user.id)).run()
        return { state: "canceled" }
      },
      { behavior: "immediate" },
    )

    if (outcome.state === "missing") {
      return {
        ok: false,
        status: 404,
        code: "NO_PENDING_DELETION",
        error: "当前账号没有进行中的注销申请。",
      }
    }
    if (outcome.state === "expired") {
      await purgeUserAccount(user.id)
      return {
        ok: false,
        status: 410,
        code: "ACCOUNT_DELETION_EXPIRED",
        error: "7 天冷静期已满，账号已完成彻底清理，无法撤销注销。",
      }
    }

    recordSecurityEvent?.(user.id, "account_deletion_canceled")
    if (mailer && user.email) {
      await mailer.send({
        type: "security-alert",
        to: user.email,
        subject: "安全提醒：已撤销账号注销申请",
        text: "您的账号注销申请已在冷静期内撤销，账号与云端数据将继续保留。",
        meta: { event: "account_deletion_canceled" },
      })
    }

    return {
      ok: true,
      status: 200,
      deletion: { status: "active" },
    }
  }

  async function cleanupExpiredDeletions() {
    const currentTime = now()
    const dueRows = db
      .select({ userId: accountDeletions.userId })
      .from(accountDeletions)
      .where(lte(accountDeletions.scheduledPurgeAt, currentTime))
      .all()

    let purgedCount = 0
    let failedCount = 0
    for (const row of dueRows) {
      try {
        const res = await purgeUserAccount(row.userId)
        if (res.purged) purgedCount += 1
      } catch {
        failedCount += 1
      }
    }
    return { purgedCount, failedCount, checkedAt: currentTime }
  }

  return {
    gracePeriodMs: effectiveGracePeriodMs,
    getDeletionStatus,
    enforceIfExpired,
    recordExportDownloaded,
    buildFullAccountExport,
    requestDeletion,
    cancelDeletion,
    purgeUserAccount,
    cleanupExpiredDeletions,
  }
}

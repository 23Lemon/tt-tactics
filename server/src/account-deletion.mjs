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

  /**
   * Resolves the authoritative deletion lifecycle by combining the independent
   * revocation ledger (source of truth across rollbacks / cross-DB partial failures)
   * with the main DB `account_deletions` row.
   */
  function resolveAuthoritativeState(userId) {
    const lifecycle = ledger.getLatestDeletionLifecycle(userId)
    const dbRow = db
      .select()
      .from(accountDeletions)
      .where(eq(accountDeletions.userId, userId))
      .get()

    if (lifecycle.state === "deleted") {
      return { state: "deleted", deletedAt: lifecycle.deletedAt }
    }
    if (lifecycle.state === "canceled") {
      if (dbRow) {
        // Reconcile stale main-DB row if a previous cancel failed after ledger commit.
        try {
          db.delete(accountDeletions).where(eq(accountDeletions.userId, userId)).run()
        } catch { /* Non-fatal: ledger already proves cancellation. */ }
      }
      return { state: "active" }
    }
    if (lifecycle.state === "pending" && Number.isFinite(lifecycle.scheduledPurgeAt)) {
      return {
        state: "pending",
        requestedAt: lifecycle.requestedAt,
        scheduledPurgeAt: lifecycle.scheduledPurgeAt,
        exportDownloadedAt: dbRow?.exportDownloadedAt ?? null,
      }
    }
    if (dbRow) {
      return {
        state: "pending",
        requestedAt: dbRow.requestedAt,
        scheduledPurgeAt: dbRow.scheduledPurgeAt,
        exportDownloadedAt: dbRow.exportDownloadedAt ?? null,
      }
    }
    return { state: "active" }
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
    const authState = resolveAuthoritativeState(userId)
    if (authState.state === "deleted") {
      // Ensure any residual main-DB rows are purged cleanly without duplicating tombstone.
      const purged = db.transaction(
        (tx) => {
          const removed = purgeUserFromMainDbTx(tx, userId)
          syncMainDbLedgerStateTx(tx, ledger.getHead(), now())
          return removed
        },
        { behavior: "immediate" },
      )
      return { expired: true, purged }
    }
    if (authState.state !== "pending") {
      return { expired: false, purged: false }
    }
    if (now() < authState.scheduledPurgeAt) {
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
    const authState = resolveAuthoritativeState(userId)
    if (authState.state === "pending") {
      return formatPendingRow(authState, now())
    }
    return { status: "active" }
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
    const authState = resolveAuthoritativeState(user.id)

    if (authState.state === "pending") {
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
        username: user.username ?? "",
        email: user.email ?? "",
        emailVerified: Boolean(user.emailVerified),
        createdAt: createdAtMs ? new Date(createdAtMs).toISOString() : null,
        deletion:
          authState.state === "pending"
            ? {
                status: "pending",
                requestedAt: new Date(authState.requestedAt).toISOString(),
                scheduledPurgeAt: new Date(authState.scheduledPurgeAt).toISOString(),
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

    const existingAuth = resolveAuthoritativeState(user.id)
    if (existingAuth.state === "pending") {
      return {
        ok: true,
        status: 200,
        alreadyPending: true,
        deletion: formatPendingRow(existingAuth, now()),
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

    // Step 1 (Fail-Closed Cross-DB Ordering): Persist ACCOUNT_DELETION_REQUESTED (with original
    // requestedAt & scheduledPurgeAt) AND other-device/admin session revocations in the independent ledger FIRST!
    let ledgerResult
    try {
      ledgerResult = ledger.recordAccountDeletionRequested({
        userId: user.id,
        requestedAt: currentTime,
        scheduledPurgeAt,
        revokedSessionTokens: otherSessions.map((row) => row.token),
        revokedAdminTokenHashes: userAdminSessions.map((row) => row.tokenHash),
        keepStoredSessionToken: currentSessionStoredToken,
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

    // Step 2: Persist in Main DB and sync ledger_sync_state.
    const saved = db.transaction(
      (tx) => {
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
          .onConflictDoUpdate({
            target: accountDeletions.userId,
            set: {
              status: "pending",
              requestedAt: currentTime,
              scheduledPurgeAt,
              reason: String(reason ?? "").trim().slice(0, 200),
              updatedAt: currentTime,
            },
          })
          .returning()
          .get()

        syncMainDbLedgerStateTx(tx, ledgerResult, currentTime)
        return inserted
      },
      { behavior: "immediate" },
    )

    recordSecurityEvent?.(user.id, "account_deletion_requested")

    if (mailer && user.email && user.emailVerified) {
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

    const authState = resolveAuthoritativeState(user.id)
    if (authState.state !== "pending") {
      return {
        ok: false,
        status: 404,
        code: "NO_PENDING_DELETION",
        error: "当前账号没有进行中的注销申请。",
      }
    }

    const currentTime = now()
    if (currentTime >= authState.scheduledPurgeAt) {
      await purgeUserAccount(user.id)
      return {
        ok: false,
        status: 410,
        code: "ACCOUNT_DELETION_EXPIRED",
        error: "7 天冷静期已满，账号已完成彻底清理，无法撤销注销。",
      }
    }

    // Step 1 (Fail-Closed Cross-DB Ordering): Persist ACCOUNT_DELETION_CANCELED in the
    // independent revocation ledger FIRST so restoring a grace-period hot backup CANNOT
    // accidentally resurrect the canceled deletion and purge the user!
    let ledgerResult
    try {
      ledgerResult = ledger.recordAccountDeletionCanceled({
        userId: user.id,
        effectiveAt: currentTime,
      })
    } catch (error) {
      if (error instanceof RevocationLedgerError) {
        return {
          ok: false,
          status: 503,
          code: "REVOCATION_LEDGER_UNAVAILABLE",
          error: "独立撤销记录暂不可用，为防备份恢复误删已中止本次撤销操作。",
        }
      }
      throw error
    }

    // Step 2: Delete from Main DB `account_deletions` and sync `ledger_sync_state`.
    db.transaction(
      (tx) => {
        tx.delete(accountDeletions).where(eq(accountDeletions.userId, user.id)).run()
        syncMainDbLedgerStateTx(tx, ledgerResult, currentTime)
      },
      { behavior: "immediate" },
    )

    recordSecurityEvent?.(user.id, "account_deletion_canceled")
    if (mailer && user.email && user.emailVerified) {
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

    const candidateIds = new Set(dueRows.map((row) => row.userId))
    // Also reconcile any user whose independent ledger already shows a matured deletion or
    // permanent tombstone (e.g. after a cross-DB partial failure where main DB write failed).
    const allUsers = db.select({ id: userTable.id }).from(userTable).all()
    for (const u of allUsers) {
      if (candidateIds.has(u.id)) continue
      const lifecycle = ledger.getLatestDeletionLifecycle(u.id)
      if (
        lifecycle.state === "deleted" ||
        (lifecycle.state === "pending" && Number.isFinite(lifecycle.scheduledPurgeAt) && lifecycle.scheduledPurgeAt <= currentTime)
      ) {
        candidateIds.add(u.id)
      }
    }

    let purgedCount = 0
    let failedCount = 0
    for (const userId of candidateIds) {
      try {
        // Always consult the independent ledger before purging so a stale main-DB row
        // for a canceled deletion can NEVER wrongly purge a surviving account!
        const lifecycle = ledger.getLatestDeletionLifecycle(userId)
        if (lifecycle.state === "canceled") {
          db.delete(accountDeletions).where(eq(accountDeletions.userId, userId)).run()
          continue
        }
        if (lifecycle.state === "deleted") {
          const removed = db.transaction(
            (tx) => {
              const purged = purgeUserFromMainDbTx(tx, userId)
              syncMainDbLedgerStateTx(tx, ledger.getHead(), currentTime)
              return purged
            },
            { behavior: "immediate" },
          )
          if (removed) purgedCount += 1
          continue
        }
        const res = await purgeUserAccount(userId)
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

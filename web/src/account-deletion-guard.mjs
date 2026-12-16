/**
 * Fail-safe decision logic for handling `status: "deleted"` or `ACCOUNT_DELETED` responses
 * on the independent site without EVER purging another account's local cache, drafts, or
 * unsynced offline review queue.
 *
 * Security & data-safety invariants:
 * 1. NEVER guess a target account from `previousUserId` or `lastAccount` when the server
 *    did not explicitly confirm that the deleted session belongs to the exact queried account.
 * 2. Drop stale async responses whose sequence number or active account was superseded.
 * 3. Only return `purge_confirmed` when the server cryptographically confirmed
 *    `deletedAccountConfirmed === true` AND `deletedAccountId === queriedAccountId` AND
 *    no newer account switch superseded this request.
 * 4. In every unconfirmed or cross-account case, lock & preserve the local account safely!
 */

export function resolveDeletedAccountSessionDecision({
  response,
  queriedAccountId = null,
  liveActiveAccountId = null,
  lastAccount = null,
  requestSeq,
  currentSeq,
} = {}) {
  if (requestSeq !== currentSeq) {
    return { action: "ignore_stale", accountId: null }
  }

  const normalizedQueried =
    typeof queriedAccountId === "string" && queriedAccountId.trim() ? queriedAccountId.trim() : null
  const normalizedLive =
    typeof liveActiveAccountId === "string" && liveActiveAccountId.trim() ? liveActiveAccountId.trim() : null

  if (normalizedLive && normalizedQueried && normalizedLive !== normalizedQueried) {
    return { action: "ignore_stale", accountId: null }
  }

  const confirmedDeletedId =
    response?.status === "deleted" &&
    response?.deletedAccountConfirmed === true &&
    typeof response?.deletedAccountId === "string" &&
    response.deletedAccountId.trim()
      ? response.deletedAccountId.trim()
      : null

  if (
    confirmedDeletedId &&
    normalizedQueried &&
    confirmedDeletedId === normalizedQueried &&
    (!normalizedLive || normalizedLive === confirmedDeletedId)
  ) {
    return {
      action: "purge_confirmed",
      accountId: confirmedDeletedId,
    }
  }

  const preserveAccountId =
    normalizedLive ||
    (lastAccount && (lastAccount.active || lastAccount.expired) && lastAccount.accountId
      ? lastAccount.accountId
      : null)

  if (preserveAccountId) {
    return {
      action: "lock_and_preserve",
      accountId: preserveAccountId,
    }
  }

  return {
    action: "switch_guest",
    accountId: null,
  }
}

export function shouldPurgeOnAuthMismatch({ info, activeAccountId } = {}) {
  const normalizedActive =
    typeof activeAccountId === "string" && activeAccountId.trim() ? activeAccountId.trim() : null
  if (!normalizedActive) return false
  return Boolean(
    info?.code === "ACCOUNT_DELETED" &&
      info?.deletedAccountConfirmed === true &&
      typeof info?.deletedAccountId === "string" &&
      info.deletedAccountId.trim() === normalizedActive &&
      typeof info?.expectedAccount === "string" &&
      info.expectedAccount.trim() === normalizedActive,
  )
}

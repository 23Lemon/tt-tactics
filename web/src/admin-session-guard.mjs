export function resolveVisibilityHideAction({ gateStatus, eventType = "visibilitychange" } = {}) {
  if (eventType === "pagehide") {
    return {
      action: "lock_and_wipe",
      nextGateStatus: "revalidating",
      wipeDashboard: true,
      wipeSetupSecret: true,
      abortInFlight: true,
    }
  }
  if (gateStatus === "authenticated") {
    return {
      action: "lock_and_wipe",
      nextGateStatus: "revalidating",
      wipeDashboard: true,
      wipeSetupSecret: true,
      abortInFlight: true,
    }
  }
  if (gateStatus === "mfa_setup_required" || gateStatus === "mfa_verify_required") {
    // Allow admin to switch to an authenticator app on mobile/desktop without losing
    // the in-progress TOTP setup secret or code entry; return still re-verifies parent session!
    return {
      action: "preserve_for_totp_switch",
      nextGateStatus: gateStatus,
      wipeDashboard: true,
      wipeSetupSecret: false,
      abortInFlight: false,
    }
  }
  return {
    action: "noop",
    nextGateStatus: gateStatus,
    wipeDashboard: true,
    wipeSetupSecret: false,
    abortInFlight: false,
  }
}

export function resolveRevalidationDecision({
  prevGateStatus,
  prevUserId,
  nextSession,
  nextAdminCheck,
} = {}) {
  const isMfaPrompt = prevGateStatus === "mfa_setup_required" || prevGateStatus === "mfa_verify_required"
  const sameParentUser =
    nextSession?.status === "authenticated" &&
    typeof nextSession?.user?.id === "string" &&
    nextSession.user.id.length > 0 &&
    nextSession.user.id === prevUserId
  const sameMfaStep = Boolean(isMfaPrompt && sameParentUser && nextAdminCheck?.status === prevGateStatus)

  return {
    preserveMfaForm: sameMfaStep,
    wipeSetupSecret: !sameMfaStep,
    wipeDashboard: nextAdminCheck?.status !== "authenticated",
  }
}

export function isResponseFresh({
  requestSeq,
  currentSeq,
  requestAccountId = "",
  activeAccountId = "",
  gateLocked = false,
} = {}) {
  if (gateLocked) return false
  if (requestSeq !== currentSeq) return false
  if (requestAccountId && requestAccountId !== activeAccountId) return false
  return true
}

export function computePagination({ totalMatched = 0, limit = 20, offset = 0 } = {}) {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 20
  const safeTotal = Number.isSafeInteger(totalMatched) && totalMatched >= 0 ? totalMatched : 0
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeLimit))
  const maxOffset = (totalPages - 1) * safeLimit
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? Math.min(offset, maxOffset) : 0
  const page = Math.floor(safeOffset / safeLimit) + 1
  return {
    page,
    totalPages,
    totalMatched: safeTotal,
    limit: safeLimit,
    offset: safeOffset,
    hasPrev: safeOffset > 0,
    hasNext: safeOffset + safeLimit < safeTotal,
    prevOffset: Math.max(0, safeOffset - safeLimit),
    nextOffset: Math.min(maxOffset, safeOffset + safeLimit),
  }
}

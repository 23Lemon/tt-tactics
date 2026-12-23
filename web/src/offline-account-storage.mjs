import { createRoutineId } from "../../app/rally/routine-id.mjs"
import {
  DEFAULT_MY_HAND,
  mergeDefaultRubbersForMe,
  normalizePreferencePatch,
  normalizePreferenceSnapshot,
} from "../../lib/table-tennis/preferences.mjs"
import { changeRoundLastReply, changeRoundSummary, validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import {
  QUEUE_STATUS,
  computeQueueListFingerprint,
  computeQueueRoundFingerprint,
  createIndexedDbAccountBackend,
  isQueueItemFrozenForEdit,
} from "./account-cache.mjs"
import { clearLastAccount, markAccountExpired } from "./account-session-store.mjs"
import { createCloudStorage, isAuthFailureError, isTransientNetworkError } from "./cloud-storage.mjs"
import { canonicalStringify, deriveDeterministicUuid, sha256Hex } from "./guest-store.mjs"
import {
  clearWebDrafts,
  clearWebDraftsIfUnchanged,
  inspectWebDrafts,
  verifyWebDraftsMatch,
} from "./scoped-drafts.mjs"

const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
const DEFAULT_MAX_AUTO_ATTEMPTS = 5
const ACCOUNT_LOCK_TTL_MS = 45_000
const SOURCE_DELETED_IMPORT_NS = "tt-tactics:web:source-deleted-restore:v1"

function queueIdForRound(roundId) {
  return `round:${roundId}`
}

function sanitizeRoutineSnapshot(item) {
  if (!item || typeof item !== "object") return null
  if (!Array.isArray(item.steps) || !item.steps.length || !item.mode) return null
  return {
    id: item.id,
    title: typeof item.title === "string" ? item.title : "",
    mode: item.mode,
    myHand: item.myHand ?? "right",
    hand: item.hand ?? "right",
    status: item.status ?? "practice",
    category: typeof item.category === "string" ? item.category : "",
    note: typeof item.note === "string" ? item.note : "",
    steps: structuredClone(item.steps),
    reviews: Array.isArray(item.reviews) ? structuredClone(item.reviews) : [],
    revision: Number.isSafeInteger(item.revision) ? item.revision : 1,
    updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
  }
}

export function mergeReviewsById(baseReviews = [], extraRounds = []) {
  const result = []
  const seen = new Set()
  for (const review of Array.isArray(baseReviews) ? baseReviews : []) {
    if (!review?.id || seen.has(review.id)) continue
    seen.add(review.id)
    result.push(review)
  }
  for (const round of Array.isArray(extraRounds) ? extraRounds : []) {
    if (!round?.id || seen.has(round.id)) continue
    seen.add(round.id)
    result.push(round)
  }
  return result
}

function overlayQueueOnRoutines(routines, queueItems) {
  if (!queueItems.length) return routines
  const byRoutine = new Map()
  for (const item of queueItems) {
    if (item.status === QUEUE_STATUS.SOURCE_DELETED) continue
    if (!byRoutine.has(item.routineId)) byRoutine.set(item.routineId, [])
    byRoutine.get(item.routineId).push(item.round)
  }
  if (!byRoutine.size) return routines
  return routines.map((routine) => {
    const pendingRounds = byRoutine.get(routine.id)
    if (!pendingRounds?.length) return routine
    return {
      ...routine,
      reviews: mergeReviewsById(routine.reviews, pendingRounds),
    }
  })
}

function isSourceDeletedError(error) {
  if (!error) return false
  return error.status === 404 || error.code === "ROUTINE_NOT_FOUND"
}

function summarizeQueue(items, { isOffline, lastSyncedAt, lastError } = {}) {
  let pendingCount = 0
  let syncingCount = 0
  let retryingCount = 0
  let failedCount = 0
  let sourceDeletedCount = 0
  let authPausedCount = 0

  const deletedGroupsMap = new Map()

  for (const item of items) {
    switch (item.status) {
      case QUEUE_STATUS.PENDING:
        pendingCount += 1
        break
      case QUEUE_STATUS.SYNCING:
        syncingCount += 1
        break
      case QUEUE_STATUS.RETRYING:
        retryingCount += 1
        break
      case QUEUE_STATUS.FAILED:
        failedCount += 1
        break
      case QUEUE_STATUS.SOURCE_DELETED: {
        sourceDeletedCount += 1
        const existing = deletedGroupsMap.get(item.routineId)
        if (existing) {
          existing.items.push(item)
          if (!existing.routineSnapshot && item.routineSnapshot) {
            existing.routineSnapshot = item.routineSnapshot
          }
        } else {
          deletedGroupsMap.set(item.routineId, {
            routineId: item.routineId,
            title: item.routineSnapshot?.title || "已删除套路",
            routineSnapshot: item.routineSnapshot ?? null,
            items: [item],
          })
        }
        break
      }
      case QUEUE_STATUS.AUTH_PAUSED:
        authPausedCount += 1
        break
      default:
        pendingCount += 1
    }
  }

  return {
    items,
    totalCount: items.length,
    pendingCount,
    syncingCount,
    retryingCount,
    failedCount,
    sourceDeletedCount,
    authPausedCount,
    sourceDeletedGroups: [...deletedGroupsMap.values()],
    isOffline: Boolean(isOffline),
    lastSyncedAt: lastSyncedAt ?? null,
    lastError: lastError ?? null,
  }
}

async function computeLocalSnapshotHash(cachedRoutines, queueItems, draftsInfo, pendingPreferences = null) {
  return sha256Hex(
    canonicalStringify({
      routines: cachedRoutines.map((r) => ({
        id: r.id,
        revision: r.revision ?? 0,
        updatedAt: r.updatedAt ?? 0,
        reviewIds: (r.reviews ?? []).map((rev) => rev.id),
      })),
      queue: queueItems.map((q) => ({
        queueId: q.queueId,
        routineId: q.routineId,
        roundId: q.roundId,
        status: q.status,
        round: q.round,
        hasSnapshot: Boolean(q.routineSnapshot),
      })),
      pendingPreferences,
      rawDrafts: draftsInfo.rawDrafts,
      unreadableCount: draftsInfo.unreadableCount,
    }),
  )
}

function buildExportBlockers({ orphanWithoutSnapshotCount, draftsInfo }) {
  const blockers = []
  if (draftsInfo.storageError) {
    blockers.push(`无法读取本机草稿存储（${draftsInfo.storageError}），无法确认草稿完整性。`)
  } else if (draftsInfo.unreadableCount > 0) {
    blockers.push(`存在 ${draftsInfo.unreadableCount} 份无法解析的本机草稿，无法自动纳入备份。`)
  }
  if (orphanWithoutSnapshotCount > 0) {
    blockers.push(
      `存在 ${orphanWithoutSnapshotCount} 条缺少原套路快照的待传实战，无法纳入标准 v1–v7 套路库备份；请先在同步队列中单独导出实战记录或处理后再退出。`,
    )
  }
  if (draftsInfo.incompleteCount > 0) {
    blockers.push(
      `存在 ${draftsInfo.incompleteCount} 份尚未选完线路的未保存草稿，无法纳入标准 v1–v7 套路库备份；请先补全并保存，或确认无需保留后选择「放弃本机未同步变更并退出」。`,
    )
  }
  return blockers
}

export function createOfflineAccountStorage({
  accountId,
  sessionExpiresAt = null,
  cloudStorage = null,
  accountBackend = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  getLocalStorage = () => globalThis.localStorage,
  getLocks = () => globalThis.navigator?.locks,
  targetWindow = () => globalThis.window,
  targetDocument = () => globalThis.document,
  BroadcastChannelImpl = () => globalThis.BroadcastChannel,
  isNavigatorOnline = () => (typeof globalThis.navigator?.onLine === "boolean" ? globalThis.navigator.onLine : true),
  now = () => Date.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  maxAutoAttempts = DEFAULT_MAX_AUTO_ATTEMPTS,
  onAuthMismatch = () => {},
  onSyncStateChange = () => {},
  onRoutineTrashed = () => {},
} = {}) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("createOfflineAccountStorage requires a verified accountId.")
  }
  const expectedAccount = accountId.trim()
  const changeEvent = `tt-tactics:web:offline-account:${expectedAccount}:changed`
  const channelName = `tt-tactics:web:offline-account:${expectedAccount}`
  const accountLockName = `tt-tactics:web:account-op:${expectedAccount}`
  const accountLockKey = `tt-tactics:web:account-op-lock:v1:${expectedAccount}`
  const accountWriteLockName = `tt-tactics:web:account-write:${expectedAccount}`

  const backend = accountBackend ?? createIndexedDbAccountBackend({ accountId: expectedAccount })
  const cloud =
    cloudStorage ??
    createCloudStorage({
      accountId: expectedAccount,
      fetchImpl,
      targetWindow,
      targetDocument,
      BroadcastChannelImpl,
    })

  let disposed = false
  let knownSessionExpiresAt =
    typeof sessionExpiresAt === "number" && Number.isFinite(sessionExpiresAt) && sessionExpiresAt > 0
      ? sessionExpiresAt
      : null
  let authMismatchHandler = onAuthMismatch
  let syncStateHandler = onSyncStateChange
  let routineTrashedHandler = onRoutineTrashed
  let isOffline = !isNavigatorOnline()
  let lastSyncedAt = null
  let lastError = null
  let retryTimerId = null
  let activeFlushPromise = null
  let flushAgainRequested = false
  let suppressImmediateCloudAuthCallback = false
  const statusListeners = new Set()
  const prefListeners = new Set()

  function notifyPreferences(snapshot) {
    if (disposed) return
    for (const listener of prefListeners) {
      try {
        listener(snapshot)
      } catch { /* Ignore subscriber errors. */ }
    }
  }

  function defaultPreferencesSnapshot() {
    return {
      account: expectedAccount,
      groups: [],
      revision: 0,
      defaultMyHand: DEFAULT_MY_HAND,
      defaultRubbers: {},
    }
  }

  function buildEffectivePreferencesSnapshot(cached, pending) {
    const baseCached =
      cached && cached.account === expectedAccount
        ? (normalizePreferenceSnapshot(cached) ?? defaultPreferencesSnapshot())
        : defaultPreferencesSnapshot()
    if (!pending || pending.account !== expectedAccount || !pending.values) {
      return baseCached
    }
    if (pending.status === "conflict") {
      const remote =
        pending.remoteCurrent && pending.remoteCurrent.account === expectedAccount
          ? (normalizePreferenceSnapshot(pending.remoteCurrent) ?? baseCached)
          : baseCached
      return {
        ...remote,
        conflict: {
          local: { ...remote, ...pending.values },
          remote,
          message: pending.message || "其他设备已更新偏好设置，请确认保留云端最新或覆盖云端。",
        },
      }
    }
    return {
      account: expectedAccount,
      groups: Array.isArray(pending.values.groups) ? [...pending.values.groups] : baseCached.groups,
      revision: Number.isSafeInteger(pending.baseRevision) ? pending.baseRevision : baseCached.revision,
      defaultMyHand: pending.values.defaultMyHand ?? baseCached.defaultMyHand,
      defaultRubbers: pending.values.defaultRubbers === undefined ? baseCached.defaultRubbers
        : mergeDefaultRubbersForMe(baseCached.defaultRubbers, pending.values.defaultRubbers),
      pendingSync: true,
    }
  }

  function assertActive() {
    if (!disposed && !cloud.isDisposed?.()) return
    const error = new Error("当前账号会话已切换或已退出，已拦截过期操作。")
    error.status = 409
    error.code = "SESSION_DISPOSED"
    throw error
  }

  function handleAuthFailure(info) {
    if (disposed) return
    authMismatchHandler?.({
      ...info,
      expectedAccount,
    })
  }

  function assertSessionNotKnownExpired() {
    assertActive()
    if (knownSessionExpiresAt !== null && now() >= knownSessionExpiresAt) {
      const error = new Error("当前账号登录会话已过期，本机离线缓存已锁定，请重新登录原账号。")
      error.status = 401
      error.code = "SESSION_EXPIRED_LOCAL"
      handleAuthFailure({ status: 401, code: "SESSION_EXPIRED_LOCAL" })
      throw error
    }
  }

  cloud.setAuthMismatchHandler?.((info) => {
    if (suppressImmediateCloudAuthCallback) return
    handleAuthFailure(info)
  })

  function notifyLocalChange() {
    if (disposed) return
    const win = targetWindow()
    try {
      win?.dispatchEvent?.(new Event(changeEvent))
    } catch { /* Best-effort local notification. */ }
    const BC = BroadcastChannelImpl()
    if (typeof BC === "function") {
      try {
        const channel = new BC(channelName)
        channel.postMessage({ type: "changed", accountId: expectedAccount })
        channel.close()
      } catch { /* Cross-tab channel is optional. */ }
    }
  }

  async function emitSyncState() {
    if (disposed) return null
    try {
      const [items, syncMeta, pendingPrefs] = await Promise.all([
        backend.listQueue(),
        backend.readMeta("syncState").catch(() => null),
        backend.readMeta("pendingPreferences").catch(() => null),
      ])
      if (disposed) return null
      if (syncMeta?.lastSyncedAt && (!lastSyncedAt || syncMeta.lastSyncedAt > lastSyncedAt)) {
        lastSyncedAt = syncMeta.lastSyncedAt
      }
      const hasPendingPrefs = Boolean(
        pendingPrefs &&
          pendingPrefs.account === expectedAccount &&
          (pendingPrefs.status === "pending" || pendingPrefs.status === "auth_paused"),
      )
      const hasPrefsConflict = Boolean(
        pendingPrefs && pendingPrefs.account === expectedAccount && pendingPrefs.status === "conflict",
      )
      const summary = {
        ...summarizeQueue(items, { isOffline, lastSyncedAt, lastError }),
        pendingPreferences: hasPendingPrefs,
        preferencesConflict: hasPrefsConflict,
      }
      syncStateHandler?.(summary)
      for (const listener of statusListeners) {
        try {
          listener(summary)
        } catch { /* Ignore subscriber errors. */ }
      }
      return summary
    } catch {
      return null
    }
  }

  function clearRetryTimer() {
    if (retryTimerId !== null) {
      clearTimer(retryTimerId)
      retryTimerId = null
    }
  }

  function scheduleNextRetry(items) {
    clearRetryTimer()
    if (disposed) return
    const currentNow = now()
    let earliest = Infinity
    for (const item of items) {
      if (item.status === QUEUE_STATUS.RETRYING && item.nextRetryAt > 0) {
        earliest = Math.min(earliest, item.nextRetryAt)
      }
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.max(10, earliest - currentNow)
    retryTimerId = setTimer(() => {
      retryTimerId = null
      if (!disposed) void flushQueue({ reason: "timer" })
    }, delay)
  }

  async function withAccountExclusiveLock(task) {
    const locks = getLocks()
    if (locks && typeof locks.request === "function") {
      let acquired = false
      let result = null
      await locks.request(accountLockName, { ifAvailable: true }, async (lock) => {
        if (!lock) return
        acquired = true
        result = await task()
      })
      return { acquired, result }
    }

    const storage = getLocalStorage()
    const token = createRoutineId()
    const currentNow = now()
    try {
      const existingRaw = storage?.getItem(accountLockKey)
      if (existingRaw) {
        const existing = JSON.parse(existingRaw)
        if (existing?.expiresAt > currentNow) {
          return { acquired: false, result: null }
        }
      }
      storage?.setItem(accountLockKey, JSON.stringify({ token, expiresAt: currentNow + ACCOUNT_LOCK_TTL_MS }))
      const confirmed = JSON.parse(storage?.getItem(accountLockKey) ?? "null")
      if (storage && confirmed?.token !== token) {
        return { acquired: false, result: null }
      }
    } catch { /* Proceed with single-tab serialization if localStorage unavailable. */ }

    try {
      const result = await task()
      return { acquired: true, result }
    } finally {
      try {
        const current = JSON.parse(storage?.getItem(accountLockKey) ?? "null")
        if (current?.token === token) storage?.removeItem(accountLockKey)
      } catch { /* Ignore cleanup failure. */ }
    }
  }

  async function withAccountWriteLock(task) {
    const locks = getLocks()
    if (locks && typeof locks.request === "function") {
      let result
      await locks.request(accountWriteLockName, async () => {
        result = await task()
      })
      return result
    }
    return task()
  }

  async function runFlushPassUnlocked({ manual = false, resumeAuthPaused = false } = {}) {
    assertSessionNotKnownExpired()
    await backend.resetStaleSyncingItems(now())
    if (resumeAuthPaused) {
      await backend.resumeAuthPausedItems(now())
    }

    const items = await backend.listQueue()
    assertActive()

    const currentNow = now()
    let uploadedCount = 0
    let failedCount = 0
    let sourceDeletedCount = 0
    let authBlocked = false
    let transientError = false

    for (const item of items) {
      assertSessionNotKnownExpired()
      if (item.accountId !== expectedAccount) {
        const error = new Error("队列记录归属账号不匹配，已阻止跨账号提交。")
        error.status = 409
        error.code = "ACCOUNT_MISMATCH"
        throw error
      }

      if (item.status === QUEUE_STATUS.SOURCE_DELETED) continue
      if (item.status === QUEUE_STATUS.AUTH_PAUSED && !resumeAuthPaused) continue
      if (item.status === QUEUE_STATUS.FAILED && !manual) continue
      if (item.status === QUEUE_STATUS.RETRYING && !manual && item.nextRetryAt > currentNow) continue

      // Atomically freeze this entry in IndexedDB BEFORE sending HTTP request so neither
      // this tab nor any sibling tab can silently mutate its payload while in-flight or after lost response.
      const frozen = await backend.markQueueItemSubmitting(item.queueId, now())
      if (!frozen) continue
      const sentRound = structuredClone(frozen.round)
      const sentFingerprint = computeQueueRoundFingerprint(sentRound)
      await emitSyncState()

      try {
        suppressImmediateCloudAuthCallback = true
        const reviews = await cloud.saveRoundReview(frozen.routineId, sentRound)
        suppressImmediateCloudAuthCallback = false
        assertActive()
        isOffline = false
        lastError = null

        // Compare-and-delete: NEVER unconditionally delete if local stored payload somehow diverged!
        const completion = await backend.completeQueueItemIfUnchanged(frozen.queueId, sentFingerprint, now())
        if (completion.diverged) {
          failedCount += 1
          lastError = completion.current?.lastError || "补传确认期间本机内容发生变更，已保留队列项。"
        } else {
          await backend.updateRoutineReviews(frozen.routineId, reviews)
          uploadedCount += 1
        }
      } catch (error) {
        suppressImmediateCloudAuthCallback = false
        if (disposed || error?.code === "SESSION_DISPOSED") {
          return { uploadedCount, failedCount, sourceDeletedCount, authBlocked: true, transientError: false }
        }

        if (isAuthFailureError(error) || error?.code === "SESSION_EXPIRED_LOCAL") {
          authBlocked = true
          lastError = error.message
          await backend.updateQueueItem(frozen.queueId, (current) => ({
            ...current,
            status: QUEUE_STATUS.AUTH_PAUSED,
            submittedOnce: true,
            lastError: error.message,
            lastStatus: error.status ?? 401,
            updatedAt: now(),
          }))
          await emitSyncState()
          handleAuthFailure({ status: error.status ?? 401, code: error.code ?? "UNAUTHORIZED" })
          break
        }

        if (isSourceDeletedError(error)) {
          sourceDeletedCount += 1
          await backend.updateQueueItem(frozen.queueId, (current) => ({
            ...current,
            status: QUEUE_STATUS.SOURCE_DELETED,
            submittedOnce: true,
            lastError: "远端源套路已删除，请选择恢复另存为新套路或导出 JSON 备份。",
            lastStatus: 404,
            updatedAt: now(),
          }))
          continue
        }

        if (isTransientNetworkError(error)) {
          transientError = true
          if (error.code === "NETWORK_ERROR" || error.status === 0 || error.status === 502 || error.status === 504) {
            isOffline = true
          }
          const nextAttempts = (frozen.attempts ?? 0) + 1
          const exhausted = nextAttempts >= maxAutoAttempts
          const delayIndex = Math.min(nextAttempts - 1, retryDelaysMs.length - 1)
          const retryDelay = retryDelaysMs[Math.max(0, delayIndex)] ?? 5_000
          const nextStatus = exhausted ? QUEUE_STATUS.FAILED : QUEUE_STATUS.RETRYING
          if (exhausted) failedCount += 1
          lastError = error.message
          await backend.updateQueueItem(frozen.queueId, (current) => ({
            ...current,
            attempts: nextAttempts,
            submittedOnce: true,
            status: nextStatus,
            nextRetryAt: exhausted ? 0 : now() + retryDelay,
            lastError: error.message,
            lastStatus: error.status ?? 0,
            updatedAt: now(),
          }))
          if (isOffline) break
          continue
        }

        failedCount += 1
        lastError = error.message
        await backend.updateQueueItem(frozen.queueId, (current) => ({
          ...current,
          attempts: (current.attempts ?? 0) + 1,
          submittedOnce: true,
          status: QUEUE_STATUS.FAILED,
          nextRetryAt: 0,
          lastError: error.message,
          lastStatus: error.status ?? 400,
          updatedAt: now(),
        }))
      }
    }

    const prefsSync = await withAccountWriteLock(() => syncPendingPreferences({ resumeAuthPaused }))
    if (prefsSync.authBlocked) authBlocked = true
    if (prefsSync.transientError) transientError = true

    const remaining = await backend.listQueue()
    scheduleNextRetry(remaining)
    await emitSyncState()
    if (uploadedCount > 0 || sourceDeletedCount > 0 || prefsSync.synced) {
      notifyLocalChange()
    }

    return {
      uploadedCount,
      failedCount,
      sourceDeletedCount,
      remainingCount: remaining.length,
      preferencesSynced: Boolean(prefsSync.synced),
      preferencesConflict: Boolean(prefsSync.conflict),
      authBlocked,
      transientError,
    }
  }

  async function runSingleFlushPass({ manual = false, resumeAuthPaused = false, alreadyHoldingLock = false } = {}) {
    assertSessionNotKnownExpired()
    if (alreadyHoldingLock) {
      return runFlushPassUnlocked({ manual, resumeAuthPaused })
    }
    const lockOutcome = await withAccountExclusiveLock(() => runFlushPassUnlocked({ manual, resumeAuthPaused }))
    if (!lockOutcome.acquired) {
      const remaining = await backend.listQueue().catch(() => [])
      return {
        lockedByOtherTab: true,
        uploadedCount: 0,
        failedCount: 0,
        sourceDeletedCount: 0,
        remainingCount: remaining.length,
        authBlocked: false,
        transientError: false,
      }
    }
    return lockOutcome.result
  }

  async function flushQueue({ manual = false, resumeAuthPaused = false, alreadyHoldingLock = false } = {}) {
    if (disposed) {
      return {
        disposed: true,
        uploadedCount: 0,
        failedCount: 0,
        sourceDeletedCount: 0,
        remainingCount: 0,
        authBlocked: true,
        transientError: false,
      }
    }

    if (alreadyHoldingLock) {
      return runSingleFlushPass({ manual, resumeAuthPaused, alreadyHoldingLock: true })
    }

    if (activeFlushPromise) {
      flushAgainRequested = true
      return activeFlushPromise
    }

    activeFlushPromise = (async () => {
      try {
        const total = await runSingleFlushPass({ manual, resumeAuthPaused })
        while (flushAgainRequested && !disposed && !total?.authBlocked && !total?.transientError) {
          flushAgainRequested = false
          const next = await runSingleFlushPass({ manual: false, resumeAuthPaused: false })
          total.uploadedCount += next?.uploadedCount ?? 0
          total.failedCount += next?.failedCount ?? 0
          total.sourceDeletedCount += next?.sourceDeletedCount ?? 0
          total.remainingCount = next?.remainingCount ?? total.remainingCount
          total.authBlocked = Boolean(total.authBlocked || next?.authBlocked)
          total.transientError = Boolean(total.transientError || next?.transientError)
        }
        return total
      } finally {
        flushAgainRequested = false
        activeFlushPromise = null
      }
    })()

    return activeFlushPromise
  }

  async function listRoutines() {
    assertSessionNotKnownExpired()
    try {
      const items = await cloud.listRoutines()
      assertActive()
      isOffline = false
      lastError = null
      lastSyncedAt = now()
      await backend.replaceRoutines(items, lastSyncedAt)
      assertActive()
      const queueItems = await backend.listQueue()
      assertActive()
      await emitSyncState()
      return overlayQueueOnRoutines(items, queueItems)
    } catch (error) {
      if (disposed || error?.code === "SESSION_DISPOSED" || error?.code === "SESSION_EXPIRED_LOCAL") throw error
      if (isAuthFailureError(error)) throw error
      if (!isTransientNetworkError(error)) throw error

      assertSessionNotKnownExpired()
      isOffline = true
      lastError = error.message
      const [cached, queueItems] = await Promise.all([backend.readRoutines(), backend.listQueue()])
      assertActive()
      await emitSyncState()
      return overlayQueueOnRoutines(cached, queueItems)
    }
  }

  async function saveRoutine(value, opts = {}) {
    assertSessionNotKnownExpired()
    try {
      const saved = await cloud.saveRoutine(value, opts)
      assertActive()
      isOffline = false
      lastError = null
      await backend.upsertRoutine(saved)
      assertActive()
      notifyLocalChange()
      await emitSyncState()
      return saved
    } catch (error) {
      if (disposed || error?.code === "SESSION_DISPOSED" || error?.code === "SESSION_EXPIRED_LOCAL") throw error
      if (isAuthFailureError(error)) throw error
      if (isTransientNetworkError(error)) {
        isOffline = true
        lastError = error.message
        await emitSyncState()
        const isUpdate = Boolean(value?.id) && !opts?.newId
        const offlineError = new Error(
          isUpdate
            ? "当前处于离线状态，套路修改已安全保留在当前账号的本机草稿中，不会覆盖云端。请恢复联网后再保存（如云端已有更新，届时可选择另存一条）。"
            : "当前处于离线状态，新建套路已安全保留在当前账号的本机草稿中。请恢复联网后再保存到云端。",
        )
        offlineError.status = 0
        offlineError.code = "OFFLINE_DRAFT_SAVED"
        throw offlineError
      }
      throw error
    }
  }

  async function saveRoundReview(routineId, roundInput) {
    assertSessionNotKnownExpired()
    const round = validateRoundReview(roundInput)
    if (!round) {
      throw new Error("请检查本局复盘内容。")
    }

    const cachedRoutines = await backend.readRoutines()
    assertActive()
    const targetRoutine = cachedRoutines.find((item) => item.id === routineId) ?? null
    const routineSnapshot = sanitizeRoutineSnapshot(targetRoutine)
    const queueId = queueIdForRound(round.id)

    await withAccountWriteLock(async () => {
      assertSessionNotKnownExpired()
      const existingQueueItem = await backend.getQueueItem(queueId)
      assertActive()
      if (!existingQueueItem) {
        const timestamp = now()
        await backend.putQueueItem({
          queueId,
          kind: "append_round",
          accountId: expectedAccount,
          routineId,
          roundId: round.id,
          round,
          routineSnapshot,
          status: QUEUE_STATUS.PENDING,
          submittedOnce: false,
          submittedFingerprint: null,
          attempts: 0,
          nextRetryAt: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
          lastError: null,
          lastStatus: null,
        })
      }
    })
    assertActive()
    notifyLocalChange()
    await emitSyncState()

    if (isNavigatorOnline()) {
      const flushResult = await flushQueue({ manual: false })
      assertActive()
      if (flushResult?.authBlocked) {
        const error = new Error("当前账号会话已过期，这条实战记录已安全保存在本机待传队列，请重新登录原账号后自动补传。")
        error.status = 401
        error.code = "AUTH_PAUSED_QUEUED"
        throw error
      }
    } else {
      isOffline = true
      await emitSyncState()
    }

    const [latestRoutines, latestQueue] = await Promise.all([backend.readRoutines(), backend.listQueue()])
    assertActive()
    const latestRoutine = latestRoutines.find((item) => item.id === routineId)
    const pendingForRoutine = latestQueue
      .filter((entry) => entry.routineId === routineId)
      .map((entry) => entry.round)
    return mergeReviewsById(latestRoutine?.reviews ?? targetRoutine?.reviews ?? [], pendingForRoutine)
  }

  /**
   * Atomically edit a locally queued round ONLY if it has NEVER been submitted to the server
   * (strictly serialized against markQueueItemSubmitting across all tabs via IndexedDB readwrite tx).
   */
  async function editUnsubmittedQueuedRound(routineId, roundId, transformRound) {
    const queueId = queueIdForRound(roundId)
    let matchedQueued = false
    await backend.updateQueueItem(queueId, (current) => {
      matchedQueued = true
      if (isQueueItemFrozenForEdit(current)) {
        const error = new Error(
          "该条实战已发起上传或正在补传，为防止与云端已提交版本冲突或丢失修改，请等待同步完成后再编辑小结或回球率。",
        )
        error.status = 409
        error.code = "QUEUED_ROUND_SUBMITTED"
        throw error
      }
      const updatedRound = transformRound(current.round)
      return {
        ...current,
        round: updatedRound,
        updatedAt: now(),
      }
    })
    if (!matchedQueued) return null
    notifyLocalChange()
    await emitSyncState()
    const [latestRoutines, latestQueue] = await Promise.all([backend.readRoutines(), backend.listQueue()])
    const base = latestRoutines.find((item) => item.id === routineId)?.reviews ?? []
    const pendingForRoutine = latestQueue.filter((entry) => entry.routineId === routineId).map((entry) => entry.round)
    return mergeReviewsById(base, pendingForRoutine)
  }

  async function updateRoundSummary(routineId, roundId, previous, summary) {
    assertSessionNotKnownExpired()
    const localUpdated = await editUnsubmittedQueuedRound(routineId, roundId, (round) => {
      const nextList = changeRoundSummary([round], roundId, previous, summary)
      return nextList[0]
    })
    if (localUpdated !== null) return localUpdated

    try {
      const reviews = await cloud.updateRoundSummary(routineId, roundId, previous, summary)
      assertActive()
      await backend.updateRoutineReviews(routineId, reviews)
      notifyLocalChange()
      return reviews
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，已同步实战记录的小结修改需在联网后保存。")
      }
      throw error
    }
  }

  async function updateRoundLastReply(routineId, roundId, index, previous, rate) {
    assertSessionNotKnownExpired()
    const localUpdated = await editUnsubmittedQueuedRound(routineId, roundId, (round) => {
      const nextList = changeRoundLastReply([round], roundId, index, previous, rate)
      return nextList[0]
    })
    if (localUpdated !== null) return localUpdated

    try {
      const reviews = await cloud.updateRoundLastReply(routineId, roundId, index, previous, rate)
      assertActive()
      await backend.updateRoutineReviews(routineId, reviews)
      notifyLocalChange()
      return reviews
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，已同步实战记录的回球率修改需在联网后保存。")
      }
      throw error
    }
  }

  async function setRoutineCategories(items, category) {
    assertSessionNotKnownExpired()
    try {
      await cloud.setRoutineCategories(items, category)
      assertActive()
      await listRoutines().catch(() => {})
      notifyLocalChange()
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，批量分类修改需在联网后执行。")
      }
      throw error
    }
  }

  function buildUnsyncedDeleteError(blockingEntries) {
    const count = blockingEntries.length
    let message
    if (blockingEntries.some((entry) => entry.status === QUEUE_STATUS.FAILED)) {
      message = `这条套路有 ${count} 条尚未同步成功的本地实战记录（补传失败）。请先点击「立即重试」同步、导出 JSON 备份或处理待传记录后再删除，避免数据丢失。`
    } else if (blockingEntries.some((entry) => entry.status === QUEUE_STATUS.AUTH_PAUSED)) {
      message = `这条套路有 ${count} 条待重新登录后补传的本地实战记录。请先重新登录完成同步或导出 JSON 备份后再删除。`
    } else if (blockingEntries.some((entry) => entry.status === QUEUE_STATUS.SOURCE_DELETED)) {
      message = "这条套路存在待恢复或导出的本地离线实战记录，请先在同步提示栏处理后再删除。"
    } else if (!isNavigatorOnline() || isOffline) {
      message = `当前处于离线状态，且这条套路有 ${count} 条本地待补传实战记录。请恢复联网并完成同步（或先导出 JSON 备份）后再删除。`
    } else {
      message = `这条套路有 ${count} 条本地待补传实战记录尚未同步到云端。请先完成同步（或先导出 JSON 备份）后再删除，避免版本冲突与数据丢失。`
    }
    const error = new Error(message)
    error.status = 409
    error.code = "LOCAL_UNSYNCED_REVIEWS"
    return error
  }

  async function deleteRoutine(item) {
    assertSessionNotKnownExpired()
    if (!item?.id) {
      throw new Error("请从套路库重新打开这条套路后再删除。")
    }
    if (activeFlushPromise) {
      await activeFlushPromise.catch(() => {})
      assertSessionNotKnownExpired()
    }

    try {
      const lockOutcome = await withAccountExclusiveLock(() =>
        withAccountWriteLock(async () => {
          assertSessionNotKnownExpired()
          const queueItems = await backend.listQueue()
          assertActive()
          const blocking = queueItems.filter((entry) => entry.routineId === item.id)
          if (blocking.length > 0) {
            throw buildUnsyncedDeleteError(blocking)
          }
          await cloud.deleteRoutine(item)
          assertActive()
          await backend.deleteRoutineById(item.id)
        }),
      )

      if (!lockOutcome.acquired) {
        const queueItems = await backend.listQueue().catch(() => [])
        const blocking = queueItems.filter((entry) => entry.routineId === item.id)
        if (blocking.length > 0) {
          throw buildUnsyncedDeleteError(blocking)
        }
        const busyError = new Error("当前账号正在同步实战记录，请稍候同步完成后再删除。")
        busyError.status = 409
        busyError.code = "SYNC_IN_PROGRESS"
        throw busyError
      }

      notifyLocalChange()
      await emitSyncState()
      routineTrashedHandler?.(item)
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，删除云端套路需在联网后执行。")
      }
      throw error
    }
  }

  async function listTrashedRoutines() {
    assertSessionNotKnownExpired()
    try {
      const result = await cloud.listTrashedRoutines()
      assertActive()
      isOffline = false
      return result
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，查看回收站需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function restoreTrashedRoutine(item) {
    assertSessionNotKnownExpired()
    try {
      const restored = await cloud.restoreTrashedRoutine(item)
      assertActive()
      isOffline = false
      await backend.upsertRoutine(restored)
      assertActive()
      notifyLocalChange()
      await emitSyncState()
      return restored
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，恢复回收站套路需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function permanentlyDeleteTrashedRoutine(item) {
    assertSessionNotKnownExpired()
    try {
      const result = await cloud.permanentlyDeleteTrashedRoutine(item)
      assertActive()
      isOffline = false
      return result
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，彻底删除回收站套路需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function emptyTrash() {
    assertSessionNotKnownExpired()
    try {
      const result = await cloud.emptyTrash()
      assertActive()
      isOffline = false
      return result
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，清空回收站需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function exportAccountArchive() {
    assertSessionNotKnownExpired()
    try {
      const data = await cloud.exportAccountArchive()
      assertActive()
      isOffline = false
      const date = new Date(now()).toLocaleDateString("sv-SE")
      return {
        filename: `tt-tactics-account-export-${date}.json`,
        libraryFilename: `tt-tactics-routine-library-${date}.json`,
        data,
        json: JSON.stringify(data, null, 2),
        libraryJson: JSON.stringify(data.routineLibrary, null, 2),
        summary: data.summary ?? {
          activeRoutineCount: data.routineLibrary?.routines?.length ?? 0,
          trashedRoutineCount: data.trashedRoutines?.length ?? 0,
          reviewCount: 0,
        },
      }
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，导出云端完整账号数据需在联网后执行；您可在离线队列中导出本机备份。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function getAccountDeletionStatus() {
    assertSessionNotKnownExpired()
    try {
      const status = await cloud.getAccountDeletionStatus()
      assertActive()
      isOffline = false
      return status
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，查询账号注销状态需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function requestAccountDeletion(payload) {
    assertSessionNotKnownExpired()
    try {
      const status = await cloud.requestAccountDeletion(payload)
      assertActive()
      isOffline = false
      return status
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，申请注销账号需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function cancelAccountDeletion() {
    assertSessionNotKnownExpired()
    try {
      const status = await cloud.cancelAccountDeletion()
      assertActive()
      isOffline = false
      return status
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        const offlineError = new Error("当前处于离线状态，撤销注销申请需在联网后执行。")
        offlineError.status = 0
        offlineError.code = "OFFLINE_UNAVAILABLE"
        throw offlineError
      }
      throw error
    }
  }

  async function importRoutineLibraryDetailed(backup, importId) {
    assertSessionNotKnownExpired()
    try {
      const result = await cloud.importRoutineLibraryDetailed(backup, importId)
      assertActive()
      await listRoutines().catch(() => {})
      notifyLocalChange()
      return result
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，导入到云端套路库需在联网后执行。")
      }
      throw error
    }
  }

  async function restoreRoutineLibrary(backup, importId) {
    const result = await importRoutineLibraryDetailed(backup, importId)
    return result.count
  }

  async function syncPendingPreferences({ resumeAuthPaused = false } = {}) {
    if (disposed) return { synced: false, conflict: false, authBlocked: false, transientError: false }
    const pending = await backend.readMeta("pendingPreferences").catch(() => null)
    if (!pending || pending.account !== expectedAccount || !pending.values) {
      return { synced: false, conflict: false, authBlocked: false, transientError: false }
    }
    if (pending.status === "conflict") {
      return { synced: false, conflict: true, authBlocked: false, transientError: false }
    }
    if (pending.status === "auth_paused" && !resumeAuthPaused) {
      return { synced: false, conflict: false, authBlocked: true, transientError: false }
    }
    try {
      const cached = await backend.readMeta("preferences")
      const base = buildEffectivePreferencesSnapshot(cached, null)
      const saved = await cloud.preferencesAdapter.write(
        { ...base, revision: pending.baseRevision },
        pending.values,
      )
      assertActive()
      isOffline = false
      await backend.writeMeta("preferences", { ...saved, cachedAt: now() })
      await backend.writeMeta("pendingPreferences", null)
      notifyPreferences(saved)
      return { synced: true, conflict: false, authBlocked: false, transientError: false, snapshot: saved }
    } catch (error) {
      if (disposed || error?.code === "SESSION_DISPOSED") {
        return { synced: false, conflict: false, authBlocked: true, transientError: false }
      }
      if (await recordPreferenceConflict(error, pending)) {
        return { synced: false, conflict: true, authBlocked: false, transientError: false }
      }
      if (isAuthFailureError(error)) {
        await backend.writeMeta("pendingPreferences", { ...pending, status: "auth_paused", updatedAt: now() })
        return { synced: false, conflict: false, authBlocked: true, transientError: false }
      }
      if (isTransientNetworkError(error)) {
        isOffline = true
        return { synced: false, conflict: false, authBlocked: false, transientError: true }
      }
      return { synced: false, conflict: false, authBlocked: false, transientError: false }
    }
  }

  async function recordPreferenceConflict(error, pending) {
    if (error?.status !== 409 || error.code === "ACCOUNT_MISMATCH" || !error.current) return false
    const remote = normalizePreferenceSnapshot(error.current)
    if (!remote || remote.account !== expectedAccount) return false
    const conflicted = {
      ...pending,
      status: "conflict",
      remoteCurrent: remote,
      message: error.message,
      updatedAt: now(),
    }
    await backend.writeMeta("preferences", { ...remote, cachedAt: now() })
    await backend.writeMeta("pendingPreferences", conflicted)
    notifyPreferences(buildEffectivePreferencesSnapshot(remote, conflicted))
    return true
  }

  const preferencesAdapter = {
    load() {
      return withAccountWriteLock(async () => {
        assertSessionNotKnownExpired()
        const pending = await backend.readMeta("pendingPreferences")
        try {
          const data = await cloud.preferencesAdapter.load()
          assertActive()
          isOffline = false
          await backend.writeMeta("preferences", { ...data, cachedAt: now() })
          if (pending?.status === "pending") {
            const synced = await syncPendingPreferences()
            assertActive()
            await emitSyncState()
            if (synced.synced) return synced.snapshot
            return buildEffectivePreferencesSnapshot(data, await backend.readMeta("pendingPreferences"))
          }
          return buildEffectivePreferencesSnapshot(data, pending)
        } catch (error) {
          if (!isTransientNetworkError(error) || disposed) throw error
          isOffline = true
          const cached = await backend.readMeta("preferences")
          assertActive()
          return buildEffectivePreferencesSnapshot(cached, pending)
        }
      })
    },
    write(base, patchOrGroups) {
      return withAccountWriteLock(async () => {
        assertSessionNotKnownExpired()
        if (base?.account !== expectedAccount) throw new Error("账号已切换，请重新打开设置。")
        const [cached, pending] = await Promise.all([
          backend.readMeta("preferences"),
          backend.readMeta("pendingPreferences"),
        ])
        assertActive()
        if (pending?.status === "conflict") {
          return buildEffectivePreferencesSnapshot(cached, pending)
        }
        const { changes } = normalizePreferencePatch(base, patchOrGroups)
        const pendingRecord = {
          account: expectedAccount,
          baseRevision: pending?.baseRevision ?? base.revision,
          values: { ...pending?.values, ...changes },
          status: "pending",
          updatedAt: now(),
        }

        try {
          const data = await cloud.preferencesAdapter.write(
            { ...base, revision: pendingRecord.baseRevision },
            pendingRecord.values,
          )
          assertActive()
          isOffline = false
          await backend.writeMeta("preferences", { ...data, cachedAt: now() })
          await backend.writeMeta("pendingPreferences", null)
          notifyPreferences(data)
          notifyLocalChange()
          await emitSyncState()
          return data
        } catch (error) {
          if (disposed || error?.code === "SESSION_DISPOSED") throw error
          if (await recordPreferenceConflict(error, pendingRecord)) {
            await emitSyncState()
            error.current = buildEffectivePreferencesSnapshot(error.current, await backend.readMeta("pendingPreferences"))
            throw error
          }
          if (!isTransientNetworkError(error)) throw error
          isOffline = true
          await backend.writeMeta("pendingPreferences", pendingRecord)
          const effective = buildEffectivePreferencesSnapshot(cached, pendingRecord)
          notifyPreferences(effective)
          notifyLocalChange()
          await emitSyncState()
          return effective
        }
      })
    },
    resolveConflict(strategy) {
      return withAccountWriteLock(async () => {
        assertSessionNotKnownExpired()
        const [cached, pending] = await Promise.all([
          backend.readMeta("preferences"),
          backend.readMeta("pendingPreferences"),
        ])
        assertActive()
        const remote = buildEffectivePreferencesSnapshot(cached, null)
        if (pending?.status !== "conflict" || pending.account !== expectedAccount) return remote
        let accepted = remote
        if (strategy === "overwrite_remote") {
          try {
            accepted = await cloud.preferencesAdapter.write(remote, pending.values)
          } catch (error) {
            if (!disposed && await recordPreferenceConflict(error, pending)) {
              await emitSyncState()
              error.current = buildEffectivePreferencesSnapshot(error.current, await backend.readMeta("pendingPreferences"))
            }
            throw error
          }
        }
        assertActive()
        await backend.writeMeta("preferences", { ...accepted, cachedAt: now() })
        await backend.writeMeta("pendingPreferences", null)
        notifyPreferences(accepted)
        notifyLocalChange()
        await emitSyncState()
        return accepted
      })
    },
    subscribe(listener) {
      if (typeof listener !== "function") return () => {}
      prefListeners.add(listener)
      return () => {
        prefListeners.delete(listener)
      }
    },
  }

  async function restoreDeletedRoutineAsNew(routineId) {
    assertSessionNotKnownExpired()
    const items = (await backend.listQueue()).filter(
      (entry) => entry.routineId === routineId && entry.status === QUEUE_STATUS.SOURCE_DELETED,
    )
    assertActive()
    if (!items.length) {
      return { restoredCount: 0, recoveredRounds: 0, alreadyImported: false }
    }

    const snapshot = items.find((entry) => entry.routineSnapshot)?.routineSnapshot ?? null
    if (!snapshot) {
      throw new Error("缺少原套路缓存快照，无法自动重建套路，请先使用「导出 JSON 备份」保存实战记录。")
    }

    const rounds = items.map((entry) => entry.round)
    const mergedReviews = mergeReviewsById(snapshot.reviews, rounds)
    const restoredRoutine = {
      ...snapshot,
      title: (snapshot.title?.trim() || "已恢复套路").slice(0, 60).trim() || "已恢复套路",
      reviews: mergedReviews,
    }
    const backupJson = exportRoutineLibrary([restoredRoutine])
    const sortedRoundIds = [...new Set(rounds.map((r) => r.id))].sort()
    const importId = await deriveDeterministicUuid(SOURCE_DELETED_IMPORT_NS, [
      expectedAccount,
      routineId,
      sortedRoundIds,
    ])
    assertActive()

    const result = await cloud.importRoutineLibraryDetailed(backupJson, importId)
    assertActive()
    if (result.count !== 1) {
      throw new Error("云端未确认恢复结果，已保留本地待恢复记录，请重试。")
    }

    for (const item of items) {
      await backend.deleteQueueItem(item.queueId)
    }
    await listRoutines().catch(() => {})
    notifyLocalChange()
    await emitSyncState()

    return {
      restoredCount: 1,
      recoveredRounds: items.length,
      alreadyImported: Boolean(result.alreadyImported),
      importId,
    }
  }

  async function buildRecoveryBackupJson(routineId) {
    assertActive()
    const items = (await backend.listQueue()).filter(
      (entry) => entry.routineId === routineId && entry.status === QUEUE_STATUS.SOURCE_DELETED,
    )
    if (!items.length) return null
    const snapshot = items.find((entry) => entry.routineSnapshot)?.routineSnapshot ?? null
    const rounds = items.map((entry) => entry.round)
    const date = new Date(now()).toLocaleDateString("sv-SE")
    if (snapshot) {
      const mergedRoutine = {
        ...snapshot,
        title: (snapshot.title?.trim() || "已恢复套路").slice(0, 60).trim() || "已恢复套路",
        reviews: mergeReviewsById(snapshot.reviews, rounds),
      }
      return {
        filename: `tt-tactics-recovered-${date}.json`,
        format: "routine-library",
        roundCount: rounds.length,
        json: exportRoutineLibrary([mergedRoutine]),
      }
    }
    return {
      filename: `tt-tactics-offline-rounds-${date}.json`,
      format: "rounds-fallback",
      roundCount: rounds.length,
      json: JSON.stringify(
        {
          format: "tt-tactics/offline-rounds",
          version: 1,
          routineId,
          rounds,
        },
        null,
        2,
      ),
    }
  }

  async function discardQueueItems(queueIds) {
    assertActive()
    for (const id of queueIds) {
      await backend.deleteQueueItem(id)
    }
    notifyLocalChange()
    await emitSyncState()
  }

  async function discardDeletedRoutineGroup(routineId) {
    assertActive()
    const items = (await backend.listQueue()).filter(
      (entry) => entry.routineId === routineId && entry.status === QUEUE_STATUS.SOURCE_DELETED,
    )
    await discardQueueItems(items.map((item) => item.queueId))
    return items.length
  }

  async function getSyncStatus() {
    if (disposed) {
      return summarizeQueue([], { isOffline: true, lastSyncedAt, lastError })
    }
    const [items, syncMeta] = await Promise.all([
      backend.listQueue(),
      backend.readMeta("syncState").catch(() => null),
    ])
    return summarizeQueue(items, {
      isOffline,
      lastSyncedAt: syncMeta?.lastSyncedAt ?? lastSyncedAt,
      lastError,
    })
  }

  /**
   * Fail-closed inspection of all local account data (routines cache, offline queue, drafts)
   * with a deterministic snapshotHash for logout verification across tabs.
   * NEVER swallows IndexedDB read failures!
   */
  async function inspectUnsyncedChanges() {
    const [cachedRoutines, queueItems, pendingPreferences] = await Promise.all([
      backend.readRoutines(),
      backend.listQueue(),
      backend.readMeta("pendingPreferences"),
    ])
    const syncMeta = await backend.readMeta("syncState").catch(() => null)
    const draftsInfo = inspectWebDrafts(expectedAccount, getLocalStorage())
    const syncStatus = summarizeQueue(queueItems, {
      isOffline,
      lastSyncedAt: syncMeta?.lastSyncedAt ?? lastSyncedAt,
      lastError,
    })

    const cachedIds = new Set(cachedRoutines.map((r) => r.id))
    let orphanWithoutSnapshotCount = 0
    for (const entry of queueItems) {
      if (!cachedIds.has(entry.routineId) && !entry.routineSnapshot) {
        orphanWithoutSnapshotCount += 1
      }
    }

    const exportBlockers = buildExportBlockers({ orphanWithoutSnapshotCount, draftsInfo })
    if (pendingPreferences) exportBlockers.push("套路备份不包含尚未同步的球员设置或接法偏好。请先同步或处理冲突。")
    const queueFingerprint = computeQueueListFingerprint(queueItems)
    const snapshotHash = await computeLocalSnapshotHash(cachedRoutines, queueItems, draftsInfo, pendingPreferences ?? null)

    return {
      ...syncStatus,
      cachedRoutineCount: cachedRoutines.length,
      draftsInfo,
      orphanWithoutSnapshotCount,
      exportBlockers,
      canExportCompletely: exportBlockers.length === 0,
      hasUnsynced: syncStatus.totalCount > 0 || draftsInfo.hasUnsaved || Boolean(pendingPreferences),
      pendingPreferences: pendingPreferences ?? null,
      queueFingerprint,
      snapshotHash,
    }
  }

  /**
   * Fail-closed complete local export builder:
   * - Propagates IndexedDB read errors instead of silently exporting empty data.
   * - Refuses to pretend export is complete when snapshot-less orphan queue items,
   *   incomplete partial drafts, or unreadable drafts exist!
   */
  async function buildFullLocalExportJson() {
    if (await backend.readMeta("pendingPreferences")) {
      throw new Error("套路备份不包含待同步的球员设置或接法偏好。请先同步或处理冲突。")
    }
    let cachedRoutines
    let queueItems
    try {
      ;[cachedRoutines, queueItems] = await Promise.all([
        backend.readRoutines(),
        backend.listQueue(),
      ])
    } catch (cause) {
      const error = new Error("无法完整读取本机账号缓存或待传队列，已中止导出并保留本机数据。")
      error.code = "EXPORT_READ_FAILED"
      error.cause = cause
      throw error
    }

    const draftsInfo = inspectWebDrafts(expectedAccount, getLocalStorage())
    if (draftsInfo.storageError || draftsInfo.unreadableCount > 0) {
      const error = new Error(
        "检测到无法读取或损坏的本机草稿，无法确认完整导出。已保留本机数据，请先检查或确认无需保留后再选择「放弃本机未同步变更并退出」。",
      )
      error.code = "INCOMPLETE_EXPORT_DRAFT"
      throw error
    }

    const byId = new Map()
    for (const item of cachedRoutines) {
      byId.set(item.id, structuredClone(item))
    }

    const orphanSnapshots = new Map()
    let orphanWithoutSnapshotCount = 0
    for (const entry of queueItems) {
      const existing = byId.get(entry.routineId)
      if (existing) {
        existing.reviews = mergeReviewsById(existing.reviews, [entry.round])
      } else if (entry.routineSnapshot) {
        const snap = orphanSnapshots.get(entry.routineId) ?? structuredClone(entry.routineSnapshot)
        snap.reviews = mergeReviewsById(snap.reviews, [entry.round])
        orphanSnapshots.set(entry.routineId, snap)
      } else {
        orphanWithoutSnapshotCount += 1
      }
    }

    if (orphanWithoutSnapshotCount > 0) {
      const error = new Error(
        `存在 ${orphanWithoutSnapshotCount} 条缺少原套路快照的待传实战，无法纳入标准 v1–v7 套路库备份。已保留本机数据，请先在「同步队列」中单独导出实战记录或处理后再退出。`,
      )
      error.code = "INCOMPLETE_EXPORT_ORPHAN"
      error.orphanWithoutSnapshotCount = orphanWithoutSnapshotCount
      throw error
    }

    if (draftsInfo.incompleteCount > 0) {
      const error = new Error(
        `存在 ${draftsInfo.incompleteCount} 份尚未选完线路的未保存草稿，标准 v1–v7 JSON 备份无法承载未完成草稿。为防止误删，已保留本机数据；请先补全保存，或确认无需保留后选择「放弃本机未同步变更并退出」。`,
      )
      error.code = "INCOMPLETE_EXPORT_DRAFT"
      error.incompleteDraftCount = draftsInfo.incompleteCount
      throw error
    }

    const routinesForExport = [
      ...byId.values(),
      ...orphanSnapshots.values(),
      ...draftsInfo.completeRoutines,
    ]
    const snapshotHash = await computeLocalSnapshotHash(cachedRoutines, queueItems, draftsInfo)
    const date = new Date(now()).toLocaleDateString("sv-SE")
    const json = routinesForExport.length
      ? exportRoutineLibrary(routinesForExport)
      : JSON.stringify({ format: "tt-tactics/routine-library", version: 1, routines: [] }, null, 2)

    return {
      filename: `tt-tactics-account-backup-${date}.json`,
      routineCount: routinesForExport.length,
      queuedReviewCount: queueItems.length,
      incompleteDraftCount: 0,
      snapshotHash,
      json,
    }
  }

  async function pauseQueueForAuthExpiry(reason = "登录会话已过期，待原账号重新登录后自动补传。") {
    if (disposed) return 0
    const items = await backend.listQueue().catch(() => [])
    let paused = 0
    for (const item of items) {
      if (
        item.status === QUEUE_STATUS.PENDING ||
        item.status === QUEUE_STATUS.SYNCING ||
        item.status === QUEUE_STATUS.RETRYING
      ) {
        await backend.updateQueueItem(item.queueId, (current) => ({
          ...current,
          status: QUEUE_STATUS.AUTH_PAUSED,
          lastError: reason,
          lastStatus: 401,
          updatedAt: now(),
        }))
        paused += 1
      }
    }
    await emitSyncState()
    return paused
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearRetryTimer()
    authMismatchHandler = () => {}
    syncStateHandler = () => {}
    routineTrashedHandler = () => {}
    statusListeners.clear()
    prefListeners.clear()
    cloud.dispose?.()
  }

  /**
   * Atomically verify drafts + IndexedDB queue against expected baseline and purge ONLY IF unchanged.
   * - Serialized across tabs with saveRoundReview enqueue via accountWriteLock (navigator.locks).
   * - IndexedDB check + clear executes in ONE single atomic readwrite transaction (purgeIfQueueMatches).
   * - Drafts check + clear executes synchronously via clearWebDraftsIfUnchanged.
   * - Disposes this storage handle before deleting DB so no delayed in-flight response can write back.
   */
  async function purgeLocalAccountDataIfUnchanged({
    expectedQueueFingerprint,
    expectedRawDrafts = {},
    expectedPendingPreferences = null,
  } = {}) {
    const storage = getLocalStorage()
    return withAccountWriteLock(async () => {
      const preDraftCheck = verifyWebDraftsMatch(expectedAccount, expectedRawDrafts, storage)
      if (!preDraftCheck.matched) {
        return {
          purged: false,
          queueChanged: false,
          draftsChanged: true,
          changedModes: preDraftCheck.changedModes,
        }
      }

      const pending = await backend.readMeta("pendingPreferences")
      if (canonicalStringify(pending ?? null) !== canonicalStringify(expectedPendingPreferences)) {
        return { purged: false, preferencesChanged: true }
      }

      const idbCheck = await backend.purgeIfQueueMatches(expectedQueueFingerprint)
      if (!idbCheck.cleared) {
        return {
          purged: false,
          queueChanged: true,
          draftsChanged: false,
          queueCount: idbCheck.queueCount,
        }
      }

      const draftClear = clearWebDraftsIfUnchanged(expectedAccount, expectedRawDrafts, storage)
      if (!draftClear.cleared) {
        return {
          purged: false,
          queueChanged: false,
          draftsChanged: true,
          changedModes: draftClear.changedModes,
        }
      }

      dispose()
      clearLastAccount(expectedAccount, storage)
      await backend.deleteAccountDatabase()
      return {
        purged: true,
        queueChanged: false,
        draftsChanged: false,
      }
    })
  }

  /**
   * Lock the local account after server sign-out succeeded while local changes were detected:
   * - Preserves all queued reviews (paused as AUTH_PAUSED) and local drafts untouched.
   * - Marks lastAccount expired (forbids offline reopen of old session).
   * - Immediately disposes this storage handle so no delayed HTTP response can write back.
   */
  async function lockLocalAccountAfterSignOut(
    reason = "服务端会话已登出，退出期间检测到新增本机变更；待传实战与草稿已锁定保留，请重新登录原账号。",
  ) {
    const storage = getLocalStorage()
    markAccountExpired(expectedAccount, storage, now)
    let pendingCount = 0
    try {
      const items = await backend.listQueue()
      pendingCount = items.length
      for (const item of items) {
        if (
          item.status === QUEUE_STATUS.PENDING ||
          item.status === QUEUE_STATUS.SYNCING ||
          item.status === QUEUE_STATUS.RETRYING
        ) {
          await backend.updateQueueItem(item.queueId, (current) => ({
            ...current,
            status: QUEUE_STATUS.AUTH_PAUSED,
            lastError: reason,
            lastStatus: 401,
            updatedAt: now(),
          }))
        }
      }
    } catch { /* Preserve whatever is in IndexedDB without deleting. */ }
    dispose()
    return { pendingCount }
  }

  async function purgeLocalAccountData() {
    dispose()
    const storage = getLocalStorage()
    clearWebDrafts(expectedAccount, storage)
    clearLastAccount(expectedAccount, storage)
    await backend.purgeAccountDatabase()
  }

  function subscribeRoutines(listener) {
    const win = targetWindow()
    const doc = targetDocument()
    const BC = BroadcastChannelImpl()
    let channel = null
    try {
      if (typeof BC === "function") channel = new BC(channelName)
    } catch { /* Visibility refresh remains available. */ }
    const wrapped = () => {
      if (!disposed) listener()
    }
    const visible = () => {
      if (!disposed && doc?.visibilityState === "visible") listener()
    }
    const onOnline = () => {
      if (!disposed) {
        isOffline = false
        void flushQueue({ manual: false }).then(() => listener()).catch(() => {})
      }
    }
    win?.addEventListener?.(changeEvent, wrapped)
    win?.addEventListener?.("online", onOnline)
    doc?.addEventListener?.("visibilitychange", visible)
    channel?.addEventListener("message", wrapped)
    const unsubCloud = cloud.subscribeRoutines(wrapped)
    return () => {
      win?.removeEventListener?.(changeEvent, wrapped)
      win?.removeEventListener?.("online", onOnline)
      doc?.removeEventListener?.("visibilitychange", visible)
      channel?.close()
      unsubCloud?.()
    }
  }

  function subscribeSyncStatus(listener) {
    statusListeners.add(listener)
    void emitSyncState()
    return () => {
      statusListeners.delete(listener)
    }
  }

  return {
    accountId: expectedAccount,
    dbName: backend.dbName,
    listRoutines,
    saveRoutine,
    saveRoundReview,
    updateRoundSummary,
    updateRoundLastReply,
    setRoutineCategories,
    deleteRoutine,
    listTrashedRoutines,
    restoreTrashedRoutine,
    permanentlyDeleteTrashedRoutine,
    emptyTrash,
    exportAccountArchive,
    getAccountDeletionStatus,
    requestAccountDeletion,
    cancelAccountDeletion,
    restoreRoutineLibrary,
    importRoutineLibraryDetailed,
    subscribeRoutines,
    subscribeSyncStatus,
    preferencesAdapter,
    flushQueue,
    getSyncStatus,
    inspectUnsyncedChanges,
    buildFullLocalExportJson,
    restoreDeletedRoutineAsNew,
    buildRecoveryBackupJson,
    discardQueueItems,
    discardDeletedRoutineGroup,
    withAccountExclusiveLock,
    purgeLocalAccountDataIfUnchanged,
    lockLocalAccountAfterSignOut,
    purgeLocalAccountData,
    pauseQueueForAuthExpiry,
    dispose,
    isDisposed: () => disposed,
    setSessionExpiresAt(ms) {
      knownSessionExpiresAt = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null
    },
    notify: notifyLocalChange,
    setAuthMismatchHandler(handler) {
      authMismatchHandler = typeof handler === "function" ? handler : () => {}
    },
    setSyncStateHandler(handler) {
      syncStateHandler = typeof handler === "function" ? handler : () => {}
    },
    setRoutineTrashedHandler(handler) {
      routineTrashedHandler = typeof handler === "function" ? handler : () => {}
    },
  }
}

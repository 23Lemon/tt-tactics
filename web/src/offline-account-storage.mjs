import { createRoutineId } from "../../app/rally/routine-id.mjs"
import { changeRoundLastReply, changeRoundSummary, validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { QUEUE_STATUS, createIndexedDbAccountBackend } from "./account-cache.mjs"
import { clearLastAccount } from "./account-session-store.mjs"
import { createCloudStorage, isAuthFailureError, isTransientNetworkError } from "./cloud-storage.mjs"
import { deriveDeterministicUuid } from "./guest-store.mjs"
import { clearWebDrafts, inspectWebDrafts } from "./scoped-drafts.mjs"

const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
const DEFAULT_MAX_AUTO_ATTEMPTS = 5
const FLUSH_LOCK_TTL_MS = 45_000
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

export function createOfflineAccountStorage({
  accountId,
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
} = {}) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("createOfflineAccountStorage requires a verified accountId.")
  }
  const expectedAccount = accountId.trim()
  const changeEvent = `tt-tactics:web:offline-account:${expectedAccount}:changed`
  const channelName = `tt-tactics:web:offline-account:${expectedAccount}`
  const flushLockName = `tt-tactics:web:queue-flush:${expectedAccount}`
  const flushLockKey = `tt-tactics:web:queue-flush-lock:v1:${expectedAccount}`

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
  let authMismatchHandler = onAuthMismatch
  let syncStateHandler = onSyncStateChange
  let isOffline = !isNavigatorOnline()
  let lastSyncedAt = null
  let lastError = null
  let retryTimerId = null
  let activeFlushPromise = null
  let flushAgainRequested = false
  let suppressImmediateCloudAuthCallback = false
  const statusListeners = new Set()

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
      const [items, syncMeta] = await Promise.all([
        backend.listQueue(),
        backend.readMeta("syncState").catch(() => null),
      ])
      if (disposed) return null
      if (syncMeta?.lastSyncedAt && (!lastSyncedAt || syncMeta.lastSyncedAt > lastSyncedAt)) {
        lastSyncedAt = syncMeta.lastSyncedAt
      }
      const summary = summarizeQueue(items, { isOffline, lastSyncedAt, lastError })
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

  async function withFlushLock(task) {
    const locks = getLocks()
    if (locks && typeof locks.request === "function") {
      let acquired = false
      let result = null
      await locks.request(flushLockName, { ifAvailable: true }, async (lock) => {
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
      const existingRaw = storage?.getItem(flushLockKey)
      if (existingRaw) {
        const existing = JSON.parse(existingRaw)
        if (existing?.expiresAt > currentNow) {
          return { acquired: false, result: null }
        }
      }
      storage?.setItem(flushLockKey, JSON.stringify({ token, expiresAt: currentNow + FLUSH_LOCK_TTL_MS }))
      const confirmed = JSON.parse(storage?.getItem(flushLockKey) ?? "null")
      if (storage && confirmed?.token !== token) {
        return { acquired: false, result: null }
      }
    } catch { /* Proceed with single-tab serialization if localStorage unavailable. */ }

    try {
      const result = await task()
      return { acquired: true, result }
    } finally {
      try {
        const current = JSON.parse(storage?.getItem(flushLockKey) ?? "null")
        if (current?.token === token) storage?.removeItem(flushLockKey)
      } catch { /* Ignore cleanup failure. */ }
    }
  }

  async function runSingleFlushPass({ manual = false, resumeAuthPaused = false } = {}) {
    assertActive()
    const lockOutcome = await withFlushLock(async () => {
      assertActive()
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
        assertActive()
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

        await backend.updateQueueItem(item.queueId, (current) => ({
          ...current,
          status: QUEUE_STATUS.SYNCING,
          updatedAt: now(),
        }))
        await emitSyncState()

        try {
          suppressImmediateCloudAuthCallback = true
          const reviews = await cloud.saveRoundReview(item.routineId, item.round)
          suppressImmediateCloudAuthCallback = false
          assertActive()
          isOffline = false
          lastError = null
          await backend.deleteQueueItem(item.queueId)
          await backend.updateRoutineReviews(item.routineId, reviews)
          uploadedCount += 1
        } catch (error) {
          suppressImmediateCloudAuthCallback = false
          if (disposed || error?.code === "SESSION_DISPOSED") {
            return { uploadedCount, failedCount, sourceDeletedCount, authBlocked: true, transientError: false }
          }

          if (isAuthFailureError(error)) {
            authBlocked = true
            lastError = error.message
            await backend.updateQueueItem(item.queueId, (current) => ({
              ...current,
              status: QUEUE_STATUS.AUTH_PAUSED,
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
            await backend.updateQueueItem(item.queueId, (current) => ({
              ...current,
              status: QUEUE_STATUS.SOURCE_DELETED,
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
            const nextAttempts = (item.attempts ?? 0) + 1
            const exhausted = nextAttempts >= maxAutoAttempts
            const delayIndex = Math.min(nextAttempts - 1, retryDelaysMs.length - 1)
            const retryDelay = retryDelaysMs[Math.max(0, delayIndex)] ?? 5_000
            const nextStatus = exhausted ? QUEUE_STATUS.FAILED : QUEUE_STATUS.RETRYING
            if (exhausted) failedCount += 1
            lastError = error.message
            await backend.updateQueueItem(item.queueId, (current) => ({
              ...current,
              attempts: nextAttempts,
              status: nextStatus,
              nextRetryAt: exhausted ? 0 : now() + retryDelay,
              lastError: error.message,
              lastStatus: error.status ?? 0,
              updatedAt: now(),
            }))
            // If network is down, stop hammering remaining items in this pass.
            if (isOffline) break
            continue
          }

          // Non-transient 400 / validation failure
          failedCount += 1
          lastError = error.message
          await backend.updateQueueItem(item.queueId, (current) => ({
            ...current,
            attempts: (current.attempts ?? 0) + 1,
            status: QUEUE_STATUS.FAILED,
            nextRetryAt: 0,
            lastError: error.message,
            lastStatus: error.status ?? 400,
            updatedAt: now(),
          }))
        }
      }

      const remaining = await backend.listQueue()
      scheduleNextRetry(remaining)
      await emitSyncState()
      if (uploadedCount > 0 || sourceDeletedCount > 0) {
        notifyLocalChange()
      }

      return {
        uploadedCount,
        failedCount,
        sourceDeletedCount,
        remainingCount: remaining.length,
        authBlocked,
        transientError,
      }
    })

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

  async function flushQueue({ manual = false, resumeAuthPaused = false } = {}) {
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
    assertActive()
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
      if (disposed || error?.code === "SESSION_DISPOSED") throw error
      if (isAuthFailureError(error)) throw error
      if (!isTransientNetworkError(error)) throw error

      isOffline = true
      lastError = error.message
      const [cached, queueItems] = await Promise.all([backend.readRoutines(), backend.listQueue()])
      assertActive()
      await emitSyncState()
      return overlayQueueOnRoutines(cached, queueItems)
    }
  }

  async function saveRoutine(value, opts = {}) {
    assertActive()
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
      if (disposed || error?.code === "SESSION_DISPOSED") throw error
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
    assertActive()
    const round = validateRoundReview(roundInput)
    if (!round) {
      throw new Error("请检查本局复盘内容。")
    }

    const cachedRoutines = await backend.readRoutines()
    assertActive()
    const targetRoutine = cachedRoutines.find((item) => item.id === routineId) ?? null
    const routineSnapshot = sanitizeRoutineSnapshot(targetRoutine)
    const queueId = queueIdForRound(round.id)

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
        attempts: 0,
        nextRetryAt: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastError: null,
        lastStatus: null,
      })
    }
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

    // Re-read merged reviews for the routine (either freshly synced to cache, or cached + queued overlay)
    const [latestRoutines, latestQueue] = await Promise.all([backend.readRoutines(), backend.listQueue()])
    assertActive()
    const latestRoutine = latestRoutines.find((item) => item.id === routineId)
    const pendingForRoutine = latestQueue
      .filter((entry) => entry.routineId === routineId)
      .map((entry) => entry.round)
    return mergeReviewsById(latestRoutine?.reviews ?? targetRoutine?.reviews ?? [], pendingForRoutine)
  }

  async function updateRoundSummary(routineId, roundId, previous, summary) {
    assertActive()
    const queueId = queueIdForRound(roundId)
    const queued = await backend.getQueueItem(queueId)
    assertActive()
    if (queued) {
      const updatedList = changeRoundSummary([queued.round], roundId, previous, summary)
      const updatedRound = updatedList[0]
      await backend.updateQueueItem(queueId, (current) => ({
        ...current,
        round: updatedRound,
        updatedAt: now(),
      }))
      notifyLocalChange()
      await emitSyncState()
      const [latestRoutines, latestQueue] = await Promise.all([backend.readRoutines(), backend.listQueue()])
      const base = latestRoutines.find((item) => item.id === routineId)?.reviews ?? []
      const pendingForRoutine = latestQueue.filter((entry) => entry.routineId === routineId).map((entry) => entry.round)
      return mergeReviewsById(base, pendingForRoutine)
    }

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
    assertActive()
    const queueId = queueIdForRound(roundId)
    const queued = await backend.getQueueItem(queueId)
    assertActive()
    if (queued) {
      const updatedList = changeRoundLastReply([queued.round], roundId, index, previous, rate)
      const updatedRound = updatedList[0]
      await backend.updateQueueItem(queueId, (current) => ({
        ...current,
        round: updatedRound,
        updatedAt: now(),
      }))
      notifyLocalChange()
      await emitSyncState()
      const [latestRoutines, latestQueue] = await Promise.all([backend.readRoutines(), backend.listQueue()])
      const base = latestRoutines.find((item) => item.id === routineId)?.reviews ?? []
      const pendingForRoutine = latestQueue.filter((entry) => entry.routineId === routineId).map((entry) => entry.round)
      return mergeReviewsById(base, pendingForRoutine)
    }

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
    assertActive()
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

  async function deleteRoutine(item) {
    assertActive()
    try {
      await cloud.deleteRoutine(item)
      assertActive()
      await backend.deleteRoutineById(item.id)
      notifyLocalChange()
      await emitSyncState()
    } catch (error) {
      if (isTransientNetworkError(error)) {
        isOffline = true
        await emitSyncState()
        throw new Error("当前处于离线状态，删除云端套路需在联网后执行。")
      }
      throw error
    }
  }

  async function importRoutineLibraryDetailed(backup, importId) {
    assertActive()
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

  const preferencesAdapter = {
    async load() {
      assertActive()
      try {
        const data = await cloud.preferencesAdapter.load()
        assertActive()
        isOffline = false
        await backend.writeMeta("preferences", { ...data, cachedAt: now() })
        return data
      } catch (error) {
        if (disposed || error?.code === "SESSION_DISPOSED") throw error
        if (isAuthFailureError(error)) throw error
        if (!isTransientNetworkError(error)) throw error

        isOffline = true
        const cached = await backend.readMeta("preferences").catch(() => null)
        assertActive()
        if (cached && cached.account === expectedAccount) {
          return {
            account: expectedAccount,
            groups: Array.isArray(cached.groups) ? cached.groups : [],
            revision: Number.isSafeInteger(cached.revision) ? cached.revision : 0,
            defaultMyHand: cached.defaultMyHand ?? "right",
            defaultHand: cached.defaultHand ?? "right",
            defaultRubbers: cached.defaultRubbers ?? {},
          }
        }
        return { account: expectedAccount, groups: [], revision: 0 }
      }
    },
    async write(base, groups) {
      assertActive()
      try {
        const data = await cloud.preferencesAdapter.write(base, groups)
        assertActive()
        await backend.writeMeta("preferences", { ...data, cachedAt: now() })
        return data
      } catch (error) {
        if (isTransientNetworkError(error)) {
          isOffline = true
          await emitSyncState()
          throw new Error("当前处于离线状态，对手接法偏好需在联网后保存同步。")
        }
        throw error
      }
    },
  }

  /**
   * Source-deleted recovery: restore snapshot routine + all queued source_deleted rounds
   * as a new cloud routine in one atomic, deterministic-importId idempotent transaction.
   */
  async function restoreDeletedRoutineAsNew(routineId) {
    assertActive()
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
      title: snapshot.title?.trim() || "已恢复套路",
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
        title: snapshot.title?.trim() || "已恢复套路",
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

  async function inspectUnsyncedChanges() {
    const syncStatus = await getSyncStatus()
    const draftsInfo = inspectWebDrafts(expectedAccount, getLocalStorage())
    const cachedRoutines = await backend.readRoutines().catch(() => [])
    return {
      ...syncStatus,
      cachedRoutineCount: cachedRoutines.length,
      draftsInfo,
      hasUnsynced: syncStatus.totalCount > 0 || draftsInfo.hasUnsaved,
    }
  }

  /**
   * Build a complete v1-v7 JSON library backup from this account's local cache,
   * all queued offline reviews (including source-deleted snapshots), and any complete unsaved drafts.
   */
  async function buildFullLocalExportJson() {
    const [cachedRoutines, queueItems] = await Promise.all([
      backend.readRoutines().catch(() => []),
      backend.listQueue().catch(() => []),
    ])
    const draftsInfo = inspectWebDrafts(expectedAccount, getLocalStorage())

    const byId = new Map()
    for (const item of cachedRoutines) {
      byId.set(item.id, structuredClone(item))
    }

    const orphanSnapshots = new Map()
    for (const entry of queueItems) {
      const existing = byId.get(entry.routineId)
      if (existing) {
        existing.reviews = mergeReviewsById(existing.reviews, [entry.round])
      } else if (entry.routineSnapshot) {
        const snap = orphanSnapshots.get(entry.routineId) ?? structuredClone(entry.routineSnapshot)
        snap.reviews = mergeReviewsById(snap.reviews, [entry.round])
        orphanSnapshots.set(entry.routineId, snap)
      }
    }

    const routinesForExport = [
      ...byId.values(),
      ...orphanSnapshots.values(),
      ...draftsInfo.completeRoutines,
    ]
    const date = new Date(now()).toLocaleDateString("sv-SE")
    const json = routinesForExport.length
      ? exportRoutineLibrary(routinesForExport)
      : JSON.stringify({ format: "tt-tactics/routine-library", version: 1, routines: [] }, null, 2)

    return {
      filename: `tt-tactics-account-backup-${date}.json`,
      routineCount: routinesForExport.length,
      queuedReviewCount: queueItems.length,
      incompleteDraftCount: draftsInfo.incompleteCount,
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
    statusListeners.clear()
    cloud.dispose?.()
  }

  /**
   * Thoroughly purge this account's local cache, offline queue, preferences cache,
   * account-scoped drafts, and active last-account pointer.
   * Disposes first so no in-flight response can repopulate the database.
   */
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
        void flushQueue({ manual: false }).then(() => listener())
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
    purgeLocalAccountData,
    pauseQueueForAuthExpiry,
    dispose,
    isDisposed: () => disposed,
    notify: notifyLocalChange,
    setAuthMismatchHandler(handler) {
      authMismatchHandler = typeof handler === "function" ? handler : () => {}
    },
    setSyncStateHandler(handler) {
      syncStateHandler = typeof handler === "function" ? handler : () => {}
    },
  }
}

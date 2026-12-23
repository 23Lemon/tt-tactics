import assert from "node:assert/strict"
import test from "node:test"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { reviewRevision } from "../../lib/table-tennis/round-review.mjs"
import { importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"
import { createMemoryAccountBackendFactory } from "../src/account-cache.mjs"
import {
  clearLastAccount,
  clearPendingServerSignOut,
  isLastAccountSessionExpired,
  markAccountExpired,
  readLastAccount,
  readPendingServerSignOut,
  reconcilePendingServerSignOut,
  setPendingServerSignOut,
  writeActiveAccount,
} from "../src/account-session-store.mjs"
import { createCloudStorage } from "../src/cloud-storage.mjs"
import { createGuestStore, createMemoryGuestBackend } from "../src/guest-store.mjs"
import { LOGOUT_MODES, executeProtectedLogout, prepareLogoutExport } from "../src/logout-guard.mjs"
import { createOfflineAccountStorage } from "../src/offline-account-storage.mjs"
import { createWebDraftStorage, inspectWebDrafts } from "../src/scoped-drafts.mjs"

function memoryStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function makeDraft(mode = "serve") {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const count = mode === "serve" ? 3 : 4
  for (let i = 1; i < count; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return draft
}

function makeRoutine(mode = "serve", title = "离线缓存套路") {
  const draft = makeDraft(mode)
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "using",
    category: "发抢",
    note: "离线可读笔记",
    steps: buildRoutineSteps(draft),
    reviews: [],
    revision: 1,
    updatedAt: 1700000100000,
  }
}

function makeFakeCloud({
  accountId = "user-a",
  initialRoutines = [],
  online = true,
  failAppendWith = null,
  dropResponseAfterWrite = false,
  conflictUpdate = false,
  onAppendCall = null,
} = {}) {
  const routines = new Map(initialRoutines.map((r) => [r.id, structuredClone(r)]))
  const imports = new Map()
  let isOnline = online
  let disposed = false
  let authMismatchHandler = () => {}
  let appendCalls = 0
  let deleteCalls = 0
  let prefs = { account: accountId, groups: ["push"], revision: 1 }

  function networkErr() {
    const err = new Error("网络连接失败，请稍后重试。")
    err.status = 0
    err.code = "NETWORK_ERROR"
    return err
  }

  return {
    accountId,
    routines,
    imports,
    setOnline(value) { isOnline = value },
    getAppendCalls: () => appendCalls,
    getDeleteCalls: () => deleteCalls,
    setAuthMismatchHandler(fn) { authMismatchHandler = fn ?? (() => {}) },
    dispose() { disposed = true },
    isDisposed: () => disposed,
    notify() {},
    subscribeRoutines() { return () => {} },

    async listRoutines() {
      if (!isOnline) throw networkErr()
      return [...routines.values()].map((r) => structuredClone(r))
    },

    async saveRoutine(value, { newId } = {}) {
      if (!isOnline) throw networkErr()
      const update = Boolean(value.id) && !newId
      if (update && conflictUpdate) {
        const err = new Error("这条套路已在另一处更新。可以另存一条，或从套路库重新打开。")
        err.status = 409
        throw err
      }
      const id = update ? value.id : (newId ?? "22222222-2222-4222-8222-222222222222")
      const saved = {
        ...structuredClone(value),
        id,
        revision: update ? (value.revision ?? 1) + 1 : 1,
        reviews: routines.get(id)?.reviews ?? [],
        updatedAt: Date.now(),
      }
      routines.set(id, structuredClone(saved))
      return saved
    },

    async saveRoundReview(routineId, round) {
      appendCalls += 1
      if (onAppendCall) await onAppendCall({ routineId, round, callNo: appendCalls })
      if (!isOnline) throw networkErr()
      if (failAppendWith) {
        const err = typeof failAppendWith === "function" ? failAppendWith(appendCalls) : failAppendWith
        if (err) {
          if (err.status === 401 || err.code === "ACCOUNT_MISMATCH") {
            authMismatchHandler({ status: err.status ?? 401, code: err.code ?? "UNAUTHORIZED" })
          }
          throw err
        }
      }
      const target = routines.get(routineId)
      if (!target) {
        const err = new Error("这条套路已删除，请刷新笔记本。")
        err.status = 404
        err.code = "ROUTINE_NOT_FOUND"
        throw err
      }
      if (!target.reviews.some((r) => r.id === round.id)) {
        target.reviews = [...target.reviews, structuredClone(round)]
      }
      if (dropResponseAfterWrite && appendCalls === 1) {
        throw networkErr()
      }
      return structuredClone(target.reviews)
    },

    async updateRoundSummary(routineId, roundId, _prev, summary) {
      if (!isOnline) throw networkErr()
      const target = routines.get(routineId)
      if (!target) {
        const err = new Error("这条套路已删除，请刷新笔记本。")
        err.status = 404
        err.code = "ROUTINE_NOT_FOUND"
        throw err
      }
      target.reviews = target.reviews.map((r) => (r.id === roundId ? { ...r, summary } : r))
      return structuredClone(target.reviews)
    },

    async updateRoundLastReply() {
      if (!isOnline) throw networkErr()
      return []
    },

    async setRoutineCategories() {
      if (!isOnline) throw networkErr()
    },

    async deleteRoutine(item) {
      if (!isOnline) throw networkErr()
      deleteCalls += 1
      const current = routines.get(item.id)
      const currentRevHash = await reviewRevision(current?.reviews ?? [])
      const clientRevHash = await reviewRevision(item.reviews ?? [])
      if (!current || current.revision !== item.revision || currentRevHash !== clientRevHash) {
        const err = new Error("确认删除前有新的实战改动。请关闭此窗口，重新打开套路后再确认。")
        err.status = 409
        err.code = "REVIEW_REVISION_CONFLICT"
        throw err
      }
      routines.delete(item.id)
    },

    async importRoutineLibraryDetailed(backupJson, importId) {
      if (!isOnline) throw networkErr()
      const items = importRoutineLibrary(backupJson)
      if (imports.has(importId)) {
        return { count: items.length, alreadyImported: true, intact: true }
      }
      imports.set(importId, { count: items.length, backupJson })
      for (const [idx, item] of items.entries()) {
        const id = `restored-${importId.slice(0, 8)}-${idx}`
        routines.set(id, { ...structuredClone(item), id, revision: 1, updatedAt: Date.now() })
      }
      return { count: items.length, alreadyImported: false, intact: true }
    },

    preferencesAdapter: {
      async load() {
        if (!isOnline) throw networkErr()
        return structuredClone(prefs)
      },
      async write(base, groups) {
        if (!isOnline) throw networkErr()
        prefs = { ...prefs, groups: [...groups], revision: base.revision + 1 }
        return structuredClone(prefs)
      },
    },
  }
}

test("offline reopen reads per-account cache, persists review queue across reload, and isolates accounts", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "账号A套路")
  const cloudA = makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: true })

  let onlineFlag = true
  const storeA1 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudA,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
  })

  // Online load populates Account A cache + prefs cache
  const initialList = await storeA1.listRoutines()
  assert.equal(initialList.length, 1)
  assert.equal(initialList[0].title, "账号A套路")
  const initialPrefs = await storeA1.preferencesAdapter.load()
  assert.deepEqual(initialPrefs.groups, ["push"])

  // Go offline, dispose old instance, simulate cold reopen of Account A
  onlineFlag = false
  cloudA.setOnline(false)
  storeA1.dispose()

  const storeA2 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: makeFakeCloud({ accountId: "user-a", initialRoutines: [], online: false }),
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
  })

  // Offline reopen reads Account A's cached routine and preferences
  const offlineList = await storeA2.listRoutines()
  assert.equal(offlineList.length, 1)
  assert.equal(offlineList[0].title, "账号A套路")
  const offlinePrefs = await storeA2.preferencesAdapter.load()
  assert.deepEqual(offlinePrefs.groups, ["push"])

  // Record a match review while offline
  const roundId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const merged = await storeA2.saveRoundReview(rA.id, {
    id: roundId,
    recordedAt: 1700000200000,
    summary: "离线记的实战",
    entries: [{ kind: "receive", tech: rA.steps[1].tech, zone: rA.steps[1].zone, count: 2 }],
  })
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, roundId)

  // Edit summary of the still-queued offline review locally
  const updatedMerged = await storeA2.updateRoundSummary(rA.id, roundId, "离线记的实战", "离线修改后的小结")
  assert.equal(updatedMerged[0].summary, "离线修改后的小结")

  // Simulate another offline page reload: queue + cached routine still intact!
  storeA2.dispose()
  const storeA3 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: false }),
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
  })
  const afterReloadOffline = await storeA3.listRoutines()
  assert.equal(afterReloadOffline.length, 1)
  assert.equal(afterReloadOffline[0].reviews.length, 1)
  assert.equal(afterReloadOffline[0].reviews[0].summary, "离线修改后的小结")
  storeA3.dispose()

  // Account B opened on the same device sees ZERO of Account A's cache or queue
  const cloudB = makeFakeCloud({ accountId: "user-b", initialRoutines: [], online: false })
  const storeB = createOfflineAccountStorage({
    accountId: "user-b",
    cloudStorage: cloudB,
    accountBackend: backendFactory.createForAccount("user-b"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })
  assert.equal((await storeB.listRoutines()).length, 0)
  assert.equal((await storeB.getSyncStatus()).totalCount, 0)
  storeB.dispose()

  // Account A regains network -> auto flush uploads the queued round with updated summary
  onlineFlag = true
  const cloudAOnline = makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: true })
  const storeA4 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudAOnline,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
  })
  const flushResult = await storeA4.flushQueue({ manual: false })
  assert.equal(flushResult.uploadedCount, 1)
  assert.equal(flushResult.remainingCount, 0)
  assert.equal(cloudAOnline.routines.get(rA.id).reviews.length, 1)
  assert.equal(cloudAOnline.routines.get(rA.id).reviews[0].id, roundId)
  assert.equal(cloudAOnline.routines.get(rA.id).reviews[0].summary, "离线修改后的小结")
  storeA4.dispose()
})

test("lost HTTP response after server write and concurrent flushes deduplicate cleanly by round.id", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "丢应答去重套路")
  const cloud = makeFakeCloud({
    accountId: "user-lost",
    initialRoutines: [rA],
    online: true,
    dropResponseAfterWrite: true, // Attempt 1 writes on server then throws NETWORK_ERROR!
  })

  const store = createOfflineAccountStorage({
    accountId: "user-lost",
    cloudStorage: cloud,
    accountBackend: backendFactory.createForAccount("user-lost"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
    retryDelaysMs: [5, 10],
    maxAutoAttempts: 3,
  })
  await store.listRoutines()

  const roundId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const merged = await store.saveRoundReview(rA.id, {
    id: roundId,
    recordedAt: 1700000300000,
    summary: "应答丢失测试",
    entries: [],
  })
  assert.equal(merged.length, 1)
  // Server already has it, client still has 1 retrying queue entry because response was lost
  assert.equal(cloud.routines.get(rA.id).reviews.length, 1)
  const statusMid = await store.getSyncStatus()
  assert.equal(statusMid.retryingCount, 1)

  // Fire concurrent manual flushes: coalesced + idempotent by round.id
  const [res1, res2] = await Promise.all([
    store.flushQueue({ manual: true }),
    store.flushQueue({ manual: true }),
  ])
  assert.equal(res1.remainingCount, 0)
  assert.equal(res2.remainingCount, 0)
  assert.equal(cloud.routines.get(rA.id).reviews.length, 1)
  assert.equal((await store.getSyncStatus()).totalCount, 0)
  store.dispose()
})

test("automatic retries transition to failed after maxAutoAttempts and succeed on manual retry", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "自动重试上限测试")
  let shouldFail = true
  const cloud = makeFakeCloud({
    accountId: "user-retry",
    initialRoutines: [rA],
    online: true,
    failAppendWith: () => {
      if (!shouldFail) return null
      const err = new Error("模拟 500 瞬时故障")
      err.status = 500
      return err
    },
  })

  let fakeNow = 10_000
  const store = createOfflineAccountStorage({
    accountId: "user-retry",
    cloudStorage: cloud,
    accountBackend: backendFactory.createForAccount("user-retry"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
    now: () => fakeNow,
    setTimer: () => 1,
    clearTimer: () => {},
    retryDelaysMs: [1000, 2000],
    maxAutoAttempts: 2,
  })
  await store.listRoutines()

  // Attempt 1 (on enqueue) fails -> RETRYING
  await store.saveRoundReview(rA.id, {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    recordedAt: fakeNow,
    summary: "重试上限",
    entries: [],
  })
  let status = await store.getSyncStatus()
  assert.equal(status.retryingCount, 1)

  // Advance clock past backoff -> Attempt 2 fails -> FAILED
  fakeNow += 5000
  await store.flushQueue({ manual: false })
  status = await store.getSyncStatus()
  assert.equal(status.failedCount, 1)
  assert.equal(status.retryingCount, 0)

  // Auto flush does not keep hammering FAILED items, manual retry recovers once backend heals
  shouldFail = false
  await store.flushQueue({ manual: false })
  assert.equal((await store.getSyncStatus()).failedCount, 1)

  const recovered = await store.flushQueue({ manual: true })
  assert.equal(recovered.uploadedCount, 1)
  assert.equal(recovered.remainingCount, 0)
  assert.equal(cloud.routines.get(rA.id).reviews.length, 1)
  store.dispose()
})

test("offline routine editing preserves local draft and reconnect 409 conflict supports save-as-new without overwriting", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "原云端套路")
  const cloud = makeFakeCloud({
    accountId: "user-edit",
    initialRoutines: [rA],
    online: false,
    conflictUpdate: true,
  })

  const store = createOfflineAccountStorage({
    accountId: "user-edit",
    cloudStorage: cloud,
    accountBackend: backendFactory.createForAccount("user-edit"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })

  // Save an edited draft under Account user-edit (actually changed from saved routine!)
  const draftStore = createWebDraftStorage("user-edit", () => local)
  const editedDraft = { ...makeDraft("serve"), myHand: "left", saved: { ...rA } }
  draftStore.store("serve", createDraft("serve"), editedDraft)
  assert.equal(inspectWebDrafts("user-edit", local).hasUnsaved, true)

  // Offline saveRoutine rejects with OFFLINE_DRAFT_SAVED (never silently overwrites cloud)
  await assert.rejects(
    () => store.saveRoutine({ ...rA, title: "离线修改版本" }),
    (err) => err.code === "OFFLINE_DRAFT_SAVED",
  )

  // Reconnect: remote revision changed -> PUT returns 409 without overwriting
  cloud.setOnline(true)
  await assert.rejects(
    () => store.saveRoutine({ ...rA, title: "离线修改版本" }),
    (err) => err.status === 409,
  )
  assert.equal(cloud.routines.get(rA.id).title, "原云端套路")

  // User chooses "另存一条" (newId) -> saves cleanly as a new routine
  const newCopy = await store.saveRoutine(
    { ...rA, title: "离线修改另存版" },
    { newId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
  )
  assert.equal(newCopy.id, "dddddddd-dddd-4ddd-8ddd-dddddddddddd")
  assert.equal(cloud.routines.size, 2)
  store.dispose()
})

test("source-deleted 404 preserves rounds + routineSnapshot, restores atomically/idempotently as new, and exports v1-v7 JSON", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "将被远端删除的套路")
  const cloud = makeFakeCloud({ accountId: "user-del", initialRoutines: [rA], online: true })

  let onlineFlag = true
  const store = createOfflineAccountStorage({
    accountId: "user-del",
    cloudStorage: cloud,
    accountBackend: backendFactory.createForAccount("user-del"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
  })
  await store.listRoutines()

  // Go offline, record 2 rounds against rA
  onlineFlag = false
  cloud.setOnline(false)
  await store.saveRoundReview(rA.id, {
    id: "e1111111-1111-4111-8111-111111111111",
    recordedAt: 1700000400000,
    summary: "离线第一局",
    entries: [],
  })
  await store.saveRoundReview(rA.id, {
    id: "e2222222-2222-4222-8222-222222222222",
    recordedAt: 1700000410000,
    summary: "离线第二局",
    entries: [],
  })

  // Meanwhile rA is deleted on cloud
  cloud.routines.delete(rA.id)

  // Reconnect -> flush hits 404 ROUTINE_NOT_FOUND -> both rounds move to source_deleted (NOT discarded!)
  onlineFlag = true
  cloud.setOnline(true)
  const flushRes = await store.flushQueue({ manual: false })
  assert.equal(flushRes.sourceDeletedCount, 2)
  const status = await store.getSyncStatus()
  assert.equal(status.sourceDeletedCount, 2)
  assert.equal(status.sourceDeletedGroups.length, 1)
  assert.equal(status.sourceDeletedGroups[0].items.length, 2)

  // Export JSON backup produces valid importable v1-v7 library with both rounds
  const recoveryBackup = await store.buildRecoveryBackupJson(rA.id)
  assert.equal(recoveryBackup.format, "routine-library")
  assert.equal(recoveryBackup.roundCount, 2)
  const parsedBackup = importRoutineLibrary(recoveryBackup.json)
  assert.equal(parsedBackup.length, 1)
  assert.equal(parsedBackup[0].title, "将被远端删除的套路")
  assert.equal(parsedBackup[0].reviews.length, 2)

  // Restore as new routine (atomic + deterministic importId)
  const restored = await store.restoreDeletedRoutineAsNew(rA.id)
  assert.equal(restored.restoredCount, 1)
  assert.equal(restored.recoveredRounds, 2)
  assert.equal((await store.getSyncStatus()).totalCount, 0)
  assert.equal(cloud.routines.size, 1)
  const restoredItem = [...cloud.routines.values()][0]
  assert.equal(restoredItem.reviews.length, 2)
  assert.deepEqual(
    restoredItem.reviews.map((r) => r.summary),
    ["离线第一局", "离线第二局"],
  )
  store.dispose()
})

test("protected 3-option logout enforces sync/export/discard rules and thoroughly purges only active account data", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()

  // Seed guest store + guest draft + Account B data to verify they are NEVER touched by Account A logout
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await guestStore.saveRoutine({ ...makeRoutine("serve", "游客保留套路"), id: undefined, revision: undefined })
  createWebDraftStorage(null, () => local).store("serve", createDraft("serve"), makeDraft("serve"))
  const backendB = backendFactory.createForAccount("user-b")
  await backendB.replaceRoutines([makeRoutine("receive", "账号B保留套路")], Date.now())
  createWebDraftStorage("user-b", () => local).store("receive", createDraft("receive"), makeDraft("receive"))

  // Account A has cached routine + offline queued review + unsaved draft
  const rA = makeRoutine("serve", "账号A待退出套路")
  const cloudA = makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: false })
  let signOutCalls = 0
  let authSignOutOnline = false
  const authClient = {
    async signOut() {
      signOutCalls += 1
      if (!authSignOutOnline) {
        const err = new Error("离线")
        err.status = 0
        err.code = "NETWORK_ERROR"
        throw err
      }
    },
  }

  writeActiveAccount({ id: "user-a", name: "A", email: "a@example.test" }, { expiresAt: Date.now() + 3600_000 }, local)
  const storeA = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudA,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })
  await backendFactory.createForAccount("user-a").replaceRoutines([rA], Date.now())
  await storeA.saveRoundReview(rA.id, {
    id: "f1111111-1111-4111-8111-111111111111",
    recordedAt: 1700000500000,
    summary: "退出前待传实战",
    entries: [],
  })
  createWebDraftStorage("user-a", () => local).store("serve", createDraft("serve"), makeDraft("serve"))

  // 1. SYNC mode while offline -> MUST abort without deleting anything
  const inspect1 = await storeA.inspectUnsyncedChanges()
  await assert.rejects(
    () =>
      executeProtectedLogout({
        mode: LOGOUT_MODES.SYNC,
        accountId: "user-a",
        expectedSnapshotHash: inspect1.snapshotHash,
        offlineStorage: storeA,
        authClient,
        storage: local,
        BroadcastChannelImpl: undefined,
      }),
    (err) => err.code === "SYNC_INCOMPLETE",
  )
  assert.equal(signOutCalls, 0)
  assert.equal((await storeA.getSyncStatus()).totalCount, 1)
  assert.equal(inspectWebDrafts("user-a", local).hasUnsaved, true)

  // 2. SYNC mode online with queue synced, but unsaved draft still present -> MUST abort to protect draft
  cloudA.setOnline(true)
  authSignOutOnline = true
  const inspect2 = await storeA.inspectUnsyncedChanges()
  await assert.rejects(
    () =>
      executeProtectedLogout({
        mode: LOGOUT_MODES.SYNC,
        accountId: "user-a",
        expectedSnapshotHash: inspect2.snapshotHash,
        offlineStorage: storeA,
        authClient,
        storage: local,
        BroadcastChannelImpl: undefined,
      }),
    (err) => err.code === "UNSAVED_DRAFTS_REMAIN",
  )
  // Queue was synced, draft NOT silently discarded
  assert.equal(cloudA.routines.get(rA.id).reviews.length, 1)
  assert.equal(inspectWebDrafts("user-a", local).hasUnsaved, true)

  // 3. EXPORT mode while offline -> TWO-STEP: step 1 downloads without wiping; unconfirmed step 2 is rejected; confirmed step 2 purges Account A
  authSignOutOnline = false
  let downloaded = null
  const receipt = await prepareLogoutExport({
    offlineStorage: storeA,
    onDownloadBackup: (json, filename, meta) => {
      downloaded = { json, filename, meta }
    },
  })
  assert.ok(downloaded)
  // After download ONLY, local DB & drafts MUST still be intact!
  assert.equal(backendFactory.hasDatabase("user-a"), true)
  assert.equal(inspectWebDrafts("user-a", local).hasUnsaved, true)

  // Step 2 without confirmedExportSaved === true MUST be rejected
  await assert.rejects(
    () =>
      executeProtectedLogout({
        mode: LOGOUT_MODES.EXPORT,
        accountId: "user-a",
        expectedSnapshotHash: receipt.snapshotHash,
        confirmedExportSaved: false,
        exportedMeta: receipt,
        offlineStorage: storeA,
        authClient,
        storage: local,
        BroadcastChannelImpl: undefined,
      }),
    (err) => err.code === "EXPORT_NOT_CONFIRMED",
  )

  const logoutRes = await executeProtectedLogout({
    mode: LOGOUT_MODES.EXPORT,
    accountId: "user-a",
    expectedSnapshotHash: receipt.snapshotHash,
    confirmedExportSaved: true,
    exportedMeta: receipt,
    offlineStorage: storeA,
    authClient,
    storage: local,
    BroadcastChannelImpl: undefined,
  })
  const importedFromLogout = importRoutineLibrary(downloaded.json)
  assert.equal(importedFromLogout.length, 2) // cached routine + complete draft
  assert.equal(logoutRes.pendingServerSignOut, true)
  assert.equal(readPendingServerSignOut(local)?.accountId, "user-a")
  assert.equal(readLastAccount(local), null)
  assert.equal(backendFactory.hasDatabase("user-a"), false)
  assert.equal(inspectWebDrafts("user-a", local).hasUnsaved, false)

  // Guest and Account B remain 100% untouched!
  assert.equal((await guestStore.listRoutines()).length, 1)
  assert.equal(inspectWebDrafts(null, local).hasUnsaved, true)
  assert.equal(backendFactory.hasDatabase("user-b"), true)
  assert.equal((await backendB.readRoutines()).length, 1)
  assert.equal(inspectWebDrafts("user-b", local).hasUnsaved, true)

  clearPendingServerSignOut(local)
  clearLastAccount(null, local)
})

test("in-flight response disposal prevents stale Account A fetch from repopulating cache after logout/switch", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "在途响应测试套路")

  let resolveFetch
  const pendingFetchPromise = new Promise((resolve) => {
    resolveFetch = resolve
  })

  const cloudA = createCloudStorage({
    accountId: "user-a",
    fetchImpl: () => pendingFetchPromise,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
  })

  const storeA = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudA,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
  })

  // Start in-flight listRoutines for Account A
  const inFlight = storeA.listRoutines()

  // Meanwhile Account A logs out (or switches tab to Account B) and purges local data
  await storeA.purgeLocalAccountData()
  assert.equal(backendFactory.hasDatabase("user-a"), false)

  // Now the slow in-flight HTTP 200 response finally arrives!
  resolveFetch(
    new Response(JSON.stringify({ items: [rA] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  )

  await assert.rejects(() => inFlight, (err) => err.code === "SESSION_DISPOSED")
  // Account A's database MUST NOT have been recreated by the stale response!
  assert.equal(backendFactory.hasDatabase("user-a"), false)
})

test("session expiry keeps Account A queue locked and invisible to Account B, then resumes when Account A re-logs in", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "过期锁定套路")

  writeActiveAccount({ id: "user-a", name: "甲", email: "a@example.test" }, local)
  let return401 = true
  const cloudA = makeFakeCloud({
    accountId: "user-a",
    initialRoutines: [rA],
    online: true,
    failAppendWith: () => {
      if (!return401) return null
      const err = new Error("请先登录后再访问此接口。")
      err.status = 401
      return err
    },
  })

  let authMismatchCount = 0
  const storeA1 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudA,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
    onAuthMismatch: () => { authMismatchCount += 1 },
  })
  await storeA1.listRoutines()

  // Submit review when session has expired -> server returns 401 -> queued as AUTH_PAUSED (NOT dropped!)
  await assert.rejects(
    () =>
      storeA1.saveRoundReview(rA.id, {
        id: "a1234567-1111-4111-8111-111111111111",
        recordedAt: 1700000700000,
        summary: "过期保留实战",
        entries: [],
      }),
    (err) => err.code === "AUTH_PAUSED_QUEUED",
  )
  assert.equal(authMismatchCount, 1)
  const pausedStatus = await storeA1.getSyncStatus()
  assert.equal(pausedStatus.authPausedCount, 1)
  markAccountExpired("user-a", local)
  storeA1.dispose()

  // Account B signs in on the same browser -> sees zero of Account A's queue and cannot flush it
  const cloudB = makeFakeCloud({ accountId: "user-b", initialRoutines: [], online: true })
  const storeB = createOfflineAccountStorage({
    accountId: "user-b",
    cloudStorage: cloudB,
    accountBackend: backendFactory.createForAccount("user-b"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
  })
  assert.equal((await storeB.getSyncStatus()).totalCount, 0)
  const flushB = await storeB.flushQueue({ manual: true, resumeAuthPaused: true })
  assert.equal(flushB.uploadedCount, 0)
  assert.equal(cloudB.getAppendCalls(), 0)
  storeB.dispose()

  // Original Account A re-logs in -> fresh cloud handle resumes AUTH_PAUSED queue and uploads cleanly!
  return401 = false
  const cloudA2 = makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: true })
  const storeA2 = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: cloudA2,
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
  })
  const resumeFlush = await storeA2.flushQueue({ manual: false, resumeAuthPaused: true })
  assert.equal(resumeFlush.uploadedCount, 1)
  assert.equal(resumeFlush.remainingCount, 0)
  assert.equal(cloudA2.routines.get(rA.id).reviews.length, 1)
  assert.equal(cloudA2.routines.get(rA.id).reviews[0].summary, "过期保留实战")
  storeA2.dispose()
})

test("blocker 1 regression: buildFullLocalExportJson fails closed on listQueue error, snapshot-less orphans, and incomplete drafts; snapshot binding blocks cross-tab additions on EXPORT and DISCARD", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const baseBackend = backendFactory.createForAccount("user-b1")
  const rA = makeRoutine("serve", "失败关闭测试")
  await baseBackend.replaceRoutines([rA], Date.now())

  // 1A. listQueue throws -> buildFullLocalExportJson MUST fail closed with EXPORT_READ_FAILED (never empty!)
  const brokenBackend = {
    ...baseBackend,
    async listQueue() {
      throw new Error("Simulated IndexedDB read failure")
    },
  }
  const brokenStore = createOfflineAccountStorage({
    accountId: "user-b1",
    cloudStorage: makeFakeCloud({ accountId: "user-b1", online: false }),
    accountBackend: brokenBackend,
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })
  await assert.rejects(() => brokenStore.buildFullLocalExportJson(), (err) => err.code === "EXPORT_READ_FAILED")
  await assert.rejects(() => brokenStore.inspectUnsyncedChanges())
  brokenStore.dispose()

  const store = createOfflineAccountStorage({
    accountId: "user-b1",
    cloudStorage: makeFakeCloud({ accountId: "user-b1", initialRoutines: [rA], online: false }),
    accountBackend: baseBackend,
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })

  // 1B. Snapshot-less orphan queue item -> MUST fail closed with INCOMPLETE_EXPORT_ORPHAN
  await baseBackend.putQueueItem({
    queueId: "round:99999999-9999-4999-8999-999999999999",
    kind: "append_round",
    accountId: "user-b1",
    routineId: "88888888-8888-4888-8888-888888888888", // not in cache!
    roundId: "99999999-9999-4999-8999-999999999999",
    round: { id: "99999999-9999-4999-8999-999999999999", recordedAt: Date.now(), summary: "孤儿实战", entries: [] },
    routineSnapshot: null,
    status: "pending",
    submittedOnce: false,
    attempts: 0,
    nextRetryAt: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const orphanInspection = await store.inspectUnsyncedChanges()
  assert.equal(orphanInspection.canExportCompletely, false)
  assert.equal(orphanInspection.orphanWithoutSnapshotCount, 1)
  await assert.rejects(() => store.buildFullLocalExportJson(), (err) => err.code === "INCOMPLETE_EXPORT_ORPHAN")
  await baseBackend.deleteQueueItem("round:99999999-9999-4999-8999-999999999999")

  // 1C. Incomplete partial draft (only serve board picked) -> MUST fail closed with INCOMPLETE_EXPORT_DRAFT
  const partialDraft = updateServe(createDraft("serve"), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  createWebDraftStorage("user-b1", () => local).store("serve", createDraft("serve"), partialDraft)
  const partialInspection = await store.inspectUnsyncedChanges()
  assert.equal(partialInspection.canExportCompletely, false)
  assert.equal(partialInspection.draftsInfo.incompleteCount, 1)
  await assert.rejects(() => store.buildFullLocalExportJson(), (err) => err.code === "INCOMPLETE_EXPORT_DRAFT")
  // Clean up partial draft for snapshot-binding tests
  local.removeItem("tt-tactics:draft:v1:web:user:user-b1:serve")

  // 1D. Cross-tab addition between inspection (no unsynced changes -> default DISCARD) and submit MUST abort with LOCAL_STATE_CHANGED!
  const cleanInspect = await store.inspectUnsyncedChanges()
  assert.equal(cleanInspect.hasUnsynced, false)
  // Another tab adds an offline review while LogoutModal is open!
  await store.saveRoundReview(rA.id, {
    id: "77777777-7777-4777-8777-777777777777",
    recordedAt: Date.now(),
    summary: "另一标签刚记的实战",
    entries: [],
  })
  const fakeAuth = { async signOut() {} }
  await assert.rejects(
    () =>
      executeProtectedLogout({
        mode: LOGOUT_MODES.DISCARD,
        accountId: "user-b1",
        expectedSnapshotHash: cleanInspect.snapshotHash,
        offlineStorage: store,
        authClient: fakeAuth,
        storage: local,
        BroadcastChannelImpl: undefined,
      }),
    (err) => err.code === "LOCAL_STATE_CHANGED" && err.latestInspection?.totalCount === 1,
  )
  // Account DB & new review MUST NOT have been deleted!
  assert.equal((await store.getSyncStatus()).totalCount, 1)

  // 1E. Cross-tab draft addition AFTER Step 1 export download MUST abort Step 2 EXPORT cleanup!
  const receipt = await prepareLogoutExport({
    offlineStorage: store,
    onDownloadBackup: () => {},
  })
  createWebDraftStorage("user-b1", () => local).store("receive", createDraft("receive"), makeDraft("receive"))
  await assert.rejects(
    () =>
      executeProtectedLogout({
        mode: LOGOUT_MODES.EXPORT,
        accountId: "user-b1",
        expectedSnapshotHash: receipt.snapshotHash,
        confirmedExportSaved: true,
        exportedMeta: receipt,
        offlineStorage: store,
        authClient: fakeAuth,
        storage: local,
        BroadcastChannelImpl: undefined,
      }),
    (err) => err.code === "LOCAL_STATE_CHANGED" && err.latestInspection?.draftsInfo.hasUnsaved === true,
  )
  assert.equal(backendFactory.hasDatabase("user-b1"), true)
  store.dispose()
})

test("blocker 2 regression: submitted/in-flight queued rounds cannot be silently edited across tabs, lost-response retries cannot swallow edits, and CAS delete refuses diverged payloads", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "队列冻结防丢改测试")
  const roundId = "66666666-6666-4666-8666-666666666666"

  let releaseInFlightPatch
  const inFlightPatchGate = new Promise((resolve) => {
    releaseInFlightPatch = resolve
  })

  const cloud1 = makeFakeCloud({
    accountId: "user-b2",
    initialRoutines: [rA],
    online: false,
    onAppendCall: async ({ callNo }) => {
      if (callNo === 1) await inFlightPatchGate
    },
  })

  // Tab 1 queues offline review (never submitted yet -> offline edit succeeds!)
  let online = false
  const tab1 = createOfflineAccountStorage({
    accountId: "user-b2",
    cloudStorage: cloud1,
    accountBackend: backendFactory.createForAccount("user-b2"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => online,
  })
  await backendFactory.createForAccount("user-b2").replaceRoutines([rA], Date.now())
  await tab1.saveRoundReview(rA.id, {
    id: roundId,
    recordedAt: 1700002000000,
    summary: "离线初稿v1",
    entries: [],
  })
  // Never submitted yet -> local edit succeeds cleanly
  const editedBeforeSend = await tab1.updateRoundSummary(rA.id, roundId, "离线初稿v1", "离线未发前v2")
  assert.equal(editedBeforeSend[0].summary, "离线未发前v2")

  // Tab 2 shares the same account IndexedDB backend
  const tab2 = createOfflineAccountStorage({
    accountId: "user-b2",
    cloudStorage: makeFakeCloud({ accountId: "user-b2", initialRoutines: [rA], online: false }),
    accountBackend: backendFactory.createForAccount("user-b2"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
  })

  // Tab 1 starts flushQueue (now in-flight uploading "离线未发前v2"!)
  online = true
  cloud1.setOnline(true)
  const flushPromise = tab1.flushQueue({ manual: false })
  // Yield microtasks so markQueueItemSubmitting commits in IndexedDB before Tab 2 edits
  await new Promise((r) => setTimeout(r, 15))

  // While Tab 1's upload is in-flight, BOTH Tab 1 and Tab 2 MUST be blocked from editing the queued round!
  await assert.rejects(
    () => tab1.updateRoundSummary(rA.id, roundId, "离线未发前v2", "并发误改v3"),
    (err) => err.code === "QUEUED_ROUND_SUBMITTED",
  )
  await assert.rejects(
    () => tab2.updateRoundSummary(rA.id, roundId, "离线未发前v2", "跨标签误改v3"),
    (err) => err.code === "QUEUED_ROUND_SUBMITTED",
  )

  releaseInFlightPatch()
  const flushRes = await flushPromise
  assert.equal(flushRes.uploadedCount, 1)
  assert.equal(cloud1.routines.get(rA.id).reviews[0].summary, "离线未发前v2")
  tab1.dispose()
  tab2.dispose()

  // 2B. Lost HTTP response after server commit -> submittedOnce stays true -> offline edit MUST be rejected!
  const round2Id = "66666666-6666-4666-8666-666666666667"
  const cloudLost = makeFakeCloud({
    accountId: "user-b2-lost",
    initialRoutines: [rA],
    online: true,
    dropResponseAfterWrite: true,
  })
  const lostBackend = backendFactory.createForAccount("user-b2-lost")
  await lostBackend.replaceRoutines([rA], Date.now())
  const storeLost = createOfflineAccountStorage({
    accountId: "user-b2-lost",
    cloudStorage: cloudLost,
    accountBackend: lostBackend,
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
  })
  await storeLost.saveRoundReview(rA.id, {
    id: round2Id,
    recordedAt: 1700002010000,
    summary: "已落库但丢应答v1",
    entries: [],
  })
  // Server already has v1, client is in RETRYING with submittedOnce === true
  await assert.rejects(
    () => storeLost.updateRoundSummary(rA.id, round2Id, "已落库但丢应答v1", "不应被吞掉的v2"),
    (err) => err.code === "QUEUED_ROUND_SUBMITTED",
  )

  // 2C. Defense-in-depth CAS delete refuses to delete if stored payload somehow diverged!
  const casOutcome = await lostBackend.completeQueueItemIfUnchanged(
    `round:${round2Id}`,
    "mismatched-fingerprint",
    Date.now(),
  )
  assert.equal(casOutcome.deleted, false)
  assert.equal(casOutcome.diverged, true)
  assert.equal((await lostBackend.getQueueItem(`round:${round2Id}`))?.status, "failed")
  storeLost.dispose()
})

test("blocker 3 regression: sessionExpiresAt locks offline access when expired, no tokens stored, and deferred/cross-tab sign-out never revokes a new account", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "过期锁定验证套路")

  // 3A. writeActiveAccount stores ONLY non-sensitive sessionExpiresAt (never tokens/secrets)
  const futureExpiry = Date.now() + 60_000
  writeActiveAccount(
    { id: "user-a", name: "甲", email: "a@example.test" },
    { id: "sess-1", expiresAt: new Date(futureExpiry).toISOString(), token: "NEVER-PERSIST-THIS" },
    local,
  )
  const rawStored = local.getItem("tt-tactics:web:last-account:v1")
  assert.equal(rawStored.includes("NEVER-PERSIST-THIS"), false)
  const parsedLast = readLastAccount(local)
  assert.equal(parsedLast.sessionExpiresAt, futureExpiry)
  assert.equal(isLastAccountSessionExpired(parsedLast, futureExpiry - 1000), false)
  assert.equal(isLastAccountSessionExpired(parsedLast, futureExpiry + 1000), true)
  // Missing sessionExpiresAt fails closed!
  assert.equal(isLastAccountSessionExpired({ accountId: "user-a", active: true, expired: false, sessionExpiresAt: null }, Date.now()), true)

  // offlineAccountStorage with expired sessionExpiresAt MUST lock offline reads immediately
  let fakeNow = futureExpiry + 5_000
  let expiredEvents = 0
  const backendA = backendFactory.createForAccount("user-a")
  await backendA.replaceRoutines([rA], futureExpiry - 10_000)
  const storeExpired = createOfflineAccountStorage({
    accountId: "user-a",
    sessionExpiresAt: futureExpiry,
    cloudStorage: makeFakeCloud({ accountId: "user-a", online: false }),
    accountBackend: backendA,
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => false,
    now: () => fakeNow,
    onAuthMismatch: () => { expiredEvents += 1 },
  })
  await assert.rejects(() => storeExpired.listRoutines(), (err) => err.code === "SESSION_EXPIRED_LOCAL")
  assert.equal(expiredEvents, 1)
  storeExpired.dispose()

  // 3B. Deferred offline sign-out for Account A MUST NOT revoke Account B when Account B is currently signed in!
  setPendingServerSignOut("user-a", local)
  let signOutCalledFor = null
  const authClientWithB = {
    async getSession() {
      return {
        status: "authenticated",
        user: { id: "user-b", name: "乙", email: "b@example.test", emailVerified: true },
        session: { id: "sess-b", expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      }
    },
    async signOut({ expectedAccountId } = {}) {
      signOutCalledFor = expectedAccountId
    },
  }
  const resolved = await reconcilePendingServerSignOut({ authClient: authClientWithB, storage: local })
  assert.equal(resolved.preservedNewAccount, true)
  assert.equal(resolved.session.user.id, "user-b")
  assert.equal(signOutCalledFor, null, "Must NEVER call signOut when a newer account B is signed in!")
  assert.equal(readPendingServerSignOut(local), null)

  // 3C. Cross-tab logout race: Tab 1 clicks logout for Account A, server returns 409 ACCOUNT_MISMATCH because Tab 2 signed in as B -> B preserved, only A purged!
  writeActiveAccount({ id: "user-b", name: "乙", email: "b@example.test" }, { expiresAt: Date.now() + 3600_000 }, local)
  const storeAForRace = createOfflineAccountStorage({
    accountId: "user-a",
    cloudStorage: makeFakeCloud({ accountId: "user-a", initialRoutines: [rA], online: true }),
    accountBackend: backendFactory.createForAccount("user-a"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => true,
  })
  const snapA = await storeAForRace.inspectUnsyncedChanges()
  const authClientMismatch = {
    async signOut({ expectedAccountId } = {}) {
      assert.equal(expectedAccountId, "user-a")
      const err = new Error("当前登录账号已切换")
      err.status = 409
      err.code = "ACCOUNT_MISMATCH"
      throw err
    },
  }
  const raceLogout = await executeProtectedLogout({
    mode: LOGOUT_MODES.DISCARD,
    accountId: "user-a",
    expectedSnapshotHash: snapA.snapshotHash,
    offlineStorage: storeAForRace,
    authClient: authClientMismatch,
    storage: local,
    BroadcastChannelImpl: undefined,
  })
  assert.equal(raceLogout.accountSwitched, true)
  assert.equal(raceLogout.pendingServerSignOut, false)
  assert.equal(backendFactory.hasDatabase("user-a"), false)
  assert.equal(readLastAccount(local)?.accountId, "user-b", "Account B active metadata must remain intact!")
})

test("round-2 regression: slow signOut race across SYNC, EXPORT, and DISCARD preserves sibling-tab review/draft, locks account against offline reopen, and drops delayed responses", async () => {
  // Case A: SYNC mode + slow signOut + sibling tab adds new review AND a delayed GET response arrives after lock
  {
    const local = memoryStorage()
    const backendFactory = createMemoryAccountBackendFactory()
    const rA = makeRoutine("serve", "慢登出SYNC竞态套路")
    const backendA = backendFactory.createForAccount("user-slow-sync")
    await backendA.replaceRoutines([rA], Date.now())
    writeActiveAccount(
      { id: "user-slow-sync", name: "慢测甲", email: "slow-sync@example.test" },
      { expiresAt: Date.now() + 3600_000 },
      local,
    )

    let releaseDelayedList
    const delayedListPromise = new Promise((resolve) => {
      releaseDelayedList = resolve
    })
    let listCallCount = 0
    const cloudTab1 = createCloudStorage({
      accountId: "user-slow-sync",
      fetchImpl: async (url, init) => {
        if (init?.method === "PATCH") {
          return new Response(JSON.stringify({ reviews: [JSON.parse(init.body).round] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }
        listCallCount += 1
        return delayedListPromise
      },
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
    })

    const tab1 = createOfflineAccountStorage({
      accountId: "user-slow-sync",
      cloudStorage: cloudTab1,
      accountBackend: backendA,
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
      isNavigatorOnline: () => false, // enqueue without auto-flush first
    })

    // Seed initial review queued before SYNC logout
    await tab1.saveRoundReview(rA.id, {
      id: "51000000-0000-4000-8000-000000000001",
      recordedAt: 1700003000000,
      summary: "同步前已有实战",
      entries: [],
    })

    // Tab 2 shares the same account backend
    const tab2 = createOfflineAccountStorage({
      accountId: "user-slow-sync",
      cloudStorage: makeFakeCloud({ accountId: "user-slow-sync", initialRoutines: [rA], online: false }),
      accountBackend: backendA,
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
      isNavigatorOnline: () => false,
    })

    // Start a delayed in-flight GET /api/routines on Tab 1
    const delayedFetch = tab1.listRoutines()
    assert.equal(listCallCount, 1)

    // Slow signOut gate: server signs out, but response is delayed while Tab 2 writes a new review!
    let releaseSignOut
    const signOutGate = new Promise((resolve) => {
      releaseSignOut = resolve
    })
    let signOutStarted
    const signOutStartedPromise = new Promise((resolve) => {
      signOutStarted = resolve
    })
    const slowAuthClient = {
      async signOut({ expectedAccountId }) {
        assert.equal(expectedAccountId, "user-slow-sync")
        signOutStarted()
        await signOutGate
      },
    }

    const snapBefore = await tab1.inspectUnsyncedChanges()
    const publishedEvents = []
    class FakeBC {
      postMessage(msg) { publishedEvents.push(msg) }
      close() {}
    }

    const logoutPromise = executeProtectedLogout({
      mode: LOGOUT_MODES.SYNC,
      accountId: "user-slow-sync",
      expectedSnapshotHash: snapBefore.snapshotHash,
      offlineStorage: tab1,
      authClient: slowAuthClient,
      storage: local,
      BroadcastChannelImpl: FakeBC,
    })

    // Wait until flush finished and signOut is in-flight, then Tab 2 adds a brand-new review!
    await signOutStartedPromise
    const newRoundId = "51000000-0000-4000-8000-000000000002"
    await tab2.saveRoundReview(rA.id, {
      id: newRoundId,
      recordedAt: 1700003010000,
      summary: "慢登出期间标签2新增实战",
      entries: [],
    })

    // Now release the slow signOut 200 response!
    releaseSignOut()
    await assert.rejects(
      () => logoutPromise,
      (err) => err.code === "LOCAL_STATE_CHANGED_AFTER_SIGNOUT" && err.serverSignedOut === true && err.pendingCount === 1,
    )

    // Verify Tab 2's new review was NOT purged and is paused as AUTH_PAUSED!
    const remainingQueue = await backendA.listQueue()
    assert.equal(remainingQueue.length, 1)
    assert.equal(remainingQueue[0].roundId, newRoundId)
    assert.equal(remainingQueue[0].status, "auth_paused")

    // Verify account is marked expired -> offline reopen FORBIDDEN!
    const lastAfter = readLastAccount(local)
    assert.equal(lastAfter.active, false)
    assert.equal(lastAfter.expired, true)
    assert.equal(isLastAccountSessionExpired(lastAfter, Date.now()), true)
    assert.ok(publishedEvents.some((e) => e.reason === "session-expired" && e.previousAccountId === "user-slow-sync"))

    // Verify delayed GET response arriving AFTER lock is dropped and does NOT overwrite cache!
    releaseDelayedList(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )
    await assert.rejects(() => delayedFetch, (err) => err.code === "SESSION_DISPOSED")
    assert.equal((await backendA.readRoutines()).length, 1, "Delayed response must NOT overwrite cached routines!")
    tab2.dispose()
  }

  // Case B: SYNC, EXPORT, and DISCARD + slow signOut + Tab 2 writes draft during signOut -> draft preserved & account locked!
  for (const mode of [LOGOUT_MODES.SYNC, LOGOUT_MODES.EXPORT, LOGOUT_MODES.DISCARD]) {
    const accountId = `user-slow-draft-${mode}`
    const local = memoryStorage()
    const backendFactory = createMemoryAccountBackendFactory()
    const rA = makeRoutine("serve", `慢登出草稿竞态-${mode}`)
    const backendA = backendFactory.createForAccount(accountId)
    await backendA.replaceRoutines([rA], Date.now())
    writeActiveAccount({ id: accountId, name: "草稿测", email: `${mode}@example.test` }, { expiresAt: Date.now() + 3600_000 }, local)

    const store = createOfflineAccountStorage({
      accountId,
      cloudStorage: makeFakeCloud({ accountId, initialRoutines: [rA], online: true }),
      accountBackend: backendA,
      getLocalStorage: () => local,
      getLocks: () => null,
      targetWindow: () => null,
      targetDocument: () => null,
      BroadcastChannelImpl: () => undefined,
      isNavigatorOnline: () => true,
    })

    let releaseSignOut
    const signOutGate = new Promise((resolve) => { releaseSignOut = resolve })
    let signOutStarted
    const signOutStartedPromise = new Promise((resolve) => { signOutStarted = resolve })
    const slowAuth = {
      async signOut() {
        signOutStarted()
        await signOutGate
      },
    }

    let snapshotHash
    if (mode === LOGOUT_MODES.EXPORT) {
      const receipt = await prepareLogoutExport({ offlineStorage: store, onDownloadBackup: () => {} })
      snapshotHash = receipt.snapshotHash
    } else {
      snapshotHash = (await store.inspectUnsyncedChanges()).snapshotHash
    }

    const logoutPromise = executeProtectedLogout({
      mode,
      accountId,
      expectedSnapshotHash: snapshotHash,
      confirmedExportSaved: mode === LOGOUT_MODES.EXPORT,
      offlineStorage: store,
      authClient: slowAuth,
      storage: local,
      BroadcastChannelImpl: undefined,
    })

    await signOutStartedPromise
    // Sibling tab writes a new draft during slow signOut!
    createWebDraftStorage(accountId, () => local).store("serve", createDraft("serve"), makeDraft("serve"))
    releaseSignOut()

    await assert.rejects(
      () => logoutPromise,
      (err) => err.code === "LOCAL_STATE_CHANGED_AFTER_SIGNOUT" && err.serverSignedOut === true,
    )
    assert.equal(inspectWebDrafts(accountId, local).hasUnsaved, true, `${mode}: sibling tab draft MUST survive slow signOut`)
    assert.equal(isLastAccountSessionExpired(readLastAccount(local), Date.now()), true, `${mode}: account MUST be locked against offline reopen`)
  }
})

test("deleteRoutine blocks when queued or failed local reviews exist, succeeds after sync recovery, handles flush races, and preserves server 409 conflict protection", async () => {
  const local = memoryStorage()
  const backendFactory = createMemoryAccountBackendFactory()
  const rA = makeRoutine("serve", "含待补传复盘的套路")
  let failAppend = null
  let releaseAppend = null
  let appendGate = null
  let appendEntered = null
  const cloud = makeFakeCloud({
    accountId: "user-del-guard",
    initialRoutines: [rA],
    online: true,
    onAppendCall: async () => {
      if (appendEntered) appendEntered()
      if (appendGate) await appendGate
      if (failAppend) throw failAppend
    },
  })

  let onlineFlag = true
  let trashedCount = 0
  const store = createOfflineAccountStorage({
    accountId: "user-del-guard",
    cloudStorage: cloud,
    accountBackend: backendFactory.createForAccount("user-del-guard"),
    getLocalStorage: () => local,
    getLocks: () => null,
    targetWindow: () => null,
    targetDocument: () => null,
    BroadcastChannelImpl: () => undefined,
    isNavigatorOnline: () => onlineFlag,
    onRoutineTrashed: () => { trashedCount += 1 },
  })
  await store.listRoutines()

  // 1) Offline queued review -> deleteRoutine must block locally without hitting cloud DELETE or stranding queue
  onlineFlag = false
  cloud.setOnline(false)
  await store.saveRoundReview(rA.id, {
    id: "f1111111-1111-4111-8111-111111111111",
    recordedAt: 1700000500000,
    summary: "离线待传复盘",
    entries: [],
  })
  const [overlaidOffline] = await store.listRoutines()
  assert.equal(overlaidOffline.reviews.length, 1)

  onlineFlag = true
  cloud.setOnline(true)
  // Even once network flag flips back before flush runs, deleting with a pending queue entry is blocked locally
  await assert.rejects(
    () => store.deleteRoutine(overlaidOffline),
    (err) => err.code === "LOCAL_UNSYNCED_REVIEWS" && err.status === 409 && /待补传|同步/.test(err.message),
  )
  // Also blocks if caller passed stale pre-overlay rA (preventing cloud delete + orphaned queue!)
  await assert.rejects(
    () => store.deleteRoutine(rA),
    (err) => err.code === "LOCAL_UNSYNCED_REVIEWS" && err.status === 409,
  )
  assert.equal(cloud.getDeleteCalls(), 0)
  assert.equal(cloud.routines.has(rA.id), true)

  // 2) Failed upload state -> deleteRoutine prompts clearly about failed unsynced review
  const badErr = new Error("模拟补传校验拒绝")
  badErr.status = 422
  failAppend = badErr
  const failedFlush = await store.flushQueue({ manual: false })
  assert.equal(failedFlush.failedCount, 1)
  await assert.rejects(
    () => store.deleteRoutine(overlaidOffline),
    (err) => err.code === "LOCAL_UNSYNCED_REVIEWS" && /补传失败|立即重试/.test(err.message),
  )
  assert.equal(cloud.getDeleteCalls(), 0)

  // 3) Race: manual flush is in-flight concurrently with deleteRoutine -> waits for flush, then deletes cleanly!
  failAppend = null
  appendGate = new Promise((resolve) => { releaseAppend = resolve })
  const enteredPromise = new Promise((resolve) => { appendEntered = resolve })
  const inflightFlush = store.flushQueue({ manual: true })
  await enteredPromise

  const concurrentDelete = store.deleteRoutine(overlaidOffline)
  // Must NOT have called cloud.deleteRoutine while append is still in-flight!
  assert.equal(cloud.getDeleteCalls(), 0)
  releaseAppend()
  await Promise.all([inflightFlush, concurrentDelete])

  assert.equal(cloud.getDeleteCalls(), 1)
  assert.equal(cloud.routines.has(rA.id), false)
  assert.equal((await store.getSyncStatus()).totalCount, 0)
  assert.equal(trashedCount, 1)

  // 4) Cross-tab lock busy race: another tab holds the account exclusive lock -> rejects with SYNC_IN_PROGRESS
  const rB = { ...makeRoutine("receive", "并发锁测试套路"), id: "22222222-2222-4222-8222-222222222222" }
  cloud.routines.set(rB.id, structuredClone(rB))
  await store.listRoutines()
  local.setItem("tt-tactics:web:account-op-lock:v1:user-del-guard", JSON.stringify({ token: "other-tab", expiresAt: Date.now() + 30_000 }))
  await assert.rejects(
    () => store.deleteRoutine(rB),
    (err) => err.code === "SYNC_IN_PROGRESS" && err.status === 409,
  )
  local.removeItem("tt-tactics:web:account-op-lock:v1:user-del-guard")

  // 5) Preserves server 409 concurrent conflict protection when another device added a review on cloud
  cloud.routines.get(rB.id).reviews.push({
    id: "f2222222-2222-4222-8222-222222222222",
    recordedAt: 1700000510000,
    summary: "另一台设备新增的实战",
    entries: [],
  })
  await assert.rejects(
    () => store.deleteRoutine(rB),
    (err) => err.status === 409 && err.code === "REVIEW_REVISION_CONFLICT",
  )
  assert.equal(cloud.routines.has(rB.id), true)
  const [refreshedB] = await store.listRoutines()
  await store.deleteRoutine(refreshedB)
  assert.equal(cloud.routines.has(rB.id), false)
  store.dispose()
})

import assert from "node:assert/strict"
import test from "node:test"
import { buildRoutineSteps, chooseStroke, createDraft, getSuggestions, updateServe } from "../../app/rally/rally-domain.mjs"
import { createGuestStore, createMemoryGuestBackend } from "../src/guest-store.mjs"
import {
  DEFAULT_MIGRATION_MODE,
  MIGRATION_MODES,
  createMigrationCoordinator,
  shouldPromptGuestMigration,
} from "../src/migration.mjs"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function makeRoutine(mode = "serve", title = "游客套路") {
  let draft = updateServe(createDraft(mode), { family: "hook", spin: "sideUnder", zone: "fh-short" })
  const count = mode === "serve" ? 3 : 4
  for (let i = 1; i < count; i += 1) {
    draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
  }
  return {
    title,
    mode,
    myHand: draft.myHand,
    hand: draft.hand,
    status: "practice",
    category: "",
    note: "",
    steps: buildRoutineSteps(draft),
  }
}

function makeFakeCloud({ accountId = "user-a", failImport = null, failPrefs = null, initialPrefsRevision = 0, onImport = null } = {}) {
  const importsByKey = new Map()
  let importedCalls = 0
  let prefsState = { account: accountId, groups: [], revision: initialPrefsRevision }
  const importIds = []

  return {
    accountId,
    importIds,
    getImportCallCount: () => importedCalls,
    getUniqueImportCount: () => importsByKey.size,
    getPrefs: () => prefsState,
    notify() {},
    async restoreRoutineLibrary(backup, importId) {
      importedCalls += 1
      importIds.push(importId)
      if (onImport) await onImport({ backup, importId, callNumber: importedCalls })
      if (failImport) {
        const err = failImport(importedCalls)
        if (err) throw err
      }
      const parsed = JSON.parse(backup)
      const count = parsed.routines.length
      if (!importsByKey.has(importId)) {
        importsByKey.set(importId, { backup, count })
      }
      return importsByKey.get(importId).count
    },
    preferencesAdapter: {
      async load() {
        return { ...prefsState }
      },
      async write(base, groups) {
        if (failPrefs) {
          const err = failPrefs()
          if (err) throw err
        }
        prefsState = { account: accountId, groups: [...groups], revision: base.revision + 1 }
        return { ...prefsState }
      },
    },
  }
}

test("default mode is keep; all three migration modes (keep, clear, skip) behave accurately", async () => {
  assert.equal(DEFAULT_MIGRATION_MODE, MIGRATION_MODES.KEEP)

  const local = memoryStorage()
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await guestStore.saveRoutine(makeRoutine("serve", "套路一"))
  await guestStore.saveRoutine(makeRoutine("receive", "套路二"))
  await guestStore.preferencesAdapter.write(null, ["push"])

  const coordinator = createMigrationCoordinator({ getLocalStorage: () => local, getLocks: () => null })

  // 1. SKIP: no cloud writes, local guest data intact, auto-prompt suppressed for same snapshot
  const cloudSkip = makeFakeCloud({ accountId: "user-skip" })
  const skipResult = await coordinator.execute({
    mode: MIGRATION_MODES.SKIP,
    expectedAccountId: "user-skip",
    guestStore,
    cloudStorage: cloudSkip,
    verifyActiveAccount: async () => "user-skip",
  })
  assert.equal(skipResult.skipped, true)
  assert.equal(cloudSkip.getImportCallCount(), 0)
  assert.equal((await guestStore.listRoutines()).length, 2)
  assert.equal(shouldPromptGuestMigration("user-skip", await guestStore.snapshotForMigration(), local), false)

  // 2. KEEP (default): migrates to cloud, keeps local guest routines & prefs untouched
  const cloudKeep = makeFakeCloud({ accountId: "user-keep" })
  const keepResult = await coordinator.execute({
    expectedAccountId: "user-keep",
    guestStore,
    cloudStorage: cloudKeep,
    verifyActiveAccount: async () => "user-keep",
  })
  assert.equal(keepResult.mode, MIGRATION_MODES.KEEP)
  assert.equal(keepResult.migratedCount, 2)
  assert.equal(keepResult.deletedCount, 0)
  assert.equal(keepResult.prefsMigrated, true)
  assert.equal((await guestStore.listRoutines()).length, 2)
  assert.deepEqual(cloudKeep.getPrefs().groups, ["push"])

  // 3. CLEAR: migrates to cloud and clears unchanged local guest routines & prefs after confirmed success
  const cloudClear = makeFakeCloud({ accountId: "user-clear" })
  const clearResult = await coordinator.execute({
    mode: MIGRATION_MODES.CLEAR,
    expectedAccountId: "user-clear",
    guestStore,
    cloudStorage: cloudClear,
    verifyActiveAccount: async () => "user-clear",
  })
  assert.equal(clearResult.mode, MIGRATION_MODES.CLEAR)
  assert.equal(clearResult.migratedCount, 2)
  assert.equal(clearResult.deletedCount, 2)
  assert.equal(clearResult.prefsCleared, true)
  assert.equal((await guestStore.listRoutines()).length, 0)
  assert.equal((await guestStore.snapshotForMigration()).hasGuestData, false)
})

test("migration failure never deletes local guest data, and retry reuses the exact same importId idempotently", async () => {
  const local = memoryStorage()
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })
  await guestStore.saveRoutine(makeRoutine("serve", "失败重试测试"))

  const coordinator = createMigrationCoordinator({ getLocalStorage: () => local, getLocks: () => null })

  // Fail on attempt 1, succeed on attempt 2
  const cloud = makeFakeCloud({
    accountId: "user-retry",
    failImport: (callNo) => (callNo === 1 ? new Error("模拟网络超时") : null),
  })

  await assert.rejects(
    () =>
      coordinator.execute({
        mode: MIGRATION_MODES.CLEAR,
        expectedAccountId: "user-retry",
        guestStore,
        cloudStorage: cloud,
        verifyActiveAccount: async () => "user-retry",
      }),
    /模拟网络超时/,
  )
  // CRITICAL: local guest copy MUST NOT be deleted after failure
  assert.equal((await guestStore.listRoutines()).length, 1)

  // Retry succeeds using the EXACT same importId for idempotency
  const retryResult = await coordinator.execute({
    mode: MIGRATION_MODES.CLEAR,
    expectedAccountId: "user-retry",
    guestStore,
    cloudStorage: cloud,
    verifyActiveAccount: async () => "user-retry",
  })
  assert.equal(cloud.importIds.length, 2)
  assert.equal(cloud.importIds[0], cloud.importIds[1], "retry must reuse persisted importId")
  assert.equal(retryResult.migratedCount, 1)
  assert.equal(retryResult.deletedCount, 1)
  assert.equal((await guestStore.listRoutines()).length, 0)
})

test("clear mode preserves concurrently modified or newly added guest records and blocks concurrent/cross-account races", async () => {
  const local = memoryStorage()
  let clock = 100_000
  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
    now: () => (clock += 50),
  })
  const rUnchanged = await guestStore.saveRoutine(makeRoutine("serve", "保持不变"))
  const rEditedDuringUpload = await guestStore.saveRoutine(makeRoutine("receive", "上传期间修改"))

  const coordinator = createMigrationCoordinator({ getLocalStorage: () => local, getLocks: () => null })

  // 1. Concurrent modification + concurrent second call lock rejection
  let secondCallError = null
  const cloud = makeFakeCloud({
    accountId: "user-race",
    onImport: async () => {
      // Attempt a concurrent migration call while first is in flight
      try {
        await coordinator.execute({
          mode: MIGRATION_MODES.CLEAR,
          expectedAccountId: "user-race",
          guestStore,
          cloudStorage: cloud,
          verifyActiveAccount: async () => "user-race",
        })
      } catch (error) {
        secondCallError = error
      }
      // Edit one routine and create a brand-new routine in guest store mid-upload
      await guestStore.saveRoutine({ ...rEditedDuringUpload, note: "上传时新加笔记" })
      await guestStore.saveRoutine(makeRoutine("serve", "上传时新建套路"))
    },
  })

  const result = await coordinator.execute({
    mode: MIGRATION_MODES.CLEAR,
    expectedAccountId: "user-race",
    guestStore,
    cloudStorage: cloud,
    verifyActiveAccount: async () => "user-race",
  })

  assert.equal(secondCallError?.code, "MIGRATION_IN_PROGRESS")
  assert.equal(result.migratedCount, 2)
  assert.equal(result.deletedCount, 1)
  assert.equal(result.preservedCount, 1)
  assert.equal(result.newlyAddedCount, 1)

  const remaining = await guestStore.listRoutines()
  assert.equal(remaining.length, 2)
  assert.ok(!remaining.some((item) => item.id === rUnchanged.id))
  assert.ok(remaining.some((item) => item.id === rEditedDuringUpload.id))

  // 2. Cross-account switch detected pre-flight: zero cloud writes, zero local deletion
  const cloudCross = makeFakeCloud({ accountId: "user-a" })
  await assert.rejects(
    () =>
      coordinator.execute({
        mode: MIGRATION_MODES.CLEAR,
        expectedAccountId: "user-a",
        guestStore,
        cloudStorage: cloudCross,
        verifyActiveAccount: async () => "user-b",
      }),
    (err) => err.code === "ACCOUNT_MISMATCH",
  )
  assert.equal(cloudCross.getImportCallCount(), 0)
  assert.equal((await guestStore.listRoutines()).length, 2)

  // 3. Cross-account switch detected post-flight (after upload): MUST NOT delete local guest data
  let verifyCount = 0
  await assert.rejects(
    () =>
      coordinator.execute({
        mode: MIGRATION_MODES.CLEAR,
        expectedAccountId: "user-a",
        guestStore,
        cloudStorage: cloudCross,
        verifyActiveAccount: async () => {
          verifyCount += 1
          return verifyCount === 1 ? "user-a" : "user-b"
        },
      }),
    (err) => err.code === "ACCOUNT_MISMATCH",
  )
  assert.equal((await guestStore.listRoutines()).length, 2)
})

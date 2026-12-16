import { createRoutineId } from "../../app/rally/routine-id.mjs"

export const MIGRATION_MODES = {
  KEEP: "keep",
  CLEAR: "clear",
  SKIP: "skip",
}

export const DEFAULT_MIGRATION_MODE = MIGRATION_MODES.KEEP

const MIGRATION_LEDGER_KEY = "tt-tactics:web:migration-ledger:v1"
const MIGRATION_LOCK_KEY = "tt-tactics:web:migration-lock:v1"
const MIGRATION_LOCK_NAME = "tt-tactics:web:guest-migration"
const LOCK_TTL_MS = 60_000
const MAX_LEDGER_ENTRIES = 50

function readLedger(storage) {
  try {
    const raw = storage?.getItem(MIGRATION_LEDGER_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeLedger(storage, ledger) {
  try {
    const entries = Object.entries(ledger)
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, MAX_LEDGER_ENTRIES)
    storage?.setItem(MIGRATION_LEDGER_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch { /* Ledger persistence is best-effort; in-memory retry still works. */ }
}

export function migrationLedgerKey(accountId, snapshotHash) {
  return `${accountId}:${snapshotHash}`
}

export function getMigrationRecord(accountId, snapshotHash, storage = globalThis.localStorage) {
  if (!accountId || !snapshotHash) return null
  const ledger = readLedger(storage)
  return ledger[migrationLedgerKey(accountId, snapshotHash)] ?? null
}

function upsertMigrationRecord(accountId, snapshotHash, patch, storage) {
  const ledger = readLedger(storage)
  const key = migrationLedgerKey(accountId, snapshotHash)
  const next = {
    ...(ledger[key] ?? {}),
    ...patch,
    accountId,
    snapshotHash,
    updatedAt: Date.now(),
  }
  ledger[key] = next
  writeLedger(storage, ledger)
  return next
}

export function markGuestMigrationSkipped(accountId, snapshotHash, storage = globalThis.localStorage) {
  return upsertMigrationRecord(accountId, snapshotHash, { status: "skipped" }, storage)
}

export function shouldPromptGuestMigration(accountId, snapshot, storage = globalThis.localStorage) {
  if (!accountId || !snapshot?.hasGuestData) return false
  const existing = getMigrationRecord(accountId, snapshot.snapshotHash, storage)
  if (!existing) return true
  // Do not auto-prompt again for the exact same unchanged snapshot if user already migrated or skipped it.
  // If guest data changes (new snapshotHash), auto-prompt triggers cleanly again.
  return existing.status !== "migrated" && existing.status !== "skipped"
}

export function createMigrationCoordinator({
  getLocalStorage = () => globalThis.localStorage,
  getLocks = () => globalThis.navigator?.locks,
  now = () => Date.now(),
} = {}) {
  let localInFlight = false

  async function withExclusiveLock(task) {
    if (localInFlight) {
      const error = new Error("当前正在执行游客数据迁入，请等待本次完成。")
      error.code = "MIGRATION_IN_PROGRESS"
      throw error
    }

    const locks = getLocks()
    if (locks && typeof locks.request === "function") {
      localInFlight = true
      try {
        let acquired = false
        let taskResult
        await locks.request(MIGRATION_LOCK_NAME, { ifAvailable: true }, async (lock) => {
          if (!lock) return
          acquired = true
          taskResult = await task()
        })
        if (!acquired) {
          const error = new Error("另一标签页正在执行游客数据迁入，请稍候完成后刷新。")
          error.code = "MIGRATION_LOCKED"
          throw error
        }
        return taskResult
      } finally {
        localInFlight = false
      }
    }

    // Fallback cross-tab lease using localStorage when Web Locks API is unavailable.
    const storage = getLocalStorage()
    const token = createRoutineId()
    const currentNow = now()
    try {
      const existingRaw = storage?.getItem(MIGRATION_LOCK_KEY)
      if (existingRaw) {
        const existing = JSON.parse(existingRaw)
        if (existing?.expiresAt > currentNow) {
          const error = new Error("另一标签页正在执行游客数据迁入，请稍候完成后刷新。")
          error.code = "MIGRATION_LOCKED"
          throw error
        }
      }
      storage?.setItem(MIGRATION_LOCK_KEY, JSON.stringify({ token, expiresAt: currentNow + LOCK_TTL_MS }))
      const confirmed = JSON.parse(storage?.getItem(MIGRATION_LOCK_KEY) ?? "null")
      if (storage && confirmed?.token !== token) {
        const error = new Error("另一标签页正在执行游客数据迁入，请稍候完成后刷新。")
        error.code = "MIGRATION_LOCKED"
        throw error
      }
    } catch (error) {
      if (error?.code === "MIGRATION_LOCKED") throw error
    }

    localInFlight = true
    try {
      return await task()
    } finally {
      localInFlight = false
      try {
        const current = JSON.parse(storage?.getItem(MIGRATION_LOCK_KEY) ?? "null")
        if (current?.token === token) storage?.removeItem(MIGRATION_LOCK_KEY)
      } catch { /* Ignore cleanup failure. */ }
    }
  }

  /**
   * Execute guest-to-cloud migration with explicit mode:
   * - "keep" (default): upload idempotently and retain local guest copy untouched.
   * - "clear": upload idempotently; ONLY after confirmed success and verified account match,
   *            clear migrated routines/preferences whose local fingerprint is STILL unchanged.
   * - "skip": do not upload, do not delete, record skip for (accountId, snapshotHash).
   */
  async function execute({
    mode = DEFAULT_MIGRATION_MODE,
    expectedAccountId,
    guestStore,
    cloudStorage,
    verifyActiveAccount,
  }) {
    if (!Object.values(MIGRATION_MODES).includes(mode)) {
      throw new Error("无效的迁入策略。")
    }
    if (typeof expectedAccountId !== "string" || !expectedAccountId.trim()) {
      throw new Error("请先登录已验证账号后再迁入游客数据。")
    }
    const accountId = expectedAccountId.trim()
    const storage = getLocalStorage()

    return withExclusiveLock(async () => {
      // 1. Always re-read a fresh atomic guest snapshot inside the exclusive lock.
      const snapshot = await guestStore.snapshotForMigration()
      if (!snapshot.hasGuestData) {
        return {
          mode,
          migratedCount: 0,
          deletedCount: 0,
          preservedCount: 0,
          newlyAddedCount: 0,
          prefsMigrated: false,
          prefsPreservedExisting: false,
          prefsCleared: false,
          skipped: mode === MIGRATION_MODES.SKIP,
        }
      }

      if (mode === MIGRATION_MODES.SKIP) {
        markGuestMigrationSkipped(accountId, snapshot.snapshotHash, storage)
        return {
          mode,
          migratedCount: 0,
          deletedCount: 0,
          preservedCount: snapshot.routineCount,
          newlyAddedCount: 0,
          prefsMigrated: false,
          prefsPreservedExisting: false,
          prefsCleared: false,
          skipped: true,
        }
      }

      // 2. Verify active session matches expectedAccountId BEFORE touching cloud.
      if (typeof verifyActiveAccount === "function") {
        const verified = await verifyActiveAccount()
        if (!verified || verified !== accountId) {
          const error = new Error("当前登录账号已变更，已取消迁入以防止跨账号误写，且未删除任何本机游客数据。")
          error.code = "ACCOUNT_MISMATCH"
          throw error
        }
      }

      // 3. Persist deterministic importId per (accountId, snapshotHash) BEFORE network call
      //    so retries after partial/timeout failure remain strictly idempotent on the server.
      const existingRecord = getMigrationRecord(accountId, snapshot.snapshotHash, storage)
      const importId = existingRecord?.importId ?? createRoutineId()
      upsertMigrationRecord(
        accountId,
        snapshot.snapshotHash,
        { importId, status: existingRecord?.status === "migrated" ? "migrated" : "pending" },
        storage,
      )

      // 4. Upload routines via idempotent /api/routines/import (with server-side X-TT-Expected-Account).
      let migratedCount = 0
      if (snapshot.routineCount > 0) {
        const importedCount = await cloudStorage.restoreRoutineLibrary(snapshot.backupJson, importId)
        if (importedCount !== snapshot.routineCount) {
          throw new Error("云端返回迁入条数与本机快照不一致，为确保安全未删除本机游客数据，请重试。")
        }
        migratedCount = importedCount
      }

      // 5. Migrate guest receive-group preferences ONLY if account has no preferences yet (revision === 0).
      let prefsMigrated = false
      let prefsPreservedExisting = false
      if (snapshot.guestPrefsGroups !== null) {
        const remotePrefs = await cloudStorage.preferencesAdapter.load()
        if (remotePrefs.revision === 0) {
          try {
            await cloudStorage.preferencesAdapter.write(remotePrefs, snapshot.guestPrefsGroups)
            prefsMigrated = true
          } catch (error) {
            if (error?.status === 409 && error?.code !== "ACCOUNT_MISMATCH") {
              // Another device initialized account preferences concurrently; do not overwrite.
              prefsPreservedExisting = true
            } else {
              throw error
            }
          }
        } else {
          prefsPreservedExisting = true
        }
      }

      // 6. Double-check session didn't switch mid-flight before marking migrated or clearing local copy.
      if (typeof verifyActiveAccount === "function") {
        const postVerified = await verifyActiveAccount()
        if (!postVerified || postVerified !== accountId) {
          const error = new Error("登录账号状态已变更，未删除本机游客数据，请刷新确认。")
          error.code = "ACCOUNT_MISMATCH"
          throw error
        }
      }

      upsertMigrationRecord(accountId, snapshot.snapshotHash, { importId, status: "migrated" }, storage)
      cloudStorage.notify?.()

      // 7. ONLY clear migrated & still-unchanged guest data when user explicitly chose "clear"
      //    and all cloud steps above succeeded.
      if (mode === MIGRATION_MODES.CLEAR) {
        const clearResult = await guestStore.clearMigratedUnchanged(
          snapshot.entries,
          snapshot.guestPrefsRaw,
        )
        return {
          mode,
          importId,
          migratedCount,
          deletedCount: clearResult.deletedCount,
          preservedCount: clearResult.preservedCount,
          newlyAddedCount: clearResult.newlyAddedCount,
          prefsMigrated,
          prefsPreservedExisting,
          prefsCleared: clearResult.prefsCleared,
          skipped: false,
        }
      }

      return {
        mode,
        importId,
        migratedCount,
        deletedCount: 0,
        preservedCount: snapshot.routineCount,
        newlyAddedCount: 0,
        prefsMigrated,
        prefsPreservedExisting,
        prefsCleared: false,
        skipped: false,
      }
    })
  }

  return { execute }
}

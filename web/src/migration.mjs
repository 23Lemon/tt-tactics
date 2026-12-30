import { createRoutineId } from "../../app/rally/routine-id.mjs"
import {
  createTourCompletedPreference,
  createTourSeenPreference,
  resolveWebStartupScope,
} from "../../app/rally/startup-preference.mjs"
import { computeRoutineContentFingerprint, deriveDeterministicUuid } from "./guest-store.mjs"

const LIBRARY_TUTORIAL_CHANNEL = "library-tutorial"

/**
 * Carry over the local 套路库实操教程 ("library-tutorial") completion state from guest
 * ("web:guest") to a newly registered account ONLY when:
 * 1. The target account is newly registered in this flow (`isNewAccount === true`),
 * 2. Guest data migration actually succeeded (`!skipped && (migratedCount > 0 || prefsMigrated)`),
 * 3. Guest had genuinely COMPLETED the library tutorial (saved the tutorial routine or explicitly
 *    finished at the final step — tracked via `tour-completed`, NEVER via `tour-seen` alone so
 *    skipped or historical `seen`-only sessions are not misidentified as completed).
 *
 * Strictly migrates ONLY `"library-tutorial"` (never `"editor-spotlight"`), preserves manual
 * tutorial replay, never mutates guest drafts/flags or server state, and never throws on storage
 * access errors so an already-succeeded migration is never blocked.
 */
export function carryOverGuestTutorialCompletion({
  targetAccountId,
  migrationResult,
  isNewAccount = false,
  storage,
  getStorage,
} = {}) {
  try {
    if (!isNewAccount) return { carriedChannels: [] }
    const normalizedTarget = typeof targetAccountId === "string" ? targetAccountId.trim() : ""
    if (!normalizedTarget) return { carriedChannels: [] }
    if (!migrationResult || migrationResult.skipped) return { carriedChannels: [] }
    const actuallyMigrated =
      (Number(migrationResult.migratedCount) || 0) > 0 || Boolean(migrationResult.prefsMigrated)
    if (!actuallyMigrated) return { carriedChannels: [] }

    const resolveStorage = () => {
      if (typeof getStorage === "function") return getStorage()
      if (storage !== undefined) return storage
      return globalThis.localStorage
    }

    const guestScope = resolveWebStartupScope(null)
    const targetScope = resolveWebStartupScope(normalizedTarget)

    const guestCompletedPref = createTourCompletedPreference(
      resolveStorage,
      () => guestScope,
      LIBRARY_TUTORIAL_CHANNEL,
    )
    if (!guestCompletedPref.read()) {
      return { carriedChannels: [] }
    }

    const targetSeenPref = createTourSeenPreference(
      resolveStorage,
      () => targetScope,
      LIBRARY_TUTORIAL_CHANNEL,
    )
    const targetCompletedPref = createTourCompletedPreference(
      resolveStorage,
      () => targetScope,
      LIBRARY_TUTORIAL_CHANNEL,
    )
    const seenWritten = targetSeenPref.write(true)
    if (!seenWritten.ok) {
      return { carriedChannels: [] }
    }
    targetCompletedPref.write(true)
    return { carriedChannels: [LIBRARY_TUTORIAL_CHANNEL] }
  } catch {
    return { carriedChannels: [] }
  }
}

export const MIGRATION_MODES = {
  KEEP: "keep",
  CLEAR: "clear",
  SKIP: "skip",
}

export const DEFAULT_MIGRATION_MODE = MIGRATION_MODES.KEEP

const MIGRATION_LEDGER_KEY = "tt-tactics:web:migration-ledger:v1"
const MIGRATION_LOCK_KEY = "tt-tactics:web:migration-lock:v1"
const MIGRATION_LOCK_NAME = "tt-tactics:web:guest-migration"
const IMPORT_ID_NAMESPACE = "tt-tactics:web:migration-import-id:v1"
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
    return true
  } catch {
    // Ledger is strictly a non-authoritative UI prompt hint; deterministic importId does not depend on it.
    return false
  }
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
  return existing.status !== "migrated" && existing.status !== "skipped"
}

/**
 * Derive a deterministic RFC 4122 UUID strictly from (accountId, routinesHash).
 * - Never depends on localStorage writability (safe under QuotaExceededError + network timeout retries).
 * - Decoupled from preferences hash so preferences-only edits never trigger duplicate routine imports.
 */
export async function deriveMigrationImportId(accountId, routinesHash) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("deriveMigrationImportId requires accountId.")
  }
  if (typeof routinesHash !== "string" || !routinesHash.trim()) {
    throw new Error("deriveMigrationImportId requires routinesHash.")
  }
  return deriveDeterministicUuid(IMPORT_ID_NAMESPACE, [accountId.trim(), routinesHash.trim()])
}

function verifyLiveCloudMatchesSnapshot(snapshotEntries, liveCloudRoutines) {
  const available = new Map()
  for (const item of liveCloudRoutines) {
    const fp = computeRoutineContentFingerprint(item)
    available.set(fp, (available.get(fp) ?? 0) + 1)
  }
  let missingOrModified = 0
  for (const entry of snapshotEntries) {
    const fp = entry.contentFingerprint
    const remaining = available.get(fp) ?? 0
    if (remaining > 0) {
      available.set(fp, remaining - 1)
    } else {
      missingOrModified += 1
    }
  }
  return {
    intact: missingOrModified === 0,
    unmatchedCount: missingOrModified,
  }
}

function buildCloudVerificationFailureMessage({ missingCount = 0, modifiedCount = 0, unmatchedCount = 0 }) {
  const details = []
  if (missingCount > 0) details.push(`缺失 ${missingCount} 条`)
  if (modifiedCount > 0) details.push(`已修改 ${modifiedCount} 条`)
  if (!details.length && unmatchedCount > 0) details.push(`${unmatchedCount} 条未在云端找到完整匹配记录`)
  const suffix = details.length ? `（${details.join("，")}）` : ""
  return `核验当前云端记录未通过${suffix}，为避免误删本机唯一原件，已阻止清除本机游客数据。如需重新同步，请先检查云端或通过 JSON 备份导入。`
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
   * - "keep" (default): idempotently migrate using deterministic (accountId, routinesHash) importId and keep local copy.
   * - "clear": idempotently migrate, verify live cloud records STILL match all snapshot routines completely,
   *            and ONLY clear migrated & still-unchanged local records (and ONLY clear guest prefs if actually migrated).
   * - "skip": no cloud writes, no local deletion.
   *
   * When expectedSnapshotHash is supplied (always supplied by MigrationModal), any cross-tab change between
   * modal display and submit aborts with code "SNAPSHOT_CHANGED" and returns latestSnapshot for re-confirmation.
   */
  async function execute({
    mode = DEFAULT_MIGRATION_MODE,
    expectedAccountId,
    expectedSnapshotHash,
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
      // 1. Re-read fresh guest snapshot inside the exclusive lock and verify snapshot binding.
      const snapshot = await guestStore.snapshotForMigration()
      if (expectedSnapshotHash !== undefined && snapshot.snapshotHash !== expectedSnapshotHash) {
        const error = new Error("检测到本机游客数据刚刚发生变动，已刷新最新清单，请重新核对后再确认。")
        error.code = "SNAPSHOT_CHANGED"
        error.latestSnapshot = snapshot
        throw error
      }

      if (!snapshot.hasGuestData) {
        return {
          mode,
          migratedCount: 0,
          deletedCount: 0,
          preservedCount: 0,
          newlyAddedCount: 0,
          routinesAlreadyImported: false,
          cloudIntact: true,
          missingCount: 0,
          modifiedCount: 0,
          prefsMigrated: false,
          prefsPreservedExisting: false,
          prefsRetainedLocal: false,
          prefsSkipReason: null,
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
          routinesAlreadyImported: false,
          cloudIntact: true,
          missingCount: 0,
          modifiedCount: 0,
          prefsMigrated: false,
          prefsPreservedExisting: false,
          prefsRetainedLocal: snapshot.guestPrefsGroups !== null,
          prefsSkipReason: null,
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

      // 3. Derive deterministic UUID strictly from (accountId, routinesHash).
      //    Zero dependence on localStorage writability; prefs-only changes never change importId.
      let importId = null
      let migratedCount = 0
      let routinesAlreadyImported = false
      let cloudIntact = true
      let missingCount = 0
      let modifiedCount = 0

      if (snapshot.routineCount > 0) {
        importId = await deriveMigrationImportId(accountId, snapshot.routinesHash)
        const importResult = typeof cloudStorage.importRoutineLibraryDetailed === "function"
          ? await cloudStorage.importRoutineLibraryDetailed(snapshot.backupJson, importId)
          : {
              count: await cloudStorage.restoreRoutineLibrary(snapshot.backupJson, importId),
              alreadyImported: false,
              intact: null,
              liveVerifiedCount: null,
              missingCount: 0,
              modifiedCount: 0,
            }

        if (importResult.count !== snapshot.routineCount) {
          throw new Error("云端返回迁入条数与本机快照不一致，为确保安全未删除本机游客数据，请重试。")
        }

        migratedCount = importResult.count
        routinesAlreadyImported = Boolean(importResult.alreadyImported)
        missingCount = importResult.missingCount ?? 0
        modifiedCount = importResult.modifiedCount ?? 0
        if (importResult.intact === false) {
          cloudIntact = false
        }

        // For CLEAR mode, never trust historical count alone: verify current live cloud records match completely.
        if (mode === MIGRATION_MODES.CLEAR) {
          if (!cloudIntact) {
            const error = new Error(buildCloudVerificationFailureMessage({ missingCount, modifiedCount }))
            error.code = "CLOUD_VERIFICATION_FAILED"
            error.missingCount = missingCount
            error.modifiedCount = modifiedCount
            throw error
          }
          if (typeof cloudStorage.listRoutines === "function") {
            const liveCloudRoutines = await cloudStorage.listRoutines()
            const liveCheck = verifyLiveCloudMatchesSnapshot(snapshot.entries, liveCloudRoutines)
            if (!liveCheck.intact) {
              const error = new Error(buildCloudVerificationFailureMessage({ unmatchedCount: liveCheck.unmatchedCount }))
              error.code = "CLOUD_VERIFICATION_FAILED"
              error.unmatchedCount = liveCheck.unmatchedCount
              throw error
            }
          }
        }
      }

      // 4. Migrate guest receive-group preferences ONLY when account has no preferences yet (revision === 0).
      //    If account already has preferences or 409 prevents writing, NEVER clear local guest preferences.
      let prefsMigrated = false
      let prefsPreservedExisting = false
      let prefsSkipReason = null
      if (snapshot.guestPrefsGroups !== null) {
        const remotePrefs = await cloudStorage.preferencesAdapter.load()
        if (remotePrefs.revision === 0) {
          try {
            await cloudStorage.preferencesAdapter.write(remotePrefs, snapshot.guestPrefsGroups)
            prefsMigrated = true
          } catch (error) {
            if (error?.status === 409 && error?.code !== "ACCOUNT_MISMATCH") {
              prefsPreservedExisting = true
              prefsSkipReason = "conflict_409"
            } else {
              throw error
            }
          }
        } else {
          prefsPreservedExisting = true
          prefsSkipReason = "existing_account_prefs"
        }
      }
      const prefsRetainedLocal = snapshot.guestPrefsGroups !== null && !prefsMigrated

      // 5. Post-flight active account check before marking migrated or clearing local copy.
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

      // 6. ONLY clear migrated & still-unchanged routines, and ONLY clear guest prefs if actually migrated!
      if (mode === MIGRATION_MODES.CLEAR) {
        const clearResult = await guestStore.clearMigratedUnchanged(
          snapshot.entries,
          prefsMigrated ? snapshot.guestPrefsRaw : null,
        )
        return {
          mode,
          importId,
          migratedCount,
          deletedCount: clearResult.deletedCount,
          preservedCount: clearResult.preservedCount,
          newlyAddedCount: clearResult.newlyAddedCount,
          routinesAlreadyImported,
          cloudIntact,
          missingCount,
          modifiedCount,
          prefsMigrated,
          prefsPreservedExisting,
          prefsRetainedLocal: prefsRetainedLocal || (snapshot.guestPrefsGroups !== null && !clearResult.prefsCleared),
          prefsSkipReason,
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
        routinesAlreadyImported,
        cloudIntact,
        missingCount,
        modifiedCount,
        prefsMigrated,
        prefsPreservedExisting,
        prefsRetainedLocal: snapshot.guestPrefsGroups !== null,
        prefsSkipReason,
        prefsCleared: false,
        skipped: false,
      }
    })
  }

  return { execute }
}

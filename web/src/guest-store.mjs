import { createRoutineId } from "../../app/rally/routine-id.mjs"
import { validateSteps } from "../../lib/table-tennis/catalog.mjs"
import { validReceiveGroups } from "../../lib/table-tennis/repertoire.mjs"
import { changeRoundLastReply, changeRoundSummary, validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"

export const GUEST_DB_NAME = "tt-tactics:web:guest:v1"
export const GUEST_STORE_NAME = "routines"
export const GUEST_PREFS_KEY = "tt-tactics:web:prefs:v1:guest"
const CHANGE_EVENT = "tt-tactics:web:guest:routines-changed"
const CHANNEL_NAME = "tt-tactics:web:guest:routines"

function failure(error) {
  if (error?.name === "QuotaExceededError") return new Error("浏览器存储空间不足，请先导出备份或清理空间。")
  if (error?.name === "SecurityError" || error?.name === "InvalidStateError") {
    return new Error("当前浏览器无法保存本地数据，请检查隐私模式或存储权限。")
  }
  return error instanceof Error ? error : new Error("本机游客套路库暂时不可用，请重试。")
}

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text))
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  }
  // Deterministic fallback when SubtleCrypto is unavailable in non-standard contexts.
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i]
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= bytes[i] + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  return `fb-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}-${bytes.length}`
}

export function computeRoutineFingerprint(record) {
  if (!record || typeof record !== "object") return ""
  return canonicalStringify({
    id: record.id ?? "",
    revision: record.revision ?? 0,
    reviewRevision: record.reviewRevision ?? 0,
    updatedAt: record.updatedAt ?? 0,
    title: record.title ?? "",
    mode: record.mode ?? "",
    myHand: record.myHand ?? "right",
    hand: record.hand ?? "",
    status: record.status ?? "",
    category: record.category ?? "",
    note: record.note ?? "",
    steps: record.steps ?? [],
    reviews: record.reviews ?? [],
  })
}

export function createIndexedDbBackend({
  indexedDBImpl = () => globalThis.indexedDB,
  dbName = GUEST_DB_NAME,
} = {}) {
  function openDatabase() {
    const idb = indexedDBImpl()
    if (!idb) throw new Error("当前浏览器不支持套路保存，请换用支持 IndexedDB 的浏览器。")
    return new Promise((resolve, reject) => {
      const request = idb.open(dbName, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(GUEST_STORE_NAME)) {
          request.result.createObjectStore(GUEST_STORE_NAME, { keyPath: "id" })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(new Error("无法打开本机游客套路库。"))
    })
  }

  async function runTransaction(mode, executor) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(GUEST_STORE_NAME, mode)
      const store = transaction.objectStore(GUEST_STORE_NAME)
      let result
      let abortError

      transaction.oncomplete = () => {
        database.close()
        resolve(result)
      }
      transaction.onabort = () => {
        database.close()
        reject(abortError ?? transaction.error ?? new Error("无法更新本机游客套路库，请重试。"))
      }

      const fail = (error) => {
        abortError = error
        try {
          transaction.abort()
        } catch { /* Already aborting. */ }
      }

      executor(store, {
        setResult: (value) => { result = value },
        fail,
      })
    })
  }

  return {
    getAll() {
      return runTransaction("readonly", (store, { setResult }) => {
        const req = store.getAll()
        req.onsuccess = () => {
          setResult([...req.result].sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.id).localeCompare(String(b.id))))
        }
      })
    },
    mutateById(id, handler) {
      return runTransaction("readwrite", (store, { setResult, fail }) => {
        const req = store.get(id)
        req.onsuccess = () => {
          try {
            const outcome = handler(req.result)
            if (outcome.action === "put") store.put(outcome.record)
            else if (outcome.action === "delete") store.delete(id)
            setResult(outcome.result)
          } catch (error) {
            fail(error)
          }
        }
      })
    },
    importRecords(records) {
      return runTransaction("readwrite", (store, { setResult }) => {
        for (const record of records) store.add(record)
        setResult(records.length)
      })
    },
    updateCategories(records, category, updatedAt) {
      return runTransaction("readwrite", (store, { setResult, fail }) => {
        let aborted = false
        for (const { id, revision } of records) {
          const req = store.get(id)
          req.onsuccess = () => {
            if (aborted) return
            const item = req.result
            if (!item || item.revision !== revision) {
              aborted = true
              fail(new Error("所选套路已在另一处更新，请刷新后重试。"))
              return
            }
            store.put({ ...item, category, revision: revision + 1, updatedAt })
          }
        }
        setResult(records.length)
      })
    },
    deleteMatchingFingerprints(snapshotEntries) {
      return runTransaction("readwrite", (store, { setResult }) => {
        const deletedIds = []
        const preservedIds = []
        const snapshotIds = new Set(snapshotEntries.map((entry) => entry.id))
        let newlyAddedCount = 0

        const allReq = store.getAll()
        allReq.onsuccess = () => {
          const currentById = new Map(allReq.result.map((record) => [record.id, record]))
          for (const record of allReq.result) {
            if (!snapshotIds.has(record.id)) newlyAddedCount += 1
          }
          for (const entry of snapshotEntries) {
            const current = currentById.get(entry.id)
            if (!current) continue
            if (computeRoutineFingerprint(current) === entry.fingerprint) {
              store.delete(entry.id)
              deletedIds.push(entry.id)
            } else {
              preservedIds.push(entry.id)
            }
          }
          setResult({
            deletedIds,
            preservedIds,
            deletedCount: deletedIds.length,
            preservedCount: preservedIds.length,
            newlyAddedCount,
          })
        }
      })
    },
  }
}

export function createMemoryGuestBackend(initialRecords = []) {
  const records = new Map(initialRecords.map((item) => [item.id, structuredClone(item)]))
  return {
    async getAll() {
      return [...records.values()]
        .map((item) => structuredClone(item))
        .sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.id).localeCompare(String(b.id)))
    },
    async mutateById(id, handler) {
      const existing = records.has(id) ? structuredClone(records.get(id)) : undefined
      const outcome = handler(existing)
      if (outcome.action === "put") records.set(id, structuredClone(outcome.record))
      else if (outcome.action === "delete") records.delete(id)
      return structuredClone(outcome.result)
    },
    async importRecords(items) {
      for (const item of items) {
        if (records.has(item.id)) throw new Error("导入套路 ID 冲突，请重试。")
      }
      for (const item of items) {
        records.set(item.id, structuredClone(item))
      }
      return items.length
    },
    async updateCategories(items, category, updatedAt) {
      for (const { id, revision } of items) {
        const current = records.get(id)
        if (!current || current.revision !== revision) {
          throw new Error("所选套路已在另一处更新，请刷新后重试。")
        }
      }
      for (const { id, revision } of items) {
        const current = records.get(id)
        records.set(id, { ...current, category, revision: revision + 1, updatedAt })
      }
      return items.length
    },
    async deleteMatchingFingerprints(snapshotEntries) {
      const deletedIds = []
      const preservedIds = []
      const snapshotIds = new Set(snapshotEntries.map((entry) => entry.id))
      let newlyAddedCount = 0
      for (const id of records.keys()) {
        if (!snapshotIds.has(id)) newlyAddedCount += 1
      }
      for (const entry of snapshotEntries) {
        const current = records.get(entry.id)
        if (!current) continue
        if (computeRoutineFingerprint(current) === entry.fingerprint) {
          records.delete(entry.id)
          deletedIds.push(entry.id)
        } else {
          preservedIds.push(entry.id)
        }
      }
      return {
        deletedIds,
        preservedIds,
        deletedCount: deletedIds.length,
        preservedCount: preservedIds.length,
        newlyAddedCount,
      }
    },
  }
}

export function createGuestStore({
  backend = createIndexedDbBackend(),
  getLocalStorage = () => globalThis.localStorage,
  targetWindow = () => globalThis.window,
  BroadcastChannelImpl = () => globalThis.BroadcastChannel,
  now = () => Date.now(),
} = {}) {
  function notify() {
    const win = targetWindow()
    try {
      win?.dispatchEvent?.(new Event(CHANGE_EVENT))
    } catch { /* Event dispatch is best-effort in headless environments. */ }
    const BC = BroadcastChannelImpl()
    if (typeof BC === "function") {
      try {
        const channel = new BC(CHANNEL_NAME)
        channel.postMessage("changed")
        channel.close()
      } catch { /* Cross-tab notification must not turn a successful save into an error. */ }
    }
  }

  function readGuestPreferencesRaw() {
    try {
      const raw = getLocalStorage()?.getItem(GUEST_PREFS_KEY)
      if (raw === null || raw === undefined) return { raw: null, groups: null }
      const parsed = JSON.parse(raw)
      if (!validReceiveGroups(parsed)) return { raw: null, groups: null }
      return { raw, groups: parsed }
    } catch {
      return { raw: null, groups: null }
    }
  }

  const preferencesAdapter = {
    async load() {
      const { groups } = readGuestPreferencesRaw()
      return { account: null, groups: groups ?? [], revision: 0 }
    },
    async write(_base, groups) {
      if (!validReceiveGroups(groups)) throw new Error("接法偏好分组无效。")
      try {
        getLocalStorage().setItem(GUEST_PREFS_KEY, JSON.stringify(groups))
      } catch {
        throw new Error("当前浏览器无法保存本机游客设置。")
      }
      return { account: null, groups: [...groups], revision: 0 }
    },
  }

  async function listRoutines() {
    try {
      const items = await backend.getAll()
      if (!Array.isArray(items)) throw new Error("套路库返回的数据不完整，请重新读取。")
      return items
    } catch (error) {
      throw failure(error)
    }
  }

  async function saveRoutine(value, { newId } = {}) {
    try {
      const fields = importRoutine(exportRoutine({ ...value, note: value.note ?? "", status: value.status ?? "practice" }, true))
      const update = Boolean(value.id) && !newId
      if (update && (!Number.isInteger(value.revision) || value.revision < 1)) {
        throw new Error("请从套路库重新打开这条套路，再保存修改。")
      }
      const id = update ? value.id : (newId ?? createRoutineId())
      const item = await backend.mutateById(id, (existing) => {
        if (!update && existing) {
          return { action: "noop", result: existing }
        }
        if (update && (!existing || existing.revision !== value.revision)) {
          throw new Error("这条套路已在另一处更新，请从套路库重新打开。")
        }
        const steps = validateSteps(fields.mode, fields.steps)
        if (!steps) throw new Error("请选完这条套路的线路。")
        const next = {
          id,
          mode: fields.mode,
          myHand: fields.myHand ?? "right",
          hand: fields.hand,
          status: fields.status,
          steps,
          title: fields.title.trim(),
          note: fields.note.trim(),
          category: fields.category?.trim() ?? existing?.category ?? "",
          ...(existing?.reviews ? { reviews: existing.reviews } : {}),
          ...(existing?.reviewRevision !== undefined ? { reviewRevision: existing.reviewRevision } : {}),
          revision: (existing?.revision ?? 0) + 1,
          updatedAt: now(),
        }
        return { action: "put", record: next, result: next }
      })
      notify()
      return item
    } catch (error) {
      throw failure(error)
    }
  }

  async function restoreRoutineLibrary(raw) {
    const items = importRoutineLibrary(raw)
    if (!items.length) return 0
    try {
      const timestamp = now()
      const records = items.map((item, index) => ({
        ...item,
        id: createRoutineId(),
        revision: 1,
        updatedAt: timestamp - index,
      }))
      await backend.importRecords(records)
      notify()
      return records.length
    } catch (error) {
      throw failure(error)
    }
  }

  async function saveRoundReview(id, roundInput) {
    try {
      const reviews = await backend.mutateById(id, (existing) => {
        const round = validateRoundReview(roundInput)
        if (!existing || !round) {
          throw new Error(existing ? "请检查本局复盘内容。" : "这条套路已删除，请刷新笔记本。")
        }
        const before = existing.reviews ?? []
        const exists = before.some((review) => review.id === round.id)
        if (exists) return { action: "noop", result: before }
        const next = [...before, round]
        return {
          action: "put",
          record: {
            ...existing,
            reviews: next,
            reviewRevision: (existing.reviewRevision ?? 0) + 1,
            updatedAt: now(),
          },
          result: next,
        }
      })
      notify()
      return reviews
    } catch (error) {
      throw failure(error)
    }
  }

  async function updateRoundSummary(id, roundId, previous, summary) {
    try {
      const reviews = await backend.mutateById(id, (existing) => {
        if (!existing) throw new Error("这条套路已删除，请刷新笔记本。")
        const before = existing.reviews ?? []
        const next = changeRoundSummary(before, roundId, previous, summary)
        if (next === before) return { action: "noop", result: before }
        return {
          action: "put",
          record: {
            ...existing,
            reviews: next,
            reviewRevision: (existing.reviewRevision ?? 0) + 1,
            updatedAt: now(),
          },
          result: next,
        }
      })
      notify()
      return reviews
    } catch (error) {
      throw failure(error)
    }
  }

  async function updateRoundLastReply(id, roundId, index, previous, rate) {
    try {
      const reviews = await backend.mutateById(id, (existing) => {
        if (!existing) throw new Error("这条套路已删除，请刷新笔记本。")
        const before = existing.reviews ?? []
        const next = changeRoundLastReply(before, roundId, index, previous, rate)
        if (next === before) return { action: "noop", result: before }
        return {
          action: "put",
          record: {
            ...existing,
            reviews: next,
            reviewRevision: (existing.reviewRevision ?? 0) + 1,
            updatedAt: now(),
          },
          result: next,
        }
      })
      notify()
      return reviews
    } catch (error) {
      throw failure(error)
    }
  }

  async function setRoutineCategories(items, category) {
    try {
      const records = items.map(({ id, revision }) => ({ id, revision }))
      await backend.updateCategories(records, category, now())
      notify()
    } catch (error) {
      throw failure(error)
    }
  }

  async function deleteRoutine(item) {
    try {
      await backend.mutateById(item.id, (existing) => {
        if (!existing || existing.revision !== item.revision) {
          throw new Error("这条套路已在另一处更新，请从套路库重新打开。")
        }
        if ((existing.reviewRevision ?? 0) !== (item.reviewRevision ?? 0)) {
          throw new Error("确认删除前有新的实战改动。请关闭此窗口，重新打开套路后再确认。")
        }
        return { action: "delete", result: { id: item.id } }
      })
      notify()
    } catch (error) {
      throw failure(error)
    }
  }

  function subscribeRoutines(listener) {
    const win = targetWindow()
    const BC = BroadcastChannelImpl()
    let channel = null
    try {
      if (typeof BC === "function") channel = new BC(CHANNEL_NAME)
    } catch { /* Focus refresh remains available. */ }
    win?.addEventListener?.(CHANGE_EVENT, listener)
    win?.addEventListener?.("focus", listener)
    channel?.addEventListener("message", listener)
    return () => {
      win?.removeEventListener?.(CHANGE_EVENT, listener)
      win?.removeEventListener?.("focus", listener)
      channel?.close()
    }
  }

  async function snapshotForMigration() {
    const routines = await listRoutines()
    const { raw: guestPrefsRaw, groups: guestPrefsGroups } = readGuestPreferencesRaw()
    const reviewCount = routines.reduce((sum, item) => sum + (item.reviews?.length ?? 0), 0)
    const entries = routines.map((record) => ({
      id: record.id,
      fingerprint: computeRoutineFingerprint(record),
    }))
    const backupJson = routines.length ? exportRoutineLibrary(routines) : ""
    const snapshotHash = await sha256Hex(canonicalStringify({
      backupJson,
      guestPrefsRaw: guestPrefsRaw ?? null,
    }))
    return {
      routines,
      routineCount: routines.length,
      reviewCount,
      entries,
      backupJson,
      guestPrefsRaw,
      guestPrefsGroups,
      hasGuestData: routines.length > 0 || guestPrefsRaw !== null,
      snapshotHash,
    }
  }

  async function clearMigratedUnchanged(snapshotEntries, expectedGuestPrefsRaw = null) {
    const routineResult = snapshotEntries.length
      ? await backend.deleteMatchingFingerprints(snapshotEntries)
      : { deletedIds: [], preservedIds: [], deletedCount: 0, preservedCount: 0, newlyAddedCount: 0 }

    let prefsCleared = false
    if (expectedGuestPrefsRaw !== null) {
      try {
        const storage = getLocalStorage()
        if (storage?.getItem(GUEST_PREFS_KEY) === expectedGuestPrefsRaw) {
          storage.removeItem(GUEST_PREFS_KEY)
          prefsCleared = true
        }
      } catch { /* Leave prefs untouched if storage access fails. */ }
    }

    if (routineResult.deletedCount > 0 || prefsCleared) {
      notify()
    }

    return {
      ...routineResult,
      prefsCleared,
    }
  }

  return {
    listRoutines,
    saveRoutine,
    restoreRoutineLibrary,
    saveRoundReview,
    updateRoundSummary,
    updateRoundLastReply,
    setRoutineCategories,
    deleteRoutine,
    subscribeRoutines,
    preferencesAdapter,
    snapshotForMigration,
    clearMigratedUnchanged,
  }
}

import { createRoutineId } from "../../app/rally/routine-id.mjs"
import { MAX_CATEGORY_LENGTH, validateSteps } from "../../lib/table-tennis/catalog.mjs"
import {
  DEFAULT_MY_HAND,
  normalizeMyPlayerDefaults,
  normalizePreferencePatch,
} from "../../lib/table-tennis/preferences.mjs"
import { validReceiveGroups } from "../../lib/table-tennis/repertoire.mjs"
import { changeRoundLastReply, changeRoundSummary, validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary } from "../../lib/table-tennis/sharing.mjs"

export const GUEST_DB_NAME = "tt-tactics:web:guest:v1"
export const GUEST_STORE_NAME = "routines"
export const GUEST_PREFS_KEY = "tt-tactics:web:prefs:v1:guest"
export const GUEST_PLAYER_DEFAULTS_KEY = "tt-tactics:web:player-defaults:v1:guest"
const CHANGE_EVENT = "tt-tactics:web:guest:routines-changed"
const CHANNEL_NAME = "tt-tactics:web:guest:routines"

function failure(error) {
  if (error?.name === "QuotaExceededError") return new Error("浏览器存储空间不足，请先导出备份或清理空间。")
  if (error?.name === "SecurityError" || error?.name === "InvalidStateError") {
    return new Error("当前浏览器无法保存本地数据，请检查隐私模式或存储权限。")
  }
  return error instanceof Error ? error : new Error("本机游客套路库暂时不可用，请重试。")
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(",")}}`
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256FallbackHex(bytes) {
  const bitLen = bytes.length * 8
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6)
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0; let b = h1; let c = h2; let d = h3
    let e = h4; let f = h5; let g = h6; let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ ((~e) & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + temp1) >>> 0
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("")
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text))
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  }
  return sha256FallbackHex(bytes)
}

export async function deriveDeterministicUuid(namespace, parts) {
  const digest = await sha256Hex(`${namespace}:${canonicalStringify(parts)}`)
  const variantNibble = ((parseInt(digest[16], 16) & 0x3) | 0x8).toString(16)
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variantNibble}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join("-")
}

export function computeRoutineContentFingerprint(record) {
  if (!record || typeof record !== "object") return ""
  return canonicalStringify({
    title: typeof record.title === "string" ? record.title.trim() : "",
    mode: record.mode ?? "",
    myHand: record.myHand ?? "right",
    hand: record.hand ?? "",
    status: record.status ?? "",
    category: typeof record.category === "string" ? record.category.trim() : "",
    note: typeof record.note === "string" ? record.note.trim() : "",
    steps: record.steps ?? [],
    reviews: Array.isArray(record.reviews) ? record.reviews : [],
  })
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

  const prefListeners = new Set()

  function notifyPrefs(snapshot) {
    for (const listener of prefListeners) {
      try {
        listener(snapshot)
      } catch { /* Ignore subscriber errors. */ }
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

  function readGuestPlayerDefaultsRaw() {
    try {
      const raw = getLocalStorage()?.getItem(GUEST_PLAYER_DEFAULTS_KEY)
      if (raw === null || raw === undefined) return { raw: null, defaults: null }
      const parsed = JSON.parse(raw)
      const normalized = normalizeMyPlayerDefaults(parsed)
      if (!normalized) return { raw: null, defaults: null }
      return { raw, defaults: normalized }
    } catch {
      return { raw: null, defaults: null }
    }
  }

  function currentGuestPreferencesSnapshot() {
    const { groups } = readGuestPreferencesRaw()
    const { defaults } = readGuestPlayerDefaultsRaw()
    return {
      account: null,
      groups: groups ?? [],
      revision: 0,
      defaultMyHand: defaults?.defaultMyHand ?? DEFAULT_MY_HAND,
      defaultRubbers: defaults?.defaultRubbers ?? {},
    }
  }

  const preferencesAdapter = {
    async load() {
      return currentGuestPreferencesSnapshot()
    },
    async write(base, patchOrGroups) {
      const current = currentGuestPreferencesSnapshot()
      const effectiveBase = {
        ...current,
        ...(base && typeof base === "object" ? base : {}),
      }
      const normalized = normalizePreferencePatch(effectiveBase, patchOrGroups)
      try {
        if (normalized.hasGroups) {
          getLocalStorage().setItem(GUEST_PREFS_KEY, JSON.stringify(normalized.groups))
        }
        if (normalized.hasPlayerDefaults) {
          getLocalStorage().setItem(
            GUEST_PLAYER_DEFAULTS_KEY,
            JSON.stringify({
              defaultMyHand: normalized.defaultMyHand,
              defaultRubbers: normalized.defaultRubbers,
            }),
          )
        }
      } catch {
        throw new Error("当前浏览器无法保存本机游客设置。")
      }
      const next = {
        account: null,
        groups: [...normalized.groups],
        revision: 0,
        defaultMyHand: normalized.defaultMyHand,
        defaultRubbers: normalized.defaultRubbers,
      }
      notifyPrefs(next)
      return next
    },
    subscribe(listener) {
      if (typeof listener !== "function") return () => {}
      prefListeners.add(listener)
      return () => {
        prefListeners.delete(listener)
      }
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
      if (typeof category !== "string" || category.trim().length > MAX_CATEGORY_LENGTH) {
        throw new Error(`分类名称最多 ${MAX_CATEGORY_LENGTH} 个字。`)
      }
      const records = items.map(({ id, revision }) => ({ id, revision }))
      await backend.updateCategories(records, category.trim(), now())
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
      contentFingerprint: computeRoutineContentFingerprint(record),
    }))
    const backupJson = routines.length ? exportRoutineLibrary(routines) : ""
    const routinesHash = backupJson ? await sha256Hex(backupJson) : ""
    const prefsHash = guestPrefsRaw !== null ? await sha256Hex(guestPrefsRaw) : ""
    const snapshotHash = await sha256Hex(canonicalStringify({
      routinesHash,
      prefsHash,
    }))
    return {
      routines,
      routineCount: routines.length,
      reviewCount,
      entries,
      backupJson,
      routinesHash,
      prefsHash,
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

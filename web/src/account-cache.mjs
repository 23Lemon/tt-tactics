import { canonicalStringify } from "./guest-store.mjs"

export const ACCOUNT_ROUTINES_STORE = "routines"
export const ACCOUNT_QUEUE_STORE = "queue"
export const ACCOUNT_META_STORE = "meta"
export const ACCOUNT_DB_VERSION = 1

export const QUEUE_STATUS = {
  PENDING: "pending",
  SYNCING: "syncing",
  RETRYING: "retrying",
  FAILED: "failed",
  SOURCE_DELETED: "source_deleted",
  AUTH_PAUSED: "auth_paused",
}

export function accountDbName(accountId) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("accountDbName requires a non-empty accountId.")
  }
  return `tt-tactics:web:account:${encodeURIComponent(accountId.trim())}:v1`
}

export function computeQueueRoundFingerprint(round) {
  if (!round || typeof round !== "object") return ""
  return canonicalStringify(round)
}

export function computeQueueListFingerprint(queueItems = []) {
  const sorted = sortQueue(Array.isArray(queueItems) ? queueItems : [])
  return canonicalStringify(
    sorted.map((q) => ({
      queueId: q.queueId,
      routineId: q.routineId,
      roundId: q.roundId,
      status: q.status,
      round: q.round,
      hasSnapshot: Boolean(q.routineSnapshot),
    })),
  )
}

export function isQueueItemFrozenForEdit(entry) {
  if (!entry || typeof entry !== "object") return false
  return (
    entry.status === QUEUE_STATUS.SYNCING ||
    entry.submittedOnce === true ||
    (Number.isFinite(entry.attempts) && entry.attempts > 0)
  )
}

function sortRoutines(items) {
  return [...items].sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.id).localeCompare(String(b.id)))
}

function sortQueue(items) {
  return [...items].sort((a, b) => (a.createdAt - b.createdAt) || String(a.queueId).localeCompare(String(b.queueId)))
}

function validateQueueOwnership(accountId, entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("无效的离线队列记录。")
  }
  if (entry.accountId !== accountId) {
    const error = new Error("离线队列归属账号不匹配，已拒绝跨账号访问。")
    error.status = 409
    error.code = "ACCOUNT_MISMATCH"
    throw error
  }
  return entry
}

export function createIndexedDbAccountBackend({
  accountId,
  indexedDBImpl = () => globalThis.indexedDB,
} = {}) {
  const dbName = accountDbName(accountId)
  const expectedAccount = accountId.trim()
  const openConnections = new Set()

  function openDatabase() {
    const idb = indexedDBImpl()
    if (!idb) throw new Error("当前浏览器不支持本地数据存储，无法启用账号离线缓存，请关闭隐私模式限制或更换常用浏览器。")
    return new Promise((resolve, reject) => {
      const request = idb.open(dbName, ACCOUNT_DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(ACCOUNT_ROUTINES_STORE)) {
          db.createObjectStore(ACCOUNT_ROUTINES_STORE, { keyPath: "id" })
        }
        if (!db.objectStoreNames.contains(ACCOUNT_QUEUE_STORE)) {
          db.createObjectStore(ACCOUNT_QUEUE_STORE, { keyPath: "queueId" })
        }
        if (!db.objectStoreNames.contains(ACCOUNT_META_STORE)) {
          db.createObjectStore(ACCOUNT_META_STORE, { keyPath: "key" })
        }
      }
      request.onsuccess = () => {
        const db = request.result
        openConnections.add(db)
        db.onversionchange = () => {
          db.close()
          openConnections.delete(db)
        }
        resolve(db)
      }
      request.onerror = () => reject(new Error("无法打开账号本地离线缓存。"))
    })
  }

  async function runTransaction(storeNames, mode, executor) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames]
      const transaction = database.transaction(names, mode)
      let result
      let abortError

      const closeDb = () => {
        try {
          database.close()
        } catch { /* Ignore close errors. */ }
        openConnections.delete(database)
      }

      transaction.oncomplete = () => {
        closeDb()
        resolve(result)
      }
      transaction.onabort = () => {
        closeDb()
        reject(abortError ?? transaction.error ?? new Error("无法更新账号本地离线缓存。"))
      }

      const fail = (error) => {
        abortError = error
        try {
          transaction.abort()
        } catch { /* Already aborting. */ }
      }

      const stores = Object.fromEntries(names.map((name) => [name, transaction.objectStore(name)]))
      executor(stores, {
        setResult: (value) => { result = value },
        fail,
      })
    })
  }

  return {
    dbName,
    accountId: expectedAccount,

    readRoutines() {
      return runTransaction(ACCOUNT_ROUTINES_STORE, "readonly", ({ routines }, { setResult }) => {
        const req = routines.getAll()
        req.onsuccess = () => setResult(sortRoutines(req.result ?? []))
      })
    },

    replaceRoutines(items, syncedAt) {
      return runTransaction([ACCOUNT_ROUTINES_STORE, ACCOUNT_META_STORE], "readwrite", ({ routines, meta }, { setResult }) => {
        routines.clear()
        for (const item of items) routines.put(item)
        meta.put({ key: "syncState", lastSyncedAt: syncedAt, routineCount: items.length })
        setResult(items.length)
      })
    },

    upsertRoutine(item) {
      return runTransaction(ACCOUNT_ROUTINES_STORE, "readwrite", ({ routines }, { setResult }) => {
        routines.put(item)
        setResult(item)
      })
    },

    deleteRoutineById(id) {
      return runTransaction(ACCOUNT_ROUTINES_STORE, "readwrite", ({ routines }, { setResult }) => {
        routines.delete(id)
        setResult(true)
      })
    },

    updateRoutineReviews(id, reviews) {
      return runTransaction(ACCOUNT_ROUTINES_STORE, "readwrite", ({ routines }, { setResult }) => {
        const req = routines.get(id)
        req.onsuccess = () => {
          const existing = req.result
          if (!existing) {
            setResult(null)
            return
          }
          const next = { ...existing, reviews }
          routines.put(next)
          setResult(next)
        }
      })
    },

    readMeta(key) {
      return runTransaction(ACCOUNT_META_STORE, "readonly", ({ meta }, { setResult }) => {
        const req = meta.get(key)
        req.onsuccess = () => setResult(req.result ?? null)
      })
    },

    writeMeta(key, value) {
      return runTransaction(ACCOUNT_META_STORE, "readwrite", ({ meta }, { setResult }) => {
        if (value === null) meta.delete(key)
        else meta.put({ ...value, key })
        setResult(value)
      })
    },

    listQueue() {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readonly", ({ queue }, { setResult, fail }) => {
        const req = queue.getAll()
        req.onsuccess = () => {
          try {
            const valid = (req.result ?? []).map((entry) => validateQueueOwnership(expectedAccount, entry))
            setResult(sortQueue(valid))
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    getQueueItem(queueId) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readonly", ({ queue }, { setResult, fail }) => {
        const req = queue.get(queueId)
        req.onsuccess = () => {
          try {
            const entry = req.result ?? null
            if (entry) validateQueueOwnership(expectedAccount, entry)
            setResult(entry)
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    putQueueItem(entry) {
      validateQueueOwnership(expectedAccount, entry)
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult }) => {
        queue.put(entry)
        setResult(entry)
      })
    },

    updateQueueItem(queueId, updater) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult, fail }) => {
        const req = queue.get(queueId)
        req.onsuccess = () => {
          try {
            const existing = req.result ?? null
            if (!existing) {
              setResult(null)
              return
            }
            validateQueueOwnership(expectedAccount, existing)
            const next = updater(existing)
            if (next === null) {
              queue.delete(queueId)
              setResult(null)
              return
            }
            validateQueueOwnership(expectedAccount, next)
            queue.put(next)
            setResult(next)
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    /**
     * Atomically freeze a queue entry BEFORE network transmission so neither this tab
     * nor any sibling tab can silently edit its round payload while in-flight or after
     * a server-committed lost response.
     */
    markQueueItemSubmitting(queueId, nowMs) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult, fail }) => {
        const req = queue.get(queueId)
        req.onsuccess = () => {
          try {
            const existing = req.result ?? null
            if (!existing) {
              setResult(null)
              return
            }
            validateQueueOwnership(expectedAccount, existing)
            const fingerprint = computeQueueRoundFingerprint(existing.round)
            const next = {
              ...existing,
              status: QUEUE_STATUS.SYNCING,
              submittedOnce: true,
              submittedFingerprint: existing.submittedFingerprint || fingerprint,
              updatedAt: nowMs,
            }
            queue.put(next)
            setResult(next)
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    /**
     * Atomically delete a queue entry ONLY IF its stored round payload still exactly
     * matches the fingerprint that was confirmed by the server. Never silently drops edits.
     */
    completeQueueItemIfUnchanged(queueId, expectedFingerprint, nowMs) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult, fail }) => {
        const req = queue.get(queueId)
        req.onsuccess = () => {
          try {
            const existing = req.result ?? null
            if (!existing) {
              setResult({ deleted: false, missing: true, diverged: false, current: null })
              return
            }
            validateQueueOwnership(expectedAccount, existing)
            const currentFingerprint = computeQueueRoundFingerprint(existing.round)
            if (currentFingerprint === expectedFingerprint) {
              queue.delete(queueId)
              setResult({ deleted: true, missing: false, diverged: false, current: null })
              return
            }
            const next = {
              ...existing,
              status: QUEUE_STATUS.FAILED,
              nextRetryAt: 0,
              lastError: "补传确认期间本机实战内容与已提交版本不一致，已保留队列项以防丢失修改。",
              updatedAt: nowMs,
            }
            queue.put(next)
            setResult({ deleted: false, missing: false, diverged: true, current: next })
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    deleteQueueItem(queueId) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult }) => {
        queue.delete(queueId)
        setResult(true)
      })
    },

    resetStaleSyncingItems(nowMs) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult, fail }) => {
        const req = queue.getAll()
        req.onsuccess = () => {
          try {
            let count = 0
            for (const entry of req.result ?? []) {
              validateQueueOwnership(expectedAccount, entry)
              if (entry.status === QUEUE_STATUS.SYNCING) {
                // Preserve submittedOnce / submittedFingerprint across crash/reload!
                queue.put({ ...entry, status: QUEUE_STATUS.PENDING, submittedOnce: true, updatedAt: nowMs })
                count += 1
              }
            }
            setResult(count)
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    resumeAuthPausedItems(nowMs) {
      return runTransaction(ACCOUNT_QUEUE_STORE, "readwrite", ({ queue }, { setResult, fail }) => {
        const req = queue.getAll()
        req.onsuccess = () => {
          try {
            let count = 0
            for (const entry of req.result ?? []) {
              validateQueueOwnership(expectedAccount, entry)
              if (entry.status === QUEUE_STATUS.AUTH_PAUSED) {
                queue.put({
                  ...entry,
                  status: QUEUE_STATUS.PENDING,
                  nextRetryAt: 0,
                  lastError: null,
                  updatedAt: nowMs,
                })
                count += 1
              }
            }
            setResult(count)
          } catch (error) {
            fail(error)
          }
        }
      })
    },

    /**
     * Single-transaction atomic check-and-clear over [routines, queue, meta]:
     * Reads queue.getAll() inside the same readwrite transaction as clear(), so no sibling tab
     * can slip a new review into queue between verification and clearing!
     */
    purgeIfQueueMatches(expectedQueueFingerprint) {
      return runTransaction(
        [ACCOUNT_ROUTINES_STORE, ACCOUNT_QUEUE_STORE, ACCOUNT_META_STORE],
        "readwrite",
        ({ routines, queue, meta }, { setResult, fail }) => {
          const req = queue.getAll()
          req.onsuccess = () => {
            try {
              const valid = (req.result ?? []).map((entry) => validateQueueOwnership(expectedAccount, entry))
              const liveFingerprint = computeQueueListFingerprint(valid)
              if (liveFingerprint !== expectedQueueFingerprint) {
                setResult({ cleared: false, queueChanged: true, queueCount: valid.length })
                return
              }
              routines.clear()
              queue.clear()
              meta.clear()
              setResult({ cleared: true, queueChanged: false, queueCount: 0 })
            } catch (error) {
              fail(error)
            }
          }
        },
      )
    },

    async deleteAccountDatabase() {
      for (const db of openConnections) {
        try {
          db.close()
        } catch { /* Ignore. */ }
      }
      openConnections.clear()

      const idb = indexedDBImpl()
      if (!idb || typeof idb.deleteDatabase !== "function") return true
      return new Promise((resolve) => {
        try {
          const req = idb.deleteDatabase(dbName)
          req.onsuccess = () => resolve(true)
          req.onerror = () => resolve(false)
          req.onblocked = () => resolve(false)
        } catch {
          resolve(false)
        }
      })
    },

    async purgeAccountDatabase() {
      try {
        await runTransaction(
          [ACCOUNT_ROUTINES_STORE, ACCOUNT_QUEUE_STORE, ACCOUNT_META_STORE],
          "readwrite",
          ({ routines, queue, meta }, { setResult }) => {
            routines.clear()
            queue.clear()
            meta.clear()
            setResult(true)
          },
        )
      } catch { /* Database may not exist yet. */ }
      return this.deleteAccountDatabase()
    },
  }
}

/**
 * In-memory per-account backend registry for deterministic unit & fullstack Node tests.
 * Mimics IndexedDB persistence across page reloads by sharing buckets per dbName.
 */
export function createMemoryAccountBackendFactory() {
  const databases = new Map()

  function getBucket(dbName) {
    if (!databases.has(dbName)) {
      databases.set(dbName, {
        routines: new Map(),
        queue: new Map(),
        meta: new Map(),
      })
    }
    return databases.get(dbName)
  }

  return {
    databases,
    hasDatabase: (accountId) => databases.has(accountDbName(accountId)),
    createForAccount(accountId) {
      const dbName = accountDbName(accountId)
      const expectedAccount = accountId.trim()
      return {
        dbName,
        accountId: expectedAccount,
        async readRoutines() {
          const bucket = getBucket(dbName)
          return sortRoutines([...bucket.routines.values()].map((item) => structuredClone(item)))
        },
        async replaceRoutines(items, syncedAt) {
          const bucket = getBucket(dbName)
          bucket.routines.clear()
          for (const item of items) bucket.routines.set(item.id, structuredClone(item))
          bucket.meta.set("syncState", { key: "syncState", lastSyncedAt: syncedAt, routineCount: items.length })
          return items.length
        },
        async upsertRoutine(item) {
          const bucket = getBucket(dbName)
          bucket.routines.set(item.id, structuredClone(item))
          return structuredClone(item)
        },
        async deleteRoutineById(id) {
          const bucket = getBucket(dbName)
          bucket.routines.delete(id)
          return true
        },
        async updateRoutineReviews(id, reviews) {
          const bucket = getBucket(dbName)
          const existing = bucket.routines.get(id)
          if (!existing) return null
          const next = { ...structuredClone(existing), reviews: structuredClone(reviews) }
          bucket.routines.set(id, next)
          return structuredClone(next)
        },
        async readMeta(key) {
          const bucket = getBucket(dbName)
          return bucket.meta.has(key) ? structuredClone(bucket.meta.get(key)) : null
        },
        async writeMeta(key, value) {
          const bucket = getBucket(dbName)
          if (value === null) {
            bucket.meta.delete(key)
            return null
          }
          const next = { ...structuredClone(value), key }
          bucket.meta.set(key, next)
          return structuredClone(next)
        },
        async listQueue() {
          const bucket = getBucket(dbName)
          const all = [...bucket.queue.values()].map((entry) => validateQueueOwnership(expectedAccount, structuredClone(entry)))
          return sortQueue(all)
        },
        async getQueueItem(queueId) {
          const bucket = getBucket(dbName)
          if (!bucket.queue.has(queueId)) return null
          return validateQueueOwnership(expectedAccount, structuredClone(bucket.queue.get(queueId)))
        },
        async putQueueItem(entry) {
          validateQueueOwnership(expectedAccount, entry)
          const bucket = getBucket(dbName)
          bucket.queue.set(entry.queueId, structuredClone(entry))
          return structuredClone(entry)
        },
        async updateQueueItem(queueId, updater) {
          const bucket = getBucket(dbName)
          const existing = bucket.queue.has(queueId) ? structuredClone(bucket.queue.get(queueId)) : null
          if (!existing) return null
          validateQueueOwnership(expectedAccount, existing)
          const next = updater(existing)
          if (next === null) {
            bucket.queue.delete(queueId)
            return null
          }
          validateQueueOwnership(expectedAccount, next)
          bucket.queue.set(queueId, structuredClone(next))
          return structuredClone(next)
        },
        async markQueueItemSubmitting(queueId, nowMs) {
          const bucket = getBucket(dbName)
          const existing = bucket.queue.has(queueId) ? structuredClone(bucket.queue.get(queueId)) : null
          if (!existing) return null
          validateQueueOwnership(expectedAccount, existing)
          const fingerprint = computeQueueRoundFingerprint(existing.round)
          const next = {
            ...existing,
            status: QUEUE_STATUS.SYNCING,
            submittedOnce: true,
            submittedFingerprint: existing.submittedFingerprint || fingerprint,
            updatedAt: nowMs,
          }
          bucket.queue.set(queueId, structuredClone(next))
          return structuredClone(next)
        },
        async completeQueueItemIfUnchanged(queueId, expectedFingerprint, nowMs) {
          const bucket = getBucket(dbName)
          const existing = bucket.queue.has(queueId) ? structuredClone(bucket.queue.get(queueId)) : null
          if (!existing) {
            return { deleted: false, missing: true, diverged: false, current: null }
          }
          validateQueueOwnership(expectedAccount, existing)
          const currentFingerprint = computeQueueRoundFingerprint(existing.round)
          if (currentFingerprint === expectedFingerprint) {
            bucket.queue.delete(queueId)
            return { deleted: true, missing: false, diverged: false, current: null }
          }
          const next = {
            ...existing,
            status: QUEUE_STATUS.FAILED,
            nextRetryAt: 0,
            lastError: "补传确认期间本机实战内容与已提交版本不一致，已保留队列项以防丢失修改。",
            updatedAt: nowMs,
          }
          bucket.queue.set(queueId, structuredClone(next))
          return { deleted: false, missing: false, diverged: true, current: structuredClone(next) }
        },
        async deleteQueueItem(queueId) {
          const bucket = getBucket(dbName)
          bucket.queue.delete(queueId)
          return true
        },
        async resetStaleSyncingItems(nowMs) {
          const bucket = getBucket(dbName)
          let count = 0
          for (const [id, entry] of bucket.queue.entries()) {
            validateQueueOwnership(expectedAccount, entry)
            if (entry.status === QUEUE_STATUS.SYNCING) {
              bucket.queue.set(id, { ...entry, status: QUEUE_STATUS.PENDING, submittedOnce: true, updatedAt: nowMs })
              count += 1
            }
          }
          return count
        },
        async resumeAuthPausedItems(nowMs) {
          const bucket = getBucket(dbName)
          let count = 0
          for (const [id, entry] of bucket.queue.entries()) {
            validateQueueOwnership(expectedAccount, entry)
            if (entry.status === QUEUE_STATUS.AUTH_PAUSED) {
              bucket.queue.set(id, {
                ...entry,
                status: QUEUE_STATUS.PENDING,
                nextRetryAt: 0,
                lastError: null,
                updatedAt: nowMs,
              })
              count += 1
            }
          }
          return count
        },
        async purgeIfQueueMatches(expectedQueueFingerprint) {
          const bucket = getBucket(dbName)
          const valid = [...bucket.queue.values()].map((entry) =>
            validateQueueOwnership(expectedAccount, structuredClone(entry)),
          )
          const liveFingerprint = computeQueueListFingerprint(valid)
          if (liveFingerprint !== expectedQueueFingerprint) {
            return { cleared: false, queueChanged: true, queueCount: valid.length }
          }
          bucket.routines.clear()
          bucket.queue.clear()
          bucket.meta.clear()
          return { cleared: true, queueChanged: false, queueCount: 0 }
        },
        async deleteAccountDatabase() {
          databases.delete(dbName)
          return true
        },
        async purgeAccountDatabase() {
          databases.delete(dbName)
          return true
        },
      }
    },
  }
}

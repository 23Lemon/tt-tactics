import { MAX_CATEGORY_LENGTH, MAX_ROUTINE_TITLE_LENGTH, validateSteps } from "../lib/table-tennis/catalog.mjs"

import { changeRoundLastReply, changeRoundSummary, validateRoundReview } from "../lib/table-tennis/round-review.mjs"

const storeName = "routines"

function openDatabase() {
  const path = new URL("./", window.location.href).pathname
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`tt-tactics:${path}`, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: "id" })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error("无法打开浏览器的套路库。"))
  })
}

export async function routineStore(method = "GET", body) {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, method === "GET" ? "readonly" : "readwrite")
    const store = transaction.objectStore(storeName)
    let result
    let failure

    transaction.oncomplete = () => {
      database.close()
      resolve(result)
    }
    transaction.onabort = () => {
      database.close()
      reject(failure ?? transaction.error ?? new Error("无法更新浏览器的套路库，请重试。"))
    }

    if (method === "GET") {
      const request = store.getAll()
      request.onsuccess = () => {
        result = { items: request.result.sort((a, b) => b.updatedAt - a.updatedAt) }
      }
      return
    }

    if (method === "IMPORT") {
      for (const item of body) store.add(item)
      return
    }

    if (method === "CATEGORIES") {
      if (typeof body.category !== "string" || body.category.trim().length > MAX_CATEGORY_LENGTH) {
        failure = new Error(`分类名称最多 ${MAX_CATEGORY_LENGTH} 个字。`)
        transaction.abort()
        return
      }
      const normalizedCategory = body.category.trim()
      const updatedAt = Date.now()
      for (const { id, revision } of body.records) {
        const request = store.get(id)
        request.onsuccess = () => {
          const item = request.result
          if (!item || item.revision !== revision) {
            failure = new Error("所选套路已在另一处更新，请刷新后重试。")
            transaction.abort()
            return
          }
          store.put({ ...item, category: normalizedCategory, revision: revision + 1, updatedAt })
        }
      }
      return
    }

    const request = store.get(body.id)
    request.onsuccess = () => {
      const existing = request.result
      if (method === "REVIEW_SUMMARY" || method === "REVIEW_LAST_REPLY") {
        try {
          const before = existing?.reviews ?? []
          const reviews = method === "REVIEW_SUMMARY" ? changeRoundSummary(before, body.roundId, body.previous, body.summary)
            : changeRoundLastReply(before, body.roundId, body.index, body.previous, body.rate)
          if (reviews !== before) store.put({ ...existing, reviews, reviewRevision: (existing.reviewRevision ?? 0) + 1 })
          result = { reviews }
        } catch (error) { failure = error; transaction.abort() }
        return
      }
      if (method === "REVIEW") {
        const round = validateRoundReview(body.round)
        if (!existing || !round) {
          failure = new Error(existing ? "请检查本局复盘内容。" : "这条套路已删除，请刷新笔记本。")
          transaction.abort()
          return
        }
        const reviews = existing.reviews ?? []
        const exists = reviews.some(review => review.id === round.id)
        const next = exists ? reviews : [...reviews, round]
        if (!exists) store.put({ ...existing, reviews: next, reviewRevision: (existing.reviewRevision ?? 0) + 1 })
        result = { reviews: next }
        return
      }
      if (method === "POST" && existing) {
        result = { item: existing }
        return
      }
      if (method !== "POST" && (!existing || existing.revision !== body.revision)) {
        failure = new Error("这条套路已在另一处更新，请从套路库重新打开。")
        transaction.abort()
        return
      }
      if (method === "DELETE") {
        if ((existing.reviewRevision ?? 0) !== (body.reviewRevision ?? 0)) {
          failure = new Error("确认删除前有新的实战改动。请关闭此窗口，重新打开套路后再确认。")
          transaction.abort()
          return
        }
        store.delete(body.id)
        result = { id: body.id }
        return
      }

      const steps = validateSteps(body.mode, body.steps)
      if (!steps) {
        failure = new Error("请选完这条套路的线路。")
        transaction.abort()
        return
      }
      const { id, mode, myHand = "right", hand, status } = body
      const normalizedTitle = typeof body.title === "string" ? body.title.trim() : ""
      if (!normalizedTitle || normalizedTitle.length > MAX_ROUTINE_TITLE_LENGTH) {
        failure = new Error(`请填写 ${MAX_ROUTINE_TITLE_LENGTH} 字以内的套路名称。`)
        transaction.abort()
        return
      }
      const normalizedCategory = body.category !== undefined
        ? (typeof body.category === "string" ? body.category.trim() : null)
        : (existing?.category ?? "")
      if (normalizedCategory === null || normalizedCategory.length > MAX_CATEGORY_LENGTH) {
        failure = new Error(`分类名称最多 ${MAX_CATEGORY_LENGTH} 个字。`)
        transaction.abort()
        return
      }
      const item = {
        id, mode, myHand, hand, status, steps, title: normalizedTitle, note: (body.note ?? "").trim(),
        category: normalizedCategory,
        ...(existing?.reviews ? { reviews: existing.reviews } : {}),
        ...(existing?.reviewRevision !== undefined ? { reviewRevision: existing.reviewRevision } : {}),
        revision: (existing?.revision ?? 0) + 1, updatedAt: Date.now(),
      }
      store.put(item)
      result = { item }
    }
  })
}
